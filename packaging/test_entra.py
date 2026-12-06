import contextlib
import importlib.util
import io
import os
import sys
import unittest
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlencode, urlsplit


spec = importlib.util.spec_from_file_location("aad_helper", sys.argv.pop(1))
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)
native = "https://login.microsoftonline.com/common/oauth2/nativeclient"


class NativeSignIn(unittest.TestCase):
    def navigate(self, responder, redirect=native, **params):
        url = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?" + urlencode({
            "redirect_uri": redirect, "client_id": "test-client", "state": "original",
            "code_challenge": "test-challenge", "code_challenge_method": "S256",
            **params,
        })
        env = {"VPN_RDP_ENTRA_REUSE_SESSION": "1", "VPN_RDP_ENTRA_LOGIN_HINT": "user@example.invalid",
               "XDG_DATA_HOME": "/unused"}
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
        for action in ("browser", "cancelled", "timeout", "load-failed", "unavailable", "busy"):
            with self.subTest(action=action):
                reply, events = self.navigate(lambda *_: {"result": action})
                self.assertIn("error", reply)
                self.assertEqual("system-browser-required" in events, action == "browser")

    def test_explicit_silent_request_never_hands_off_to_browser(self):
        def responder(request, *_):
            self.assertTrue(request["silentOnly"])
            self.assertEqual(parse_qs(urlsplit(request["silent"]["url"]).query)["prompt"], ["none"])
            return {"result": "browser"}
        reply, events = self.navigate(responder, prompt="none")
        self.assertIn("error", reply)
        self.assertNotIn("system-browser-required", events)

    def test_other_https_callbacks_are_rejected(self):
        reply, _ = self.navigate(lambda *_: self.fail("unexpected webview"), native + "/other")
        self.assertEqual(reply["error"]["message"], "unsupported_redirect_scheme")


if __name__ == "__main__":
    unittest.main()
