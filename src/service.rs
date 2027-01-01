use crate::keyring;
use crate::network::{
    active_tunnel, interface_owns_default, nmcli, probe_destinations, read, verify_path,
};
use crate::profile::{Profile, parse_split_route};
use crate::vpn_sign_in;
use crate::{
    CertificateMode, RdpAuth, rdp_command, runtime_dir, stop, valid_host, wait_for_sign_in,
};
use anyhow::{Context, Result, bail, ensure};
use ipnet::IpNet;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::os::unix::process::ExitStatusExt;
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

pub const BUS_NAME: &str = "io.github.vladimirmoushkov.VpnRdpGnome";
pub const OBJECT_PATH: &str = "/io/github/vladimirmoushkov/VpnRdpGnome";
const MAX_DESKTOPS: usize = 4;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MachineTarget {
    #[serde(default)]
    name: String,
    #[serde(default)]
    host: String,
    #[serde(default)]
    desktop_ip: Option<IpAddr>,
    #[serde(default)]
    port: u16,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    profile: PathBuf,
    #[serde(default)]
    vpn_subnet: String,
    vpn_user: String,
    use_keyring: bool,
    #[serde(default)]
    totp_mode: TotpMode,
    #[serde(default)]
    recover_vpn: bool,
    #[serde(default = "enabled_by_default")]
    resume_vpn: bool,
    #[serde(default)]
    machines: Vec<MachineTarget>,
    #[serde(default)]
    desktops: Vec<DesktopSettings>,
    #[serde(flatten)]
    desktop: DesktopSettings,
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum TotpMode {
    #[default]
    Auto, // Older clients use a saved seed whenever one exists.
    Off,
    Required,
}

impl TotpMode {
    fn seed<T>(self, lookup: impl FnOnce() -> Result<Option<T>>) -> Result<Option<T>> {
        if self == Self::Off {
            return Ok(None);
        }
        let seed = lookup()?;
        ensure!(
            self != Self::Required || seed.is_some(),
            "Save an authenticator seed on the VPN tab or choose a different sign-in method."
        );
        Ok(seed)
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopSettings {
    #[serde(default)]
    connection_name: String,
    host: String,
    #[serde(default)]
    desktop_ip: Option<IpAddr>,
    port: u16,
    rdp_user: String,
    auth: RdpAuth,
    #[serde(default)]
    reuse_entra_session: bool,
    review_certificate: bool,
    #[serde(default = "enabled_by_default")]
    open_fullscreen: bool,
    multimon: bool,
    #[serde(flatten)]
    sharing: crate::sharing::Sharing,
    /// Monitor scale the session runs on; XWayland windows are sized in
    /// native pixels, so the windowed default scales with the desktop.
    #[serde(default)]
    window_scale: Option<f64>,
    /// Logical window dimensions measured at launch. Older clients only send scale.
    #[serde(default)]
    window_size: Option<[u32; 2]>,
}

fn enabled_by_default() -> bool {
    true
}

impl Settings {
    fn password_account(&self) -> (PathBuf, String) {
        (self.profile.clone(), self.vpn_user.trim().to_owned())
    }

    fn validate(&self) -> Result<Option<IpNet>> {
        ensure!(
            self.profile.is_absolute() && self.profile.is_file(),
            "Choose an OpenVPN profile in Preferences"
        );
        self.desktop.validate()?;
        let subnet = self.vpn_subnet.trim();
        if subnet.is_empty() {
            return Ok(None);
        }
        parse_split_route(subnet).map(Some)
    }

    fn machines(&self) -> BTreeMap<String, MachineTarget> {
        let mut machines: BTreeMap<String, MachineTarget> = self
            .machines
            .iter()
            .filter(|machine| !machine.host.is_empty() || machine.desktop_ip.is_some())
            .map(|machine| {
                let mut machine = machine.clone();
                if machine.name.trim().is_empty() {
                    machine.name = machine
                        .desktop_ip
                        .map(|ip| ip.to_string())
                        .unwrap_or_else(|| machine.host.clone());
                }
                (machine.name.clone(), machine)
            })
            .collect();
        let selected = MachineTarget {
            name: self.desktop.machine_id(),
            host: self.desktop.host.clone(),
            desktop_ip: self.desktop.desktop_ip,
            port: self.desktop.port,
        };
        machines.insert(selected.name.clone(), selected);
        machines
    }

    fn route_destinations(&self, selected: &DesktopTarget) -> Result<Vec<SocketAddr>> {
        let mut destinations = selected.destinations.clone();
        for machine in self.machines().values() {
            if machine.name == self.desktop.machine_id() {
                continue;
            }
            validate_target(&machine.host, machine.desktop_ip, machine.port).with_context(
                || format!("Invalid desktop settings for profile “{}”", machine.name),
            )?;
            let target = desktop_target(&machine.host, machine.desktop_ip, machine.port)
                .with_context(|| {
                    format!("Could not resolve desktop for profile “{}”", machine.name)
                })?;
            destinations.extend(target.destinations);
        }
        Ok(destinations)
    }
}

impl DesktopSettings {
    fn machine_id(&self) -> String {
        let name = self.connection_name.trim();
        if name.is_empty() {
            self.display_target()
        } else {
            name.to_owned()
        }
    }

    fn apply_display(&self, command: &mut Command) {
        command.arg("/dynamic-resolution");
        if self.open_fullscreen || self.multimon {
            command.arg("/f");
            return;
        }

        let [width, height] = self.window_size.unwrap_or([1280, 720]);
        let scale = self.window_scale.unwrap_or(1.0).clamp(1.0, 4.0);
        // Keep dimensions within the RDP display-control limits, also for
        // older clients and malformed hints received via the local bus.
        let pixels = |length| ((f64::from(length) * scale).round() as u32).clamp(200, 8192);
        command.arg(format!("/size:{}x{}", pixels(width), pixels(height)));
    }

    fn display_target(&self) -> String {
        let host = if self.host.is_empty() {
            self.desktop_ip.map(|ip| ip.to_string()).unwrap_or_default()
        } else {
            self.host.clone()
        };
        let host = if host.contains(':') {
            format!("[{host}]")
        } else {
            host
        };
        if self.port == 3389 {
            host
        } else {
            format!("{host}:{}", self.port)
        }
    }

    fn validate(&self) -> Result<()> {
        validate_target(&self.host, self.desktop_ip, self.port)
    }

    fn validate_sign_in(&self) -> Result<()> {
        ensure!(
            !self.rdp_user.trim().is_empty(),
            "Enter your Windows username or Entra email on the Remote Desktop tab."
        );
        if matches!(self.auth, RdpAuth::Entra) {
            ensure!(
                !self.host.is_empty() && self.host.parse::<IpAddr>().is_err(),
                "Microsoft Entra requires the registered desktop hostname on the Remote Desktop tab."
            );
        }
        Ok(())
    }

    fn resolve_target(&self) -> Result<DesktopTarget> {
        desktop_target(&self.host, self.desktop_ip, self.port)
    }

    fn resolve_on_login(&self, intent: &VpnIntent) -> Result<DesktopTarget> {
        if self.desktop_ip.is_some() {
            return self.resolve_target();
        }
        // The system resolver can block while DNS is coming up. Let Disconnect
        // end the session even when the lookup is still pending.
        let host = self.host.clone();
        let port = self.port;
        let (sender, receiver) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = sender.send(desktop_target(&host, None, port));
        });
        while !intent.cancelled() {
            match receiver.recv_timeout(Duration::from_millis(200)) {
                Ok(result) => return result,
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => bail!("Desktop name lookup failed."),
            }
        }
        bail!("VPN sign-in cancelled")
    }

    fn target_on_tunnel(
        &self,
        vpn_settings: &Self,
        vpn_target: &DesktopTarget,
        routes: &[IpNet],
    ) -> Result<DesktopTarget> {
        // The service checks that the requested profile belongs to the active
        // VPN session before calling this method.
        // Keep the addresses resolved before VPN sign-in when only the port or
        // other desktop options changed.
        let mut target =
            if self.host == vpn_settings.host && self.desktop_ip == vpn_settings.desktop_ip {
                let mut target = vpn_target.clone();
                for destination in &mut target.destinations {
                    destination.set_port(self.port);
                }
                target
            } else {
                self.resolve_target()?
            };
        target
            .destinations
            .retain(|destination| routes.iter().any(|route| route.contains(&destination.ip())));
        ensure!(
            !target.destinations.is_empty(),
            "The desktop address is outside the active VPN routes. Reconnect the VPN to use it."
        );
        Ok(target)
    }
}

#[derive(Clone)]
struct DesktopTarget {
    identity: String,
    destinations: Vec<SocketAddr>,
}

fn validate_target(host: &str, ip: Option<IpAddr>, port: u16) -> Result<()> {
    ensure!(
        port != 0 && (host.is_empty() || valid_host(host)) && (!host.is_empty() || ip.is_some()),
        "Enter a valid desktop hostname or IP address on the Remote Desktop tab"
    );
    Ok(())
}

fn desktop_target(host: &str, ip: Option<IpAddr>, port: u16) -> Result<DesktopTarget> {
    let addresses = match ip {
        Some(ip) => vec![SocketAddr::new(ip, port)],
        None => (host, port).to_socket_addrs().with_context(||
            "The desktop hostname could not be resolved before connecting. Enter its VPN IP on the Remote Desktop tab.")?
            .collect::<Vec<_>>(),
    };
    let addresses = addresses
        .into_iter()
        .filter(|address| {
            let ip = address.ip();
            !ip.is_unspecified()
                && !ip.is_loopback()
                && !ip.is_multicast()
                && !matches!(ip, IpAddr::V4(address) if address.is_broadcast())
        })
        .collect::<Vec<_>>();
    let identity = if host.is_empty() {
        addresses
            .first()
            .context("Enter a unicast desktop IP address on the Remote Desktop tab")?
            .ip()
            .to_string()
    } else {
        ensure!(
            !addresses.is_empty(),
            "Enter a unicast desktop IP address on the Remote Desktop tab"
        );
        host.to_owned()
    };
    Ok(DesktopTarget {
        identity,
        destinations: addresses,
    })
}

fn vpn_routes(destinations: &[SocketAddr], subnet: Option<IpNet>) -> Vec<IpNet> {
    let mut routes: BTreeSet<_> = subnet.into_iter().collect();
    for address in destinations {
        let ip = address.ip();
        if subnet.is_none_or(|net| !net.contains(&ip)) {
            routes.insert(IpNet::from(ip));
        }
    }
    routes.into_iter().collect()
}

#[cfg(test)]
mod target_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn explicit_ip_supplies_the_route_without_resolving_the_rdp_identity() {
        let ip = "10.20.30.40".parse().unwrap();
        let target = desktop_target("unresolved.invalid", Some(ip), 3389).unwrap();
        assert_eq!(target.identity, "unresolved.invalid");
        assert_eq!(target.destinations, ["10.20.30.40:3389".parse().unwrap()]);
        assert_eq!(
            vpn_routes(&target.destinations, None),
            ["10.20.30.40/32".parse().unwrap()]
        );
    }

    #[test]
    fn vpn_can_route_to_an_ip_without_an_rdp_hostname() {
        let ip = "fd00::123".parse().unwrap();
        assert!(validate_target("", Some(ip), 3389).is_ok());
        let target = desktop_target("", Some(ip), 3389).unwrap();
        assert_eq!(target.identity, "fd00::123");
        assert_eq!(
            vpn_routes(&target.destinations, None),
            ["fd00::123/128".parse().unwrap()]
        );
        assert!(desktop_target("", Some("127.0.0.1".parse().unwrap()), 3389).is_err());
    }

    #[test]
    fn custom_subnet_replaces_only_the_desktop_routes_it_covers() {
        let endpoints = ["10.20.30.40:3389", "10.30.40.50:3389", "[fd00::123]:3389"]
            .map(|address| address.parse().unwrap());
        let subnet = parse_split_route("10.20.0.0/255.255.0.0").unwrap();
        assert_eq!(
            vpn_routes(&endpoints, Some(subnet)),
            [
                subnet,
                "10.30.40.50/32".parse().unwrap(),
                "fd00::123/128".parse().unwrap()
            ]
        );
    }

    #[test]
    fn sign_in_failure_takes_precedence_over_freerdp_fallback() {
        let token =
            "[freerdp:client_common_get_access_token] Server unwilling to provide access token";
        let denied = "[freerdp:freerdp_common_context] ERRCONNECT_ACCESS_DENIED [0x00020016]";
        for lines in [
            [token, denied, crate::rdp_ui::BROWSER_REDIRECT_PROMPT],
            [denied, crate::rdp_ui::BROWSER_REDIRECT_PROMPT, token],
        ] {
            let failure = lines
                .into_iter()
                .filter_map(|line| match desktop_event(line) {
                    Some(DesktopEvent::StartupFailed(failure)) => Some(failure),
                    _ => None,
                })
                .max_by_key(|failure| failure.priority())
                .unwrap();
            assert_eq!(
                failure.message(),
                "Microsoft declined the Remote Desktop sign-in token request."
            );
        }
        assert!(
            desktop_event(
                "[freerdp:client_common_get_access_token] [status message] private response"
            )
            .is_none()
        );
    }

    #[test]
    fn normal_notifications_clear_the_error_flag() {
        let status = Mutex::new(State::default());
        notify_error(&status, "VPN sign-in failed");
        {
            let state = status.lock().unwrap();
            assert_eq!(state.message, "VPN sign-in failed");
            assert!(state.error);
        }
        notify(&status, "Signing in again…");
        assert!(!status.lock().unwrap().error);
    }

    #[test]
    fn rejected_saved_password_only_prompts_for_interactive_connect() {
        assert!(State::default().rejected_accounts.is_empty());
        assert!(ensure_password_prompt_allowed(false, false).is_ok());
        assert!(ensure_password_prompt_allowed(false, true).is_ok());
        assert!(ensure_password_prompt_allowed(true, true).is_ok());
        let error = ensure_password_prompt_allowed(true, false).unwrap_err();
        assert!(error.to_string().contains("Choose Connect VPN"));
    }

    fn connected_manager() -> (Manager, mpsc::Receiver<DesktopRequest>, Arc<VpnIntent>) {
        let manager = Manager::default();
        let (commands, receiver) = mpsc::channel();
        let intent = Arc::new(VpnIntent::default());
        {
            let mut state = manager.status.lock().unwrap();
            state.vpn = "connected";
            let defaults = vpn_settings().desktop;
            state.session = Some(Session {
                desktop_requests: commands,
                intent: intent.clone(),
                default_machine: defaults.machine_id(),
                default_target: defaults.display_target(),
                default_multimon: defaults.multimon,
            });
        }
        (manager, receiver, intent)
    }

    fn vpn_settings() -> Settings {
        serde_json::from_value(vpn_config()).unwrap()
    }

    #[test]
    fn session_info_tracks_the_requested_target_and_clears_it_on_close() {
        let (manager, _requests, _) = connected_manager();
        manager.status.lock().unwrap().connected_at =
            Some(Instant::now() - Duration::from_secs(90));
        let mut config = vpn_config();
        config["host"] = json!("");
        config["desktopIp"] = json!("fd00::42");
        config["port"] = json!(3399);
        manager
            .open_desktop_with_settings(&config.to_string())
            .unwrap();
        let (vpn, rdp, _, error, pid, seconds, target) = manager.get_session_info();
        assert_eq!(vpn, "connected");
        assert_eq!(rdp, "opening");
        assert!(!error && pid == 0 && seconds >= 90);
        assert_eq!(target, "[fd00::42]:3399");
        desktop_closed(&manager.status);
        assert!(manager.get_session_info().6.is_empty());
        assert_eq!(manager.get_status().1, "closed");
    }

    #[test]
    fn saved_sign_in_modes_respect_existing_seeds() {
        let legacy = vpn_settings().totp_mode;
        assert_eq!(legacy.seed(|| Ok(Some(1))).unwrap(), Some(1));
        assert_eq!(legacy.seed(|| Ok(None::<u8>)).unwrap(), None);
        assert_eq!(
            TotpMode::Off
                .seed::<u8>(|| panic!("unexpected lookup"))
                .unwrap(),
            None
        );
        assert!(TotpMode::Required.seed(|| Ok(None::<u8>)).is_err());
        assert_eq!(TotpMode::Required.seed(|| Ok(Some(1))).unwrap(), Some(1));
    }

    fn vpn_config() -> serde_json::Value {
        json!({
            "profile": "/tmp/work.ovpn",
            "host": "desktop.example.invalid",
            "desktopIp": "10.20.30.40",
            "port": 3389,
            "vpnUser": "vpn-user",
            "rdpUser": "original-user",
            "auth": "classic",
            "useKeyring": false,
            "reviewCertificate": false,
            "multimon": false,
            "clipboard": false,
            "securityKeys": false,
            "windowScale": 1.5,
        })
    }

    #[test]
    fn display_arguments_follow_the_current_monitor_and_mode() {
        let mut settings = vpn_settings().desktop;
        let display = |settings: &DesktopSettings| {
            let mut command = Command::new("freerdp");
            settings.apply_display(&mut command);
            command
                .get_args()
                .map(|arg| arg.to_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        };
        assert_eq!(display(&settings), ["/dynamic-resolution", "/f"]);
        settings.open_fullscreen = false;
        assert_eq!(
            display(&settings),
            ["/dynamic-resolution", "/size:1920x1080"]
        );
        settings.window_size = Some([1632, 918]);
        assert_eq!(
            display(&settings),
            ["/dynamic-resolution", "/size:2448x1377"]
        );
        settings.window_scale = None;
        assert_eq!(
            display(&settings),
            ["/dynamic-resolution", "/size:1632x918"]
        );
        settings.window_size = Some([u32::MAX, 0]);
        assert_eq!(
            display(&settings),
            ["/dynamic-resolution", "/size:8192x200"]
        );
        settings.open_fullscreen = true;
        assert_eq!(display(&settings), ["/dynamic-resolution", "/f"]);
        settings.open_fullscreen = false;
        settings.multimon = true;
        assert_eq!(display(&settings), ["/dynamic-resolution", "/f"]);
    }

    #[test]
    fn rejected_password_is_scoped_to_the_openvpn_file_and_user() {
        let mut state = State::default();
        let mut settings = vpn_settings();
        state.rejected_accounts.insert(settings.password_account());
        settings.desktop.connection_name = "Renamed".into();
        assert!(
            state
                .rejected_accounts
                .contains(&settings.password_account())
        );
        settings.vpn_user = "another-user".into();
        assert!(
            !state
                .rejected_accounts
                .contains(&settings.password_account())
        );
        settings.vpn_user = "vpn-user".into();
        settings.profile = "/tmp/other.ovpn".into();
        assert!(
            !state
                .rejected_accounts
                .contains(&settings.password_account())
        );
    }

    #[test]
    fn machine_profiles_share_the_tunnel_and_routes() {
        let mut settings = vpn_settings();
        settings.desktop.connection_name = "Office".into();
        settings.machines = vec![MachineTarget {
            name: "Lab".into(),
            host: "lab.example.invalid".into(),
            desktop_ip: Some("10.20.30.41".parse().unwrap()),
            port: 3390,
        }];
        let machines = settings.machines();
        assert!(machines.contains_key("Office") && machines.contains_key("Lab"));
        let target = settings.desktop.resolve_target().unwrap();
        let destinations = settings.route_destinations(&target).unwrap();
        assert!(
            destinations.contains(&"10.20.30.40:3389".parse().unwrap())
                && destinations.contains(&"10.20.30.41:3390".parse().unwrap())
        );
        let routes = vpn_routes(&destinations, None);
        let mut second = settings.desktop.clone();
        second.connection_name = "Lab".into();
        second.host = "lab.example.invalid".into();
        second.desktop_ip = Some("10.20.30.41".parse().unwrap());
        second.port = 3390;
        let target = second
            .target_on_tunnel(&settings.desktop, &target, &routes)
            .unwrap();
        assert_eq!(target.identity, "lab.example.invalid");
    }

    #[test]
    fn multiple_desktop_requests_are_keyed_and_limited_to_four() {
        let (manager, receiver, intent) = connected_manager();
        for (index, name) in ["A", "B", "C", "D"].into_iter().enumerate() {
            let mut config = vpn_config();
            config["connectionName"] = json!(name);
            config["desktopIp"] = json!(format!("10.20.30.{}", 40 + index));
            manager
                .open_desktop_with_settings(&config.to_string())
                .unwrap();
            let request = receiver.try_recv().unwrap();
            assert_eq!(
                request
                    .config
                    .settings(&vpn_settings().desktop, &intent)
                    .machine_id(),
                name
            );
        }
        let desktops: serde_json::Value = serde_json::from_str(&manager.get_desktops()).unwrap();
        assert_eq!(desktops.as_object().unwrap().len(), 4);
        assert!(desktops["A"]["state"] == "opening");
        let mut duplicate = vpn_config();
        duplicate["connectionName"] = json!("A");
        let error = manager
            .open_desktop_with_settings(&duplicate.to_string())
            .unwrap_err();
        assert!(error.to_string().contains("already opening or open"));
        let mut fifth = vpn_config();
        fifth["connectionName"] = json!("E");
        let error = manager
            .open_desktop_with_settings(&fifth.to_string())
            .unwrap_err();
        assert!(error.to_string().contains("limit 4"));
        manager.close_desktop_by_id("B").unwrap();
        assert!(intent.desktop_cancelled_id("B"));
        assert!(!intent.desktop_cancelled_id("A"));
        manager.close_desktop().unwrap();
        assert!(intent.desktop_cancelled_id("A") && intent.desktop_cancelled_id("D"));
        desktop_closed(&manager.status);
        assert!(manager.get_desktops() == "{}");
    }

    #[test]
    fn incomplete_desktop_sign_in_is_rejected_before_connection_work() {
        let profile = tempfile::NamedTempFile::new().unwrap();
        let mut config = vpn_config();
        config["profile"] = json!(profile.path());
        let manager = Manager::default();
        let (connected, receiver, _) = connected_manager();
        for (user, auth, host, expected) in [
            ("  ", "classic", "", "username"),
            ("user", "entra", "", "hostname"),
            ("user", "entra", "10.20.30.40", "hostname"),
        ] {
            config["rdpUser"] = json!(user);
            config["auth"] = json!(auth);
            config["host"] = json!(host);
            let settings: Settings = serde_json::from_value(config.clone()).unwrap();
            assert!(settings.validate().is_ok(), "VPN-only setup is valid");
            let payload = config.to_string();
            let error = manager.connect_and_open_desktop(&payload).unwrap_err();
            assert!(error.to_string().contains(expected));
            let error = connected.open_desktop_with_settings(&payload).unwrap_err();
            assert!(error.to_string().contains(expected));
            assert_eq!(manager.get_status().0, "off");
            assert_eq!(connected.get_status().1, "closed");
            assert!(receiver.try_recv().is_err());
        }
    }

    #[test]
    fn login_waits_for_network_before_each_dns_attempt_and_honors_cancel() {
        let status = Mutex::new(State::default());
        let waits = std::cell::Cell::new(0);
        let mut attempts = 0;
        let target = resolve_login_target(
            &status,
            |_| {
                waits.set(waits.get() + 1);
                true
            },
            || {
                attempts += 1;
                assert_eq!(waits.get(), attempts);
                if attempts == 1 {
                    return Err(std::io::Error::other("DNS unavailable").into());
                }
                vpn_settings().desktop.resolve_target()
            },
        )
        .unwrap();
        assert_eq!(target.identity, "desktop.example.invalid");
        assert_eq!(attempts, 2);

        assert!(
            resolve_login_target(&status, |_| false, || panic!("cancelled before DNS")).is_err()
        );
    }

    #[test]
    fn a_saved_password_works_without_an_authenticator_seed() {
        let status = Mutex::new(State::default());
        let sign_in = SavedSignIn {
            password: Zeroizing::new("test-only-password".into()),
            seed: None,
        };
        let credential = sign_in.credential(&status, || false).unwrap();
        assert_eq!(credential.as_str(), "test-only-password");
        assert!(!status.lock().unwrap().message.contains("code"));
    }

    #[test]
    fn connected_desktop_request_uses_current_settings() {
        let (manager, receiver, intent) = connected_manager();
        let vpn_settings = vpn_settings();
        let vpn_target = vpn_settings.desktop.resolve_target().unwrap();
        let routes = vpn_routes(&vpn_target.destinations, None);

        manager
            .open_desktop_with_settings(
                &json!({
                    "host": "desktop.example.invalid",
                    "desktopIp": "10.20.30.40",
                    "port": 3390,
                    "rdpUser": "new-user@example.invalid",
                    "auth": "entra",
                    "reuseEntraSession": true,
                    "reviewCertificate": true,
                    "openFullscreen": false,
                    "windowSize": [1440, 810],
                    "multimon": true,
                    "clipboard": true,
                    "securityKeys": true,
                    "smartCards": false,
                    "audioMode": "redirect",
                    "microphone": true,
                })
                .to_string(),
            )
            .unwrap();

        assert_eq!(manager.get_status().0, "connected");
        let request = receiver.try_recv().unwrap();
        let settings = request.config.settings(&vpn_settings.desktop, &intent);
        assert_eq!(settings.rdp_user, "new-user@example.invalid");
        assert!(matches!(settings.auth, RdpAuth::Entra));
        assert!(settings.reuse_entra_session && settings.review_certificate);
        assert!(settings.multimon);
        let mut command = Command::new("freerdp");
        settings.sharing.apply(&mut command).unwrap();
        assert!(command.get_args().eq([
            "/clipboard:direction-to:all,files-to:all",
            "/tune:FreeRDP_RedirectWebAuthN:TRUE",
            "/audio-mode:redirect",
            "/microphone"
        ]));
        assert!(!settings.open_fullscreen);
        assert_eq!(settings.window_scale, Some(1.5));
        assert_eq!(settings.window_size, Some([1440, 810]));
        let target = settings
            .target_on_tunnel(&vpn_settings.desktop, &vpn_target, &routes)
            .unwrap();
        assert_eq!(target.identity, "desktop.example.invalid");
        assert_eq!(target.destinations, ["10.20.30.40:3390".parse().unwrap()]);
    }

    #[test]
    fn changing_desktop_addresses_respects_the_active_vpn_routes() {
        let settings = vpn_settings().desktop;
        let vpn_target = settings.resolve_target().unwrap();
        let next = DesktopSettings {
            host: "other.example.invalid".into(),
            desktop_ip: Some("10.20.30.41".parse().unwrap()),
            ..settings.clone()
        };
        let desktop_only_routes = vpn_routes(&vpn_target.destinations, None);
        let error = next
            .target_on_tunnel(&settings, &vpn_target, &desktop_only_routes)
            .err()
            .unwrap();
        assert!(error.to_string().contains("outside the active VPN routes"));

        let subnet_routes = vpn_routes(
            &vpn_target.destinations,
            Some("10.20.30.0/24".parse().unwrap()),
        );
        let target = next
            .target_on_tunnel(&settings, &vpn_target, &subnet_routes)
            .unwrap();
        assert_eq!(target.identity, "other.example.invalid");
        assert_eq!(target.destinations, ["10.20.30.41:3389".parse().unwrap()]);
    }

    #[test]
    fn closing_a_queued_desktop_request_cancels_the_launch() {
        let (manager, receiver, intent) = connected_manager();

        manager.open_desktop_in_mode(true).unwrap();
        let request = receiver.try_recv().unwrap();
        assert!(matches!(request.config, DesktopConfig::Session(Some(true))));
        assert!(!intent.desktop_cancelled());

        manager.close_desktop().unwrap();
        assert!(intent.desktop_cancelled());
        assert_eq!(manager.get_status().0, "connected");
        assert!(manager.open_desktop().is_err());

        desktop_closed(&manager.status);
        manager.open_desktop().unwrap();
        assert!(!intent.desktop_cancelled());

        manager.disconnect();
        assert!(intent.desktop_cancelled());
        assert_eq!(manager.get_status().0, "disconnecting");
    }

    #[test]
    fn windows_password_identity_follows_the_hostname_and_falls_back_to_the_ip() {
        let mut settings = vpn_settings().desktop;
        assert_eq!(desktop_identity(&settings), "desktop.example.invalid");
        settings.host = " AW-36152.Example.Invalid ".into();
        assert_eq!(desktop_identity(&settings), "aw-36152.example.invalid");
        settings.host.clear();
        settings.desktop_ip = Some("fd00::42".parse().unwrap());
        assert_eq!(desktop_identity(&settings), "fd00::42");
    }

    #[test]
    fn all_configured_desktops_can_be_requested_over_one_vpn() {
        let (manager, receiver, _) = connected_manager();
        let mut first = vpn_config();
        first["connectionName"] = json!("Default · aw-36152");
        first["host"] = json!("aw-36152.example.invalid");
        first["desktopIp"] = json!("10.20.30.40");
        let mut second = vpn_config();
        second["connectionName"] = json!("Default · aw-62639");
        second["host"] = json!("aw-62639.example.invalid");
        second["desktopIp"] = json!("10.20.30.41");
        let mut config = vpn_config();
        config["connectionName"] = json!("Default · aw-36152");
        config["desktops"] = json!([first, second]);
        manager.open_all_desktops(&config.to_string()).unwrap();
        let names: Vec<String> = receiver
            .try_iter()
            .map(|request| match request.config {
                DesktopConfig::Current(settings) => settings.machine_id(),
                DesktopConfig::Session(_) => "session".into(),
            })
            .collect();
        assert_eq!(names, ["Default · aw-36152", "Default · aw-62639"]);
        let desktops: serde_json::Value = serde_json::from_str(&manager.get_desktops()).unwrap();
        assert_eq!(desktops.as_object().unwrap().len(), 2);
        assert!(desktops["Default · aw-36152"]["state"] == "opening");
        assert!(desktops["Default · aw-62639"]["state"] == "opening");
    }
}

#[derive(Default)]
struct Manager {
    status: Arc<Mutex<State>>,
}

#[derive(Clone, Serialize)]
struct DesktopStatus {
    state: &'static str,
    name: String,
    target: String,
    message: String,
    error: bool,
    pid: u32,
    multimon: bool,
}

struct State {
    session: Option<Session>,
    vpn: &'static str,
    rdp: &'static str,
    message: String,
    error: bool,
    rejected_accounts: BTreeSet<(PathBuf, String)>,
    window_pid: u32,
    connected_at: Option<Instant>,
    desktop_target: String,
    desktops: BTreeMap<String, DesktopStatus>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            session: None,
            vpn: "off",
            rdp: "closed",
            message: String::new(),
            error: false,
            rejected_accounts: BTreeSet::new(),
            window_pid: 0,
            connected_at: None,
            desktop_target: String::new(),
            desktops: BTreeMap::new(),
        }
    }
}

struct Session {
    desktop_requests: mpsc::Sender<DesktopRequest>,
    intent: Arc<VpnIntent>,
    default_machine: String,
    default_target: String,
    default_multimon: bool,
}

impl Session {
    fn request_desktop(&self, config: DesktopConfig) -> zbus::fdo::Result<()> {
        self.desktop_requests
            .send(DesktopRequest {
                requested: Instant::now(),
                config,
            })
            .map_err(|_| zbus::fdo::Error::Failed("VPN is closing".into()))
    }
}

fn sync_legacy(state: &mut State) {
    let primary = state
        .desktops
        .values()
        .find(|desktop| matches!(desktop.state, "signed-in" | "open"))
        .or_else(|| {
            state
                .desktops
                .values()
                .find(|desktop| desktop.state == "opening")
        })
        .or_else(|| state.desktops.values().find(|desktop| desktop.error))
        .or_else(|| state.desktops.values().next());
    if let Some(primary) = primary {
        state.rdp = primary.state;
        state.window_pid = primary.pid;
        state.desktop_target = primary.target.clone();
        state.message = primary.message.clone();
        state.error = primary.error;
    }
}

#[allow(clippy::too_many_arguments)]
fn set_desktop_state(
    state: &mut State,
    id: &str,
    desktop: &'static str,
    message: impl Into<String>,
    error: bool,
    pid: Option<u32>,
    target: Option<String>,
    multimon: Option<bool>,
) {
    let entry = state
        .desktops
        .entry(id.to_owned())
        .or_insert_with(|| DesktopStatus {
            state: "closed",
            name: id.to_owned(),
            target: String::new(),
            message: String::new(),
            error: false,
            pid: 0,
            multimon: false,
        });
    entry.state = desktop;
    entry.message = message.into();
    entry.error = error;
    if let Some(pid) = pid {
        entry.pid = pid;
    }
    if let Some(target) = target {
        entry.target = target;
    }
    if let Some(multimon) = multimon {
        entry.multimon = multimon;
    }
    sync_legacy(state);
}

struct DesktopRequest {
    requested: Instant,
    config: DesktopConfig,
}

enum DesktopConfig {
    Session(Option<bool>),
    Current(DesktopSettings),
}

impl DesktopConfig {
    fn settings(self, session: &DesktopSettings, intent: &VpnIntent) -> DesktopSettings {
        match self {
            Self::Session(fullscreen) => DesktopSettings {
                open_fullscreen: fullscreen.unwrap_or(session.open_fullscreen),
                reuse_entra_session: intent.reuse_entra_session(),
                ..session.clone()
            },
            Self::Current(settings) => DesktopSettings {
                window_scale: settings.window_scale.or(session.window_scale),
                ..settings
            },
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum StartMode {
    Vpn,
    Desktop,
    AllDesktops,
    Login,
}

#[derive(Default)]
struct VpnIntent {
    cancelled: AtomicBool,
    recover: AtomicBool,
    resume: AtomicBool,
    reuse_entra_session: AtomicBool,
    sleeping: AtomicBool,
    woke: AtomicBool,
    cancel_desktop: Arc<Mutex<bool>>,
    cancelled_desktops: Arc<Mutex<BTreeSet<String>>>,
}

impl VpnIntent {
    fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed)
    }

    fn recover(&self) -> bool {
        self.recover.load(Ordering::Relaxed)
    }

    fn reuse_entra_session(&self) -> bool {
        self.reuse_entra_session.load(Ordering::Relaxed)
    }

    #[cfg(test)]
    fn desktop_cancelled(&self) -> bool {
        *self.cancel_desktop.lock().unwrap()
    }

    fn desktop_cancelled_id(&self, id: &str) -> bool {
        *self.cancel_desktop.lock().unwrap() || self.cancelled_desktops.lock().unwrap().contains(id)
    }

    fn allow_desktop(&self, id: &str) {
        *self.cancel_desktop.lock().unwrap() = false;
        self.cancelled_desktops.lock().unwrap().remove(id);
    }

    fn cancel_desktop_id(&self, id: &str) {
        self.cancelled_desktops
            .lock()
            .unwrap()
            .insert(id.to_owned());
    }
}

#[zbus::interface(name = "io.github.vladimirmoushkov.VpnRdpGnome")]
impl Manager {
    fn get_status(&self) -> (String, String, String) {
        let status = self.status.lock().unwrap();
        (
            status.vpn.to_owned(),
            status.rdp.to_owned(),
            status.message.clone(),
        )
    }

    // A single snapshot keeps window actions and labels in sync. Keep the two
    // older accessors available while an extension upgrade is pending.
    fn get_session_info(&self) -> (String, String, String, bool, u32, u64, String) {
        let state = self.status.lock().unwrap();
        (
            state.vpn.to_owned(),
            state.rdp.to_owned(),
            state.message.clone(),
            state.error,
            state.window_pid,
            state.connected_at.map_or(0, |at| at.elapsed().as_secs()),
            state.desktop_target.clone(),
        )
    }

    #[zbus(signal)]
    async fn status_changed(emitter: &zbus::object_server::SignalEmitter<'_>) -> zbus::Result<()>;

    fn get_window_pid(&self) -> u32 {
        self.status.lock().unwrap().window_pid
    }

    fn get_desktops(&self) -> String {
        let state = self.status.lock().unwrap();
        serde_json::to_string(&state.desktops).unwrap_or_else(|_| "{}".into())
    }

    fn connect(&self, config: &str) -> zbus::fdo::Result<()> {
        self.start(config, StartMode::Vpn)
    }

    fn connect_and_open_desktop(&self, config: &str) -> zbus::fdo::Result<()> {
        self.start(config, StartMode::Desktop)
    }

    fn connect_and_open_all_desktops(&self, config: &str) -> zbus::fdo::Result<()> {
        self.start(config, StartMode::AllDesktops)
    }

    fn open_all_desktops(&self, config: &str) -> zbus::fdo::Result<()> {
        let settings: Settings = serde_json::from_str(config)
            .map_err(|_| zbus::fdo::Error::InvalidArgs("Invalid Remote Desktop settings".into()))?;
        let desktops = if settings.desktops.is_empty() {
            vec![settings.desktop]
        } else {
            settings.desktops
        };
        let mut valid = Vec::new();
        for desktop in desktops {
            if desktop.host.trim().is_empty() && desktop.desktop_ip.is_none() {
                continue;
            }
            desktop.validate().map_err(dbus_error)?;
            desktop.validate_sign_in().map_err(dbus_error)?;
            valid.push(desktop);
        }
        let mut queued = 0;
        for desktop in valid {
            match self.request_desktop(DesktopConfig::Current(desktop)) {
                Ok(()) => queued += 1,
                Err(error) if error.to_string().contains("already opening or open") => {}
                Err(error) => {
                    if queued == 0 {
                        return Err(error);
                    }
                }
            }
        }
        Ok(())
    }

    fn connect_on_login(&self, config: &str) -> zbus::fdo::Result<()> {
        self.start(config, StartMode::Login)
    }

    fn set_recovery(&self, enabled: bool) {
        let state = self.status.lock().unwrap();
        if let Some(session) = &state.session {
            session.intent.recover.store(enabled, Ordering::Relaxed);
        }
    }

    fn set_resume(&self, enabled: bool) {
        if let Some(session) = &self.status.lock().unwrap().session {
            session.intent.resume.store(enabled, Ordering::Relaxed);
        }
    }

    fn set_entra_session_reuse(&self, enabled: bool) {
        let state = self.status.lock().unwrap();
        if let Some(session) = &state.session {
            session
                .intent
                .reuse_entra_session
                .store(enabled, Ordering::Relaxed);
        }
        if !enabled
            && !state
                .desktops
                .values()
                .any(|desktop| desktop.state == "opening")
        {
            drop(state);
            crate::rdp_ui::run_entra_service("stop");
        }
    }

    fn disconnect(&self) {
        let mut state = self.status.lock().unwrap();
        if let Some(session) = &state.session {
            session.intent.cancelled.store(true, Ordering::Relaxed);
            *session.intent.cancel_desktop.lock().unwrap() = true;
            for id in state.desktops.keys() {
                session.intent.cancel_desktop_id(id);
            }
            state.vpn = "disconnecting";
            state.message = "Closing the VPN…".into();
            state.error = false;
        }
    }

    fn open_desktop(&self) -> zbus::fdo::Result<()> {
        self.request_desktop(DesktopConfig::Session(None))
    }

    fn open_desktop_in_mode(&self, fullscreen: bool) -> zbus::fdo::Result<()> {
        self.request_desktop(DesktopConfig::Session(Some(fullscreen)))
    }

    fn open_desktop_with_settings(&self, config: &str) -> zbus::fdo::Result<()> {
        let settings: DesktopSettings = serde_json::from_str(config)
            .map_err(|_| zbus::fdo::Error::InvalidArgs("Invalid Remote Desktop settings".into()))?;
        settings.validate().map_err(dbus_error)?;
        settings.validate_sign_in().map_err(dbus_error)?;
        self.request_desktop(DesktopConfig::Current(settings))
    }

    fn close_desktop(&self) -> zbus::fdo::Result<()> {
        let state = self.status.lock().unwrap();
        if let Some(session) = &state.session
            && state.vpn == "connected"
        {
            *session.intent.cancel_desktop.lock().unwrap() = true;
            for id in state.desktops.keys() {
                session.intent.cancel_desktop_id(id);
            }
            return Ok(());
        }
        Err(zbus::fdo::Error::Failed("Connect the VPN first".into()))
    }

    fn close_desktop_by_id(&self, id: &str) -> zbus::fdo::Result<()> {
        let state = self.status.lock().unwrap();
        if let Some(session) = &state.session
            && state.vpn == "connected"
        {
            session.intent.cancel_desktop_id(id);
            return Ok(());
        }
        Err(zbus::fdo::Error::Failed("Connect the VPN first".into()))
    }
}

impl Manager {
    fn start(&self, config: &str, mode: StartMode) -> zbus::fdo::Result<()> {
        let settings: Settings = serde_json::from_str(config).map_err(|_| {
            zbus::fdo::Error::InvalidArgs("Invalid VPN or Remote Desktop settings".into())
        })?;
        let subnet = settings.validate().map_err(dbus_error)?;
        if mode == StartMode::Desktop {
            settings.desktop.validate_sign_in().map_err(dbus_error)?;
        }
        let mut state = self.status.lock().unwrap();
        if state.session.is_some() {
            if mode == StartMode::Login {
                return Ok(());
            }
            return Err(zbus::fdo::Error::Failed(
                "VPN is already starting or connected".into(),
            ));
        }
        let (desktop_requests, receiver) = mpsc::channel();
        let intent = Arc::new(VpnIntent {
            recover: AtomicBool::new(settings.recover_vpn),
            resume: AtomicBool::new(settings.resume_vpn),
            reuse_entra_session: AtomicBool::new(settings.desktop.reuse_entra_session),
            ..VpnIntent::default()
        });
        state.session = Some(Session {
            desktop_requests,
            intent: intent.clone(),
            default_machine: settings.desktop.machine_id(),
            default_target: settings.desktop.display_target(),
            default_multimon: settings.desktop.multimon,
        });
        state.vpn = "connecting";
        state.rdp = "closed";
        state.desktops.clear();
        state.message = if mode == StartMode::Login {
            "Waiting for the network before VPN sign-in…"
        } else {
            "Preparing the split-tunnel VPN…"
        }
        .into();
        state.error = false;
        let status = self.status.clone();
        std::thread::spawn(move || {
            let result = run_session(&settings, subnet, &status, receiver, &intent, mode);
            let (message, is_error) = match result {
                Ok(()) => ("VPN disconnected".into(), false),
                Err(_) if intent.cancelled() => ("VPN disconnected".into(), false),
                Err(error) => {
                    eprintln!("VPN session failed: {error:#}");
                    (error.to_string(), true)
                }
            };
            let mut state = status.lock().unwrap();
            state.session = None;
            state.vpn = "off";
            state.rdp = "closed";
            state.window_pid = 0;
            state.connected_at = None;
            state.desktop_target.clear();
            state.desktops.clear();
            state.message = message;
            state.error = is_error;
        });
        Ok(())
    }

    fn request_desktop(&self, config: DesktopConfig) -> zbus::fdo::Result<()> {
        let mut state = self.status.lock().unwrap();
        if let Some(session) = &state.session
            && state.vpn == "connected"
        {
            if session.intent.sleeping.load(Ordering::SeqCst) {
                return Err(zbus::fdo::Error::Failed(
                    "Wait for the VPN to resume".into(),
                ));
            }
            let (id, target, multimon) = match &config {
                DesktopConfig::Current(settings) => (
                    settings.machine_id(),
                    settings.display_target(),
                    settings.multimon,
                ),
                DesktopConfig::Session(_) => (
                    session.default_machine.clone(),
                    session.default_target.clone(),
                    session.default_multimon,
                ),
            };
            if state
                .desktops
                .get(&id)
                .is_some_and(|desktop| matches!(desktop.state, "opening" | "open" | "signed-in"))
            {
                return Err(zbus::fdo::Error::Failed(
                    "Remote Desktop is already opening or open".into(),
                ));
            }
            let active = state
                .desktops
                .values()
                .filter(|desktop| matches!(desktop.state, "opening" | "open" | "signed-in"))
                .count();
            if active >= MAX_DESKTOPS {
                return Err(zbus::fdo::Error::Failed(format!(
                    "Close a Remote Desktop session before opening another (limit {MAX_DESKTOPS})."
                )));
            }
            session.intent.allow_desktop(&id);
            session.request_desktop(config)?;
            set_desktop_state(
                &mut state,
                &id,
                "opening",
                "Checking the route to Remote Desktop…",
                false,
                Some(0),
                Some(target),
                Some(multimon),
            );
            return Ok(());
        }
        Err(zbus::fdo::Error::Failed("Connect the VPN first".into()))
    }
}

fn dbus_error(error: anyhow::Error) -> zbus::fdo::Error {
    zbus::fdo::Error::InvalidArgs(error.to_string())
}

pub fn serve() -> Result<()> {
    let manager = Manager::default();
    let status = manager.status.clone();
    let connection = zbus::blocking::connection::Builder::session()?
        .name(BUS_NAME)?
        .serve_at(OBJECT_PATH, manager)?
        .build()?;
    let sleep_status = status.clone();
    std::thread::spawn(move || {
        if observe_sleep(&sleep_status).is_err() {
            eprintln!("Could not monitor system sleep for VPN recovery");
        }
    });
    let stopping = Arc::new(AtomicBool::new(false));
    let notification_status = status.clone();
    let notification_stop = stopping.clone();
    let notification_bus = connection.clone();
    std::thread::spawn(move || {
        announce_progress(&notification_bus, &notification_status, &notification_stop);
    });
    let flag = stopping.clone();
    ctrlc::set_handler(move || flag.store(true, Ordering::Relaxed))?;
    let mut previous = None;
    while !stopping.load(Ordering::Relaxed) {
        // Only broadcast an invalidation. The destination and status message
        // stay in the method reply, and elapsed time needs no per-second signal.
        let current = {
            let state = status.lock().unwrap();
            (
                state.vpn,
                state.rdp,
                state.message.clone(),
                state.error,
                state.window_pid,
                state.connected_at,
                state.desktop_target.clone(),
                serde_json::to_string(&state.desktops).unwrap_or_default(),
            )
        };
        if previous.as_ref() != Some(&current) {
            previous = Some(current);
            connection.emit_signal(None::<&str>, OBJECT_PATH, BUS_NAME, "StatusChanged", &())?;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    loop {
        {
            let state = status.lock().unwrap();
            match &state.session {
                Some(session) => session.intent.cancelled.store(true, Ordering::Relaxed),
                None => return Ok(()),
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[derive(Default)]
struct ProgressNotifications {
    message: String,
    error: bool,
    vpn: &'static str,
    rdp: &'static str,
    remind_at: Option<Instant>,
}

impl ProgressNotifications {
    fn update(&mut self, state: &State, now: Instant) -> Option<(String, bool)> {
        if self.message == state.message
            && self.error == state.error
            && self.vpn == state.vpn
            && self.rdp == state.rdp
        {
            if self.remind_at.is_some_and(|deadline| now >= deadline) {
                self.remind_at = None;
                return Some((
                    format!("{}\nThis step is still in progress.", self.message),
                    false,
                ));
            }
            return None;
        }

        let busy = matches!(state.vpn, "connecting" | "recovering" | "disconnecting")
            || state.rdp == "opening";
        let actionable = [
            "Enter",
            "Complete",
            "Review",
            "The saved password was rejected",
        ]
        .iter()
        .any(|prefix| state.message.starts_with(prefix));
        let phase = state.vpn != self.vpn && state.vpn != "disconnecting";
        let opened =
            matches!(state.rdp, "open" | "signed-in") && !matches!(self.rdp, "open" | "signed-in");
        let closed = state.rdp == "closed" && self.rdp == "opening";
        let message_changed = state.message != self.message || self.error != state.error;
        let announce =
            phase || opened || closed || (message_changed && (actionable || state.error));

        // Remember every observed transition, including progress shown only in the menu.
        self.message.clone_from(&state.message);
        self.error = state.error;
        self.vpn = state.vpn;
        self.rdp = state.rdp;
        self.remind_at = (busy && !state.error && !actionable && !state.message.is_empty())
            .then(|| now + Duration::from_secs(20));
        (announce && !state.message.is_empty()).then(|| (self.message.clone(), self.error))
    }
}

#[cfg(test)]
#[test]
fn repeated_polls_announce_each_prompt_and_error_once() {
    let mut progress = ProgressNotifications::default();
    let mut state = State {
        vpn: "connected",
        rdp: "opening",
        message: "Review the Remote Desktop certificate…".into(),
        ..State::default()
    };
    let start = Instant::now();
    for prompt in [
        "Review the Remote Desktop certificate…",
        "Complete sign-in…",
        "Enter a password…",
    ] {
        state.message = prompt.into();
        assert_eq!(progress.update(&state, start), Some((prompt.into(), false)));
        assert!(
            progress
                .update(&state, start + Duration::from_millis(300))
                .is_none()
        );
        assert!(
            progress
                .update(&state, start + Duration::from_secs(30))
                .is_none()
        );
    }

    state.message = "Sign-in failed".into();
    state.error = true;
    assert_eq!(
        progress.update(&state, start),
        Some((state.message.clone(), true))
    );
    assert!(progress.update(&state, start).is_none());
    state.error = false;
    state.message = "Checking the route…".into();
    assert!(progress.update(&state, start).is_none());
    state.message = "Sign-in failed".into();
    state.error = true;
    assert!(progress.update(&state, start).is_some());
}

#[cfg(test)]
#[test]
fn slow_steps_get_one_reminder_and_reset_on_progress() {
    let mut progress = ProgressNotifications::default();
    let mut state = State {
        vpn: "connecting",
        message: "Checking the VPN server name…".into(),
        ..State::default()
    };
    let start = Instant::now();
    assert!(progress.update(&state, start).is_some());
    assert!(
        progress
            .update(&state, start + Duration::from_secs(19))
            .is_none()
    );
    assert!(
        progress
            .update(&state, start + Duration::from_secs(20))
            .is_some()
    );
    assert!(
        progress
            .update(&state, start + Duration::from_secs(40))
            .is_none()
    );
    state.message = "Preparing the VPN connection…".into();
    assert!(
        progress
            .update(&state, start + Duration::from_secs(41))
            .is_none()
    );
    assert!(
        progress
            .update(&state, start + Duration::from_secs(61))
            .is_some()
    );
}

fn announce_progress(
    connection: &zbus::blocking::Connection,
    status: &Mutex<State>,
    stopping: &AtomicBool,
) {
    const INTERFACE: &str = "org.freedesktop.Notifications";
    let notifications = match zbus::blocking::Proxy::new(
        connection,
        INTERFACE,
        "/org/freedesktop/Notifications",
        INTERFACE,
    ) {
        Ok(notifications) => notifications,
        Err(error) => {
            eprintln!("Could not connect to the notification service: {error}");
            return;
        }
    };
    let mut progress = ProgressNotifications::default();
    let mut notification = 0u32;
    while !stopping.load(Ordering::Relaxed) {
        let update = progress.update(&status.lock().unwrap(), Instant::now());
        if let Some((message, error)) = update {
            if error {
                eprintln!("VPN Remote Desktop: {message}");
            }
            let body = message
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;");
            let hints = if error {
                std::collections::HashMap::from([("urgency", zbus::zvariant::Value::from(2u8))])
            } else {
                std::collections::HashMap::from([("transient", zbus::zvariant::Value::from(true))])
            };
            let result = notifications.call::<_, _, u32>(
                "Notify",
                &(
                    "VPN Remote Desktop",
                    notification,
                    "network-vpn-symbolic",
                    "VPN Remote Desktop",
                    &body,
                    Vec::<&str>::new(),
                    &hints,
                    -1i32,
                ),
            );
            match result {
                Ok(id) => notification = id,
                Err(call_error) => eprintln!("Could not send notification: {call_error}"),
            }
        }
        std::thread::sleep(Duration::from_millis(300));
    }
}

fn observe_sleep(status: &Mutex<State>) -> Result<()> {
    let connection = zbus::blocking::Connection::system()?;
    let logind = zbus::blocking::Proxy::new(
        &connection,
        "org.freedesktop.login1",
        "/org/freedesktop/login1",
        "org.freedesktop.login1.Manager",
    )?;
    for signal in logind.receive_signal("PrepareForSleep")? {
        let sleeping: bool = signal.body().deserialize()?;
        let state = status.lock().unwrap();
        if let Some(session) = &state.session {
            if sleeping {
                session.intent.sleeping.store(true, Ordering::SeqCst);
            } else if !sleeping && session.intent.sleeping.load(Ordering::SeqCst) {
                session.intent.woke.store(true, Ordering::SeqCst);
                session.intent.sleeping.store(false, Ordering::SeqCst);
            }
        }
    }
    Ok(())
}

fn notify(status: &Mutex<State>, message: impl Into<String>) {
    let mut status = status.lock().unwrap();
    status.message = message.into();
    status.error = false;
}

fn notify_error(status: &Mutex<State>, message: impl Into<String>) {
    let mut status = status.lock().unwrap();
    status.message = message.into();
    status.error = true;
}

struct Registered(Profile);

impl Drop for Registered {
    fn drop(&mut self) {
        for action in ["down", "delete"] {
            let _ = nmcli()
                .args(["--wait", "10", "connection", action, "uuid", &self.0.uuid])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }
}

struct RemoteDesktop {
    child: Child,
    target: SocketAddr,
    options: DesktopOptions,
    stage: DesktopStage,
    events: mpsc::Receiver<DesktopEvent>,
    ready: bool,
    signed_in: bool,
    approved_certificate: Option<bool>,
    certificate_denied: bool,
    needs_system_browser: bool,
    startup_failure: Option<DesktopFailure>,
    stopped: Arc<AtomicBool>,
    _sdl_config: Option<tempfile::TempDir>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DesktopStage {
    Connect,
    ReviewCertificate,
    ConnectAfterReview,
    SystemBrowser,
}

#[derive(Clone)]
struct DesktopOptions {
    settings: DesktopSettings,
    identity: String,
    profile: PathBuf,
    reuse_entra_session: bool,
    entra_socket: Option<PathBuf>,
    cancel: Arc<Mutex<bool>>,
    cancelled_desktops: Arc<Mutex<BTreeSet<String>>>,
}

impl DesktopOptions {
    fn new(
        settings: DesktopSettings,
        identity: String,
        profile: PathBuf,
        intent: &VpnIntent,
    ) -> Self {
        let reuse_entra_session =
            matches!(settings.auth, RdpAuth::Entra) && settings.reuse_entra_session;
        let entra_socket = reuse_entra_session
            .then(crate::rdp_ui::entra_socket)
            .flatten();
        Self {
            settings,
            identity,
            profile,
            reuse_entra_session,
            entra_socket,
            cancel: intent.cancel_desktop.clone(),
            cancelled_desktops: intent.cancelled_desktops.clone(),
        }
    }

    fn cancelled(&self) -> bool {
        *self.cancel.lock().unwrap()
            || self
                .cancelled_desktops
                .lock()
                .unwrap()
                .contains(&self.settings.machine_id())
    }
}

enum DesktopEvent {
    CertificateDenied,
    SystemBrowserRequired,
    CertificateAnswer(Option<bool>),
    SignInProgress(&'static str),
    StartupFailed(DesktopFailure),
    DesktopReady,
    SignedIn,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DesktopFailure {
    FreeRdp(&'static str),
    BrowserPrompt,
    Entra(&'static str),
}

impl DesktopFailure {
    fn priority(self) -> u8 {
        match self {
            Self::FreeRdp(_) => 0,
            Self::BrowserPrompt => 1,
            Self::Entra(_) => 2,
        }
    }

    fn message(self) -> &'static str {
        match self {
            Self::FreeRdp(message) | Self::Entra(message) => message,
            Self::BrowserPrompt => {
                "FreeRDP could not finish Microsoft sign-in through its browser helper."
            }
        }
    }
}

impl RemoteDesktop {
    fn set_status(
        &self,
        status: &Mutex<State>,
        desktop: &'static str,
        message: impl Into<String>,
        error: bool,
        pid: Option<u32>,
    ) {
        let mut state = status.lock().unwrap();
        set_desktop_state(
            &mut state,
            &self.options.settings.machine_id(),
            desktop,
            message,
            error,
            pid,
            Some(self.options.settings.display_target()),
            Some(self.options.settings.multimon),
        );
    }

    fn update(&mut self, status: &Mutex<State>, exited: bool) {
        let deadline = Instant::now() + Duration::from_millis(100);
        loop {
            let event = if exited {
                self.events
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .ok()
            } else {
                self.events.try_recv().ok()
            };
            match event {
                Some(DesktopEvent::CertificateDenied) => self.certificate_denied = true,
                Some(DesktopEvent::SystemBrowserRequired) => self.needs_system_browser = true,
                Some(DesktopEvent::CertificateAnswer(accepted)) => {
                    self.approved_certificate = accepted;
                    if accepted == Some(true) {
                        self.set_status(
                            status,
                            "opening",
                            "Saving the verified Remote Desktop certificate…",
                            false,
                            None,
                        );
                        notify(status, "Saving the verified Remote Desktop certificate…");
                    }
                }
                Some(DesktopEvent::SignInProgress(message)) if !self.ready => {
                    self.set_status(status, "opening", message, false, None);
                    notify(status, message);
                }
                Some(DesktopEvent::StartupFailed(failure))
                    if !self.ready
                        && self
                            .startup_failure
                            .is_none_or(|current| failure.priority() > current.priority()) =>
                {
                    self.startup_failure = Some(failure);
                    if matches!(failure, DesktopFailure::Entra(_)) {
                        self.set_status(status, "opening", failure.message(), true, None);
                        notify_error(status, failure.message());
                    }
                }
                Some(DesktopEvent::DesktopReady | DesktopEvent::SignedIn) => {
                    self.ready |= matches!(event, Some(DesktopEvent::DesktopReady));
                    self.signed_in |= matches!(event, Some(DesktopEvent::SignedIn));
                    if self.ready && !exited {
                        let message = if self.signed_in {
                            "Remote Desktop signed in"
                        } else {
                            "Remote Desktop connected"
                        };
                        let desktop = if self.signed_in { "signed-in" } else { "open" };
                        self.set_status(status, desktop, message, false, Some(self.child.id()));
                    }
                }
                Some(_) => (),
                None => break,
            }
        }
    }

    fn next_stage(&self) -> Option<DesktopStage> {
        let settings = &self.options.settings;
        match self.stage {
            DesktopStage::Connect | DesktopStage::ConnectAfterReview
                if self.needs_system_browser
                    && self.options.reuse_entra_session
                    && !self.ready
                    && !self.signed_in
                    && !self.certificate_denied =>
            {
                Some(DesktopStage::SystemBrowser)
            }
            DesktopStage::Connect
                if matches!(settings.auth, RdpAuth::Entra)
                    && settings.review_certificate
                    && self.certificate_denied
                    && !self.ready
                    && !self.signed_in =>
            {
                Some(DesktopStage::ReviewCertificate)
            }
            DesktopStage::ReviewCertificate if self.approved_certificate == Some(true) => {
                Some(DesktopStage::ConnectAfterReview)
            }
            _ => None,
        }
    }

    fn exit_message(&self, exit: Option<ExitStatus>) -> String {
        let message = if self.ready {
            if exit.is_some_and(|status| status.success()) {
                "Remote Desktop closed. The VPN is still connected."
            } else {
                "Remote Desktop disconnected. The VPN is still connected."
            }
        } else if self.stage == DesktopStage::ReviewCertificate {
            if self.approved_certificate.is_none() {
                "Could not read the Remote Desktop certificate for review. The VPN is still connected."
            } else {
                "Remote Desktop certificate trust was declined. The VPN is still connected."
            }
        } else if self.certificate_denied {
            "FreeRDP rejected the Remote Desktop certificate. Verify it before connecting."
        } else if let Some(failure) = self.startup_failure {
            failure.message()
        } else {
            return freerdp_exit_message(exit);
        };
        message.into()
    }
}

impl Drop for RemoteDesktop {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Relaxed);
        if self.child.try_wait().ok().flatten().is_none() {
            stop(&mut self.child);
        }
    }
}

fn run_session(
    settings: &Settings,
    subnet: Option<IpNet>,
    status: &Mutex<State>,
    receiver: mpsc::Receiver<DesktopRequest>,
    intent: &VpnIntent,
    mode: StartMode,
) -> Result<()> {
    let login = mode == StartMode::Login;
    let auto_all = mode == StartMode::AllDesktops;
    let mut desktop_deadline = matches!(mode, StartMode::Desktop | StartMode::AllDesktops)
        .then(|| Instant::now() + Duration::from_secs(120));
    let target = if login {
        resolve_login_target(
            status,
            |when| wait_for_uplink(when, || intent.cancelled()),
            || settings.desktop.resolve_on_login(intent),
        )?
    } else {
        settings.desktop.resolve_target()?
    };
    let destinations = settings.route_destinations(&target)?;
    let routes = vpn_routes(&destinations, subnet);
    let mut recovering = false;
    let mut resuming = false;
    let mut retry_at = None;
    loop {
        let background = (login || recovering) && !resuming;
        let interactive = !login && !recovering && !resuming;
        let cancelled = || {
            intent.cancelled()
                || (recovering
                    && !(intent.recover() || (resuming && intent.resume.load(Ordering::Relaxed))))
        };
        if let Some(when) = retry_at
            && !wait_for_uplink(when, cancelled)
        {
            return Ok(());
        }
        if cancelled() {
            return Ok(());
        }
        let vpn = match connect_vpn(
            settings,
            &routes,
            status,
            background,
            interactive,
            cancelled,
        ) {
            Ok(Some(tunnel)) => tunnel,
            Ok(None) => {
                retry_at = Some(Instant::now() + Duration::from_secs(5));
                notify(
                    status,
                    "Waiting for the network before signing in to the VPN…",
                );
                continue;
            }
            Err(_) if cancelled() => return Ok(()),
            Err(error)
                if (login || recovering) && error.is::<crate::profile::ServerNameUnresolved>() =>
            {
                notify(status, format!("{error} Retrying shortly…"));
                retry_at = Some(Instant::now() + Duration::from_secs(15));
                continue;
            }
            Err(error) => return Err(error),
        };
        // An open request from the previous tunnel expires with that tunnel.
        while receiver.try_recv().is_ok() {}
        {
            let mut state = status.lock().unwrap();
            if cancelled() {
                return Ok(());
            }
            state.vpn = "connected";
            state.connected_at = Some(Instant::now());
            state.rdp = "closed";
            state.window_pid = 0;
            state.desktop_target.clear();
            state.desktops.clear();
            state.message = if vpn.remember_failed {
                "VPN connected. GNOME Keyring could not remember your password."
            } else if recovering {
                "VPN restored. Connect RDP when the Windows PC is available."
            } else {
                "VPN connected. Choose Connect RDP when the Windows PC is available."
            }
            .into();
            state.error = false;
            state.rejected_accounts.remove(&settings.password_account());
            let auto = desktop_deadline
                .take()
                .is_some_and(|deadline| Instant::now() < deadline)
                && !intent.sleeping.load(Ordering::SeqCst)
                && !intent.woke.load(Ordering::SeqCst);
            if auto {
                let sender = state
                    .session
                    .as_ref()
                    .map(|session| session.desktop_requests.clone());
                if let Some(sender) = sender {
                    let mut queued = 0usize;
                    if auto_all && !settings.desktops.is_empty() {
                        let mut seen = BTreeSet::new();
                        for desktop in &settings.desktops {
                            if queued >= MAX_DESKTOPS {
                                break;
                            }
                            if desktop.host.trim().is_empty() && desktop.desktop_ip.is_none() {
                                continue;
                            }
                            let id = desktop.machine_id();
                            if !seen.insert(id.clone()) {
                                continue;
                            }
                            intent.allow_desktop(&id);
                            if sender
                                .send(DesktopRequest {
                                    requested: Instant::now(),
                                    config: DesktopConfig::Current(desktop.clone()),
                                })
                                .is_ok()
                            {
                                set_desktop_state(
                                    &mut state,
                                    &id,
                                    "opening",
                                    "VPN connected. Checking the route to Remote Desktop…",
                                    false,
                                    Some(0),
                                    Some(desktop.display_target()),
                                    Some(desktop.multimon),
                                );
                                queued += 1;
                            }
                        }
                    } else {
                        let id = settings.desktop.machine_id();
                        intent.allow_desktop(&id);
                        if sender
                            .send(DesktopRequest {
                                requested: Instant::now(),
                                config: DesktopConfig::Session(None),
                            })
                            .is_ok()
                        {
                            set_desktop_state(
                                &mut state,
                                &id,
                                "opening",
                                "VPN connected. Checking the route to Remote Desktop…",
                                false,
                                Some(0),
                                Some(settings.desktop.display_target()),
                                Some(settings.desktop.multimon),
                            );
                        }
                    }
                }
            }
        }
        let after_sleep = match watch_vpn(
            &settings.profile,
            &settings.desktop,
            &target,
            &routes,
            &vpn,
            status,
            &receiver,
            intent,
        )? {
            WatchOutcome::Cancelled => return Ok(()),
            WatchOutcome::Lost { after_sleep } => after_sleep,
        };
        resuming = after_sleep && intent.resume.load(Ordering::Relaxed);
        if !resuming && !intent.recover() {
            bail!("VPN connection lost. Connect the VPN again when the network is available.");
        }
        {
            let mut state = status.lock().unwrap();
            state.vpn = "recovering";
            state.rdp = "closed";
            state.window_pid = 0;
            state.connected_at = None;
            state.desktop_target.clear();
            state.desktops.clear();
            state.message = if resuming {
                "Restoring the VPN after sleep…"
            } else {
                "VPN connection lost. Waiting for the network to recover…"
            }
            .into();
            state.error = false;
        }
        drop(vpn);
        recovering = true;
        retry_at = Some(Instant::now() + Duration::from_secs(3));
    }
}

const UPLINK_CHECK_INTERVAL: Duration = Duration::from_secs(3);

fn resolve_login_target(
    status: &Mutex<State>,
    wait: impl Fn(Instant) -> bool,
    mut resolve: impl FnMut() -> Result<DesktopTarget>,
) -> Result<DesktopTarget> {
    let mut next = Instant::now();
    let mut retries = 0;
    loop {
        ensure!(wait(next), "VPN sign-in cancelled");
        match resolve() {
            Err(error) if error.is::<std::io::Error>() && retries < 3 => {
                notify(status, "Waiting for DNS to resolve the desktop hostname…");
                retries += 1;
                next = Instant::now() + Duration::from_secs(5);
            }
            result => return result,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum UplinkState {
    Up,
    Down,
    Unknown,
}

fn parse_uplink_state(output: &str) -> UplinkState {
    match output.trim() {
        "connected" | "connected (local only)" | "connected (site only)" => UplinkState::Up,
        "asleep" | "disconnected" | "disconnecting" => UplinkState::Down,
        _ => UplinkState::Unknown,
    }
}

fn uplink_state() -> UplinkState {
    match read(nmcli().args(["-t", "-f", "STATE", "general"])) {
        Ok(output) => parse_uplink_state(&output),
        Err(_) => UplinkState::Unknown,
    }
}

#[cfg(test)]
#[test]
fn only_reported_disconnections_mark_the_uplink_down() {
    for state in ["asleep", "disconnected", "disconnecting"] {
        assert_eq!(parse_uplink_state(state), UplinkState::Down);
    }
    for state in [
        "connected\n",
        "connected (site only)",
        "connected (local only)",
    ] {
        assert_eq!(parse_uplink_state(state), UplinkState::Up);
    }
    for state in ["", "unknown", "connecting"] {
        assert_eq!(parse_uplink_state(state), UplinkState::Unknown);
    }
}

fn wait_for_uplink(retry_at: Instant, cancelled: impl Fn() -> bool) -> bool {
    let mut check_at = retry_at;
    while !cancelled() {
        if Instant::now() >= check_at {
            if uplink_state() == UplinkState::Up {
                return true;
            }
            check_at = Instant::now() + UPLINK_CHECK_INTERVAL;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    false
}

struct VpnTunnel {
    profile: Registered,
    interface: String,
    remember_failed: bool,
}

impl VpnTunnel {
    fn active(&self) -> bool {
        active_tunnel(&self.profile.0.uuid).is_ok_and(|interface| interface == self.interface)
    }
}

fn connect_vpn(
    settings: &Settings,
    routes: &[IpNet],
    status: &Mutex<State>,
    background: bool,
    interactive: bool,
    cancelled: impl Fn() -> bool + Copy,
) -> Result<Option<VpnTunnel>> {
    notify(
        status,
        "Loading the OpenVPN profile and split-tunnel routes…",
    );
    let profile = Profile::prepare(
        &settings.profile,
        routes,
        Some(&settings.vpn_user),
        Some(&runtime_dir()?),
    )?;
    let (saved_sign_in, remember_failed, retry_without_prompt) = if settings.use_keyring {
        saved_sign_in(settings, status, cancelled, interactive)?
    } else {
        (None, false, true)
    };
    ensure!(!cancelled(), "VPN sign-in cancelled");
    notify(status, "Checking the VPN server name…");
    if let Err(error) = profile.verify_server_dns(cancelled) {
        if error.is::<crate::profile::ServerNameUnresolved>() && !retry_without_prompt {
            let message = if remember_failed {
                format!("{error} GNOME Keyring also could not remember the VPN password.")
            } else {
                error.to_string()
            };
            return Err(anyhow::anyhow!(message));
        }
        return Err(error);
    }
    notify(status, "Preparing the VPN connection…");
    profile.import(true)?;
    let profile = Registered(profile);
    let credential = match saved_sign_in {
        Some(sign_in) => Some(sign_in.credential(status, cancelled)?),
        None => {
            notify(status, "Complete the NetworkManager VPN prompt…");
            None
        }
    };
    let supplied_credential = credential.is_some();
    if let Err(error) = vpn_sign_in::activate(&profile.0.uuid, credential, cancelled) {
        let rejected = error.is::<vpn_sign_in::CredentialsRejected>();
        if !rejected
            && background
            && retry_without_prompt
            && !cancelled()
            && uplink_state() == UplinkState::Down
        {
            return Ok(None);
        }
        let mut message = error.to_string();
        if rejected && supplied_credential {
            status
                .lock()
                .unwrap()
                .rejected_accounts
                .insert(settings.password_account());
            if !message.contains("Connect VPN again to enter a new password") {
                message.push_str(
                    " Choose Connect VPN again to enter a new password, or update it in VPN Preferences.",
                );
            }
        }
        if remember_failed {
            message.push_str(" GNOME Keyring could not remember the VPN password.");
        }
        if message != error.to_string() {
            return Err(error.context(message));
        }
        return Err(error);
    }
    notify(
        status,
        "VPN authenticated. Verifying the split-tunnel routes…",
    );
    let interface = active_tunnel(&profile.0.uuid)?;
    ensure!(
        !interface_owns_default(&interface)?,
        "The VPN installed a default route and was closed."
    );
    Ok(Some(VpnTunnel {
        profile,
        interface,
        remember_failed,
    }))
}

enum WatchOutcome {
    Cancelled,
    Lost { after_sleep: bool },
}

#[allow(clippy::too_many_arguments)]
fn watch_vpn(
    profile: &std::path::Path,
    vpn_settings: &DesktopSettings,
    vpn_target: &DesktopTarget,
    routes: &[IpNet],
    vpn: &VpnTunnel,
    status: &Mutex<State>,
    receiver: &mpsc::Receiver<DesktopRequest>,
    intent: &VpnIntent,
) -> Result<WatchOutcome> {
    let mut desktops: BTreeMap<String, RemoteDesktop> = BTreeMap::new();
    let mut wake_deadline = None;
    let mut next_uplink_check = Instant::now() + UPLINK_CHECK_INTERVAL;
    let mut uplink_was_down = false;
    while !intent.cancelled() {
        if intent.sleeping.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(200));
            continue;
        }
        if intent.woke.swap(false, Ordering::SeqCst) {
            // Give NetworkManager time to update the uplink state after wake.
            next_uplink_check = Instant::now() + UPLINK_CHECK_INTERVAL;
            uplink_was_down = false;
            wake_deadline = Some(Instant::now() + Duration::from_secs(30));
            while receiver.try_recv().is_ok() {}
            let ids: Vec<String> = desktops.keys().cloned().collect();
            for id in ids {
                if desktops.get(&id).is_some_and(|client| !client.ready) {
                    desktops.remove(&id);
                    close_desktop_state(
                        status,
                        &id,
                        "VPN awake. Choose Connect RDP when the Windows PC is available.",
                        false,
                    );
                }
            }
            if desktops.is_empty() {
                let mut state = status.lock().unwrap();
                state.rdp = "closed";
                state.window_pid = 0;
                state.desktop_target.clear();
                state.message =
                    "VPN awake. Choose Connect RDP when the Windows PC is available.".into();
                state.error = false;
            }
        }
        let tunnel_active = vpn.active();
        if tunnel_active {
            ensure!(
                !interface_owns_default(&vpn.interface)?,
                "The VPN installed a default route and was closed."
            );
        }
        // The Windows desktop can be offline while the VPN is healthy. Leave its
        // TCP reachability to explicit RDP requests and watch the uplink independently.
        let uplink_lost = if tunnel_active && Instant::now() >= next_uplink_check {
            next_uplink_check = Instant::now() + UPLINK_CHECK_INTERVAL;
            let down = uplink_state() == UplinkState::Down;
            let lost = down && uplink_was_down;
            uplink_was_down = down;
            lost
        } else {
            false
        };
        if !tunnel_active || uplink_lost {
            close_all_desktops(status, "VPN connection lost.", true);
            return Ok(WatchOutcome::Lost {
                after_sleep: wake_deadline.is_some_and(|deadline| Instant::now() < deadline),
            });
        }
        let ids: Vec<String> = desktops.keys().cloned().collect();
        for id in ids {
            if intent.desktop_cancelled_id(&id) {
                desktops.remove(&id);
                close_desktop_state(
                    status,
                    &id,
                    "Remote Desktop closed. VPN stays connected.",
                    false,
                );
                continue;
            }
            let Some(mut client) = desktops.remove(&id) else {
                continue;
            };
            if verify_path(client.target, &vpn.interface).is_err() {
                close_desktop_state(
                    status,
                    &id,
                    "Remote Desktop closed because its VPN route changed.",
                    true,
                );
                continue;
            }
            let exit = client.child.try_wait()?;
            client.update(status, exit.is_some());
            if exit.is_some() || (client.certificate_denied && !client.ready) {
                let target_label = client.options.settings.display_target();
                let multimon = client.options.settings.multimon;
                if let Some(stage) = client.next_stage()
                    && !intent.cancelled()
                    && !intent.sleeping.load(Ordering::SeqCst)
                    && !intent.woke.load(Ordering::SeqCst)
                {
                    let target = client.target;
                    let options = client.options.clone();
                    drop(client);
                    let result = open_desktop(target, &vpn.interface, stage, options);
                    if let Some(client) = complete_desktop_launch(
                        result,
                        status,
                        intent,
                        &id,
                        &target_label,
                        multimon,
                    ) {
                        desktops.insert(client.options.settings.machine_id(), client);
                    }
                } else {
                    let failed = !client.ready || exit.is_some_and(|status| !status.success());
                    let message = client.exit_message(exit);
                    if !client.ready {
                        if let Some(exit) = exit {
                            eprintln!("FreeRDP startup ({exit}) — {message}");
                        } else {
                            eprintln!("FreeRDP startup — {message}");
                        }
                    }
                    drop(client);
                    close_desktop_state(status, &id, message, failed);
                }
            } else {
                desktops.insert(id, client);
            }
        }
        match receiver.recv_timeout(Duration::from_secs(1)) {
            Ok(request) if !intent.cancelled() => {
                // Each manual click authorizes one immediate attempt, on this live tunnel only.
                let DesktopRequest { requested, config } = request;
                let (id, target_label, multimon) = match &config {
                    DesktopConfig::Current(settings) => (
                        settings.machine_id(),
                        settings.display_target(),
                        settings.multimon,
                    ),
                    DesktopConfig::Session(_) => (
                        vpn_settings.machine_id(),
                        vpn_settings.display_target(),
                        vpn_settings.multimon,
                    ),
                };
                if desktops.contains_key(&id) || desktops.len() >= MAX_DESKTOPS {
                    continue;
                }
                let ready = || {
                    !intent.desktop_cancelled_id(&id)
                        && !intent.cancelled()
                        && !intent.sleeping.load(Ordering::SeqCst)
                        && !intent.woke.load(Ordering::SeqCst)
                        && requested.elapsed() < Duration::from_secs(15)
                };
                let result = (|| {
                    ensure!(
                        ready(),
                        "Connect RDP again when the Windows PC is available."
                    );
                    ensure!(
                        vpn.active(),
                        "The VPN changed. Connect RDP again when ready."
                    );
                    let settings = config.settings(vpn_settings, intent);
                    settings.validate_sign_in()?;
                    let target = settings.target_on_tunnel(vpn_settings, vpn_target, routes)?;
                    let endpoint = probe_destinations(
                        target.destinations.into_iter().take_while(|_| ready()),
                        &vpn.interface,
                    )?;
                    ensure!(
                        ready() && vpn.active(),
                        "Connect RDP again when the Windows PC is available."
                    );
                    open_desktop(
                        endpoint,
                        &vpn.interface,
                        DesktopStage::Connect,
                        DesktopOptions::new(
                            settings,
                            target.identity,
                            profile.to_path_buf(),
                            intent,
                        ),
                    )
                })();
                if let Some(client) =
                    complete_desktop_launch(result, status, intent, &id, &target_label, multimon)
                {
                    desktops.insert(client.options.settings.machine_id(), client);
                }
            }
            Ok(_) => (),
            Err(mpsc::RecvTimeoutError::Timeout) => (),
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    Ok(WatchOutcome::Cancelled)
}

fn complete_desktop_launch(
    result: Result<RemoteDesktop>,
    status: &Mutex<State>,
    intent: &VpnIntent,
    id: &str,
    target: &str,
    multimon: bool,
) -> Option<RemoteDesktop> {
    if intent.desktop_cancelled_id(id) {
        drop(result);
        close_desktop_state(
            status,
            id,
            "Remote Desktop closed. VPN stays connected.",
            false,
        );
        return None;
    }
    match result {
        Ok(client) => {
            let message = desktop_start_message(client.options.settings.auth, client.stage);
            set_desktop_state(
                &mut status.lock().unwrap(),
                id,
                "opening",
                message,
                false,
                Some(0),
                Some(target.to_owned()),
                Some(multimon),
            );
            Some(client)
        }
        Err(error) => {
            close_desktop_state(status, id, error.to_string(), true);
            None
        }
    }
}

fn close_desktop_state(status: &Mutex<State>, id: &str, message: impl Into<String>, error: bool) {
    let mut state = status.lock().unwrap();
    set_desktop_state(
        &mut state,
        id,
        "closed",
        message,
        error,
        Some(0),
        None,
        None,
    );
}

fn close_all_desktops(status: &Mutex<State>, message: impl Into<String>, error: bool) {
    let mut state = status.lock().unwrap();
    state.desktops.clear();
    state.rdp = "closed";
    state.window_pid = 0;
    state.desktop_target.clear();
    state.message = message.into();
    state.error = error;
}

#[cfg(test)]
fn desktop_closed(status: &Mutex<State>) {
    close_all_desktops(status, "Remote Desktop closed. VPN stays connected.", false);
}

fn desktop_start_message(auth: RdpAuth, stage: DesktopStage) -> &'static str {
    match (auth, stage) {
        (_, DesktopStage::ReviewCertificate) => "Review the Remote Desktop certificate…",
        (_, DesktopStage::SystemBrowser) => "Opening your browser for Microsoft sign-in…",
        (RdpAuth::Entra, _) => "Connecting to Windows. Waiting for Microsoft sign-in…",
        (RdpAuth::Classic, _) => "Connecting to Windows. Complete any FreeRDP prompts…",
    }
}

fn desktop_identity(settings: &DesktopSettings) -> String {
    if settings.host.trim().is_empty() {
        settings
            .desktop_ip
            .map(|ip| ip.to_string())
            .unwrap_or_default()
    } else {
        settings.host.trim().to_ascii_lowercase()
    }
}

fn open_desktop(
    target: SocketAddr,
    tunnel: &str,
    stage: DesktopStage,
    options: DesktopOptions,
) -> Result<RemoteDesktop> {
    let settings = &options.settings;
    ensure!(!options.cancelled(), "Remote Desktop sign-in cancelled");
    verify_path(target, tunnel)?;
    let review_probe = stage == DesktopStage::ReviewCertificate;
    let certificate_mode = if review_probe {
        CertificateMode::Probe
    } else if matches!(settings.auth, RdpAuth::Classic) && settings.review_certificate {
        CertificateMode::Review
    } else {
        CertificateMode::Strict
    };
    let private_entra = options.reuse_entra_session && stage != DesktopStage::SystemBrowser;
    let mut command = rdp_command(
        &options.identity,
        target,
        settings.auth,
        &settings.rdp_user,
        certificate_mode,
        private_entra,
    )?;
    let rdp_password = if matches!(settings.auth, RdpAuth::Classic) && !review_probe {
        let desktop = desktop_identity(settings);
        let user = settings.rdp_user.trim();
        if desktop.is_empty() || user.is_empty() {
            None
        } else {
            match keyring::rdp_password(&options.profile, &desktop, user) {
                Ok(password) => password,
                Err(error) => {
                    eprintln!(
                        "Could not read the saved Windows password from GNOME Keyring: {error:#}"
                    );
                    None
                }
            }
        }
    } else {
        None
    };
    if rdp_password.is_some() {
        command.arg("/from-stdin");
    }
    let sdl_config = crate::rdp_ui::sdl_config(&mut command)?;
    settings.apply_display(&mut command);
    if !review_probe {
        if matches!(settings.auth, RdpAuth::Entra) {
            command.env(
                "VPN_RDP_ENTRA_REUSE_SESSION",
                if private_entra { "1" } else { "0" },
            );
            if let Some(socket) = &options.entra_socket {
                command.env("VPN_RDP_ENTRA_SOCKET", socket);
            }
        }
        if settings.multimon {
            command.arg("/multimon");
        }
        settings.sharing.apply(&mut command)?;
    }
    // WinPR logs to stdout. Make progress available before the pipe buffer fills.
    // Keep raw output private and publish only fixed events.
    let mut launch = Command::new("stdbuf");
    launch
        .args(["-oL", "--"])
        .arg(command.get_program())
        .args(command.get_args())
        .arg("/log-level:INFO")
        .env("WLOG_APPENDER", "CONSOLE")
        .env("WLOG_PREFIX", "[freerdp:%fn] ");
    for (name, value) in command.get_envs() {
        if let Some(value) = value {
            launch.env(name, value);
        }
    }
    launch
        .stdin(if review_probe || rdp_password.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = {
        // Serialize the final cancellation check and spawn with CloseDesktop.
        ensure!(!options.cancelled(), "Remote Desktop sign-in cancelled");
        launch.spawn().context("Could not launch FreeRDP")?
    };
    let output = child.stdout.take().context("Could not monitor FreeRDP")?;
    let errors = child
        .stderr
        .take()
        .context("Could not monitor FreeRDP errors")?;
    let (progress, events) = mpsc::channel();
    let error_progress = progress.clone();
    std::thread::spawn(move || {
        crate::rdp_ui::monitor(errors, |line| {
            if let Some(event) = desktop_event(line) {
                let _ = error_progress.send(event);
            }
        });
    });
    let stopped = Arc::new(AtomicBool::new(false));
    if review_probe {
        let input = child
            .stdin
            .take()
            .context("Could not pass the certificate answer to FreeRDP")?;
        let worker_stopped = stopped.clone();
        let endpoint = crate::rdp_ui::CertificateEndpoint {
            host: options.identity.clone(),
            address: target,
            tunnel: tunnel.to_owned(),
        };
        std::thread::spawn(move || {
            crate::rdp_ui::review_certificate(
                output,
                input,
                &endpoint,
                &worker_stopped,
                |accepted| {
                    let _ = progress.send(DesktopEvent::CertificateAnswer(accepted));
                },
            );
        });
    } else {
        if let Some(password) = rdp_password {
            let mut input = child
                .stdin
                .take()
                .context("Could not pass the saved Windows password to FreeRDP")?;
            if let Err(error) = input
                .write_all(password.as_bytes())
                .and_then(|()| input.write_all(b"\n"))
                .and_then(|()| input.flush())
            {
                eprintln!("Could not pass the saved Windows password to FreeRDP: {error}");
            }
        }
        std::thread::spawn(move || {
            crate::rdp_ui::monitor(output, |line| {
                if let Some(event) = desktop_event(line) {
                    let _ = progress.send(event);
                }
            });
        });
    }
    Ok(RemoteDesktop {
        child,
        target,
        options,
        stage,
        events,
        ready: false,
        signed_in: false,
        approved_certificate: None,
        certificate_denied: false,
        needs_system_browser: false,
        startup_failure: None,
        stopped,
        _sdl_config: sdl_config,
    })
}

fn desktop_event(line: &str) -> Option<DesktopEvent> {
    match line {
        "[vpn-rdp-entra] system-browser-required" => Some(DesktopEvent::SystemBrowserRequired),
        "[vpn-rdp-entra] private-unavailable" => {
            Some(DesktopEvent::StartupFailed(DesktopFailure::Entra(
                "Private Microsoft sign-in is unavailable. Try again or turn off Reuse Microsoft sign-in to use your browser.",
            )))
        }
        "[vpn-rdp-entra] load-failed" => Some(DesktopEvent::StartupFailed(DesktopFailure::Entra(
            "Could not load Microsoft sign-in. Check the connection and try again.",
        ))),
        "[vpn-rdp-entra] session-check" => Some(DesktopEvent::SignInProgress(
            "Checking your saved Microsoft sign-in…",
        )),
        "[vpn-rdp-entra] sign-in-window" => Some(DesktopEvent::SignInProgress(
            "Complete sign-in in the Microsoft Entra window…",
        )),
        "[vpn-rdp-entra] session-reused" => Some(DesktopEvent::SignInProgress(
            "Microsoft sign-in reused. Waiting for the Windows desktop…",
        )),
        "[vpn-rdp-entra] browser-opened" => Some(DesktopEvent::SignInProgress(
            "Complete Microsoft sign-in in your browser…",
        )),
        "[vpn-rdp-entra] browser-returned" => Some(DesktopEvent::SignInProgress(
            "Microsoft sign-in returned. Waiting for the Windows desktop…",
        )),
        "[vpn-rdp-entra] browser-launch-failed" => {
            Some(DesktopEvent::StartupFailed(DesktopFailure::Entra(
                "Could not open a web browser. Check the GNOME default browser, then try again.",
            )))
        }
        "[vpn-rdp-entra] browser-timeout" => Some(DesktopEvent::StartupFailed(
            DesktopFailure::Entra("Microsoft sign-in timed out. Choose Connect RDP to try again."),
        )),
        "[vpn-rdp-entra] browser-denied" => {
            Some(DesktopEvent::StartupFailed(DesktopFailure::Entra(
                "Microsoft sign-in was cancelled or denied. The VPN is still connected.",
            )))
        }
        crate::rdp_ui::BROWSER_REDIRECT_PROMPT => {
            Some(DesktopEvent::StartupFailed(DesktopFailure::BrowserPrompt))
        }
        "[freerdp:tls_verify_certificate] No certificate stored, automatically denying." => {
            Some(DesktopEvent::CertificateDenied)
        }
        _ if line.ends_with("certificate not trusted, aborting.") => {
            Some(DesktopEvent::CertificateDenied)
        }
        _ if line.starts_with("[freerdp:gdi_init_ex] Local framebuffer format ") => {
            Some(DesktopEvent::DesktopReady)
        }
        _ if is_logon(line) => Some(DesktopEvent::SignedIn),
        _ => freerdp_startup_failure(line).map(DesktopEvent::StartupFailed),
    }
}

fn freerdp_startup_failure(line: &str) -> Option<DesktopFailure> {
    let (_, message) = line.strip_prefix("[freerdp:")?.split_once("] ")?;
    let entra_failure = match message {
        "aad-auth-helper: navigate failed: invalid_redirect"
        | "[aad-auth] authentication failed, could not find code parameter" => {
            Some("FreeRDP could not verify the Microsoft sign-in response. Try Connect RDP again.")
        }
        "aad-auth-helper: hello handshake failed" => {
            Some("FreeRDP could not start its Microsoft sign-in helper.")
        }
        "access token request failed" | "nonce request failed" => {
            Some("FreeRDP could not complete its request to Microsoft sign-in.")
        }
        message if message.starts_with("Server unwilling to provide access token") => {
            Some("Microsoft declined the Remote Desktop sign-in token request.")
        }
        _ => None,
    };
    if let Some(message) = entra_failure {
        return Some(DesktopFailure::Entra(message));
    }

    let (name, _) = message.split_once(" [0x")?;
    let message = match name {
        "ERRCONNECT_AUTHENTICATION_FAILED"
        | "ERRCONNECT_LOGON_FAILURE"
        | "ERRCONNECT_WRONG_PASSWORD" => {
            "Remote Desktop sign-in failed. Check the Windows account and sign-in method."
        }
        "ERRCONNECT_ACCESS_DENIED"
        | "ERRCONNECT_INSUFFICIENT_PRIVILEGES"
        | "ERRCONNECT_LOGON_TYPE_NOT_GRANTED"
        | "ERRINFO_SERVER_DENIED_CONNECTION"
        | "ERRINFO_SERVER_INSUFFICIENT_PRIVILEGES" => {
            "Remote Desktop access was denied during sign-in."
        }
        "ERRCONNECT_DNS_ERROR" | "ERRCONNECT_DNS_NAME_NOT_FOUND" => {
            "FreeRDP could not resolve the Remote Desktop server name."
        }
        "ERRCONNECT_CONNECT_FAILED"
        | "ERRCONNECT_CONNECT_TRANSPORT_FAILED"
        | "ERRCONNECT_MCS_CONNECT_INITIAL_ERROR" => {
            "The connection to the Windows desktop was interrupted during startup."
        }
        "ERRCONNECT_TLS_CONNECT_FAILED" => {
            "FreeRDP could not establish a secure connection to Windows."
        }
        "ERRCONNECT_SECURITY_NEGO_CONNECT_FAILED" => {
            "FreeRDP and Windows could not agree on the connection security settings."
        }
        "ERRCONNECT_CONNECT_CANCELLED" => "Remote Desktop startup was cancelled.",
        _ => return None,
    };
    Some(DesktopFailure::FreeRdp(message))
}

fn freerdp_exit_message(exit: Option<ExitStatus>) -> String {
    match exit.and_then(|status| status.code()) {
        Some(128) => "FreeRDP rejected the Remote Desktop launch options.".into(),
        Some(code) => format!(
            "FreeRDP closed before opening the Windows desktop (exit code {code}). The VPN is still connected."
        ),
        None => match exit.and_then(|status| status.signal()) {
            Some(signal) => {
                format!("FreeRDP was stopped before the desktop opened (signal {signal}).")
            }
            None => {
                "FreeRDP closed before opening the Windows desktop. The VPN is still connected."
                    .into()
            }
        },
    }
}

fn is_logon(line: &str) -> bool {
    line.strip_prefix("[freerdp:client_common_save_session_info] ")
        .is_some_and(|message| {
            ["Logon Info V1 [", "Logon Info V2 [", "Logon Plain Notify ["]
                .iter()
                .any(|kind| message.starts_with(kind))
                && !message.contains("<INVALID DATA>")
        })
}

struct SavedSignIn {
    password: Zeroizing<String>,
    seed: Option<keyring::Seed>,
}

impl SavedSignIn {
    fn credential(
        self,
        status: &Mutex<State>,
        cancelled: impl Fn() -> bool,
    ) -> Result<Zeroizing<String>> {
        let Some(seed) = self.seed else {
            notify(status, "Signing in with your saved VPN password…");
            return Ok(self.password);
        };
        notify(status, "Preparing a fresh VPN authenticator code…");
        let mut credential = Zeroizing::new(String::with_capacity(self.password.len() + 6));
        credential.push_str(&self.password);
        credential.push_str(&seed.fresh_code(cancelled)?);
        notify(status, "Signing in with your password and a fresh code…");
        Ok(credential)
    }
}

fn saved_sign_in(
    settings: &Settings,
    status: &Mutex<State>,
    cancelled: impl Fn() -> bool + Copy,
    interactive: bool,
) -> Result<(Option<SavedSignIn>, bool, bool)> {
    let profile = &settings.profile;
    let rejected_saved_password = status
        .lock()
        .unwrap()
        .rejected_accounts
        .contains(&settings.password_account());
    ensure_password_prompt_allowed(rejected_saved_password, interactive)?;
    notify(status, "Checking GNOME Keyring for your VPN sign-in…");
    let seed = match keyring::forget(profile, keyring::Kind::VpnPassword)
        .and_then(|()| settings.totp_mode.seed(|| keyring::lookup(profile)))
    {
        Ok(seed) => seed,
        Err(error) if settings.totp_mode == TotpMode::Required => return Err(error),
        Err(error) => {
            eprintln!("GNOME Keyring is unavailable for VPN sign-in: {error:#}");
            notify(
                status,
                "GNOME Keyring is unavailable. Use the manual VPN prompt.",
            );
            return Ok((None, false, true));
        }
    };
    let remembered = if rejected_saved_password || settings.vpn_user.trim().is_empty() {
        None
    } else {
        match keyring::remembered_password(profile, &settings.vpn_user) {
            Ok(remembered) => remembered,
            Err(error) => {
                eprintln!(
                    "Could not read the remembered VPN password from GNOME Keyring: {error:#}"
                );
                None
            }
        }
    };
    let (password, remember_failed, retry_without_prompt) = match remembered {
        Some((password, persistent)) => {
            let failed = !persistent
                && !remember_password_in_keyring(profile, &settings.vpn_user, &password);
            (password, failed, true)
        }
        None if seed.is_none() => return Ok((None, false, true)),
        None => {
            notify(
                status,
                if rejected_saved_password {
                    "The saved password was rejected. Enter a new VPN password."
                } else {
                    "Enter the VPN password to use the saved code."
                },
            );
            let (password, remember) = prompt_password(cancelled)?;
            let failed =
                remember && !remember_password_in_keyring(profile, &settings.vpn_user, &password);
            status
                .lock()
                .unwrap()
                .rejected_accounts
                .remove(&settings.password_account());
            (password, failed, remember && !failed)
        }
    };
    Ok((
        Some(SavedSignIn { password, seed }),
        remember_failed,
        retry_without_prompt,
    ))
}

fn ensure_password_prompt_allowed(rejected: bool, interactive: bool) -> Result<()> {
    ensure!(
        !rejected || interactive,
        "The saved VPN password was rejected. Choose Connect VPN to enter a new password."
    );
    Ok(())
}

fn remember_password_in_keyring(profile: &std::path::Path, user: &str, password: &str) -> bool {
    match keyring::remember_password(profile, user, password) {
        Ok(()) => true,
        Err(error) => {
            eprintln!("Could not remember the VPN password in GNOME Keyring: {error:#}");
            false
        }
    }
}

fn prompt_password(cancelled: impl Fn() -> bool) -> Result<(Zeroizing<String>, bool)> {
    let directory = tempfile::tempdir()?;
    let script = directory.path().join("vpn-password.js");
    std::fs::write(&script, include_str!("vpn-password.js"))?;
    let mut child = Command::new("gjs")
        .arg("-m")
        .arg(script)
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .context("Could not open the VPN password prompt")?;
    let output = child
        .stdout
        .take()
        .context("Could not read the VPN prompt")?;
    ensure!(
        wait_for_sign_in(child, cancelled)?.success(),
        "VPN password prompt failed"
    );
    let mut password = Zeroizing::new(String::new());
    output.take(1027).read_to_string(&mut password)?;
    if !password.ends_with('\n') {
        bail!("VPN sign-in cancelled");
    }
    password.pop();
    let remember = match password.chars().next() {
        Some('0') => false,
        Some('1') => true,
        _ => bail!("The VPN password prompt returned an invalid response"),
    };
    password.remove(0);
    keyring::validate_password(&password)?;
    Ok((password, remember))
}
