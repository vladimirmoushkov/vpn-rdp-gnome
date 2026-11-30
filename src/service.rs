use crate::keyring;
use crate::network::{
    active_tunnel, interface_owns_default, nmcli, probe_destinations, read, verify_path,
};
use crate::profile::Profile;
use crate::{RdpAuth, rdp_command, runtime_dir, stop, valid_host, wait_for_sign_in};
use anyhow::{Context, Result, bail, ensure};
use ipnet::IpNet;
use serde::Deserialize;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

pub const BUS_NAME: &str = "io.github.vladimirmoushkov.VpnRdpGnome";
pub const OBJECT_PATH: &str = "/io/github/vladimirmoushkov/VpnRdpGnome";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    profile: PathBuf,
    host: String,
    #[serde(default)]
    desktop_ip: Option<IpAddr>,
    port: u16,
    vpn_user: String,
    rdp_user: String,
    auth: RdpAuth,
    use_keyring: bool,
    #[serde(default)]
    recover_vpn: bool,
    review_certificate: bool,
    fullscreen: bool,
    multimon: bool,
    clipboard: bool,
    security_keys: bool,
}

impl Settings {
    fn validate(&self) -> Result<()> {
        ensure!(
            self.profile.is_absolute() && self.profile.is_file(),
            "Choose an OpenVPN profile in Preferences"
        );
        validate_target(&self.host, self.desktop_ip, self.port)?;
        Ok(())
    }
}

fn validate_target(host: &str, ip: Option<IpAddr>, port: u16) -> Result<()> {
    ensure!(
        port != 0 && (host.is_empty() || valid_host(host)) && (!host.is_empty() || ip.is_some()),
        "Enter a valid desktop hostname or IP address on the General tab"
    );
    Ok(())
}

fn desktop_target(host: &str, ip: Option<IpAddr>, port: u16) -> Result<(String, Vec<SocketAddr>)> {
    let addresses = match ip {
        Some(ip) => vec![SocketAddr::new(ip, port)],
        None => (host, port).to_socket_addrs().with_context(||
            "The desktop hostname could not be resolved before connecting. Enter its VPN IP on the General tab.")?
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
            .context("Enter a unicast desktop IP address on the General tab")?
            .ip()
            .to_string()
    } else {
        ensure!(
            !addresses.is_empty(),
            "Enter a unicast desktop IP address on the General tab"
        );
        host.to_owned()
    };
    Ok((identity, addresses))
}

#[cfg(test)]
mod target_tests {
    use super::*;

    #[test]
    fn explicit_ip_supplies_the_route_without_resolving_the_rdp_identity() {
        let ip = "10.20.30.40".parse().unwrap();
        let (identity, endpoints) = desktop_target("unresolved.invalid", Some(ip), 3389).unwrap();
        assert_eq!(identity, "unresolved.invalid");
        assert_eq!(endpoints, ["10.20.30.40:3389".parse().unwrap()]);
        assert_eq!(IpNet::from(endpoints[0].ip()).to_string(), "10.20.30.40/32");
    }

    #[test]
    fn vpn_can_route_to_an_ip_without_an_rdp_hostname() {
        let ip = "fd00::123".parse().unwrap();
        assert!(validate_target("", Some(ip), 3389).is_ok());
        let (identity, endpoints) = desktop_target("", Some(ip), 3389).unwrap();
        assert_eq!(identity, "fd00::123");
        assert_eq!(IpNet::from(endpoints[0].ip()).to_string(), "fd00::123/128");
        assert!(desktop_target("", Some("127.0.0.1".parse().unwrap()), 3389).is_err());
    }
}

#[derive(Default)]
struct Manager {
    status: Arc<Mutex<State>>,
}

#[derive(Default)]
struct State {
    session: Option<Session>,
    vpn: &'static str,
    rdp: &'static str,
    message: String,
    window_pid: u32,
}

struct Session {
    commands: mpsc::Sender<DesktopAction>,
    intent: Arc<VpnIntent>,
}

enum DesktopAction {
    Open(Instant),
    Close,
}

struct VpnIntent {
    cancelled: AtomicBool,
    recover: AtomicBool,
}

impl VpnIntent {
    fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed)
    }

    fn recover(&self) -> bool {
        self.recover.load(Ordering::Relaxed)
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

    fn get_window_pid(&self) -> u32 {
        self.status.lock().unwrap().window_pid
    }

    fn connect(&self, config: &str) -> zbus::fdo::Result<()> {
        self.start(config, false)
    }

    fn connect_on_login(&self, config: &str) -> zbus::fdo::Result<()> {
        self.start(config, true)
    }

    fn set_recovery(&self, enabled: bool) {
        let state = self.status.lock().unwrap();
        if let Some(session) = &state.session {
            session.intent.recover.store(enabled, Ordering::Relaxed);
        }
    }

    fn disconnect(&self) {
        let mut state = self.status.lock().unwrap();
        if let Some(session) = &state.session {
            session.intent.cancelled.store(true, Ordering::Relaxed);
            state.vpn = "disconnecting";
            state.message = "Closing the VPN…".into();
        }
    }

    fn open_desktop(&self) -> zbus::fdo::Result<()> {
        self.desktop_action(DesktopAction::Open(Instant::now()))
    }

    fn close_desktop(&self) -> zbus::fdo::Result<()> {
        self.desktop_action(DesktopAction::Close)
    }
}

impl Manager {
    fn start(&self, config: &str, login: bool) -> zbus::fdo::Result<()> {
        let settings: Settings = serde_json::from_str(config).map_err(|_| {
            zbus::fdo::Error::InvalidArgs("Invalid VPN or Remote Desktop settings".into())
        })?;
        settings.validate().map_err(dbus_error)?;
        let mut state = self.status.lock().unwrap();
        if state.session.is_some() {
            if login {
                return Ok(());
            }
            return Err(zbus::fdo::Error::Failed(
                "VPN is already starting or connected".into(),
            ));
        }
        let (commands, receiver) = mpsc::channel();
        let intent = Arc::new(VpnIntent {
            cancelled: AtomicBool::new(false),
            recover: AtomicBool::new(settings.recover_vpn),
        });
        state.session = Some(Session {
            commands,
            intent: intent.clone(),
        });
        state.vpn = "connecting";
        state.message = if login {
            "Waiting for the network before VPN sign-in…"
        } else {
            "Preparing the split-tunnel VPN…"
        }
        .into();
        let status = self.status.clone();
        std::thread::spawn(move || {
            let result = run_session(&settings, &status, receiver, &intent, login);
            let mut state = status.lock().unwrap();
            state.session = None;
            state.vpn = "off";
            state.rdp = "closed";
            state.window_pid = 0;
            state.message = match result {
                Ok(()) => "VPN disconnected".into(),
                Err(_) if intent.cancelled() => "VPN disconnected".into(),
                Err(error) => error.to_string(),
            };
        });
        Ok(())
    }

    fn desktop_action(&self, action: DesktopAction) -> zbus::fdo::Result<()> {
        let mut state = self.status.lock().unwrap();
        if let Some(session) = &state.session
            && state.vpn == "connected"
        {
            let opening = matches!(action, DesktopAction::Open(_));
            if opening && state.rdp != "closed" {
                return Err(zbus::fdo::Error::Failed(
                    "Remote Desktop is already opening or open".into(),
                ));
            }
            session
                .commands
                .send(action)
                .map_err(|_| zbus::fdo::Error::Failed("VPN is closing".into()))?;
            if opening {
                state.rdp = "opening";
                state.message = "Checking the route to Remote Desktop…".into();
            }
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
    let _connection = zbus::blocking::connection::Builder::session()?
        .name(BUS_NAME)?
        .serve_at(OBJECT_PATH, manager)?
        .build()?;
    let stopping = Arc::new(AtomicBool::new(false));
    let flag = stopping.clone();
    ctrlc::set_handler(move || flag.store(true, Ordering::Relaxed))?;
    while !stopping.load(Ordering::Relaxed) {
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

fn notify(status: &Mutex<State>, message: impl Into<String>) {
    status.lock().unwrap().message = message.into();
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
    signed_in: Arc<AtomicBool>,
}

impl Drop for RemoteDesktop {
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_none() {
            stop(&mut self.child);
        }
    }
}

fn run_session(
    settings: &Settings,
    status: &Mutex<State>,
    receiver: mpsc::Receiver<DesktopAction>,
    intent: &VpnIntent,
    login: bool,
) -> Result<()> {
    let (identity, destinations) =
        desktop_target(&settings.host, settings.desktop_ip, settings.port)?;
    let vpn_routes: Vec<_> = destinations
        .iter()
        .map(|address| IpNet::from(address.ip()))
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect();
    let mut recovering = false;
    let mut retry_at = Instant::now();
    loop {
        let background = login || recovering;
        let cancelled = || intent.cancelled() || (recovering && !intent.recover());
        if background && !wait_for_uplink(retry_at, cancelled) {
            return Ok(());
        }
        let vpn = match connect_vpn(settings, &vpn_routes, status, background, cancelled) {
            Ok(Some(tunnel)) => tunnel,
            Ok(None) => {
                retry_at = Instant::now() + Duration::from_secs(5);
                notify(
                    status,
                    "Waiting for the network before signing in to the VPN…",
                );
                continue;
            }
            Err(_) if cancelled() => return Ok(()),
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
            state.rdp = "closed";
            state.message = if recovering {
                "VPN restored. Connect RDP when the Windows PC is available."
            } else {
                "VPN connected. Choose Connect RDP when the Windows PC is available."
            }
            .into();
        }
        let lost = watch_vpn(
            settings,
            &identity,
            &destinations,
            &vpn,
            status,
            &receiver,
            intent,
        )?;
        if !lost {
            return Ok(());
        }
        if !intent.recover() {
            bail!("VPN connection lost. Connect the VPN again when the network is available.");
        }
        {
            let mut state = status.lock().unwrap();
            state.vpn = "recovering";
            state.rdp = "closed";
            state.window_pid = 0;
            state.message = "VPN connection lost. Waiting for the network to recover…".into();
        }
        drop(vpn);
        recovering = true;
        retry_at = Instant::now() + Duration::from_secs(3);
    }
}

fn network_available() -> bool {
    read(nmcli().args(["-t", "-f", "STATE", "general"])).is_ok_and(|output| {
        matches!(
            output.trim(),
            "connected" | "connected (local only)" | "connected (site only)"
        )
    })
}

fn wait_for_uplink(retry_at: Instant, cancelled: impl Fn() -> bool) -> bool {
    let mut check_at = retry_at;
    while !cancelled() {
        if Instant::now() >= check_at {
            if network_available() {
                return true;
            }
            check_at = Instant::now() + Duration::from_secs(3);
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    false
}

struct VpnTunnel {
    profile: Registered,
    interface: String,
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
    cancelled: impl Fn() -> bool + Copy,
) -> Result<Option<VpnTunnel>> {
    let profile = Profile::prepare(
        &settings.profile,
        routes,
        Some(&settings.vpn_user),
        Some(&runtime_dir()?),
    )?;
    profile.import(true)?;
    let profile = Registered(profile);
    let credential = if settings.use_keyring {
        saved_credential(&settings.profile, status, background, cancelled)?
    } else {
        None
    };
    ensure!(!cancelled(), "VPN sign-in cancelled");
    if background && credential.is_none() {
        bail!(
            "Automatic VPN sign-in needs the saved VPN password and TOTP seed. Choose Connect VPN to sign in manually."
        );
    }
    notify(
        status,
        if credential.is_some() {
            "Signing in with the saved VPN credentials…"
        } else {
            "Complete the NetworkManager VPN prompt…"
        },
    );
    let mut command = nmcli();
    command
        .args(["--wait", "90", "connection", "up", "uuid", &profile.0.uuid])
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if credential.is_some() {
        command
            .args(["passwd-file", "/dev/stdin"])
            .stdin(Stdio::piped());
    }
    let mut child = command
        .spawn()
        .context("Could not start NetworkManager VPN sign-in")?;
    if let Some(value) = credential {
        let result = child
            .stdin
            .take()
            .context("Could not create a private VPN password pipe")
            .and_then(|mut pipe| {
                writeln!(pipe, "vpn.secrets.password:{}", *value)
                    .context("Could not send the VPN password")
            });
        if let Err(error) = result {
            stop(&mut child);
            return Err(error);
        }
    }
    let result = wait_for_sign_in(child, cancelled)?;
    if !result.success() && background && !network_available() {
        return Ok(None);
    }
    ensure!(
        result.success(),
        "VPN sign-in failed. Check the connection or credentials, then choose Connect VPN."
    );
    let interface = active_tunnel(&profile.0.uuid)?;
    ensure!(
        !interface_owns_default(&interface)?,
        "The VPN installed a default route and was closed."
    );
    Ok(Some(VpnTunnel { profile, interface }))
}

fn watch_vpn(
    settings: &Settings,
    identity: &str,
    destinations: &[SocketAddr],
    vpn: &VpnTunnel,
    status: &Mutex<State>,
    receiver: &mpsc::Receiver<DesktopAction>,
    intent: &VpnIntent,
) -> Result<bool> {
    let mut desktop: Option<RemoteDesktop> = None;
    while !intent.cancelled() {
        if !vpn.active() {
            set_desktop(status, "closed", "VPN connection lost.");
            return Ok(true);
        }
        ensure!(
            !interface_owns_default(&vpn.interface)?,
            "The VPN installed a default route and was closed."
        );
        if let Some(client) = &mut desktop {
            if let Some(exit) = client.child.try_wait()? {
                let message = if exit.success() {
                    "Remote Desktop closed. The VPN is still connected."
                } else {
                    "Remote Desktop ended. Connect RDP when the Windows PC is available."
                };
                set_desktop(status, "closed", message);
                desktop = None;
            } else if verify_path(client.target, &vpn.interface).is_err() {
                set_desktop(
                    status,
                    "closed",
                    "Remote Desktop closed because its VPN route changed.",
                );
                desktop = None;
            } else if client.signed_in.swap(false, Ordering::Relaxed) {
                set_desktop(status, "signed-in", "Remote Desktop signed in");
            }
        }
        match receiver.recv_timeout(Duration::from_secs(1)) {
            Ok(DesktopAction::Open(requested)) if desktop.is_none() && !intent.cancelled() => {
                // Each manual click authorizes one immediate attempt, on this live tunnel only.
                let result = (|| {
                    ensure!(
                        vpn.active(),
                        "The VPN changed. Connect RDP again when ready."
                    );
                    let target = probe_destinations(destinations.iter().copied(), &vpn.interface)?;
                    ensure!(
                        !intent.cancelled()
                            && vpn.active()
                            && requested.elapsed() < Duration::from_secs(15),
                        "Connect RDP again when the Windows PC is available."
                    );
                    open_desktop(settings, identity, target, &vpn.interface)
                })();
                match result {
                    Ok(client) => {
                        let mut state = status.lock().unwrap();
                        state.window_pid = client.child.id();
                        state.rdp = "open";
                        state.message = match settings.auth {
                            RdpAuth::Classic => "FreeRDP opened. Complete sign-in there.",
                            RdpAuth::Entra => {
                                "Complete Microsoft sign-in in your browser when it opens."
                            }
                        }
                        .into();
                        desktop = Some(client);
                    }
                    Err(error) => set_desktop(status, "closed", error.to_string()),
                }
            }
            Ok(DesktopAction::Open(_)) => (),
            Ok(DesktopAction::Close) => {
                desktop = None;
                set_desktop(
                    status,
                    "closed",
                    "Remote Desktop closed. VPN stays connected.",
                );
            }
            Err(mpsc::RecvTimeoutError::Timeout) => (),
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    Ok(false)
}

fn set_desktop(status: &Mutex<State>, desktop: &'static str, message: impl Into<String>) {
    let mut status = status.lock().unwrap();
    status.rdp = desktop;
    status.message = message.into();
    if desktop == "closed" {
        status.window_pid = 0;
    }
}

fn open_desktop(
    settings: &Settings,
    identity: &str,
    target: SocketAddr,
    tunnel: &str,
) -> Result<RemoteDesktop> {
    ensure!(
        !settings.rdp_user.is_empty(),
        "Add a Remote Desktop username in Preferences"
    );
    verify_path(target, tunnel)?;
    let mut command = rdp_command(
        identity,
        target,
        settings.auth,
        &settings.rdp_user,
        settings.review_certificate,
    )?;
    command.arg("/dynamic-resolution");
    if settings.fullscreen {
        command.arg("/f");
    }
    if settings.multimon {
        command.arg("/multimon");
    }
    if settings.clipboard {
        command.arg("+clipboard");
    }
    if settings.security_keys {
        command.args(["/tune:FreeRDP_RedirectWebAuthN:TRUE", "/smartcard"]);
    }
    // Keep account and browser details out of the journal. Retain only the login signal.
    let mut child = command
        .arg("/log-level:INFO")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context("Could not launch FreeRDP")?;
    let output = child.stdout.take().context("Could not monitor FreeRDP")?;
    let signed_in = Arc::new(AtomicBool::new(false));
    let flag = signed_in.clone();
    std::thread::spawn(move || {
        let mut output = BufReader::new(output);
        let mut line = Zeroizing::new(Vec::new());
        while output
            .by_ref()
            .take(16_384)
            .read_until(b'\n', &mut line)
            .is_ok_and(|n| n != 0)
        {
            if std::str::from_utf8(&line).is_ok_and(is_logon) {
                flag.store(true, Ordering::Relaxed);
            }
            zeroize::Zeroize::zeroize(&mut *line);
        }
    });
    Ok(RemoteDesktop {
        child,
        target,
        signed_in,
    })
}

fn is_logon(line: &str) -> bool {
    line.split_once("[client_common_save_session_info]: ")
        .is_some_and(|(_, message)| {
            ["Logon Info V1 [", "Logon Info V2 [", "Logon Plain Notify ["]
                .iter()
                .any(|kind| message.starts_with(kind))
                && !message.contains("<INVALID DATA>")
        })
}

fn saved_credential(
    profile: &Path,
    status: &Mutex<State>,
    background: bool,
    cancelled: impl Fn() -> bool + Copy,
) -> Result<Option<Zeroizing<String>>> {
    let (seed, password) = match (keyring::lookup(profile), keyring::password(profile)) {
        (Ok(seed), Ok(password)) => (seed, password),
        _ => {
            notify(
                status,
                "GNOME Keyring is unavailable. Use the manual VPN prompt.",
            );
            return Ok(None);
        }
    };
    let Some(seed) = seed else {
        return Ok(None);
    };
    let password = match password {
        Some(password) => password,
        None if background => return Ok(None),
        None => {
            notify(status, "Enter the VPN password to use the saved code");
            prompt_password(cancelled)?
        }
    };
    // Reserve space before copying secrets so appending a code cannot reallocate the password.
    let mut credential = Zeroizing::new(String::with_capacity(password.len() + 6));
    credential.push_str(&password);
    drop(password);
    credential.push_str(&seed.fresh_code(cancelled)?);
    Ok(Some(credential))
}

fn prompt_password(cancelled: impl Fn() -> bool) -> Result<Zeroizing<String>> {
    let directory = tempfile::tempdir()?;
    let script = directory.path().join("vpn-password.js");
    std::fs::write(&script, include_str!("vpn-password.js"))?;
    let mut child = Command::new("gjs")
        .arg("-m")
        .arg(script)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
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
    output.take(1026).read_to_string(&mut password)?;
    if !password.ends_with('\n') {
        bail!("VPN sign-in cancelled");
    }
    password.pop();
    keyring::validate_password(&password)?;
    Ok(password)
}
