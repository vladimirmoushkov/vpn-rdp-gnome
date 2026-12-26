use anyhow::{Context, Result, bail, ensure};
use ipnet::{IpNet, Ipv4Net};
use serde::Serialize;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::net::IpAddr;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tempfile::TempDir;

pub struct Profile {
    workspace: TempDir,
    pub uuid: String,
    remote_hosts: Vec<String>,
}

#[derive(Debug)]
pub struct ServerNameUnresolved;

impl std::fmt::Display for ServerNameUnresolved {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("The VPN server hostname could not be resolved. Check your DNS and the server address in the OpenVPN profile.")
    }
}

impl std::error::Error for ServerNameUnresolved {}

static LAST_DNS_CACHE_FLUSH: Mutex<Option<Instant>> = Mutex::new(None);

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

pub fn parse_split_route(value: &str) -> Result<IpNet> {
    let value = value.trim();
    let route = match value.split_once('/') {
        Some((address, mask)) if mask.contains('.') => address
            .parse()
            .ok()
            .zip(mask.parse().ok())
            .and_then(|(address, mask)| Ipv4Net::with_netmask(address, mask).ok())
            .map(IpNet::from),
        _ => value.parse().ok(),
    }
    .context("Enter a VPN subnet as CIDR or with a dotted IPv4 netmask")?;
    validate_split_routes(&[route])?;
    Ok(route.trunc())
}

fn validate_split_routes(routes: &[IpNet]) -> Result<()> {
    ensure!(!routes.is_empty(), "Specify at least one VPN route");
    ensure!(
        routes.iter().all(|net| net.prefix_len() >= 2),
        "Default and half-default VPN routes are forbidden"
    );
    Ok(())
}

impl Profile {
    pub fn prepare(
        source: &Path,
        allowed: &[IpNet],
        username: Option<&str>,
        runtime: Option<&Path>,
    ) -> Result<Self> {
        validate_split_routes(allowed)?;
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
        let remote_hosts = stage_profile(BufReader::new(input), workspace.path())?;
        let options_file = private_file(&workspace.path().join("options.json"))?;
        serde_json::to_writer(options_file, &options)?;
        fs::write(
            workspace.path().join("import.js"),
            include_str!("import.js"),
        )?;
        Ok(Self {
            workspace,
            uuid,
            remote_hosts,
        })
    }

    pub fn verify_server_dns(&self, cancelled: impl Fn() -> bool) -> Result<()> {
        self.verify_server_dns_with_recovery(
            Path::new("getent"),
            Path::new("resolvectl"),
            systemd_stub_active(),
            cancelled,
        )
    }

    fn verify_server_dns_with_recovery(
        &self,
        resolver: &Path,
        resolved: &Path,
        systemd_stub: bool,
        cancelled: impl Fn() -> bool,
    ) -> Result<()> {
        let result = self.verify_server_dns_with(resolver, &cancelled);
        if result
            .as_ref()
            .is_err_and(|error| error.is::<ServerNameUnresolved>())
            && systemd_stub
            && self.refresh_stale_dns_cache(resolved, &cancelled)?
        {
            return self.verify_server_dns_with(resolver, cancelled);
        }
        result
    }

    fn refresh_stale_dns_cache(
        &self,
        resolver: &Path,
        cancelled: impl Fn() -> bool,
    ) -> Result<bool> {
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut fresh_answer = false;
        for host in &self.remote_hosts {
            if Instant::now() >= deadline {
                break;
            }
            let child = match Command::new(resolver)
                .args(["--cache=no", "--legend=no", "query", "--", host])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
            {
                Ok(child) => child,
                Err(_) => return Ok(false),
            };
            let result =
                crate::wait_for_sign_in(child, || cancelled() || Instant::now() >= deadline);
            ensure!(!cancelled(), "VPN sign-in cancelled");
            if result.is_ok_and(|status| status.success()) {
                fresh_answer = true;
                break;
            }
        }
        if !fresh_answer {
            return Ok(false);
        }

        // Flush only after an uncached lookup succeeds, and limit system-wide cache
        // changes if the configured resolver still cannot use the fresh answer.
        let mut last = LAST_DNS_CACHE_FLUSH.lock().unwrap();
        if last.is_some_and(|time| time.elapsed() < Duration::from_secs(300)) {
            return Ok(false);
        }
        let child = match Command::new(resolver)
            .arg("flush-caches")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(child) => child,
            Err(_) => return Ok(false),
        };
        let deadline = Instant::now() + Duration::from_secs(2);
        let result = crate::wait_for_sign_in(child, || cancelled() || Instant::now() >= deadline);
        ensure!(!cancelled(), "VPN sign-in cancelled");
        if result.is_ok_and(|status| status.success()) {
            *last = Some(Instant::now());
            return Ok(true);
        }
        Ok(false)
    }

    fn verify_server_dns_with(&self, resolver: &Path, cancelled: impl Fn() -> bool) -> Result<()> {
        if self.remote_hosts.is_empty()
            || self.remote_hosts.len() > 8
            || self
                .remote_hosts
                .iter()
                .any(|host| host.trim_matches(['[', ']']).parse::<IpAddr>().is_ok())
        {
            return Ok(());
        }

        let mut checks = Vec::new();
        for host in &self.remote_hosts {
            match Command::new(resolver)
                .args(["hosts", "--", host])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
            {
                Ok(child) => checks.push(child),
                Err(_) => {
                    for mut child in checks {
                        if matches!(child.try_wait(), Ok(None)) {
                            crate::stop(&mut child);
                        }
                    }
                    return Ok(());
                }
            }
        }

        let deadline = Instant::now() + Duration::from_secs(2);
        let result = loop {
            if cancelled() {
                break Err(anyhow::anyhow!("VPN sign-in cancelled"));
            }
            let mut pending = false;
            let mut available = false;
            for child in &mut checks {
                match child.try_wait() {
                    Ok(Some(status)) if status.success() => available = true,
                    // Exit code 2 means the resolver could not find this name.
                    Ok(Some(status)) if status.code() == Some(2) => {}
                    Ok(Some(_)) | Err(_) => available = true,
                    Ok(None) => pending = true,
                }
            }
            if available {
                break Ok(());
            }
            if !pending {
                break Err(ServerNameUnresolved.into());
            }
            if Instant::now() >= deadline {
                // A slow resolver is left to OpenVPN rather than rejecting a usable profile.
                break Ok(());
            }
            std::thread::sleep(Duration::from_millis(50));
        };

        for mut child in checks {
            if matches!(child.try_wait(), Ok(None)) {
                crate::stop(&mut child);
            }
        }
        result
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

fn systemd_stub_active() -> bool {
    fs::read_to_string("/etc/resolv.conf").is_ok_and(|config| {
        config.lines().any(|line| {
            let mut fields = line.split_whitespace();
            fields.next() == Some("nameserver")
                && matches!(fields.next(), Some("127.0.0.53" | "127.0.0.54"))
        })
    })
}

fn private_file(path: &Path) -> std::io::Result<File> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
}

fn stage_profile(input: impl BufRead, directory: &Path) -> Result<Vec<String>> {
    let mut profile = private_file(&directory.join("profile.ovpn"))?;
    let mut inline: Option<(String, File)> = None;
    let mut remote_hosts = Vec::new();
    let mut check_dns = true;
    let mut cipher: Option<String> = None;
    let mut has_data_ciphers = false;
    let mut has_data_ciphers_fallback = false;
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
            "cipher" => {
                if let Some(algorithm) = args.first() {
                    ensure!(
                        !algorithm.is_empty()
                            && algorithm.chars().all(|character| {
                                character.is_ascii_alphanumeric()
                                    || matches!(character, '-' | '_' | '.')
                            }),
                        "Unsupported OpenVPN cipher at profile line {}",
                        index + 1
                    );
                    cipher = Some(algorithm.clone());
                }
            }
            "data-ciphers" => has_data_ciphers = true,
            "data-ciphers-fallback" => has_data_ciphers_fallback = true,
            _ => {}
        }
        match option {
            "remote" => {
                if let Some(host) = args.first() {
                    remote_hosts.push(host.clone());
                }
                writeln!(profile, "{raw}")?;
            }
            // A proxy or randomized remote name can resolve differently from the base host.
            "http-proxy" | "socks-proxy" | "remote-random-hostname" => {
                check_dns = false;
                writeln!(profile, "{raw}")?;
            }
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
    if let Some(cipher) = &cipher {
        // Modern OpenVPN ignores `cipher` for negotiation and warns when it is
        // missing from `data-ciphers`. Keep legacy profiles usable without
        // overriding explicit negotiation settings.
        if !has_data_ciphers {
            let mut ciphers = vec!["AES-256-GCM", "AES-128-GCM"];
            if !ciphers
                .iter()
                .any(|default| default.eq_ignore_ascii_case(cipher))
            {
                ciphers.push(cipher.as_str());
            }
            writeln!(profile, "data-ciphers {}", ciphers.join(":"))?;
        }
        if !has_data_ciphers_fallback {
            writeln!(profile, "data-ciphers-fallback {cipher}")?;
        }
    }
    Ok(if check_dns { remote_hosts } else { Vec::new() })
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
    fn adds_modern_cipher_negotiation_for_legacy_cipher() {
        let directory = tempfile::tempdir().unwrap();
        let original = b"client\ncipher AES-256-CBC\nremote vpn.example.invalid\n";
        stage_profile(&original[..], directory.path()).unwrap();
        let profile = fs::read_to_string(directory.path().join("profile.ovpn")).unwrap();
        assert!(profile.contains("cipher AES-256-CBC\n"));
        assert!(profile.contains("data-ciphers AES-256-GCM:AES-128-GCM:AES-256-CBC\n"));
        assert!(profile.contains("data-ciphers-fallback AES-256-CBC\n"));
    }

    #[test]
    fn does_not_duplicate_default_cipher_in_data_ciphers() {
        let directory = tempfile::tempdir().unwrap();
        let original = b"client\ncipher AES-128-GCM\n";
        stage_profile(&original[..], directory.path()).unwrap();
        let profile = fs::read_to_string(directory.path().join("profile.ovpn")).unwrap();
        assert!(profile.contains("data-ciphers AES-256-GCM:AES-128-GCM\n"));
        assert!(profile.contains("data-ciphers-fallback AES-128-GCM\n"));
    }

    #[test]
    fn preserves_explicit_data_ciphers_and_fallback() {
        let directory = tempfile::tempdir().unwrap();
        let original = b"client\ncipher AES-256-CBC\ndata-ciphers AES-128-GCM:CHACHA20-POLY1305\ndata-ciphers-fallback AES-256-CBC\n";
        stage_profile(&original[..], directory.path()).unwrap();
        let profile = fs::read_to_string(directory.path().join("profile.ovpn")).unwrap();
        assert_eq!(
            profile.matches("data-ciphers ").count(),
            1,
            "unexpected data-ciphers line in {profile}"
        );
        assert!(profile.contains("data-ciphers AES-128-GCM:CHACHA20-POLY1305\n"));
        assert!(profile.contains("data-ciphers-fallback AES-256-CBC\n"));
        assert_eq!(profile.matches("data-ciphers-fallback").count(), 1);
    }

    #[test]
    fn adds_missing_fallback_when_explicit_data_ciphers_exists() {
        let directory = tempfile::tempdir().unwrap();
        let original = b"client\ncipher AES-256-CBC\ndata-ciphers AES-128-GCM:CHACHA20-POLY1305\n";
        stage_profile(&original[..], directory.path()).unwrap();
        let profile = fs::read_to_string(directory.path().join("profile.ovpn")).unwrap();
        assert_eq!(profile.matches("data-ciphers ").count(), 1);
        assert!(profile.contains("data-ciphers AES-128-GCM:CHACHA20-POLY1305\n"));
        assert!(profile.contains("data-ciphers-fallback AES-256-CBC\n"));
    }

    #[test]
    fn records_remote_hosts_without_changing_the_profile() {
        let directory = tempfile::tempdir().unwrap();
        let original =
            b"client\nremote vpn.example.invalid 1194 udp\nremote backup.example.invalid\n";
        let hosts = stage_profile(&original[..], directory.path()).unwrap();
        assert_eq!(hosts, ["vpn.example.invalid", "backup.example.invalid"]);
        assert_eq!(
            fs::read(directory.path().join("profile.ovpn")).unwrap(),
            original
        );
    }

    #[test]
    fn leaves_proxy_and_randomized_host_resolution_to_openvpn() {
        for option in [
            "http-proxy proxy.example.invalid 8080",
            "socks-proxy proxy.example.invalid",
            "remote-random-hostname",
        ] {
            let directory = tempfile::tempdir().unwrap();
            let original = format!("client\nremote vpn.example.invalid\n{option}\n");
            let hosts = stage_profile(original.as_bytes(), directory.path()).unwrap();
            assert!(hosts.is_empty());
            assert_eq!(
                fs::read_to_string(directory.path().join("profile.ovpn")).unwrap(),
                original
            );
        }
    }

    #[test]
    fn dns_failure_is_fast_and_falls_back_to_another_remote() {
        let directory = tempfile::tempdir().unwrap();
        let resolver = directory.path().join("resolver");
        fs::write(
            &resolver,
            "#!/bin/sh\ncase \"$3\" in good.example) exit 0;; *) exit 2;; esac\n",
        )
        .unwrap();
        fs::set_permissions(&resolver, fs::Permissions::from_mode(0o700)).unwrap();
        let mut profile = Profile {
            workspace: tempfile::tempdir().unwrap(),
            uuid: String::new(),
            remote_hosts: vec!["missing.example".into()],
        };
        let started = Instant::now();
        assert!(
            profile
                .verify_server_dns_with(&resolver, || false)
                .unwrap_err()
                .is::<ServerNameUnresolved>()
        );
        assert!(started.elapsed() < Duration::from_secs(2));
        profile.remote_hosts.push("good.example".into());
        assert!(profile.verify_server_dns_with(&resolver, || false).is_ok());
        profile.remote_hosts = vec!["192.0.2.1".into()];
        assert!(
            profile
                .verify_server_dns_with(Path::new("/no/such/resolver"), || false)
                .is_ok()
        );
    }

    #[test]
    fn recovers_only_when_an_uncached_dns_lookup_succeeds() {
        let directory = tempfile::tempdir().unwrap();
        let resolver = directory.path().join("getent");
        let resolved = directory.path().join("resolvectl");
        let marker = directory.path().join("flushed");
        let profile = Profile {
            workspace: tempfile::tempdir().unwrap(),
            uuid: String::new(),
            remote_hosts: vec!["vpn.example.invalid".into()],
        };
        let getent = format!(
            "#!/bin/sh\nif [ -f '{}' ]; then exit 0; else exit 2; fi\n",
            marker.display()
        );
        let script = |query_status| {
            format!(
                "#!/bin/sh\ncase \"$1\" in --cache=no) exit {query_status};; flush-caches) echo flushed >> '{}' ; exit 0;; esac\n",
                marker.display()
            )
        };
        fs::write(&resolver, getent).unwrap();
        fs::set_permissions(&resolver, fs::Permissions::from_mode(0o700)).unwrap();
        fs::write(&resolved, script(1)).unwrap();
        fs::set_permissions(&resolved, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(
            profile
                .verify_server_dns_with_recovery(&resolver, &resolved, true, || false)
                .unwrap_err()
                .is::<ServerNameUnresolved>()
        );
        assert!(!marker.exists());
        fs::write(&resolved, script(0)).unwrap();
        assert!(
            profile
                .verify_server_dns_with_recovery(&resolver, &resolved, false, || false)
                .unwrap_err()
                .is::<ServerNameUnresolved>()
        );
        assert!(!marker.exists());
        assert!(
            profile
                .verify_server_dns_with_recovery(&resolver, &resolved, true, || false)
                .is_ok()
        );
        assert_eq!(fs::read_to_string(&marker).unwrap(), "flushed\n");
        fs::remove_file(&marker).unwrap();
        assert!(
            profile
                .verify_server_dns_with_recovery(&resolver, &resolved, true, || false)
                .unwrap_err()
                .is::<ServerNameUnresolved>()
        );
        assert!(!marker.exists());
    }

    #[test]
    fn refuses_default_routes_before_reading_profile() {
        for route in ["0.0.0.0/0", "128.0.0.0/1", "::/0", "8000::/1"] {
            let result =
                Profile::prepare(Path::new("unused"), &[route.parse().unwrap()], None, None);
            assert!(result.err().unwrap().to_string().contains("half-default"));
        }
    }

    #[test]
    fn split_route_accepts_cidr_and_dotted_masks() {
        for (input, expected) in [
            (" 10.20.0.0/255.255.0.0 ", "10.20.0.0/16"),
            ("10.20.30.40/16", "10.20.0.0/16"),
            ("10.20.30.40/255.255.255.255", "10.20.30.40/32"),
            ("2001:db8:20::42/48", "2001:db8:20::/48"),
        ] {
            assert_eq!(parse_split_route(input).unwrap().to_string(), expected);
        }
        for input in [
            "10.20.0.0",
            "10.20.0.0/255.0.255.0",
            "10.20.0.0/0.0.0.0",
            "128.0.0.0/128.0.0.0",
            "::/0",
            "8000::/1",
            "10.20.0.0/16,10.30.0.0/16",
        ] {
            assert!(parse_split_route(input).is_err(), "accepted {input}");
        }
    }
}
