use anyhow::{Context, Result, bail, ensure};
use ipnet::IpNet;
use serde::Serialize;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::process::Command;
use tempfile::TempDir;

pub struct Profile {
    workspace: TempDir,
    pub uuid: String,
}

#[derive(Serialize)]
struct Route {
    address: String,
    prefix: u8,
}

#[derive(Serialize)]
struct ImportOptions<'a> {
    id: String,
    uuid: &'a str,
    username: Option<&'a str>,
    ipv4: Vec<Route>,
    ipv6: Vec<Route>,
}

impl Profile {
    pub fn prepare(
        source: &Path,
        allowed: &[IpNet],
        username: Option<&str>,
        runtime: Option<&Path>,
    ) -> Result<Self> {
        ensure!(!allowed.is_empty(), "Specify at least one VPN route");
        ensure!(
            allowed.iter().all(|net| net.prefix_len() >= 2),
            "Default and half-default VPN routes are forbidden"
        );
        let mut builder = tempfile::Builder::new();
        builder.prefix("vpn-rdp-");
        let workspace = match runtime {
            Some(directory) => builder.tempdir_in(directory),
            None => builder.tempdir(),
        }
        .context("Could not create a private directory for OpenVPN materials")?;
        let uuid = fs::read_to_string("/proc/sys/kernel/random/uuid")?
            .trim()
            .to_owned();
        let mut options = ImportOptions {
            id: format!("VPN RDP check {}", &uuid[..8]),
            uuid: &uuid,
            username,
            ipv4: Vec::new(),
            ipv6: Vec::new(),
        };
        for net in allowed {
            let route = Route {
                address: net.network().to_string(),
                prefix: net.prefix_len(),
            };
            match net {
                IpNet::V4(_) => options.ipv4.push(route),
                IpNet::V6(_) => options.ipv6.push(route),
            }
        }
        let input = File::open(source).context("Could not read the OpenVPN profile")?;
        stage_profile(BufReader::new(input), workspace.path())?;
        let options_file = private_file(&workspace.path().join("options.json"))?;
        serde_json::to_writer(options_file, &options)?;
        fs::write(
            workspace.path().join("import.js"),
            include_str!("import.js"),
        )?;
        Ok(Self { workspace, uuid })
    }

    pub fn import(&self, register: bool) -> Result<()> {
        let action = if register { "register" } else { "inspect" };
        let status = Command::new("gjs")
            .current_dir(self.workspace.path())
            .args(["-m", "import.js"])
            .arg(self.workspace.path().join("profile.ovpn"))
            .args(["options.json", action])
            .status()
            .context("Could not run the GJS NetworkManager importer")?;
        ensure!(
            status.success(),
            "NetworkManager did not accept the profile"
        );
        Ok(())
    }
}

fn private_file(path: &Path) -> std::io::Result<File> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
}

fn stage_profile(input: impl BufRead, directory: &Path) -> Result<()> {
    let mut profile = private_file(&directory.join("profile.ovpn"))?;
    let mut inline: Option<(String, File)> = None;
    for (index, raw) in input.lines().enumerate() {
        let raw = raw?;
        let line = raw.trim();
        if let Some((name, file)) = &mut inline {
            if line == format!("</{name}>") {
                inline = None;
            } else {
                writeln!(file, "{raw}")?;
            }
            continue;
        }

        if let Some(tag) = line.strip_prefix('<').and_then(|s| s.strip_suffix('>')) {
            ensure!(
                matches!(
                    tag,
                    "ca" | "cert" | "key" | "tls-auth" | "tls-crypt" | "tls-crypt-v2"
                ),
                "Unsupported inline block at profile line {}",
                index + 1
            );
            let path = directory.join(format!("{tag}.pem"));
            let file = private_file(&path).context("Duplicate inline OpenVPN block")?;
            writeln!(profile, "{tag} \"{}\"", path.display())?;
            inline = Some((tag.to_owned(), file));
            continue;
        }

        if line.is_empty() || line.starts_with(['#', ';']) {
            writeln!(profile, "{raw}")?;
            continue;
        }
        let words = shell_words::split(line)
            .map_err(|_| anyhow::anyhow!("Invalid OpenVPN option at profile line {}", index + 1))?;
        let Some((option, args)) = words.split_first() else {
            continue;
        };
        let option = option.trim_start_matches('-');
        match option {
            // NetworkManager maintains reachability of the OpenVPN peer. Its
            // importer cannot represent these OpenVPN-specific route tokens.
            "route" | "route-ipv6" | "redirect-gateway" | "redirect-private" => continue,
            "up"
            | "down"
            | "route-up"
            | "route-pre-down"
            | "ipchange"
            | "plugin"
            | "script-security"
            | "config"
            | "management"
            | "auth-user-pass-verify" => {
                bail!(
                    "Unsupported executable or nested option at profile line {}",
                    index + 1
                );
            }
            "auth-user-pass" if !args.is_empty() => {
                bail!("Use OpenVPN's interactive password prompt instead of a credential file");
            }
            "ca" | "cert" | "key" | "tls-auth" | "tls-crypt" | "tls-crypt-v2" | "pkcs12"
            | "crl-verify"
                if args.first().is_none_or(|arg| !Path::new(arg).is_absolute()) =>
            {
                bail!(
                    "Use inline material or an absolute certificate or key path at profile line {}",
                    index + 1
                );
            }
            _ => writeln!(profile, "{raw}")?,
        }
    }
    ensure!(inline.is_none(), "Unclosed inline OpenVPN block");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn original_profile_bypass_and_inline_keys() {
        let directory = tempfile::tempdir().unwrap();
        let original = b"client\nroute remote_host 255.255.255.255 net_gateway\nredirect-gateway def1\nverify-x509-name 'Example VPN' name\n<key>\nsynthetic\n</key>\n";
        stage_profile(&original[..], directory.path()).unwrap();
        let profile = fs::read_to_string(directory.path().join("profile.ovpn")).unwrap();
        assert!(!profile.contains("remote_host"));
        assert!(!profile.contains("redirect-gateway"));
        assert!(profile.contains("verify-x509-name 'Example VPN' name"));
        assert!(!profile.contains("synthetic"));
        let key = directory.path().join("key.pem");
        assert_eq!(fs::read_to_string(&key).unwrap(), "synthetic\n");
        assert_eq!(
            fs::metadata(key).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    #[test]
    fn refuses_default_routes_before_reading_profile() {
        for route in ["0.0.0.0/0", "128.0.0.0/1", "::/0", "8000::/1"] {
            let result =
                Profile::prepare(Path::new("unused"), &[route.parse().unwrap()], None, None);
            assert!(result.err().unwrap().to_string().contains("half-default"));
        }
    }
}
