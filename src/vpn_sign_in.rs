use anyhow::{Context, Result, bail, ensure};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};
use zbus::blocking::{Connection, MessageIterator, Proxy};
use zbus::message::{Header, Type};
use zbus::names::OwnedUniqueName;
use zbus::zvariant::{ObjectPath, OwnedObjectPath, OwnedValue, Value};
use zeroize::Zeroizing;

const NM: &str = "org.freedesktop.NetworkManager";
const NM_PATH: &str = "/org/freedesktop/NetworkManager";
const ACTIVE_CONNECTION: &str = "org.freedesktop.NetworkManager.Connection.Active";
const NEW_CODE: &str = "The VPN server rejected the credentials. Choose Connect VPN again to enter a new password, or update it in VPN Preferences.";
type Settings = HashMap<String, HashMap<String, OwnedValue>>;

#[derive(Debug)]
pub struct CredentialsRejected(&'static str);

impl std::fmt::Display for CredentialsRejected {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.0)
    }
}

impl std::error::Error for CredentialsRejected {}

#[derive(Debug, zbus::DBusError)]
#[zbus(prefix = "org.freedesktop.NetworkManager.SecretAgent")]
enum AgentError {
    NoSecrets(String),
    Failed(String),
}

struct Agent {
    manager: OwnedUniqueName,
    profile: OwnedObjectPath,
    password: Option<Zeroizing<String>>,
    needs_new_code: Arc<AtomicBool>,
}

#[zbus::interface(name = "org.freedesktop.NetworkManager.SecretAgent")]
impl Agent {
    fn get_secrets(
        &mut self,
        _connection: Settings,
        connection_path: ObjectPath<'_>,
        setting_name: &str,
        hints: Vec<String>,
        flags: u32,
        #[zbus(header)] header: Header<'_>,
    ) -> Result<Settings, AgentError> {
        // NetworkManager first looks for stored secrets without allowing interaction.
        let sender_matches = header.sender() == Some(&*self.manager);
        let connection_matches = connection_path == *self.profile;
        eprintln!(
            "GetSecrets requested: setting={setting_name} flags={flags} hints={hints:?} password_available={} sender_matches={sender_matches} connection_matches={connection_matches}",
            self.password.is_some()
        );
        let rejection = if !sender_matches {
            Some("sender is not NetworkManager")
        } else if !connection_matches {
            Some("connection path does not match")
        } else if setting_name != "vpn" {
            Some("setting is not vpn")
        } else if flags & 3 == 0 {
            Some("interaction is not allowed")
        } else if !hints.is_empty() && !hints.iter().any(|hint| hint == "password") {
            Some("password is not among the hints")
        } else {
            None
        };
        if let Some(reason) = rejection {
            eprintln!("GetSecrets rejected: {reason}");
            return Err(AgentError::NoSecrets("No secret for this request".into()));
        }
        let Some(password) = self.password.take() else {
            eprintln!(
                "GetSecrets rejected: the VPN credential was already supplied and a fresh code is required"
            );
            self.needs_new_code.store(true, Ordering::Relaxed);
            return Err(AgentError::NoSecrets("A fresh VPN code is required".into()));
        };
        eprintln!("GetSecrets: supplying the one-time VPN credential");
        let secrets = HashMap::from([("password", password.as_str())]);
        let value = OwnedValue::try_from(Value::from(secrets))
            .map_err(|_| AgentError::Failed("Could not send the VPN credential".into()))?;
        Ok(HashMap::from([(
            "vpn".into(),
            HashMap::from([("secrets".into(), value)]),
        )]))
    }

    fn cancel_get_secrets(&self, _connection_path: ObjectPath<'_>, _setting_name: &str) {}

    fn save_secrets(
        &self,
        _connection: Settings,
        _connection_path: ObjectPath<'_>,
    ) -> Result<(), AgentError> {
        Err(AgentError::Failed(
            "This agent does not store credentials".into(),
        ))
    }

    fn delete_secrets(&self, _connection: Settings, _connection_path: ObjectPath<'_>) {}
}

pub fn activate(
    uuid: &str,
    credential: Option<Zeroizing<String>>,
    cancelled: impl Fn() -> bool,
) -> Result<()> {
    let bus = zbus::blocking::connection::Builder::system()?
        .method_timeout(Duration::from_secs(8))
        .build()
        .context("Could not contact NetworkManager")?;
    let result = activate_on_bus(&bus, uuid, credential, cancelled);
    // Closing also stops the signal reader and unregisters the temporary secret agent.
    let _ = bus.close();
    result
}

fn activate_on_bus(
    bus: &Connection,
    uuid: &str,
    credential: Option<Zeroizing<String>>,
    cancelled: impl Fn() -> bool,
) -> Result<()> {
    let manager = zbus::blocking::fdo::DBusProxy::new(bus)?.get_name_owner(NM.try_into()?)?;
    let settings = Proxy::new(
        bus,
        &manager,
        format!("{NM_PATH}/Settings"),
        format!("{NM}.Settings"),
    )?;
    let profile: OwnedObjectPath = settings
        .call("GetConnectionByUuid", &(uuid,))
        .context("NetworkManager could not find the temporary VPN profile")?;
    let needs_new_code = Arc::new(AtomicBool::new(false));
    if let Some(password) = credential {
        bus.object_server().at(
            format!("{NM_PATH}/SecretAgent"),
            Agent {
                manager: manager.clone(),
                profile: profile.clone(),
                password: Some(password),
                needs_new_code: Arc::clone(&needs_new_code),
            },
        )?;
        let agents = Proxy::new(
            bus,
            &manager,
            format!("{NM_PATH}/AgentManager"),
            format!("{NM}.AgentManager"),
        )?;
        agents
            .call::<_, _, ()>(
                "RegisterWithCapabilities",
                &("io.github.vladimirmoushkov.VpnRdpGnome", 1u32),
            )
            .context("Could not register the one-use VPN credential with NetworkManager")?;
    }

    let rule = zbus::MatchRule::builder()
        .msg_type(Type::Signal)
        .sender(&manager)?
        .interface(ACTIVE_CONNECTION)?
        .member("StateChanged")?
        .build();
    let signals = MessageIterator::for_match_rule(rule, bus, Some(32))?;
    let (events, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        for signal in signals {
            let Ok(signal) = signal else { break };
            if events.send(signal).is_err() {
                break;
            }
        }
    });

    ensure!(!cancelled(), "VPN sign-in cancelled");
    let daemon = Proxy::new(bus, &manager, NM_PATH, NM)?;
    let any = ObjectPath::try_from("/")?;
    let active: OwnedObjectPath = daemon
        .call("ActivateConnection", &(&profile, &any, &any))
        .context("NetworkManager could not start the VPN")?;
    let deadline = Instant::now() + Duration::from_secs(90);
    loop {
        ensure!(!cancelled(), "VPN sign-in cancelled");
        ensure!(
            !needs_new_code.load(Ordering::Relaxed),
            CredentialsRejected(NEW_CODE)
        );
        ensure!(
            Instant::now() < deadline,
            "The VPN connection attempt timed out. Check that the VPN server is reachable."
        );
        match receiver.recv_timeout(Duration::from_millis(100)) {
            Ok(signal) if signal.header().path() == Some(&*active) => {
                let (state, reason): (u32, u32) = signal.body().deserialize()?;
                eprintln!("NetworkManager VPN StateChanged: state={state} reason={reason}");
                match state {
                    // NM_ACTIVE_CONNECTION_STATE_ACTIVATED and DEACTIVATED.
                    2 => return Ok(()),
                    4 if needs_new_code.load(Ordering::Relaxed) => {
                        bail!(CredentialsRejected(NEW_CODE))
                    }
                    4 if matches!(reason, 9 | 10) => {
                        bail!(CredentialsRejected(activation_failure(reason)))
                    }
                    4 => bail!(activation_failure(reason)),
                    _ => {}
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                bail!("Lost contact with NetworkManager during VPN sign-in")
            }
            _ => {}
        }
    }
}

fn activation_failure(reason: u32) -> &'static str {
    // NMActiveConnectionStateReason values from NetworkManager's public D-Bus API.
    match reason {
        3 | 14 => "The network connection was interrupted while signing in to the VPN.",
        6 => "The VPN connection attempt timed out. Check that the VPN server is reachable.",
        7 | 8 => "The NetworkManager OpenVPN service could not start.",
        9 => "NetworkManager did not receive the VPN credentials.",
        10 => "The VPN server rejected the credentials. Check the password and authenticator code.",
        _ => "NetworkManager could not establish the VPN connection.",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_supplies_the_generated_credential_once_for_its_vpn() {
        let manager = OwnedUniqueName::try_from(":1.42").unwrap();
        let profile =
            OwnedObjectPath::try_from("/org/freedesktop/NetworkManager/Settings/6").unwrap();
        let needs_new_code = Arc::new(AtomicBool::new(false));
        let mut agent = Agent {
            manager,
            profile: profile.clone(),
            password: Some(Zeroizing::new("test-only-credential".into())),
            needs_new_code: Arc::clone(&needs_new_code),
        };
        let message =
            zbus::Message::method_call("/org/freedesktop/NetworkManager/SecretAgent", "GetSecrets")
                .unwrap()
                .sender(":1.42")
                .unwrap()
                .build(&())
                .unwrap();
        let mut request = |path, flags| {
            agent.get_secrets(
                Settings::new(),
                path,
                "vpn",
                Vec::new(),
                flags,
                message.header(),
            )
        };
        assert!(matches!(
            request(ObjectPath::try_from("/").unwrap(), 1),
            Err(AgentError::NoSecrets(_))
        ));
        assert!(matches!(
            request(profile.as_ref(), 0),
            Err(AgentError::NoSecrets(_))
        ));
        let secrets = request(profile.as_ref(), 1).unwrap();
        assert_eq!(
            secrets["vpn"]["secrets"].value_signature().to_string(),
            "a{ss}"
        );
        assert!(matches!(
            request(profile.as_ref(), 1),
            Err(AgentError::NoSecrets(_))
        ));
        assert!(needs_new_code.load(Ordering::Relaxed));
    }

    #[test]
    fn rejects_other_senders_settings_and_non_interactive_requests() {
        let manager = OwnedUniqueName::try_from(":1.42").unwrap();
        let profile =
            OwnedObjectPath::try_from("/org/freedesktop/NetworkManager/Settings/6").unwrap();
        let needs_new_code = Arc::new(AtomicBool::new(false));
        let mut agent = Agent {
            manager,
            profile: profile.clone(),
            password: Some(Zeroizing::new("test-only-credential".into())),
            needs_new_code: Arc::clone(&needs_new_code),
        };
        let request_message = |sender: &str| {
            zbus::Message::method_call("/org/freedesktop/NetworkManager/SecretAgent", "GetSecrets")
                .unwrap()
                .sender(sender)
                .unwrap()
                .build(&())
                .unwrap()
        };
        let nm_message = request_message(":1.42");
        let other_message = request_message(":1.43");
        assert!(matches!(
            agent.get_secrets(
                Settings::new(),
                profile.as_ref(),
                "vpn",
                Vec::new(),
                1,
                other_message.header(),
            ),
            Err(AgentError::NoSecrets(_))
        ));
        assert!(matches!(
            agent.get_secrets(
                Settings::new(),
                profile.as_ref(),
                "802-11-wireless-security",
                Vec::new(),
                1,
                nm_message.header(),
            ),
            Err(AgentError::NoSecrets(_))
        ));
        assert!(matches!(
            agent.get_secrets(
                Settings::new(),
                profile.as_ref(),
                "vpn",
                Vec::new(),
                0,
                nm_message.header(),
            ),
            Err(AgentError::NoSecrets(_))
        ));
        assert!(matches!(
            agent.get_secrets(
                Settings::new(),
                profile.as_ref(),
                "vpn",
                vec!["pin".into()],
                1,
                nm_message.header(),
            ),
            Err(AgentError::NoSecrets(_))
        ));
        assert!(agent.password.is_some());
        assert!(!needs_new_code.load(Ordering::Relaxed));
        assert!(
            agent
                .get_secrets(
                    Settings::new(),
                    profile.as_ref(),
                    "vpn",
                    Vec::new(),
                    1,
                    nm_message.header(),
                )
                .is_ok()
        );
        assert!(!needs_new_code.load(Ordering::Relaxed));
    }
}
