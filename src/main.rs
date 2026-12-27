mod keyring;
mod network;
mod profile;
mod rdp_ui;
mod service;
mod sharing;
mod vpn_sign_in;

use anyhow::{Context, Result, bail, ensure};
use clap::{Args, Parser, Subcommand, ValueEnum};
use ipnet::IpNet;
use network::{active_tunnel, default_routes, find_destination, nmcli, read, verify_path};
use profile::Profile;
use std::net::{IpAddr, SocketAddr};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

#[derive(Parser)]
#[command(version, about = "Check an OpenVPN path to one Remote Desktop target")]
struct Cli {
    #[command(subcommand)]
    command: Action,
}

#[derive(Subcommand)]
enum Action {
    /// Check Linux dependencies and FreeRDP capabilities locally.
    Doctor {
        /// Report independent local checks as booleans without paths or command output.
        #[arg(long)]
        json: bool,
    },
    /// Run the GNOME extension's per-user session service.
    Serve,
    /// Manage private credentials in GNOME Keyring.
    Keyring {
        #[command(subcommand)]
        action: keyring::Action,
    },
    /// Validate an original .ovpn with the NetworkManager importer, without connecting.
    ImportCheck(ImportArgs),
    /// Check a local folder for drive redirection without connecting.
    FolderCheck { folder: String },
    /// Validate and normalize a split-tunnel route, without connecting.
    RouteCheck { subnet: String },
    /// Sign in once using a temporary split-tunnel profile and check the RDP TCP port.
    VpnCheck {
        #[command(flatten)]
        import: ImportArgs,
        #[arg(long)]
        host: String,
        #[arg(long, default_value_t = 3389, value_parser = clap::value_parser!(u16).range(1..))]
        port: u16,
        /// Prompt for the VPN password in the current terminal.
        #[arg(long)]
        terminal: bool,
        /// Also start FreeRDP after the VPN route and port pass.
        #[arg(long, requires = "rdp_user")]
        rdp_auth: Option<RdpAuth>,
        /// RDP username or Entra UPN. FreeRDP handles interactive authentication.
        #[arg(long, requires = "rdp_auth")]
        rdp_user: Option<String>,
        /// Show a native prompt for an untrusted server certificate.
        #[arg(long, requires = "rdp_auth")]
        review_certificate: bool,
    },
}

#[derive(Args)]
struct ImportArgs {
    #[arg(long, value_name = "FILE")]
    profile: PathBuf,
    /// Explicit VPN destination prefix in CIDR or dotted IPv4 netmask form. Repeat as needed.
    #[arg(long, required = true, value_name = "SUBNET", value_parser = profile::parse_split_route)]
    allow_route: Vec<IpNet>,
    /// OpenVPN username, when required by the profile.
    #[arg(long)]
    vpn_user: Option<String>,
}

impl ImportArgs {
    fn prepare(&self, runtime: Option<&std::path::Path>) -> Result<Profile> {
        Profile::prepare(
            &self.profile,
            &self.allow_route,
            self.vpn_user.as_deref(),
            runtime,
        )
    }
}

#[derive(Clone, Copy, ValueEnum, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
enum RdpAuth {
    Classic,
    Entra,
}

const FREERDP_CLIENTS: &[&str] = &["sdl-freerdp3", "sdl-freerdp", "xfreerdp3", "xfreerdp"];
const PACKAGED_ENTRA_HELPER: &str = "/usr/lib/vpn-rdp-gnome/freerdp-xdg-aad-helper";
const ENTRA_HELPERS: &[&str] = &[
    "WITH_XDG_AAD_AUTH_HELPER",
    "WITH_WEBVIEW_AAD_AUTH_HELPER",
    "WITH_QT_AAD_AUTH_HELPER",
];
static CANCELLED: AtomicBool = AtomicBool::new(false);

fn stop(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

fn wait_for_sign_in(mut child: Child, cancelled: impl Fn() -> bool) -> Result<ExitStatus> {
    loop {
        if cancelled() {
            stop(&mut child);
            bail!("VPN sign-in cancelled");
        }
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn freerdp() -> Result<(&'static str, String, String)> {
    for &client in FREERDP_CLIENTS {
        if let Ok(version) = read(Command::new(client).arg("/version")) {
            if !supported_freerdp(&version) {
                continue;
            }
            let config = read(Command::new(client).arg("/buildconfig"))?;
            return Ok((client, version.trim().to_owned(), config));
        }
    }
    bail!("Install FreeRDP 3.33.1 or newer before opening Remote Desktop");
}

fn supported_freerdp(output: &str) -> bool {
    let release = output.lines().find_map(|line| {
        line.trim()
            .strip_prefix("This is FreeRDP version ")?
            .split_whitespace()
            .next()
    });
    let Some(release) = release else { return false };
    let components = release
        .split('.')
        .map(str::parse::<u32>)
        .collect::<Result<Vec<_>, _>>();
    matches!(components.as_deref(), Ok([3, minor, patch]) if (*minor, *patch) >= (33, 1))
}

#[cfg(test)]
#[test]
fn only_patched_stable_freerdp_3_is_supported() {
    for version in ["3.32.1", "3.32.2", "3.33.0", "3.33.1-dev", "3.33", "4.0.0"] {
        assert!(!supported_freerdp(&format!(
            "This is FreeRDP version {version}"
        )));
    }
    for version in ["3.33.1", "3.33.2", "3.34.0"] {
        assert!(supported_freerdp(&format!(
            "This is FreeRDP version {version} (revision)\n"
        )));
    }
}

fn feature(config: &str, name: &str) -> bool {
    config.split_whitespace().any(|token| {
        token
            .split_once('=')
            .is_some_and(|(key, value)| key == name && matches!(value, "ON" | "1"))
    })
}

fn entra_helper() -> Option<PathBuf> {
    let local = std::env::var_os("HOME")
        .map(|home| PathBuf::from(home).join(".local/libexec/freerdp/freerdp-xdg-aad-helper"));
    [PathBuf::from(PACKAGED_ENTRA_HELPER)]
        .into_iter()
        .chain(local)
        .find(|path| {
            path.is_file()
                && path
                    .metadata()
                    .is_ok_and(|meta| meta.permissions().mode() & 0o122 == 0o100)
        })
}

fn supports_entra(config: &str, external: bool) -> bool {
    feature(config, "WITH_AAD")
        && (external || ENTRA_HELPERS.iter().any(|helper| feature(config, helper)))
}

fn local_checks() -> serde_json::Value {
    // Keep checking independent components when one is missing. Avoid exposing
    // raw command output, routes or account information in a copied report.
    let network_manager = read(nmcli().args(["-w", "5", "-t", "-f", "RUNNING", "general"]))
        .is_ok_and(|status| status.trim() == "running");
    let routes = default_routes().is_ok_and(|routes| !routes.is_empty());
    let client = freerdp();
    let entra = client
        .as_ref()
        .is_ok_and(|(_, _, config)| supports_entra(config, entra_helper().is_some()));
    serde_json::json!({
        "version": env!("CARGO_PKG_VERSION"),
        "networkManager": network_manager,
        "defaultRoute": routes,
        "freeRdp": client.is_ok(),
        "printing": client.as_ref().is_ok_and(|(_, _, config)| feature(config, "WITH_CUPS")),
        "smartCards": client.as_ref().is_ok_and(|(_, _, config)|
            feature(config, "WITH_PCSC") || feature(config, "WITH_SMARTCARD_PCSC")),
        "entra": entra,
    })
}

#[cfg(test)]
#[test]
fn diagnostics_and_launch_require_aad_and_a_helper() {
    assert!(!supports_entra("WITH_AAD=OFF", true));
    assert!(!supports_entra("WITH_AAD=ON", false));
    assert!(supports_entra("WITH_AAD=ON", true));
    assert!(supports_entra(
        "WITH_AAD=ON WITH_XDG_AAD_AUTH_HELPER=1",
        false
    ));
}

fn doctor() -> Result<()> {
    let nm = read(nmcli().args(["-t", "-f", "RUNNING", "general"]))?;
    ensure!(nm.trim() == "running", "NetworkManager is unavailable");
    println!("NetworkManager: reachable");
    println!("{}", read(Command::new("gjs").arg("--version"))?.trim());
    println!(
        "IPv4/IPv6 default-route snapshot: {} routes",
        default_routes()?.len()
    );
    let (client, version, config) = freerdp()?;
    println!("{client}: {version}");
    for name in ["WITH_WAYLAND", "WITH_AAD"]
        .into_iter()
        .chain(ENTRA_HELPERS.iter().copied())
    {
        println!(
            "  {name}: {}",
            if feature(&config, name) {
                "enabled"
            } else {
                "unavailable"
            }
        );
    }
    if entra_helper().is_some() {
        println!("  External Entra browser helper: available");
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CertificateMode {
    Strict,
    Review,
    Probe,
}

fn rdp_command(
    host: &str,
    target: SocketAddr,
    auth: RdpAuth,
    user: &str,
    certificate_mode: CertificateMode,
    private_entra: bool,
) -> Result<Command> {
    ensure!(valid_host(host), "Enter an RDP hostname or IP address");
    let (client, _, config) = freerdp()?;
    let mut command = Command::new(client);
    let security = match auth {
        RdpAuth::Classic => "nla",
        RdpAuth::Entra => {
            ensure!(
                host.parse::<IpAddr>().is_err(),
                "Entra RDP requires the registered hostname"
            );
            let external = entra_helper();
            ensure!(
                supports_entra(&config, external.is_some()),
                "FreeRDP needs an Entra browser helper"
            );
            if certificate_mode == CertificateMode::Probe {
                // SDL's auth-only mode requires non-empty credentials. This fixed placeholder
                // only passes that local check. AAD is the sole allowed security protocol
                // and the probe's closed input and disabled helper cannot supply an OAuth token.
                command.args([
                    "/p:certificate-review-placeholder",
                    "/azure:auth-helper:/usr/bin/false",
                    "+auth-only",
                    "+force-console-callbacks",
                    "/tune:FreeRDP_CertificateCallbackPreferPEM:FALSE",
                ]);
            } else if let Some(helper) = external {
                let mut option = format!("/azure:auth-helper:{}", helper.display());
                if private_entra && helper == std::path::Path::new(PACKAGED_ENTRA_HELPER) {
                    // FreeRDP uses this printf format in both the authorize and token requests.
                    option.push_str(",avd-token:https%%3A%%2F%%2Flogin.microsoftonline.com%%2Fcommon%%2Foauth2%%2Fnativeclient");
                }
                command.arg(option);
            }
            if certificate_mode != CertificateMode::Probe {
                command.env("VPN_RDP_ENTRA_LOGIN_HINT", user);
            }
            "aad"
        }
    };
    command.args([
        format!("/v:{target}"),
        format!("/server-name:{host}"),
        format!(
            "/u:{}",
            if certificate_mode == CertificateMode::Probe {
                "certificate-probe@example.invalid"
            } else {
                user
            }
        ),
        format!("/sec:{security}"),
        if certificate_mode == CertificateMode::Strict {
            format!("/cert:deny,name:{host}")
        } else {
            format!("/cert:name:{host}")
        },
        "/proxy:ignore".into(),
        "-auto-reconnect".into(),
        "-clipboard".into(),
        // Send physical keys so the Windows input language determines what is typed.
        "/kbd:unicode:off".into(),
    ]);
    Ok(command)
}

fn valid_host(host: &str) -> bool {
    host.parse::<IpAddr>().is_ok()
        || (!host.is_empty()
            && host.len() <= 253
            && host
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b".-_".contains(&byte)))
}

fn launch_rdp(
    host: &str,
    target: SocketAddr,
    auth: RdpAuth,
    user: &str,
    review_certificate: bool,
    profile: &Profile,
    tunnel: &str,
) -> Result<()> {
    verify_path(target, tunnel)?;
    let certificate_mode = if review_certificate {
        CertificateMode::Review
    } else {
        CertificateMode::Strict
    };
    let mut child = rdp_command(host, target, auth, user, certificate_mode, false)?
        .spawn()
        .context("Could not start FreeRDP")?;
    loop {
        if CANCELLED.load(Ordering::Relaxed) {
            stop(&mut child);
            bail!("RDP check cancelled");
        }
        if let Some(status) = child.try_wait()? {
            ensure!(status.success(), "FreeRDP exited with {status}");
            return Ok(());
        }
        let path = active_tunnel(&profile.uuid).and_then(|current| {
            ensure!(current == tunnel, "The active tunnel changed");
            verify_path(target, tunnel)
        });
        if let Err(error) = path {
            stop(&mut child);
            return Err(error).context("Closed FreeRDP after the VPN path changed");
        }
        std::thread::sleep(Duration::from_secs(1));
    }
}

fn vpn_check(
    import: ImportArgs,
    host: &str,
    port: u16,
    terminal: bool,
    rdp: Option<(RdpAuth, &str, bool)>,
) -> Result<()> {
    ctrlc::set_handler(|| CANCELLED.store(true, Ordering::Relaxed))?;
    let baseline = default_routes()?;
    let runtime = runtime_dir()?;
    let profile = import.prepare(Some(&runtime))?;
    profile.verify_server_dns(|| CANCELLED.load(Ordering::Relaxed))?;
    profile.import(true)?;

    let result = (|| {
        let mut cmd = nmcli();
        if terminal {
            cmd.arg("--ask");
        }
        ensure!(!CANCELLED.load(Ordering::Relaxed), "VPN sign-in cancelled");
        let child = cmd
            .args(["--wait", "90", "connection", "up", "uuid", &profile.uuid])
            .spawn()
            .context("Could not request VPN sign-in")?;
        let status = wait_for_sign_in(child, || CANCELLED.load(Ordering::Relaxed))?;
        ensure!(
            default_routes()? == baseline,
            "Taking down the test VPN because a default route changed"
        );
        ensure!(status.success(), "VPN sign-in did not complete ({status})");
        let tunnel = active_tunnel(&profile.uuid)?;
        println!("VPN active on {tunnel}. IPv4 and IPv6 default routes match the baseline.");
        let target = find_destination(host, port, &import.allow_route, &tunnel)?;
        println!("RDP TCP port {target} responded through {tunnel}.");
        if let Some((auth, user, review_certificate)) = rdp {
            launch_rdp(
                host,
                target,
                auth,
                user,
                review_certificate,
                &profile,
                &tunnel,
            )?;
        }
        Ok(())
    })();

    let _ = nmcli()
        .args(["--wait", "10", "connection", "down", "uuid", &profile.uuid])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let cleanup = read(nmcli().args([
        "--wait",
        "10",
        "connection",
        "delete",
        "uuid",
        &profile.uuid,
    ]));
    if let Err(error) = cleanup {
        eprintln!(
            "Could not remove the temporary VPN profile {}: {error}",
            profile.uuid
        );
        result?;
        return Err(error);
    }
    ensure!(
        default_routes()? == baseline,
        "Default routes differ from the baseline after cleanup"
    );
    result
}

fn runtime_dir() -> Result<PathBuf> {
    let runtime = std::env::var_os("VPN_RDP_RUNTIME_DIR")
        .or_else(|| std::env::var_os("XDG_RUNTIME_DIR"))
        .map(PathBuf::from)
        .context("VPN sign-in requires a shared user runtime directory")?;
    ensure!(
        runtime.is_absolute(),
        "The VPN runtime directory must be absolute"
    );
    Ok(runtime)
}

fn main() -> Result<()> {
    match Cli::parse().command {
        Action::Doctor { json: false } => doctor(),
        Action::Doctor { json: true } => {
            println!("{}", local_checks());
            Ok(())
        }
        Action::FolderCheck { folder } => sharing::check_folder(&folder),
        Action::Serve => service::serve(),
        Action::Keyring { action } => keyring::run(action),
        Action::ImportCheck(import) => {
            import.prepare(None)?.import(false)?;
            println!("Original profile accepted. VPN routes limited to the supplied prefixes.");
            Ok(())
        }
        Action::RouteCheck { subnet } => {
            println!("{}", profile::parse_split_route(&subnet)?);
            Ok(())
        }
        Action::VpnCheck {
            import,
            host,
            port,
            terminal,
            rdp_auth,
            rdp_user,
            review_certificate,
        } => vpn_check(
            import,
            &host,
            port,
            terminal,
            rdp_auth
                .zip(rdp_user.as_deref())
                .map(|(auth, user)| (auth, user, review_certificate)),
        ),
    }
}
