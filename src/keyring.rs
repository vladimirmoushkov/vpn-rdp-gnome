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
    /// Report whether a seed is available without returning its value.
    Status {
        #[arg(long)]
        profile: PathBuf,
        #[arg(long, value_enum, default_value_t = Kind::TotpSeed)]
        kind: Kind,
    },
    /// Delete the saved seed for this profile.
    Forget {
        #[arg(long)]
        profile: PathBuf,
        #[arg(long, value_enum, default_value_t = Kind::TotpSeed)]
        kind: Kind,
    },
}

#[derive(Clone, Copy, ValueEnum)]
pub enum Kind {
    TotpSeed,
    VpnPassword,
}

impl Kind {
    fn key(self) -> &'static str {
        match self {
            Self::TotpSeed => "totp-seed",
            Self::VpnPassword => "vpn-password",
        }
    }
    fn label(self) -> &'static str {
        match self {
            Self::TotpSeed => "--label=VPN RDP GNOME TOTP seed",
            Self::VpnPassword => "--label=VPN RDP GNOME VPN password",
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
            let mut input = Zeroizing::new(String::new());
            std::io::stdin().take(4097).read_to_string(&mut input)?;
            ensure!(input.len() <= 4096, "Credential is too long");
            let value = match kind {
                Kind::TotpSeed => {
                    let key = decode(&input)?;
                    let encoded = Zeroizing::new(BASE32_NOPAD.encode(&key));
                    Zeroizing::new(format!("{}:{period}:{}", algorithm.name(), *encoded))
                }
                Kind::VpnPassword => {
                    validate_password(&input)?;
                    // Encode so secret-tool's trailing newline cannot affect the password.
                    Zeroizing::new(data_encoding::BASE64.encode(input.as_bytes()))
                }
            };
            let mut command = tool("store", &profile, kind)?;
            let mut child = command.stdin(Stdio::piped()).spawn()?;
            child
                .stdin
                .take()
                .context("Could not open the keyring input pipe")?
                .write_all(value.as_bytes())?;
            ensure!(
                child.wait()?.success(),
                "GNOME Keyring could not save the seed"
            );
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
            if value(&profile, kind)?.is_some() {
                ensure!(
                    tool("clear", &profile, kind)?.status()?.success(),
                    "GNOME Keyring could not remove the credential"
                );
            }
            println!("Saved credential removed");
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
        command.arg(kind.label());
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
            if period - now % period >= 4 {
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
    let output = tool("lookup", profile, kind)?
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

pub fn password(profile: &Path) -> Result<Option<Zeroizing<String>>> {
    let Some(entry) = value(profile, Kind::VpnPassword)? else {
        return Ok(None);
    };
    let text = std::str::from_utf8(&entry).context("Invalid saved VPN password")?;
    let decoded = Zeroizing::new(
        data_encoding::BASE64
            .decode(text.trim().as_bytes())
            .context("Invalid saved VPN password")?,
    );
    let password = std::str::from_utf8(&decoded).context("Invalid saved VPN password")?;
    validate_password(password)?;
    Ok(Some(Zeroizing::new(password.to_owned())))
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
