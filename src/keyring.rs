use anyhow::{Context, Result, bail, ensure};
use clap::{Subcommand, ValueEnum};
use data_encoding::{BASE32_NOPAD, HEXUPPER};
use hmac::{Hmac, Mac};
use sha1::Sha1;
use sha2::{Digest, Sha256, Sha512};
use std::io::{Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};
use zeroize::Zeroizing;

#[derive(Clone, Copy, ValueEnum)]
pub enum Algorithm {
    Sha1,
    Sha256,
    Sha512,
}

impl Algorithm {
    fn name(self) -> &'static str {
        match self {
            Self::Sha1 => "sha1",
            Self::Sha256 => "sha256",
            Self::Sha512 => "sha512",
        }
    }
}

#[derive(Subcommand)]
pub enum Action {
    /// Read a TOTP seed, VPN password or Windows password from standard input and save it in GNOME Keyring.
    Store {
        #[arg(long)]
        profile: PathBuf,
        /// VPN or Windows username (required with --kind saved-password or rdp-password).
        #[arg(long)]
        user: Option<String>,
        /// Desktop hostname or VPN address (required with --kind rdp-password).
        #[arg(long)]
        desktop: Option<String>,
        #[arg(long, value_enum, default_value_t = Algorithm::Sha1)]
        algorithm: Algorithm,
        #[arg(long, default_value_t = 30, value_parser = clap::value_parser!(u32).range(10..=300))]
        period: u32,
        #[arg(long, value_enum, default_value_t = Kind::TotpSeed)]
        kind: Kind,
    },
    /// Report whether a saved credential is available without returning its value.
    Status {
        #[arg(long)]
        profile: PathBuf,
        /// VPN or Windows username (required with --kind saved-password or rdp-password).
        #[arg(long)]
        user: Option<String>,
        /// Desktop hostname or VPN address (required with --kind rdp-password).
        #[arg(long)]
        desktop: Option<String>,
        #[arg(long, value_enum, default_value_t = Kind::TotpSeed)]
        kind: Kind,
    },
    /// Delete a saved credential for this profile.
    Forget {
        #[arg(long)]
        profile: PathBuf,
        /// VPN or Windows username (required with --kind saved-password or rdp-password).
        #[arg(long)]
        user: Option<String>,
        /// Desktop hostname or VPN address (required with --kind rdp-password).
        #[arg(long)]
        desktop: Option<String>,
        #[arg(long, value_enum, default_value_t = Kind::TotpSeed)]
        kind: Kind,
    },
    /// Forget the VPN password remembered for this profile and account.
    #[command(alias = "forget-session-password")]
    ForgetPassword {
        #[arg(long)]
        profile: PathBuf,
        #[arg(long)]
        user: String,
    },
}

#[derive(Clone, Copy, ValueEnum)]
pub enum Kind {
    TotpSeed,
    VpnPassword,
    #[value(skip)]
    SessionPassword,
    SavedPassword,
    RdpPassword,
}

impl Kind {
    fn key(self) -> &'static str {
        match self {
            Self::TotpSeed => "totp-seed",
            Self::VpnPassword => "vpn-password",
            Self::SessionPassword => "vpn-session-password",
            Self::SavedPassword => "vpn-saved-password",
            Self::RdpPassword => "rdp-password",
        }
    }
}

pub fn run(action: Action) -> Result<()> {
    match action {
        Action::Store {
            profile,
            user,
            desktop,
            algorithm,
            period,
            kind,
        } => {
            if matches!(kind, Kind::RdpPassword) {
                let (desktop, user) = rdp_fields(desktop.as_deref(), user.as_deref())?;
                let mut input = Zeroizing::new(String::new());
                std::io::stdin().take(4097).read_to_string(&mut input)?;
                let password = rdp_password_input(input)?;
                remember_rdp_password(&profile, desktop, user, &password)?;
                println!("Saved in GNOME Keyring");
                return Ok(());
            }
            if matches!(kind, Kind::SavedPassword) {
                let user = password_user(user.as_deref())?;
                let mut input = Zeroizing::new(String::new());
                std::io::stdin().take(4097).read_to_string(&mut input)?;
                let password = password_input(input)?;
                remember_password(&profile, user, &password)?;
                println!("Saved in GNOME Keyring");
                return Ok(());
            }
            ensure!(
                matches!(kind, Kind::TotpSeed),
                "Enter the VPN password at sign-in. Use Forget to remove a password saved by an older release."
            );
            let mut input = Zeroizing::new(String::new());
            std::io::stdin().take(4097).read_to_string(&mut input)?;
            ensure!(input.len() <= 4096, "Credential is too long");
            let key = decode(&input)?;
            let encoded = Zeroizing::new(BASE32_NOPAD.encode(&key));
            let value = Zeroizing::new(format!("{}:{period}:{}", algorithm.name(), *encoded));
            forget(&profile, Kind::VpnPassword)?;
            store(tool("store", &profile, kind)?, value.as_bytes())?;
            println!("Saved in GNOME Keyring");
        }
        Action::Status {
            profile,
            user,
            desktop,
            kind,
        } => {
            let saved = if matches!(kind, Kind::SavedPassword) {
                remembered_password(&profile, password_user(user.as_deref())?)?.is_some()
            } else if matches!(kind, Kind::RdpPassword) {
                let (desktop, user) = rdp_fields(desktop.as_deref(), user.as_deref())?;
                rdp_password(&profile, desktop, user)?.is_some()
            } else {
                value(&profile, kind)?.is_some()
            };
            println!("{}", if saved { "saved" } else { "unavailable" });
        }
        Action::Forget {
            profile,
            user,
            desktop,
            kind,
        } => {
            if matches!(kind, Kind::SavedPassword) {
                forget_password_entry(&profile, password_user(user.as_deref())?, kind)?;
            } else if matches!(kind, Kind::RdpPassword) {
                let (desktop, user) = rdp_fields(desktop.as_deref(), user.as_deref())?;
                forget_rdp_password(&profile, desktop, user)?;
            } else {
                forget(&profile, kind)?;
            }
            println!("Saved credential removed");
        }
        Action::ForgetPassword { profile, user } => {
            forget_remembered_password(&profile, &user)?;
            println!("Remembered VPN password removed");
        }
    }
    Ok(())
}

fn password_user(user: Option<&str>) -> Result<&str> {
    let user = user.unwrap_or_default();
    ensure!(
        !user.trim().is_empty(),
        "Pass a non-empty --user with --kind saved-password"
    );
    Ok(user)
}

fn rdp_fields<'a>(desktop: Option<&'a str>, user: Option<&'a str>) -> Result<(&'a str, &'a str)> {
    let desktop = desktop.unwrap_or_default().trim();
    let user = user.unwrap_or_default().trim();
    ensure!(
        !desktop.is_empty() && !user.is_empty(),
        "Pass non-empty --desktop and --user with --kind rdp-password"
    );
    Ok((desktop, user))
}

fn trim_password_input(mut input: Zeroizing<String>) -> Result<Zeroizing<String>> {
    ensure!(input.len() <= 4096, "Credential is too long");
    if input.ends_with('\n') {
        input.pop();
        if input.ends_with('\r') {
            input.pop();
        }
    }
    Ok(input)
}

fn password_input(input: Zeroizing<String>) -> Result<Zeroizing<String>> {
    let input = trim_password_input(input)?;
    validate_password(&input)?;
    Ok(input)
}

fn rdp_password_input(input: Zeroizing<String>) -> Result<Zeroizing<String>> {
    let input = trim_password_input(input)?;
    validate_rdp_password(&input)?;
    Ok(input)
}

fn store(mut command: Command, value: &[u8]) -> Result<()> {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .context("Could not contact GNOME Keyring")?;
    let written = child
        .stdin
        .take()
        .context("Could not open the keyring input pipe")?
        .write_all(value);
    let output = child
        .wait_with_output()
        .context("Could not finish saving to GNOME Keyring")?;
    if !output.status.success() {
        return Err(tool_error(
            "GNOME Keyring could not save the credential",
            &output.stderr,
        ));
    }
    written.context("Could not write to GNOME Keyring")?;
    Ok(())
}

fn password_tool(action: &str, profile: &Path, user: &str, kind: Kind) -> Result<Command> {
    let mut command = tool(action, profile, kind)?;
    let account = format!("{:x}", Sha256::digest(user.as_bytes()));
    command.args(["account", &account]);
    Ok(command)
}

fn rdp_tool(action: &str, profile: &Path, desktop: &str, user: &str) -> Result<Command> {
    let mut command = tool(action, profile, Kind::RdpPassword)?;
    let desktop = format!(
        "{:x}",
        Sha256::digest(desktop.trim().to_ascii_lowercase().as_bytes())
    );
    let account = format!(
        "{:x}",
        Sha256::digest(user.trim().to_lowercase().as_bytes())
    );
    command.args(["desktop", &desktop, "account", &account]);
    Ok(command)
}

pub fn rdp_password(
    profile: &Path,
    desktop: &str,
    user: &str,
) -> Result<Option<Zeroizing<String>>> {
    let Some(value) = read_value(rdp_tool("lookup", profile, desktop, user)?)? else {
        return Ok(None);
    };
    let value = std::str::from_utf8(&value).context("Invalid saved Windows password")?;
    let value = value.strip_suffix('\n').unwrap_or(value);
    validate_rdp_password(value)?;
    Ok(Some(Zeroizing::new(value.to_owned())))
}

pub fn remember_rdp_password(
    profile: &Path,
    desktop: &str,
    user: &str,
    password: &str,
) -> Result<()> {
    validate_rdp_password(password)?;
    store(
        rdp_tool("store", profile, desktop, user)?,
        password.as_bytes(),
    )
}

pub fn forget_rdp_password(profile: &Path, desktop: &str, user: &str) -> Result<()> {
    if read_value(rdp_tool("lookup", profile, desktop, user)?)?.is_some() {
        let result = rdp_tool("clear", profile, desktop, user)?.output()?;
        let removed = result.status.success()
            || read_value(rdp_tool("lookup", profile, desktop, user)?)?.is_none();
        if !removed {
            return Err(tool_error(
                "GNOME Keyring could not remove the saved Windows password",
                &result.stderr,
            ));
        }
    }
    Ok(())
}

pub fn remembered_password(
    profile: &Path,
    user: &str,
) -> Result<Option<(Zeroizing<String>, bool)>> {
    for (kind, persistent) in [(Kind::SavedPassword, true), (Kind::SessionPassword, false)] {
        let Some(value) = read_value(password_tool("lookup", profile, user, kind)?)? else {
            continue;
        };
        let value = std::str::from_utf8(&value).context("Invalid remembered VPN password")?;
        let value = value.strip_suffix('\n').unwrap_or(value);
        validate_password(value)?;
        return Ok(Some((Zeroizing::new(value.to_owned()), persistent)));
    }
    Ok(None)
}

pub fn remember_password(profile: &Path, user: &str, password: &str) -> Result<()> {
    validate_password(password)?;
    store(
        password_tool("store", profile, user, Kind::SavedPassword)?,
        password.as_bytes(),
    )
}

pub fn forget_remembered_password(profile: &Path, user: &str) -> Result<()> {
    for kind in [Kind::SavedPassword, Kind::SessionPassword] {
        forget_password_entry(profile, user, kind)?;
    }
    Ok(())
}

fn forget_password_entry(profile: &Path, user: &str, kind: Kind) -> Result<()> {
    if read_value(password_tool("lookup", profile, user, kind)?)?.is_some() {
        let result = password_tool("clear", profile, user, kind)?.output()?;
        let removed = result.status.success()
            || read_value(password_tool("lookup", profile, user, kind)?)?.is_none();
        if !removed {
            return Err(tool_error(
                "GNOME Keyring could not remove the remembered VPN password",
                &result.stderr,
            ));
        }
    }
    Ok(())
}

pub fn forget(profile: &Path, kind: Kind) -> Result<()> {
    if value(profile, kind)?.is_some() {
        let result = tool("clear", profile, kind)?.output()?;
        let removed = result.status.success() || value(profile, kind)?.is_none();
        if !removed {
            return Err(tool_error(
                "GNOME Keyring could not remove the credential",
                &result.stderr,
            ));
        }
    }
    Ok(())
}

fn tool(action: &str, profile: &Path, kind: Kind) -> Result<Command> {
    ensure!(
        profile.is_absolute(),
        "Choose an absolute OpenVPN profile path"
    );
    let resolved = profile
        .canonicalize()
        .unwrap_or_else(|_| profile.to_path_buf());
    let identifier = format!("{:x}", Sha256::digest(resolved.as_os_str().as_bytes()));
    let mut command = Command::new("secret-tool");
    command.arg(action);
    if action == "store" {
        if matches!(kind, Kind::SessionPassword) {
            let bus = zbus::blocking::Connection::session()?;
            let secrets = zbus::blocking::Proxy::new(
                &bus,
                "org.freedesktop.secrets",
                "/org/freedesktop/secrets",
                "org.freedesktop.Secret.Service",
            )?;
            let session: zbus::zvariant::OwnedObjectPath =
                secrets.call("ReadAlias", &("session",))?;
            ensure!(
                session.as_str() != "/",
                "GNOME Keyring has no session collection"
            );
            command.arg(format!("--collection={session}"));
            command.arg("--label=VPN RDP GNOME session password");
        } else if matches!(kind, Kind::SavedPassword | Kind::VpnPassword) {
            command.arg("--label=VPN RDP GNOME VPN password");
        } else if matches!(kind, Kind::RdpPassword) {
            command.arg("--label=VPN RDP GNOME Windows password");
        } else {
            command.arg("--label=VPN RDP GNOME TOTP seed");
        }
    }
    command.args([
        "application",
        "vpn-rdp-gnome",
        "profile",
        &identifier,
        "kind",
        kind.key(),
    ]);
    Ok(command)
}

pub struct Seed {
    key: Zeroizing<Vec<u8>>,
    algorithm: Algorithm,
    period: u32,
}

impl Seed {
    pub fn fresh_code(&self, cancelled: impl Fn() -> bool) -> Result<Zeroizing<String>> {
        loop {
            ensure!(!cancelled(), "VPN sign-in cancelled");
            let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
            let period = u64::from(self.period);
            // Avoid sending a code that is about to expire.
            if period - now % period >= period.min(5) {
                return Ok(Zeroizing::new(format!(
                    "{:06}",
                    code(&self.key, self.algorithm, now / period)?
                )));
            }
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
    }
}

pub fn lookup(profile: &Path) -> Result<Option<Seed>> {
    let Some(value) = value(profile, Kind::TotpSeed)? else {
        return Ok(None);
    };
    let text = std::str::from_utf8(&value).context("Invalid saved TOTP entry")?;
    let mut fields = text.trim().splitn(3, ':');
    let algorithm = match fields.next() {
        Some("sha1") => Algorithm::Sha1,
        Some("sha256") => Algorithm::Sha256,
        Some("sha512") => Algorithm::Sha512,
        _ => bail!("Invalid saved TOTP algorithm"),
    };
    let period = fields
        .next()
        .and_then(|field| field.parse::<u32>().ok())
        .filter(|period| (10..=300).contains(period))
        .context("Invalid saved TOTP period")?;
    let key = decode(fields.next().context("Missing saved TOTP seed")?)?;
    Ok(Some(Seed {
        key,
        algorithm,
        period,
    }))
}

fn value(profile: &Path, kind: Kind) -> Result<Option<Zeroizing<Vec<u8>>>> {
    read_value(tool("lookup", profile, kind)?)
}

fn read_value(mut command: Command) -> Result<Option<Zeroizing<Vec<u8>>>> {
    let output = command
        .output()
        .context("Could not contact GNOME Keyring")?;
    if !output.status.success() {
        if output.status.code() == Some(1) && output.stderr.is_empty() {
            return Ok(None);
        }
        return Err(tool_error(
            "GNOME Keyring is locked or unavailable",
            &output.stderr,
        ));
    }
    Ok(Some(Zeroizing::new(output.stdout)))
}

fn tool_error(message: &str, stderr: &[u8]) -> anyhow::Error {
    let stderr = String::from_utf8_lossy(stderr);
    let stderr = stderr.trim();
    if stderr.is_empty() {
        anyhow::anyhow!("{message}")
    } else {
        anyhow::anyhow!("{message}: {stderr}")
    }
}

pub fn validate_password(password: &str) -> Result<()> {
    ensure!(
        !password.is_empty() && password.len() <= 1024 && !password.contains(['\r', '\n', '\0']),
        "Enter a non-empty single-line VPN password"
    );
    Ok(())
}

fn validate_rdp_password(password: &str) -> Result<()> {
    ensure!(
        !password.is_empty() && password.len() <= 1024 && !password.contains(['\r', '\n', '\0']),
        "Enter a non-empty single-line Windows password"
    );
    Ok(())
}

fn decode(input: &str) -> Result<Zeroizing<Vec<u8>>> {
    let input = input.trim();
    let hex = input
        .get(..4)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("hex:"));
    let value = if hex {
        &input[4..]
    } else {
        input.trim_end_matches('=')
    };
    let clean: Zeroizing<String> = Zeroizing::new(
        value
            .chars()
            .filter(|c| !c.is_ascii_whitespace() && *c != '-')
            .map(|c| c.to_ascii_uppercase())
            .collect(),
    );
    let encoding = if hex { &HEXUPPER } else { &BASE32_NOPAD };
    let secret = Zeroizing::new(
        encoding
            .decode(clean.as_bytes())
            .context("Enter a Base32 seed or use the hex: prefix")?,
    );
    ensure!(
        (10..=128).contains(&secret.len()),
        "TOTP seeds must decode to 10–128 bytes"
    );
    Ok(secret)
}

fn code(key: &[u8], algorithm: Algorithm, counter: u64) -> Result<u32> {
    let input = counter.to_be_bytes();
    fn truncate(digest: &[u8]) -> u32 {
        let offset = usize::from(digest[digest.len() - 1] & 15);
        (u32::from_be_bytes(digest[offset..offset + 4].try_into().unwrap()) & 0x7fff_ffff)
            % 1_000_000
    }
    macro_rules! calculate {
        ($hash:ty) => {{
            let mut mac = <Hmac<$hash>>::new_from_slice(key)?;
            mac.update(&input);
            truncate(&mac.finalize().into_bytes())
        }};
    }
    Ok(match algorithm {
        Algorithm::Sha1 => calculate!(Sha1),
        Algorithm::Sha256 => calculate!(Sha256),
        Algorithm::Sha512 => calculate!(Sha512),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[derive(clap::Parser)]
    struct TestCli {
        #[command(subcommand)]
        action: Action,
    }

    #[test]
    fn refuses_to_store_a_vpn_password() {
        let error = run(Action::Store {
            profile: PathBuf::from("/unused.ovpn"),
            user: None,
            desktop: None,
            algorithm: Algorithm::Sha1,
            period: 30,
            kind: Kind::VpnPassword,
        })
        .unwrap_err();
        assert!(
            error
                .to_string()
                .starts_with("Enter the VPN password at sign-in")
        );
    }

    #[test]
    fn saved_password_cli_accepts_saved_password_and_keeps_legacy_kinds() {
        let parsed = TestCli::try_parse_from([
            "vpn-rdp-gnome",
            "store",
            "--profile",
            "/tmp/vpn.ovpn",
            "--user",
            "alice",
            "--kind",
            "saved-password",
        ])
        .unwrap();
        assert!(matches!(
            parsed.action,
            Action::Store {
                kind: Kind::SavedPassword,
                ..
            }
        ));

        for action in [
            TestCli::try_parse_from([
                "vpn-rdp-gnome",
                "status",
                "--profile",
                "/tmp/vpn.ovpn",
                "--user",
                "alice",
                "--kind",
                "saved-password",
            ]),
            TestCli::try_parse_from([
                "vpn-rdp-gnome",
                "forget",
                "--profile",
                "/tmp/vpn.ovpn",
                "--user",
                "alice",
                "--kind",
                "saved-password",
            ]),
            TestCli::try_parse_from([
                "vpn-rdp-gnome",
                "forget-password",
                "--profile",
                "/tmp/vpn.ovpn",
                "--user",
                "alice",
            ]),
            TestCli::try_parse_from([
                "vpn-rdp-gnome",
                "forget",
                "--profile",
                "/tmp/vpn.ovpn",
                "--kind",
                "vpn-password",
            ]),
            TestCli::try_parse_from([
                "vpn-rdp-gnome",
                "store",
                "--profile",
                "/tmp/vpn.ovpn",
                "--kind",
                "totp-seed",
            ]),
        ] {
            assert!(action.is_ok());
        }
        assert!(Kind::from_str("session-password", false).is_err());
        for action in [
            TestCli::try_parse_from([
                "vpn-rdp-gnome",
                "store",
                "--profile",
                "/tmp/vpn.ovpn",
                "--desktop",
                "aw-36152",
                "--user",
                "alice@example.invalid",
                "--kind",
                "rdp-password",
            ]),
            TestCli::try_parse_from([
                "vpn-rdp-gnome",
                "status",
                "--profile",
                "/tmp/vpn.ovpn",
                "--desktop",
                "aw-36152",
                "--user",
                "alice@example.invalid",
                "--kind",
                "rdp-password",
            ]),
            TestCli::try_parse_from([
                "vpn-rdp-gnome",
                "forget",
                "--profile",
                "/tmp/vpn.ovpn",
                "--desktop",
                "aw-36152",
                "--user",
                "alice@example.invalid",
                "--kind",
                "rdp-password",
            ]),
        ] {
            assert!(action.is_ok());
        }
    }

    #[test]
    fn saved_password_actions_require_a_non_empty_user_before_keyring_access() {
        assert!(password_user(Some("alice")).is_ok());
        assert!(password_user(None).is_err());
        assert!(password_user(Some("")).is_err());
        assert!(password_user(Some("  ")).is_err());

        let profile = PathBuf::from("/unused.ovpn");
        assert!(
            run(Action::Store {
                profile: profile.clone(),
                user: None,
                desktop: None,
                algorithm: Algorithm::Sha1,
                period: 30,
                kind: Kind::SavedPassword,
            })
            .unwrap_err()
            .to_string()
            .contains("--user")
        );
        assert!(
            run(Action::Status {
                profile: profile.clone(),
                user: Some(String::new()),
                desktop: None,
                kind: Kind::SavedPassword,
            })
            .is_err()
        );
        assert!(
            run(Action::Forget {
                profile: profile.clone(),
                user: None,
                desktop: None,
                kind: Kind::SavedPassword,
            })
            .is_err()
        );
        assert!(rdp_fields(Some("aw-36152"), Some("alice")).is_ok());
        assert!(rdp_fields(None, Some("alice")).is_err());
        assert!(rdp_fields(Some("aw-36152"), Some("  ")).is_err());
        assert!(rdp_fields(Some(" "), Some("alice")).is_err());
        assert!(
            run(Action::Status {
                profile,
                user: Some("alice".into()),
                desktop: None,
                kind: Kind::RdpPassword,
            })
            .unwrap_err()
            .to_string()
            .contains("--desktop")
        );
    }

    #[test]
    fn rdp_password_entries_are_scoped_to_profile_desktop_and_account() {
        let profile = PathBuf::from("/tmp/example.ovpn");
        let args = |command: Command| -> Vec<String> {
            command
                .get_args()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect()
        };
        let first = args(rdp_tool("lookup", &profile, "AW-36152", " Alice ").unwrap());
        assert!(first.contains(&"kind".into()));
        assert!(first.contains(&"rdp-password".into()));
        assert!(first.contains(&"desktop".into()));
        assert!(first.contains(&"account".into()));
        let normalized = args(rdp_tool("lookup", &profile, "aw-36152", "alice").unwrap());
        assert_eq!(first, normalized);
        let other_desktop = args(rdp_tool("lookup", &profile, "aw-62639", "alice").unwrap());
        assert_ne!(first, other_desktop);
        let other_user = args(rdp_tool("lookup", &profile, "aw-36152", "bob").unwrap());
        assert_ne!(first, other_user);
        assert!(
            !first
                .iter()
                .any(|arg| arg.contains("Alice") || arg.contains("aw-36152"))
        );
        assert_eq!(
            rdp_password_input(Zeroizing::new("windows-pass\r\n".into()))
                .unwrap()
                .as_str(),
            "windows-pass"
        );
        assert!(rdp_password_input(Zeroizing::new("\n".into())).is_err());
    }

    #[test]
    fn saved_password_input_strips_newlines_and_validates_length() {
        assert_eq!(
            password_input(Zeroizing::new("test-pass\n".into()))
                .unwrap()
                .as_str(),
            "test-pass"
        );
        assert_eq!(
            password_input(Zeroizing::new("test-pass\r\n".into()))
                .unwrap()
                .as_str(),
            "test-pass"
        );
        assert_eq!(
            password_input(Zeroizing::new("test-pass".into()))
                .unwrap()
                .as_str(),
            "test-pass"
        );
        assert!(password_input(Zeroizing::new("\n".into())).is_err());
        assert!(password_input(Zeroizing::new("two\nlines".into())).is_err());
        assert!(password_input(Zeroizing::new("x".repeat(1024) + "\n")).is_ok());
        assert!(password_input(Zeroizing::new("x".repeat(1025))).is_err());
    }

    #[test]
    fn keyring_errors_include_stderr_but_never_stdin() {
        fn shell(script: &str) -> Command {
            let mut command = Command::new("sh");
            command.args(["-c", script]);
            command
        }

        let output_error = read_value(shell("printf 'daemon locked' >&2; exit 2"))
            .unwrap_err()
            .to_string();
        assert!(output_error.contains("GNOME Keyring is locked or unavailable: daemon locked"));

        let missing = read_value(shell("exit 1")).unwrap();
        assert!(missing.is_none());

        let store_error = store(
            shell("cat >/dev/null; printf 'collection locked' >&2; exit 2"),
            b"private-test-password",
        )
        .unwrap_err()
        .to_string();
        assert!(store_error.contains("collection locked"));
        assert!(!store_error.contains("private-test-password"));
    }

    #[test]
    fn rfc6238_vectors_at_59_seconds() {
        let key = b"1234567890123456789012345678901234567890123456789012345678901234";
        assert_eq!(code(&key[..20], Algorithm::Sha1, 1).unwrap(), 287082);
        assert_eq!(code(&key[..32], Algorithm::Sha256, 1).unwrap(), 119246);
        assert_eq!(code(key, Algorithm::Sha512, 1).unwrap(), 693936);
    }

    #[test]
    fn accepts_base32_and_hex_without_exposing_material_in_errors() {
        let base32 = decode("GEZDGNBVGY3TQOJQ").unwrap();
        let hex = decode("hex:3132-3334-3536-3738-3930").unwrap();
        assert_eq!(base32.as_slice(), hex.as_slice());
        let error = decode("private invalid material!").unwrap_err();
        assert!(!error.to_string().contains("private invalid material"));
    }
}
