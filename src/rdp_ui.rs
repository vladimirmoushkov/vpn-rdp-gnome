use anyhow::{Context, Result};
use serde_json::{Map, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::SocketAddr;
use std::os::unix::fs::{DirBuilderExt, symlink};
use std::path::PathBuf;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tempfile::TempDir;
use zeroize::Zeroizing;

const TRUST_QUESTION: &str = "Do you trust the above certificate? (Y/T/N) ";
pub const BROWSER_REDIRECT_PROMPT: &str = "Paste redirect URL here: ";

pub fn entra_socket() -> Option<PathBuf> {
    let runtime = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from)?;
    // Keep the WebKit process alive until GNOME signs out, even if the RDP service restarts.
    let started = run_entra_service("start");
    started.then(|| runtime.join("vpn-rdp-entra/sign-in.sock"))
}

pub fn run_entra_service(action: &str) -> bool {
    Command::new("systemctl")
        .args(["--user", "--no-block", action, "vpn-rdp-entra.service"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .status()
        .is_ok_and(|status| status.success())
}

fn desktop_config_dir() -> Result<PathBuf> {
    std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))
        .context("Could not find the desktop configuration directory")
}

pub fn sdl_config(command: &mut Command) -> Result<Option<TempDir>> {
    if !command.get_program().to_string_lossy().starts_with("sdl-") {
        return Ok(None);
    }
    let desktop = desktop_config_dir()?;
    let original = desktop.join("freerdp");
    let runtime = TempDir::new_in(crate::runtime_dir()?)?;
    let config = runtime.path().join("freerdp");
    std::fs::create_dir(&config)?;

    let mut preferences: Map<String, Value> = std::fs::read(original.join("sdl-freerdp.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    preferences.insert("UseLocalMouseScrollDirection".into(), true.into());
    // The GNOME controls cover these actions. Keep the default Right Shift shortcuts out of typing.
    let modifiers = preferences.entry("SDL_KeyModMask").or_insert(Value::Null);
    // An empty array would enable shortcuts with no modifier in FreeRDP.
    if modifiers.as_array().is_none_or(Vec::is_empty) {
        *modifiers = serde_json::json!(["KMOD_NONE"]);
    }
    std::fs::write(
        config.join("sdl-freerdp.json"),
        serde_json::to_vec(&preferences)?,
    )?;

    // Keep using FreeRDP's existing CA store and host-and-port trust decisions.
    for name in ["certs", "server"] {
        let store = original.join(name);
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&store)?;
        symlink(store, config.join(name))?;
    }
    command
        .env("XDG_CONFIG_HOME", runtime.path())
        .env("VPN_RDP_DESKTOP_CONFIG_HOME", desktop)
        // Wayland SDL surfaces arrive undecorated, which forced the extension
        // to float its own buttons over windowed sessions. XWayland gives the
        // window a standard Mutter title bar with the usual buttons instead.
        .env("SDL_VIDEODRIVER", "x11")
        .args(["-grab-mouse", "-grab-keyboard", "-sdl-connection-dialog"]);
    Ok(Some(runtime))
}

pub struct CertificateEndpoint {
    pub host: String,
    pub address: SocketAddr,
    pub tunnel: String,
}

impl CertificateEndpoint {
    fn refresh(&self, fingerprint: &str, stopped: &AtomicBool) -> bool {
        let Ok(config) = desktop_config_dir() else {
            return false;
        };
        let port = self.address.port().to_string();
        let saved = config
            .join("freerdp/server")
            .join(format!("{}_{port}.pem", self.host.to_ascii_lowercase()));
        if !saved.is_file() || stopped.load(Ordering::Relaxed) {
            return false;
        }
        // The helper caps its socket at 2s and each openssl call at 2s. Allow the
        // full worst case so a slow tunnel does not turn a valid renewal into a dialog.
        let deadline = Instant::now() + Duration::from_secs(10);
        let check = Command::new("/usr/lib/vpn-rdp-gnome/renew-certificate")
            .arg(saved)
            .args([
                &self.host,
                &self.address.ip().to_string(),
                &port,
                &self.tunnel,
                fingerprint,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .spawn();
        check.is_ok_and(|child| {
            crate::wait_for_sign_in(child, || {
                stopped.load(Ordering::Relaxed) || Instant::now() >= deadline
            })
            .is_ok_and(|status| status.success())
        })
    }
}

#[derive(Default)]
struct CertificateReview {
    matched: bool,
    changed: bool,
    fingerprint: Option<String>,
}

impl CertificateReview {
    fn line(&mut self, line: &str, target: &str) {
        if line.starts_with("Certificate details for ") || line.starts_with("!!!Certificate for ") {
            self.matched = line == format!("Certificate details for {target} (RDP-Server):")
                || line == format!("!!!Certificate for {target} (RDP-Server) has changed!!!");
            self.changed = line.starts_with("!!!");
            self.fingerprint = None;
        } else if line == "Old Certificate details:" && self.fingerprint.is_none() {
            self.matched = false;
        } else if self.matched && self.fingerprint.is_none() {
            self.fingerprint = line.strip_prefix("\tThumbprint:").and_then(|value| {
                let hex = value.trim().replace(':', "");
                (hex.len() == 64 && hex.bytes().all(|byte| byte.is_ascii_hexdigit()))
                    .then(|| hex.to_ascii_uppercase())
            });
        }
    }

    fn confirm(&mut self, target: &str, stopped: &AtomicBool) -> Option<bool> {
        let fingerprint = self.fingerprint.take().filter(|_| self.matched)?;
        self.matched = false;
        let result = Command::new("gjs")
            .args([
                "-m",
                "/usr/lib/vpn-rdp-gnome/certificate-review.js",
                target,
                &fingerprint,
            ])
            .arg(if self.changed { "changed" } else { "new" })
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .spawn()
            .ok()?;
        match crate::wait_for_sign_in(result, || stopped.load(Ordering::Relaxed))
            .ok()?
            .code()
        {
            Some(0) => Some(true),
            Some(3) => Some(false),
            _ => None,
        }
    }
}

pub fn review_certificate(
    output: impl Read,
    input: ChildStdin,
    endpoint: &CertificateEndpoint,
    stopped: &AtomicBool,
    mut on_answer: impl FnMut(Option<bool>),
) {
    let target = format!("{}:{}", endpoint.host, endpoint.address.port());
    let mut review = CertificateReview::default();
    let mut pipe = Some(input);
    monitor(output, |line| {
        if line == TRUST_QUESTION {
            if let Some(mut input) = pipe.take() {
                if review.changed
                    && review
                        .fingerprint
                        .as_ref()
                        .is_some_and(|fingerprint| endpoint.refresh(fingerprint, stopped))
                {
                    // Retry with strict verification against the updated store. The probe
                    // must not save a certificate on the strength of parsed console output.
                    drop(input);
                    on_answer(Some(true));
                    return;
                }
                let accepted = review.confirm(&target, stopped);
                let answer = if accepted == Some(true) {
                    b"y\n"
                } else {
                    b"n\n"
                };
                // Close stdin after answering. The probe must never complete Entra sign-in.
                on_answer(input.write_all(answer).ok().and(accepted));
            }
        } else if line == BROWSER_REDIRECT_PROMPT {
            // Trust can change between the original connection and the probe.
            drop(pipe.take());
        } else {
            review.line(line, &target);
        }
    });
}

pub fn monitor(output: impl Read, mut on_line: impl FnMut(&str)) {
    let mut reader = BufReader::new(output);
    let mut line = Zeroizing::new(Vec::new());
    let mut overlong = false;
    let mut emit = |bytes: &[u8]| {
        if let Ok(text) = std::str::from_utf8(bytes) {
            on_line(text.trim_end_matches('\r'));
        }
    };
    while let Ok(bytes) = reader.fill_buf() {
        if bytes.is_empty() {
            break;
        }
        let length = bytes.len();
        for &byte in bytes {
            if byte == b'\n' {
                if !overlong {
                    emit(&line);
                }
                zeroize::Zeroize::zeroize(&mut *line);
                overlong = false;
            } else if !overlong {
                if line.len() == 16_384 {
                    zeroize::Zeroize::zeroize(&mut *line);
                    overlong = true;
                } else {
                    line.push(byte);
                    if line.as_slice() == TRUST_QUESTION.as_bytes() {
                        emit(&line);
                        zeroize::Zeroize::zeroize(&mut *line);
                    }
                }
            }
        }
        reader.consume(length);
    }
    if !line.is_empty() && !overlong {
        emit(&line);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn monitor_reads_last_line_even_when_freerdp_exits_without_a_newline() {
        let output = format!("{}\n{}\nlast error", "x".repeat(16_385), TRUST_QUESTION);
        let mut lines = Vec::new();
        monitor(output.as_bytes(), |line| lines.push(line.to_owned()));
        assert_eq!(lines, [TRUST_QUESTION, "", "last error"]);
    }

    #[test]
    fn review_uses_new_fingerprint_only_for_the_configured_server() {
        let server = "desktop.invalid:3389";
        let mut review = CertificateReview::default();
        let new = ["1c", "77", "af", "80", "e8", "e7", "98", "8f"]
            .repeat(4)
            .join(":");
        let old = "B2:".repeat(32).trim_end_matches(':').to_owned();
        review.line(
            "!!!Certificate for another.invalid:3389 (RDP-Server) has changed!!!",
            server,
        );
        review.line(&format!("\tThumbprint:  {new}"), server);
        assert!(review.fingerprint.is_none());
        review.line(
            &format!("!!!Certificate for {server} (RDP-Server) has changed!!!"),
            server,
        );
        review.line("", server);
        review.line("New Certificate details:", server);
        review.line(
            "\tCommon Name: 58118064-c87e-475f-a07c-2202c06a2932",
            server,
        );
        review.line("\tSubject:     DC = example", server);
        review.line(
            "\tIssuer:      CN = MS-Organization-P2P-Access [2026]",
            server,
        );
        review.line("\tValid from:  Jan  1 16:39:03 2027 GMT", server);
        review.line("\tValid to:    Jan  2 16:44:03 2027 GMT", server);
        review.line(&format!("\tThumbprint:  {new}"), server);
        review.line("Old Certificate details:", server);
        review.line(&format!("\tThumbprint:  {old}"), server);
        assert_eq!(
            review.fingerprint.as_deref(),
            Some("1C77AF80E8E7988F".repeat(4).as_str())
        );
        assert!(review.changed);
    }

    #[test]
    fn review_accepts_a_new_console_certificate() {
        let server = "desktop.invalid:3389";
        let mut review = CertificateReview::default();
        let fingerprint = "A1".repeat(32);
        review.line(
            &format!("Certificate details for {server} (RDP-Server):"),
            server,
        );
        review.line(&format!("\tThumbprint:  {fingerprint}"), server);
        assert_eq!(review.fingerprint.as_deref(), Some(fingerprint.as_str()));
        assert!(!review.changed);
    }
}
