import contextlib
import importlib.util
import io
import json
import os
import socket
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlencode, urlsplit


if __name__ != "__main__":
    raise unittest.SkipTest("Run test_entra.py with the patched FreeRDP helper path")
if len(sys.argv) < 2:
    sys.exit("Usage: python3 -B packaging/test_entra.py /path/to/xdg-aad-helper.py [unittest options]")
helper_path = Path(sys.argv.pop(1))
if not helper_path.is_file():
    sys.exit(f"Patched FreeRDP helper file not found: {helper_path}")
spec = importlib.util.spec_from_file_location("aad_helper", helper_path)
if spec is None or spec.loader is None:
    sys.exit("Expected a Python file for the patched FreeRDP helper")
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)
native = "https://login.microsoftonline.com/common/oauth2/nativeclient"


def lines(text):
    return text.splitlines()


class NativeSignIn(unittest.TestCase):
    def navigate(self, responder, redirect=native, env_overrides=None, **params):
        url = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?" + urlencode({
            "redirect_uri": redirect, "client_id": "test-client", "state": "original",
            "code_challenge": "test-challenge", "code_challenge_method": "S256",
            **params,
        })
        env = {"VPN_RDP_ENTRA_REUSE_SESSION": "1", "VPN_RDP_ENTRA_LOGIN_HINT": "user@example.invalid",
               "XDG_DATA_HOME": "/unused"}
        env.update(env_overrides or {})
        channel = Mock()
        with (patch.dict(os.environ, env, clear=True),
              patch.object(helper, "run_webview", side_effect=responder),
              patch.object(helper, "ensure_handler_installed", side_effect=AssertionError("unexpected external browser")),
              contextlib.redirect_stderr(io.StringIO()) as events):
            helper.Session(channel).navigate(1, {"url": url, "redirect_uri": redirect})
        channel.send.assert_called_once()
        return channel.send.call_args.args[0], events.getvalue()

    def test_native_callback_and_pkce_in_both_phases(self):
        for phase in ("silent", "interactive"):
            with self.subTest(phase=phase):
                def complete(request, *_):
                    query = parse_qs(urlsplit(request[phase]["url"]).query)
                    self.assertEqual(query.get("prompt"), ["none"] if phase == "silent" else None)
                    self.assertEqual(query["redirect_uri"], [native])
                    self.assertEqual(query["code_challenge"], ["test-challenge"])
                    self.assertNotEqual(request["silent"]["state"], request["interactive"]["state"])
                    return {"result": "redirect", "phase": phase, "address": native + "?" + urlencode({
                        "code": "test-code", "state": request[phase]["state"]})}
                reply, _ = self.navigate(complete)
                self.assertEqual(reply["result"]["redirect_url"], native + "?code=test-code&state=original")

    def test_bad_callback_cannot_complete_sign_in(self):
        for address, state in ((native, "wrong"), (native + "/wrong", None),
                               (native.replace(".com/", ".com:8443/"), None)):
            with self.subTest(address=address, state=state):
                def complete(request, *_):
                    return {"result": "redirect", "phase": "silent", "address": address + "?" + urlencode({
                        "code": "test", "state": state or request["silent"]["state"]})}
                reply, _ = self.navigate(complete)
                self.assertEqual(reply["error"]["message"], "invalid_redirect")

    def test_browser_handoff_is_distinct_from_cancellation_or_network_failure(self):
        # User-requested browser handoff ("browser") and an unavailable private webview
        # ("unavailable") both fall back to the external browser stage; explicit user
        # cancellation, timeouts, load failures and a busy webview never spawn a browser.
        for action in ("browser", "cancelled", "timeout", "load-failed", "unavailable", "busy"):
            with self.subTest(action=action):
                reply, events = self.navigate(lambda *_: {"result": action})
                self.assertIn("error", reply)
                self.assertEqual("[vpn-rdp-entra] system-browser-required" in lines(events),
                                 action in ("browser", "unavailable"))
                self.assertEqual("[vpn-rdp-entra] webview-unavailable" in lines(events), action == "unavailable")
                if action in ("browser", "unavailable"):
                    self.assertEqual(reply["error"], {"code": 1, "message": "user_cancelled"})
                if action == "busy":
                    self.assertIn("[vpn-rdp-entra] private-unavailable", lines(events))

    def test_native_webview_request_none_falls_back_to_external_browser(self):
        # When webview_request() declines session reuse (e.g. missing login hint or reuse disabled),
        # native must not silently die with user_cancelled: service.rs restarts in SystemBrowser.
        for overrides in ({"VPN_RDP_ENTRA_LOGIN_HINT": ""}, {"VPN_RDP_ENTRA_REUSE_SESSION": "0"}):
            with self.subTest(overrides=overrides):
                def unexpected_webview(*_):
                    self.fail("run_webview should not run when webview_request() is None")
                reply, events = self.navigate(unexpected_webview, env_overrides=overrides)
                self.assertEqual(reply, {"jsonrpc": "2.0", "id": 1,
                                         "error": {"code": 1, "message": "user_cancelled"}})
                self.assertIn("[vpn-rdp-entra] webview-unavailable", lines(events))
                self.assertIn("[vpn-rdp-entra] system-browser-required", lines(events))

    def test_explicit_silent_request_never_hands_off_to_browser(self):
        def responder(request, *_):
            self.assertTrue(request["silentOnly"])
            self.assertEqual(parse_qs(urlsplit(request["silent"]["url"]).query)["prompt"], ["none"])
            return {"result": "browser"}
        reply, events = self.navigate(responder, prompt="none")
        self.assertIn("error", reply)
        self.assertNotIn("system-browser-required", events)

    def test_silent_only_never_hands_off_when_webview_is_unavailable(self):
        reply, events = self.navigate(lambda *_: {"result": "unavailable"}, prompt="none")
        self.assertEqual(reply["error"]["message"], "user_cancelled")
        self.assertNotIn("system-browser-required", events)
        self.assertIn("[vpn-rdp-entra] private-unavailable", lines(events))

        with patch.object(helper, "webview_request", return_value=None):
            reply, events = self.navigate(lambda *_: self.fail("unexpected webview"), prompt="none")
        self.assertEqual(reply["error"]["message"], "user_cancelled")
        self.assertIn("[vpn-rdp-entra] webview-unavailable", lines(events))
        self.assertNotIn("system-browser-required", events)

    def test_native_untrusted_url_is_not_opened_in_external_browser(self):
        # Only HTTPS Entra authorize URLs on known Entra hosts may be handed to a browser.
        url = "https://evil.example/oauth2/authorize?client_id=x&redirect_uri=" + native
        channel = Mock()
        with (patch.dict(os.environ, {"VPN_RDP_ENTRA_REUSE_SESSION": "1"}, clear=True),
              patch.object(helper, "webview_request", return_value=None),
              patch.object(helper, "is_entra_authorize_url", return_value=False),
              patch.object(helper, "ensure_handler_installed", side_effect=AssertionError("no external browser")),
              contextlib.redirect_stderr(io.StringIO()) as events):
            helper.Session(channel).navigate(2, {"url": url, "redirect_uri": native})
        self.assertEqual(channel.send.call_args.args[0]["error"]["message"], "user_cancelled")
        self.assertIn("[vpn-rdp-entra] webview-unavailable", lines(events.getvalue()))
        self.assertNotIn("system-browser-required", events.getvalue())

    def test_other_https_callbacks_are_rejected(self):
        reply, _ = self.navigate(lambda *_: self.fail("unexpected webview"), native + "/other")
        self.assertEqual(reply["error"]["message"], "unsupported_redirect_scheme")


class OAuthErrorReporting(unittest.TestCase):
    def finish(self, redirect_url):
        channel = Mock()
        with contextlib.redirect_stderr(io.StringIO()) as events:
            helper.Session(channel).finish_redirect(7, redirect_url, "a1b2c3d4e5f6", True)
        channel.send.assert_called_once()
        return channel.send.call_args.args[0], events.getvalue()

    def test_oauth_errors_report_safe_code_and_keep_user_cancelled_protocol_reply(self):
        for code in ("invalid_grant", "interaction_required", "consent_required",
                     "access_denied", "login_required"):
            with self.subTest(code=code):
                url = native + "?" + urlencode({
                    "error": code, "state": "a1b2c3d4e5f6.original",
                    "error_description": f"AADSTS50076: MFA required for {code}",
                })
                reply, events = self.finish(url)
                self.assertEqual(reply, {"jsonrpc": "2.0", "id": 7,
                                         "error": {"code": 1, "message": "user_cancelled"}})
                self.assertIn(f"[vpn-rdp-entra] oauth-error:{code}", lines(events))
                self.assertIn("[vpn-rdp-entra] browser-denied", lines(events))
                self.assertTrue(json.dumps(reply))

    def test_subcode_and_description_are_sanitized_and_single_line(self):
        url = native + "?" + urlencode({
            "error": "invalid_grant",
            "error_subcode": "50076",
            "state": "a1b2c3d4e5f6.original",
            "error_description": "MFA required\nFORGED-LINE?code=leak&token=abc#frag " + "x" * 300,
        })
        _, events = self.finish(url)
        self.assertIn("FORGED-LINE", events)  # folded into the detail line, never a new line
        for line in lines(events):
            self.assertTrue(line.startswith("[vpn-rdp-entra] "))
            if line.startswith("[vpn-rdp-entra] oauth-error-detail:"):
                self.assertNotIn("code=leak", line)
                self.assertNotIn("?", line)
                self.assertNotIn("=", line)
                self.assertLessEqual(len(line), len("[vpn-rdp-entra] oauth-error-detail:") + 200)
        self.assertIn("[vpn-rdp-entra] oauth-subcode:50076", lines(events))

    def test_malicious_error_values_cannot_inject_events_or_leak_tokens(self):
        for bad in ("invalid_grant\n[vpn-rdp-entra] browser-timeout",
                    "https://evil.example/callback?code=super-secret-token",
                    "a" * 500):
            with self.subTest(bad=bad):
                url = native + "?" + urlencode({"error": bad, "state": "a1b2c3d4e5f6.original"})
                reply, events = self.finish(url)
                self.assertEqual(reply["error"]["message"], "user_cancelled")
                self.assertIn("[vpn-rdp-entra] oauth-error:unknown", lines(events))
                self.assertNotIn("browser-timeout", events)
                self.assertNotIn("super-secret-token", events)

    def test_entra_authorize_url_allowlist(self):
        self.assertTrue(helper.is_entra_authorize_url(
            "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=x"))
        for bad in (
            "http://login.microsoftonline.com/common/oauth2/v2.0/authorize",
            "https://login.microsoftonline.com:8443/common/oauth2/v2.0/authorize",
            "https://user@login.microsoftonline.com/common/oauth2/v2.0/authorize",
            "https://login.microsoftonline.com.evil.example/common/oauth2/v2.0/authorize",
            "https://login.microsoftonline.com/common/other",
        ):
            with self.subTest(url=bad):
                self.assertFalse(helper.is_entra_authorize_url(bad))


class ExternalBrowserFlow(unittest.TestCase):
    def run_browser_flow(self, callback_params):
        # Exercise the real listener socket + finish_redirect path while mocking only the
        # browser launcher subprocess and desktop handler registration.
        with tempfile.TemporaryDirectory() as runtime:
            callback_address = {}

            def fake_run(argv, **kwargs):
                self.assertEqual(argv[:2], ["gjs", "-m"])
                effective = kwargs["input"]
                state = parse_qs(urlsplit(effective).query)["state"][0]
                identifier = state.split(".", 1)[0]
                callback = "ms-appx-web://Microsoft.AAD.BrokerPlugin/test-client?" + urlencode({
                    **callback_params, "state": state})
                callback_address["url"] = callback
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                    client.connect(os.path.join(runtime, f"freerdp_aad_{identifier}.sock"))
                    client.sendall((callback + "\n").encode())
                return subprocess.CompletedProcess(argv, 0)

            channel = Mock()
            env = {"XDG_RUNTIME_DIR": runtime, "VPN_RDP_ENTRA_REUSE_SESSION": "0"}
            with (patch.dict(os.environ, env, clear=True),
                  patch.object(helper, "ensure_handler_installed"),
                  patch.object(helper.subprocess, "run", side_effect=fake_run),
                  contextlib.redirect_stderr(io.StringIO()) as events):
                helper.Session(channel).navigate(
                    11, {"url": "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=x",
                         "redirect_uri": "ms-appx-web://Microsoft.AAD.BrokerPlugin/test-client",
                         "timeout_ms": 5000})
            channel.send.assert_called_once()
            return channel.send.call_args.args[0], events.getvalue()

    def test_external_browser_oauth_error_reports_reason_and_cancels_cleanly(self):
        reply, events = self.run_browser_flow({"error": "consent_required", "error_description": "Admin consent needed"})
        self.assertEqual(reply, {"jsonrpc": "2.0", "id": 11,
                                 "error": {"code": 1, "message": "user_cancelled"}})
        self.assertIn("[vpn-rdp-entra] oauth-error:consent_required", lines(events))
        self.assertIn("[vpn-rdp-entra] browser-denied", lines(events))

    def test_external_browser_success_restores_state(self):
        reply, events = self.run_browser_flow({"code": "external-code"})
        self.assertEqual(reply["result"]["status"], "ok")
        self.assertIn("code=external-code", reply["result"]["redirect_url"])
        self.assertIn("[vpn-rdp-entra] browser-returned", lines(events))


if __name__ == "__main__":
    unittest.main()
