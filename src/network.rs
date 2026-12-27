use anyhow::{Context, Result, bail, ensure};
use ipnet::IpNet;
use serde::Deserialize;
use serde_json::Value;
use socket2::{Domain, Protocol, Socket, Type};
use std::collections::BTreeSet;
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::process::Command;
use std::time::Duration;

pub fn nmcli() -> Command {
    let mut cmd = Command::new("nmcli");
    cmd.env("LC_ALL", "C");
    cmd
}

pub fn read(command: &mut Command) -> Result<String> {
    let program = command.get_program().to_string_lossy().into_owned();
    let result = command
        .output()
        .with_context(|| format!("Could not run {program}"))?;
    ensure!(
        result.status.success(),
        "{program} exited with {}",
        result.status
    );
    String::from_utf8(result.stdout)
        .with_context(|| format!("Could not read output from {program}"))
}

pub fn default_routes() -> Result<BTreeSet<(String, String)>> {
    let mut defaults = BTreeSet::new();
    for family in ["-4", "-6"] {
        let output =
            read(Command::new("ip").args(["-j", family, "route", "show", "table", "all"]))?;
        for mut route in serde_json::from_str::<Vec<Value>>(&output)? {
            let broad = route["dst"].as_str().is_some_and(|dst| {
                dst == "default" || dst.parse::<IpNet>().is_ok_and(|net| net.prefix_len() <= 1)
            });
            if broad {
                if let Some(fields) = route.as_object_mut() {
                    fields.remove("expires");
                }
                defaults.insert((family.to_owned(), route.to_string()));
            }
        }
    }
    Ok(defaults)
}

pub fn interface_owns_default(interface: &str) -> Result<bool> {
    for (_, encoded) in default_routes()? {
        let route: Value = serde_json::from_str(&encoded)?;
        if route["dev"].as_str() == Some(interface)
            || route["nexthops"].as_array().is_some_and(|hops| {
                hops.iter()
                    .any(|hop| hop["dev"].as_str() == Some(interface))
            })
        {
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn active_tunnel(uuid: &str) -> Result<String> {
    let connections = read(nmcli().args([
        "-t",
        "--escape",
        "no",
        "-f",
        "UUID,TYPE,STATE",
        "connection",
        "show",
        "--active",
    ]))?;
    ensure!(
        connections
            .lines()
            .any(|line| line.split(':').eq([uuid, "vpn", "activated"])),
        "NetworkManager has not activated the test VPN"
    );
    let addresses = read(nmcli().args([
        "-t",
        "--escape",
        "no",
        "-g",
        "IP4.ADDRESS,IP6.ADDRESS",
        "connection",
        "show",
        "--active",
        "uuid",
        uuid,
    ]))?;
    let vpn_ips: BTreeSet<_> = addresses
        .split([',', '\n', '|'])
        .filter_map(|value| {
            value
                .trim()
                .split_once('/')
                .and_then(|(address, _)| address.parse::<IpAddr>().ok())
        })
        .collect();
    ensure!(
        !vpn_ips.is_empty(),
        "NetworkManager reported no VPN tunnel address"
    );

    #[derive(Deserialize)]
    struct Link {
        ifname: String,
        addr_info: Vec<Address>,
    }
    #[derive(Deserialize)]
    struct Address {
        local: IpAddr,
    }
    let output = read(Command::new("ip").args(["-j", "address", "show"]))?;
    let links: Vec<Link> = serde_json::from_str(&output)?;
    let mut matches = links.into_iter().filter(|link| {
        link.ifname != "lo"
            && link
                .addr_info
                .iter()
                .any(|address| vpn_ips.contains(&address.local))
    });
    let tunnel = matches
        .next()
        .context("Could not match the VPN address to a tunnel interface")?;
    ensure!(
        matches.next().is_none(),
        "Multiple interfaces match the VPN address"
    );
    Ok(tunnel.ifname)
}

pub fn route_interface(target: SocketAddr) -> Result<String> {
    #[derive(Deserialize)]
    struct Route {
        dev: String,
    }
    let family = if target.is_ipv4() { "-4" } else { "-6" };
    let output = read(Command::new("ip").args([
        "-j",
        family,
        "route",
        "get",
        &target.ip().to_string(),
        "ipproto",
        "tcp",
        "dport",
        &target.port().to_string(),
    ]))?;
    let mut routes = serde_json::from_str::<Vec<Route>>(&output)?.into_iter();
    let route = routes
        .next()
        .context("No kernel route for the RDP destination")?;
    ensure!(
        routes.next().is_none(),
        "Ambiguous kernel route for the RDP destination"
    );
    Ok(route.dev)
}

pub fn find_destination(
    host: &str,
    port: u16,
    allowed: &[IpNet],
    tunnel: &str,
) -> Result<SocketAddr> {
    let destinations = (host, port)
        .to_socket_addrs()
        .context("RDP hostname could not be resolved")?;
    probe_destinations(
        destinations.filter(|target| allowed.iter().any(|net| net.contains(&target.ip()))),
        tunnel,
    )
}

pub fn probe_destinations(
    destinations: impl IntoIterator<Item = SocketAddr>,
    tunnel: &str,
) -> Result<SocketAddr> {
    let mut last_error = None;
    for target in destinations {
        match verify_path(target, tunnel).and_then(|()| {
            probe(target, tunnel).with_context(|| format!("RDP TCP probe for {target} failed"))
        }) {
            Ok(()) => return Ok(target),
            Err(error) => last_error = Some(error),
        }
    }
    match last_error {
        Some(error) => Err(error),
        None => bail!("The RDP host has no address in the VPN route allowlist"),
    }
}

pub fn verify_path(target: SocketAddr, tunnel: &str) -> Result<()> {
    let device = route_interface(target)?;
    ensure!(
        device == tunnel,
        "RDP route uses {device}; expected VPN interface {tunnel}"
    );
    Ok(())
}

/// Data-plane health check for the stalled-VPN watchdog: a TCP connection
/// from the tunnel interface to one destination. A missing route or a dead
/// tunnel both surface as a failed connection.
pub fn probe_once(target: SocketAddr, tunnel: &str) -> bool {
    probe(target, tunnel).is_ok()
}

fn probe(target: SocketAddr, tunnel: &str) -> std::io::Result<()> {
    let socket = Socket::new(
        Domain::for_address(target),
        Type::STREAM,
        Some(Protocol::TCP),
    )?;
    socket.bind_device(Some(tunnel.as_bytes()))?;
    socket.connect_timeout(&target.into(), Duration::from_secs(4))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn kernel_route_distinguishes_interfaces() {
        let target = "127.0.0.1:3389".parse().unwrap();
        assert!(verify_path(target, "lo").is_ok());
        assert!(verify_path(target, "other").is_err());
    }

    #[test]
    fn probes_only_through_bound_interface() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        assert!(probe(address, "lo").is_ok());
        assert!(probe(address, "no-such-link").is_err());

        let closed = Socket::new(Domain::IPV4, Type::STREAM, Some(Protocol::TCP)).unwrap();
        closed
            .bind(&"127.0.0.1:0".parse::<SocketAddr>().unwrap().into())
            .unwrap();
        let address = closed.local_addr().unwrap().as_socket().unwrap();
        assert_eq!(
            probe(address, "lo").unwrap_err().kind(),
            std::io::ErrorKind::ConnectionRefused
        );
    }
}
