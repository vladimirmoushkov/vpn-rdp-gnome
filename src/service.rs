use crate::keyring;
use crate::network::{
    active_tunnel, interface_owns_default, nmcli, probe_destinations, probe_once, read,
    verify_path,
};
use crate::profile::{Profile, parse_split_route};
use crate::vpn_sign_in;
use crate::{
    CertificateMode, RdpAuth, rdp_command, runtime_dir, stop, valid_host, wait_for_sign_in,
};
use anyhow::{Context, Result, bail, ensure};
use ipnet::IpNet;
use serde::Deserialize;
use std::collections::BTreeSet;
use std::io::Read;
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    profile: PathBuf,
    host: String,
    #[serde(default)]
    desktop_ip: Option<IpAddr>,
    #[serde(default)]
    vpn_subnet: String,
    port: u16,
    vpn_user: String,
    rdp_user: String,
    auth: RdpAuth,
    use_keyring: bool,
    #[serde(default)]
    reuse_entra_session: bool,
    #[serde(default)]
    recover_vpn: bool,
    #[serde(default = "enabled_by_default")]
    resume_vpn: bool,
    review_certificate: bool,
    #[serde(default = "enabled_by_default")]
    open_fullscreen: bool,
    multimon: bool,
    clipboard: bool,
    security_keys: bool,
    /// Monitor scale the session runs on; XWayland windows are sized in
    /// native pixels, so the windowed default scales with the desktop.
    #[serde(default)]
    window_scale: Option<f64>,
}

fn enabled_by_default() -> bool {
    true
}

impl Settings {
    fn validate(&self) -> Result<Option<IpNet>> {
        ensure!(
            self.profile.is_absolute() && self.profile.is_file(),
            "Choose an OpenVPN profile in Preferences"
        );
        validate_target(&self.host, self.desktop_ip, self.port)?;
        let subnet = self.vpn_subnet.trim();
        if subnet.is_empty() {
            return Ok(None);
        }
        parse_split_route(subnet).map(Some)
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
mod stall_tests {
    use super::*;

    /// A watch started long enough ago that its grace window has passed.
    fn past_grace() -> (Instant, Instant) {
        let started = Instant::now() - STALL_GRACE - Duration::from_secs(1);
        (started, started + STALL_GRACE + Duration::from_secs(1))
    }

    #[test]
    fn a_success_resets_the_failure_count() {
        let (started, now) = past_grace();
        let mut watch = StallWatch::new(started);
        assert_eq!(watch.observe(false, true, now), StallAction::Wait);
        assert_eq!(watch.observe(false, true, now), StallAction::Wait);
        assert_eq!(watch.observe(true, true, now), StallAction::Healthy);
        assert_eq!(watch.observe(false, true, now), StallAction::Wait);
        assert_eq!(watch.observe(false, true, now), StallAction::Wait);
        assert_eq!(watch.observe(false, true, now), StallAction::Stall);
    }

    #[test]
    fn three_consecutive_failures_stall_the_tunnel() {
        let (started, now) = past_grace();
        let mut watch = StallWatch::new(started);
        assert_eq!(watch.observe(false, true, now), StallAction::Wait);
        assert_eq!(watch.observe(false, true, now), StallAction::Wait);
        assert_eq!(watch.observe(false, true, now), StallAction::Stall);
    }

    #[test]
    fn a_down_underlying_network_is_not_a_stall() {
        let (started, now) = past_grace();
        let mut watch = StallWatch::new(started);
        for _ in 0..10 {
            assert_eq!(watch.observe(false, false, now), StallAction::NetworkProblem);
        }
        // Recovery of the network alone does not instantly condemn the tunnel.
        assert_eq!(watch.observe(false, true, now), StallAction::Wait);
    }

    #[test]
    fn the_grace_period_ignores_early_failures() {
        let now = Instant::now();
        let mut watch = StallWatch::new(now);
        for _ in 0..10 {
            assert_eq!(
                watch.observe(false, true, now + STALL_GRACE / 2),
                StallAction::Wait
            );
        }
        // After the grace window the same failures count.
        assert_eq!(
            watch.observe(false, true, now + STALL_GRACE + Duration::from_secs(1)),
            StallAction::Wait
        );
    }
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
        assert_eq!(
            vpn_routes(&endpoints, None),
            ["10.20.30.40/32".parse().unwrap()]
        );
    }

    #[test]
    fn vpn_can_route_to_an_ip_without_an_rdp_hostname() {
        let ip = "fd00::123".parse().unwrap();
        assert!(validate_target("", Some(ip), 3389).is_ok());
        let (identity, endpoints) = desktop_target("", Some(ip), 3389).unwrap();
        assert_eq!(identity, "fd00::123");
        assert_eq!(
            vpn_routes(&endpoints, None),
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
        assert!(!State::default().rejected_saved_password);
        assert!(ensure_password_prompt_allowed(false, false).is_ok());
        assert!(ensure_password_prompt_allowed(false, true).is_ok());
        assert!(ensure_password_prompt_allowed(true, true).is_ok());
        let error = ensure_password_prompt_allowed(true, false).unwrap_err();
        assert!(error.to_string().contains("Choose Connect VPN"));
    }
}

#[derive(Default)]
struct Manager {
    status: Arc<Mutex<State>>,
}

struct State {
    session: Option<Session>,
    vpn: &'static str,
    rdp: &'static str,
    message: String,
    error: bool,
    rejected_saved_password: bool,
    window_pid: u32,
}

impl Default for State {
    fn default() -> Self {
        Self {
            session: None,
            vpn: "off",
            rdp: "closed",
            message: String::new(),
            error: false,
            rejected_saved_password: false,
            window_pid: 0,
        }
    }
}

struct Session {
    commands: mpsc::Sender<DesktopAction>,
    intent: Arc<VpnIntent>,
}

enum DesktopAction {
    Open(Instant, Option<bool>),
    Close,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum StartMode {
    Vpn,
    Desktop,
    Login,
}

struct VpnIntent {
    cancelled: AtomicBool,
    recover: AtomicBool,
    resume: AtomicBool,
    reuse_entra_session: AtomicBool,
    sleeping: AtomicBool,
    woke: AtomicBool,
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
        self.start(config, StartMode::Vpn)
    }

    fn connect_and_open_desktop(&self, config: &str) -> zbus::fdo::Result<()> {
        self.start(config, StartMode::Desktop)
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
        if !enabled && state.rdp != "opening" {
            drop(state);
            crate::rdp_ui::run_entra_service("stop");
        }
    }

    fn disconnect(&self) {
        let mut state = self.status.lock().unwrap();
        if let Some(session) = &state.session {
            session.intent.cancelled.store(true, Ordering::Relaxed);
            state.vpn = "disconnecting";
            state.message = "Closing the VPN…".into();
            state.error = false;
        }
    }

    fn open_desktop(&self) -> zbus::fdo::Result<()> {
        self.desktop_action(DesktopAction::Open(Instant::now(), None))
    }

    fn open_desktop_in_mode(&self, fullscreen: bool) -> zbus::fdo::Result<()> {
        self.desktop_action(DesktopAction::Open(Instant::now(), Some(fullscreen)))
    }

    fn close_desktop(&self) -> zbus::fdo::Result<()> {
        self.desktop_action(DesktopAction::Close)
    }
}

impl Manager {
    fn start(&self, config: &str, mode: StartMode) -> zbus::fdo::Result<()> {
        let settings: Settings = serde_json::from_str(config).map_err(|_| {
            zbus::fdo::Error::InvalidArgs("Invalid VPN or Remote Desktop settings".into())
        })?;
        let subnet = settings.validate().map_err(dbus_error)?;
        let mut state = self.status.lock().unwrap();
        if state.session.is_some() {
            if mode == StartMode::Login {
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
            resume: AtomicBool::new(settings.resume_vpn),
            reuse_entra_session: AtomicBool::new(settings.reuse_entra_session),
            sleeping: AtomicBool::new(false),
            woke: AtomicBool::new(false),
        });
        state.session = Some(Session {
            commands,
            intent: intent.clone(),
        });
        state.vpn = "connecting";
        state.rdp = "closed";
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
            state.message = message;
            state.error = is_error;
        });
        Ok(())
    }

    fn desktop_action(&self, action: DesktopAction) -> zbus::fdo::Result<()> {
        let mut state = self.status.lock().unwrap();
        if let Some(session) = &state.session
            && state.vpn == "connected"
        {
            let opening = matches!(action, DesktopAction::Open(..));
            if opening && session.intent.sleeping.load(Ordering::SeqCst) {
                return Err(zbus::fdo::Error::Failed(
                    "Wait for the VPN to resume".into(),
                ));
            }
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
                state.error = false;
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
    let mut last_message = String::new();
    let mut last_error = false;
    let mut last_vpn = String::new();
    let mut last_rdp = String::new();
    let mut changed_at = Instant::now();
    let mut reminded = false;
    let mut notification = 0u32;
    while !stopping.load(Ordering::Relaxed) {
        let (message, busy, error, vpn, rdp) = {
            let state = status.lock().unwrap();
            (
                state.message.clone(),
                matches!(state.vpn, "connecting" | "recovering" | "disconnecting")
                    || state.rdp == "opening",
                state.error,
                state.vpn.to_owned(),
                state.rdp.to_owned(),
            )
        };
        let changed = message != last_message || error != last_error;
        if changed {
            changed_at = Instant::now();
            reminded = false;
            last_message = message.clone();
        }
        // Detail messages keep flowing into the menu without a bubble per step.
        // A bubble appears only for a prompt needing action, a VPN phase change,
        // Remote Desktop opening or failing, a new error, the session outcome,
        // or a step stuck long enough to remind about.
        let actionable = ["Enter", "Complete", "Review"]
            .iter()
            .any(|prefix| message.starts_with(prefix));
        let phase = vpn != last_vpn && vpn != "disconnecting";
        let rdp_opened = rdp == "open" && last_rdp != "open";
        let rdp_failed = rdp == "closed" && last_rdp == "opening";
        let last_vpn_was_off = last_vpn.is_empty() || last_vpn == "off";
        let finished = vpn == "off" && !last_vpn_was_off;
        let error_new = error && !last_error;
        let remind = !error
            && busy
            && !reminded
            && changed_at.elapsed() >= Duration::from_secs(20)
            && !actionable;
        last_vpn = vpn;
        last_rdp = rdp;
        if (actionable || phase || rdp_opened || rdp_failed || error_new || finished || remind)
            && !message.is_empty()
        {
            eprintln!(
                "vpn-rdp announce: actionable={actionable} phase={phase} opened={rdp_opened} \
                 failed={rdp_failed} finished={finished} remind={remind} message={message:?}"
            );
            let mut body = message
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;");
            if remind {
                body.push_str("\nThis step is still in progress.");
                reminded = true;
            }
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
            last_error = error;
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
    fullscreen: bool,
    reuse_entra_session: bool,
    entra_socket: Option<PathBuf>,
}

impl DesktopOptions {
    fn new(settings: &Settings, intent: &VpnIntent, fullscreen: bool) -> Self {
        let reuse_entra_session =
            matches!(settings.auth, RdpAuth::Entra) && intent.reuse_entra_session();
        let entra_socket = reuse_entra_session
            .then(crate::rdp_ui::entra_socket)
            .flatten();
        Self {
            fullscreen,
            reuse_entra_session,
            entra_socket,
        }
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
                        notify(status, "Saving the verified Remote Desktop certificate…");
                    }
                }
                Some(DesktopEvent::SignInProgress(message)) if !self.ready => {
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
                        notify_error(status, failure.message());
                    }
                }
                Some(DesktopEvent::DesktopReady | DesktopEvent::SignedIn) => {
                    self.ready |= matches!(event, Some(DesktopEvent::DesktopReady));
                    self.signed_in |= matches!(event, Some(DesktopEvent::SignedIn));
                    if self.ready && !exited {
                        let mut state = status.lock().unwrap();
                        state.window_pid = self.child.id();
                        (state.rdp, state.message) = if self.signed_in {
                            ("signed-in", "Remote Desktop signed in".into())
                        } else {
                            ("open", "Remote Desktop connected".into())
                        };
                        state.error = false;
                    }
                }
                Some(_) => (),
                None => break,
            }
        }
    }

    fn next_stage(&self, settings: &Settings) -> Option<DesktopStage> {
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
    receiver: mpsc::Receiver<DesktopAction>,
    intent: &VpnIntent,
    mode: StartMode,
) -> Result<()> {
    let login = mode == StartMode::Login;
    let mut desktop_deadline =
        (mode == StartMode::Desktop).then(|| Instant::now() + Duration::from_secs(120));
    let (identity, destinations) =
        desktop_target(&settings.host, settings.desktop_ip, settings.port)?;
    let routes = vpn_routes(&destinations, subnet);
    let mut recovering = false;
    let mut resuming = false;
    let mut retry_at = Instant::now();
    loop {
        let background = (login || recovering) && !resuming;
        let interactive = !login && !recovering && !resuming;
        let cancelled = || {
            intent.cancelled()
                || (recovering
                    && !(intent.recover() || (resuming && intent.resume.load(Ordering::Relaxed))))
        };
        if (login || recovering) && !wait_for_uplink(retry_at, cancelled) {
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
                retry_at = Instant::now() + Duration::from_secs(5);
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
                retry_at = Instant::now() + Duration::from_secs(15);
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
            state.rdp = "closed";
            state.message = if vpn.remember_failed {
                "VPN connected. GNOME Keyring could not remember your password."
            } else if recovering {
                "VPN restored. Connect RDP when the Windows PC is available."
            } else {
                "VPN connected. Choose Connect RDP when the Windows PC is available."
            }
            .into();
            state.error = false;
            state.rejected_saved_password = false;
            if desktop_deadline
                .take()
                .is_some_and(|deadline| Instant::now() < deadline)
                && !intent.sleeping.load(Ordering::SeqCst)
                && !intent.woke.load(Ordering::SeqCst)
                && let Some(session) = &state.session
                && session
                    .commands
                    .send(DesktopAction::Open(
                        Instant::now(),
                        Some(settings.open_fullscreen),
                    ))
                    .is_ok()
            {
                state.rdp = "opening";
                state.message = "VPN connected. Checking the route to Remote Desktop…".into();
            }
        }
        let stalled = match watch_vpn(
            settings,
            &identity,
            &destinations,
            &vpn,
            status,
            &receiver,
            intent,
        )? {
            WatchOutcome::Cancelled => return Ok(()),
            WatchOutcome::Stalled => true,
            WatchOutcome::Lost { after_sleep } => {
                resuming = after_sleep && intent.resume.load(Ordering::Relaxed);
                false
            }
        };
        if !stalled && !resuming && !intent.recover() {
            bail!("VPN connection lost. Connect the VPN again when the network is available.");
        }
        if stalled && !intent.recover() {
            bail!("VPN stalled. Connect the VPN again when the network is available.");
        }
        {
            let mut state = status.lock().unwrap();
            state.vpn = "recovering";
            state.rdp = "closed";
            state.window_pid = 0;
            state.message = if stalled {
                "VPN stalled. Reconnecting with a fresh tunnel…"
            } else if resuming {
                "Restoring the VPN after sleep…"
            } else {
                "VPN connection lost. Waiting for the network to recover…"
            }
            .into();
            state.error = false;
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

/// Watches the tunnel data plane while NetworkManager still reports it
/// active. A tunnel whose probes keep failing with the underlying network
/// up is stalled: tear it down and let the recovery loop rebuild it.
const STALL_PROBE_INTERVAL: Duration = Duration::from_secs(15);
const STALL_GRACE: Duration = Duration::from_secs(30);
const STALL_FAILURES: u32 = 3;

#[derive(Debug, PartialEq)]
enum StallAction {
    Healthy,
    Wait,
    NetworkProblem,
    Stall,
}

#[derive(Debug)]
struct StallWatch {
    failures: u32,
    started: Instant,
}

impl StallWatch {
    fn new(now: Instant) -> Self {
        StallWatch { failures: 0, started: now }
    }

    fn observe(&mut self, probe_ok: bool, network_up: bool, now: Instant) -> StallAction {
        if probe_ok {
            self.failures = 0;
            return StallAction::Healthy;
        }
        if !network_up {
            // The underlying network owns this failure; recovery waits for it.
            self.failures = 0;
            return StallAction::NetworkProblem;
        }
        if now.duration_since(self.started) < STALL_GRACE {
            return StallAction::Wait;
        }
        self.failures += 1;
        if self.failures >= STALL_FAILURES {
            StallAction::Stall
        } else {
            StallAction::Wait
        }
    }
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
        credential_with_saved_code(settings, status, cancelled, interactive)?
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
    let used_saved_code = saved_sign_in.is_some();
    let credential = if let Some((password, seed)) = saved_sign_in {
        notify(status, "Preparing a fresh VPN authenticator code…");
        let mut credential = Zeroizing::new(String::with_capacity(password.len() + 6));
        credential.push_str(&password);
        credential.push_str(&seed.fresh_code(cancelled)?);
        Some(credential)
    } else {
        None
    };
    notify(
        status,
        if credential.is_some() {
            "Signing in with your password and a fresh code…"
        } else {
            "Complete the NetworkManager VPN prompt…"
        },
    );
    let result = vpn_sign_in::activate(&profile.0.uuid, credential, cancelled);
    if result.is_err() && background && retry_without_prompt && !cancelled() && !network_available()
    {
        return Ok(None);
    }
    if let Err(error) = result {
        let mut message = error.to_string();
        if error.is::<vpn_sign_in::CredentialsRejected>() && used_saved_code {
            status.lock().unwrap().rejected_saved_password = true;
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
    Stalled,
}

fn watch_vpn(
    settings: &Settings,
    identity: &str,
    destinations: &[SocketAddr],
    vpn: &VpnTunnel,
    status: &Mutex<State>,
    receiver: &mpsc::Receiver<DesktopAction>,
    intent: &VpnIntent,
) -> Result<WatchOutcome> {
    let mut desktop: Option<RemoteDesktop> = None;
    let mut wake_deadline = None;
    let mut watch = StallWatch::new(Instant::now());
    let mut next_probe = Instant::now() + STALL_PROBE_INTERVAL;
    while !intent.cancelled() {
        if intent.sleeping.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(200));
            continue;
        }
        if intent.woke.swap(false, Ordering::SeqCst) {
            // Give the rebuilt path a fresh grace period before judging it.
            watch = StallWatch::new(Instant::now());
            wake_deadline = Some(Instant::now() + Duration::from_secs(30));
            while let Ok(action) = receiver.try_recv() {
                if matches!(action, DesktopAction::Close) {
                    desktop = None;
                }
            }
            if desktop.as_ref().is_some_and(|client| !client.ready) {
                desktop = None;
            }
            if desktop.is_none() {
                set_desktop(
                    status,
                    "closed",
                    "VPN awake. Choose Connect RDP when the Windows PC is available.",
                    false,
                );
            }
        }
        if !vpn.active() {
            set_desktop(status, "closed", "VPN connection lost.", true);
            return Ok(WatchOutcome::Lost {
                after_sleep: wake_deadline.is_some_and(|deadline| Instant::now() < deadline),
            });
        }
        ensure!(
            !interface_owns_default(&vpn.interface)?,
            "The VPN installed a default route and was closed."
        );
        if Instant::now() >= next_probe {
            next_probe = Instant::now() + STALL_PROBE_INTERVAL;
            let healthy = destinations
                .iter()
                .any(|target| probe_once(*target, &vpn.interface));
            match watch.observe(healthy, network_available(), Instant::now()) {
                StallAction::Healthy | StallAction::Wait => (),
                StallAction::NetworkProblem => {
                    set_desktop(status, "closed", "VPN connection lost.", true);
                    return Ok(WatchOutcome::Lost {
                        after_sleep: wake_deadline.is_some_and(|d| Instant::now() < d),
                    });
                }
                StallAction::Stall => {
                    set_desktop(
                        status,
                        "closed",
                        "VPN stalled. Reconnecting with a fresh tunnel…",
                        true,
                    );
                    return Ok(WatchOutcome::Stalled);
                }
            }
        }
        if let Some(client) = &mut desktop {
            if verify_path(client.target, &vpn.interface).is_err() {
                set_desktop(
                    status,
                    "closed",
                    "Remote Desktop closed because its VPN route changed.",
                    true,
                );
                desktop = None;
            } else {
                let exit = client.child.try_wait()?;
                client.update(status, exit.is_some());
                if exit.is_some() || (client.certificate_denied && !client.ready) {
                    let target = client.target;
                    if let Some(stage) = client.next_stage(settings)
                        && !intent.cancelled()
                        && !intent.sleeping.load(Ordering::SeqCst)
                        && !intent.woke.load(Ordering::SeqCst)
                    {
                        let options = client.options.clone();
                        desktop = None;
                        match open_desktop(
                            settings,
                            identity,
                            target,
                            &vpn.interface,
                            stage,
                            options,
                        ) {
                            Ok(client) => {
                                notify(status, desktop_start_message(settings, stage));
                                desktop = Some(client);
                            }
                            Err(error) => {
                                set_desktop(status, "closed", error.to_string(), true);
                            }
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
                        set_desktop(status, "closed", message, failed);
                        desktop = None;
                    }
                }
            }
        }
        match receiver.recv_timeout(Duration::from_secs(1)) {
            Ok(DesktopAction::Open(requested, fullscreen))
                if desktop.is_none() && !intent.cancelled() =>
            {
                // Each manual click authorizes one immediate attempt, on this live tunnel only.
                let result = (|| {
                    ensure!(
                        vpn.active(),
                        "The VPN changed. Connect RDP again when ready."
                    );
                    let target = probe_destinations(destinations.iter().copied(), &vpn.interface)?;
                    ensure!(
                        !intent.cancelled()
                            && !intent.sleeping.load(Ordering::SeqCst)
                            && !intent.woke.load(Ordering::SeqCst)
                            && vpn.active()
                            && requested.elapsed() < Duration::from_secs(15),
                        "Connect RDP again when the Windows PC is available."
                    );
                    open_desktop(
                        settings,
                        identity,
                        target,
                        &vpn.interface,
                        DesktopStage::Connect,
                        DesktopOptions::new(
                            settings,
                            intent,
                            fullscreen.unwrap_or(settings.open_fullscreen),
                        ),
                    )
                })();
                match result {
                    Ok(client) => {
                        notify(status, desktop_start_message(settings, client.stage));
                        desktop = Some(client);
                    }
                    Err(error) => set_desktop(status, "closed", error.to_string(), true),
                }
            }
            Ok(DesktopAction::Open(..)) => (),
            Ok(DesktopAction::Close) => {
                desktop = None;
                set_desktop(
                    status,
                    "closed",
                    "Remote Desktop closed. VPN stays connected.",
                    false,
                );
            }
            Err(mpsc::RecvTimeoutError::Timeout) => (),
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    Ok(WatchOutcome::Cancelled)
}

fn set_desktop(
    status: &Mutex<State>,
    desktop: &'static str,
    message: impl Into<String>,
    error: bool,
) {
    let mut status = status.lock().unwrap();
    status.rdp = desktop;
    status.message = message.into();
    status.error = error;
    if desktop == "closed" {
        status.window_pid = 0;
    }
}

fn desktop_start_message(settings: &Settings, stage: DesktopStage) -> &'static str {
    match (settings.auth, stage) {
        (_, DesktopStage::ReviewCertificate) => "Review the Remote Desktop certificate…",
        (_, DesktopStage::SystemBrowser) => "Opening your browser for Microsoft sign-in…",
        (RdpAuth::Entra, _) => "Connecting to Windows. Waiting for Microsoft sign-in…",
        (RdpAuth::Classic, _) => "Connecting to Windows. Complete any FreeRDP prompts…",
    }
}

fn open_desktop(
    settings: &Settings,
    identity: &str,
    target: SocketAddr,
    tunnel: &str,
    stage: DesktopStage,
    options: DesktopOptions,
) -> Result<RemoteDesktop> {
    ensure!(
        !settings.rdp_user.is_empty(),
        "Add a Remote Desktop username in Preferences"
    );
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
        identity,
        target,
        settings.auth,
        &settings.rdp_user,
        certificate_mode,
        private_entra,
    )?;
    let sdl_config = crate::rdp_ui::sdl_config(&mut command)?;
    command.arg("/dynamic-resolution");
    // The certificate probe shows its own brief window, so give it the same
    // geometry as the real session; otherwise a small default-sized window
    // flashes before authentication finishes.
    if options.fullscreen {
        command.arg("/f");
    } else {
        // Without an explicit size the SDL window opens at FreeRDP's
        // default and dynamic resolution keeps it there. 720p is the
        // smallest comfortable windowed desktop; fractional scaling
        // makes XWayland measure windows in native pixels, so the
        // shell-reported scale keeps the apparent size constant.
        let scale = settings.window_scale.unwrap_or(1.0).clamp(1.0, 4.0);
        command.arg(format!(
            "/size:{}x{}",
            (1280.0 * scale).round() as u32,
            (720.0 * scale).round() as u32
        ));
    }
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
        if settings.clipboard {
            command.arg("+clipboard");
        }
        if settings.security_keys {
            command.args(["/tune:FreeRDP_RedirectWebAuthN:TRUE", "/smartcard"]);
        }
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
    let mut child = launch
        .stdin(if review_probe {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("Could not launch FreeRDP")?;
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
    if let Some(input) = child.stdin.take() {
        let worker_stopped = stopped.clone();
        let endpoint = crate::rdp_ui::CertificateEndpoint {
            host: identity.to_owned(),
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

type SavedSignIn = (Option<(Zeroizing<String>, keyring::Seed)>, bool, bool);

fn credential_with_saved_code(
    settings: &Settings,
    status: &Mutex<State>,
    cancelled: impl Fn() -> bool + Copy,
    interactive: bool,
) -> Result<SavedSignIn> {
    let profile = &settings.profile;
    let rejected_saved_password = status.lock().unwrap().rejected_saved_password;
    ensure_password_prompt_allowed(rejected_saved_password, interactive)?;
    notify(status, "Checking GNOME Keyring for your VPN sign-in…");
    let seed = match keyring::forget(profile, keyring::Kind::VpnPassword)
        .and_then(|()| keyring::lookup(profile))
    {
        Ok(seed) => seed,
        Err(error) => {
            eprintln!("GNOME Keyring is unavailable for VPN sign-in: {error:#}");
            notify(
                status,
                "GNOME Keyring is unavailable. Use the manual VPN prompt.",
            );
            return Ok((None, false, true));
        }
    };
    let Some(seed) = seed else {
        return Ok((None, false, true));
    };
    let remembered = if rejected_saved_password {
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
            status.lock().unwrap().rejected_saved_password = false;
            (password, failed, remember && !failed)
        }
    };
    Ok((
        Some((password, seed)),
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
