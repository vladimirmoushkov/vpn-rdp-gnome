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
    /// Read an enrollment seed from standard input and save it in GNOME Keyring.
    Store {
        #[arg(long)]
        profile: PathBuf,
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
        #[arg(long, value_enum, default_value_t = Kind::TotpSeed)]
        kind: Kind,
    },
    /// Delete a saved credential for this profile.
    Forget {
        #[arg(long)]
        profile: PathBuf,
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
    #[value(skip)]
    SavedPassword,
}

impl Kind {
    fn key(self) -> &'static str {
        match self {
            Self::TotpSeed => "totp-seed",
            Self::VpnPassword => "vpn-password",
            Self::SessionPassword => "vpn-session-password",
            Self::SavedPassword => "vpn-saved-password",
        }
    }
}

pub fn run(action: Action) -> Result<()> {
    match action {
        Action::Store {
            profile,
            algorithm,
            period,
            kind,
        } => {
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
        Action::Status { profile, kind } => {
            println!(
                "{}",
                if value(&profile, kind)?.is_some() {
                    "saved"
                } else {
                    "unavailable"
                }
            );
        }
        Action::Forget { profile, kind } => {
            forget(&profile, kind)?;
            println!("Saved credential removed");
        }
        Action::ForgetPassword { profile, user } => {
            forget_remembered_password(&profile, &user)?;
            println!("Remembered VPN password removed");
        }
    }
    Ok(())
}

fn store(mut command: Command, value: &[u8]) -> Result<()> {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    child
        .stdin
        .take()
        .context("Could not open the keyring input pipe")?
        .write_all(value)?;
    ensure!(
        child.wait()?.success(),
        "GNOME Keyring could not save the credential"
    );
    Ok(())
}

fn password_tool(action: &str, profile: &Path, user: &str, kind: Kind) -> Result<Command> {
    let mut command = tool(action, profile, kind)?;
    let account = format!("{:x}", Sha256::digest(user.as_bytes()));
    command.args(["account", &account]);
    Ok(command)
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
        if read_value(password_tool("lookup", profile, user, kind)?)?.is_some() {
            let result = password_tool("clear", profile, user, kind)?.output()?;
            ensure!(
                result.status.success()
                    || read_value(password_tool("lookup", profile, user, kind)?)?.is_none(),
                "GNOME Keyring could not remove the remembered VPN password"
            );
        }
    }
    Ok(())
}

pub fn forget(profile: &Path, kind: Kind) -> Result<()> {
    if value(profile, kind)?.is_some() {
        let result = tool("clear", profile, kind)?.output()?;
        ensure!(
            result.status.success() || value(profile, kind)?.is_none(),
            "GNOME Keyring could not remove the credential"
        );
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
    let value = Zeroizing::new(output.stdout);
    if !output.status.success() {
        if output.status.code() == Some(1) && output.stderr.is_empty() {
            return Ok(None);
        }
        bail!("GNOME Keyring is locked or unavailable");
    }
    Ok(Some(value))
}

pub fn validate_password(password: &str) -> Result<()> {
    ensure!(
        !password.is_empty() && password.len() <= 1024 && !password.contains(['\r', '\n', '\0']),
        "Enter a non-empty single-line VPN password"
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

    #[test]
    fn refuses_to_store_a_vpn_password() {
        let error = run(Action::Store {
            profile: PathBuf::from("/unused.ovpn"),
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
