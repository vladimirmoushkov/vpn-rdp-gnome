use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use std::path::Path;
use std::process::Command;

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum AudioMode {
    #[default]
    None,
    Redirect,
    Server,
}

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Direction {
    #[default]
    All,
    Local,
    Remote,
}

#[derive(Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Sharing {
    clipboard: bool,
    clipboard_direction: Direction,
    // Legacy clients enabled both file and text transfer with one flag.
    clipboard_files: Option<bool>,
    security_keys: bool,
    smart_cards: Option<bool>,
    audio_mode: AudioMode,
    microphone: bool,
    camera: bool,
    printers: bool,
    shared_folder: String,
}

pub(crate) fn check_folder(folder: &str) -> Result<()> {
    // FreeRDP parses its own comma-separated device arguments even without a shell.
    ensure!(
        !folder.contains([',', '"', '\'', '\\']) && !folder.contains(char::is_control),
        "Choose a folder without commas, quotes, backslashes or control characters."
    );
    let path = Path::new(folder);
    ensure!(
        path.is_absolute() && path.parent().is_some(),
        "Choose a specific local folder."
    );
    let resolved = path
        .canonicalize()
        .context("Shared folder unavailable. Choose another folder or stop sharing it.")?;
    ensure!(
        resolved.is_dir() && resolved.as_os_str() == path.as_os_str(),
        "Choose the folder directly, without symbolic links."
    );
    if let Some(home) = std::env::home_dir() {
        let home = home.canonicalize().unwrap_or(home);
        ensure!(
            !home.starts_with(&resolved),
            "Share a specific folder inside your home directory."
        );
    }
    Ok(())
}

impl Sharing {
    pub(crate) fn apply(&self, command: &mut Command) -> Result<()> {
        if self.clipboard {
            let direction = match self.clipboard_direction {
                Direction::All => "all",
                Direction::Local => "local",
                Direction::Remote => "remote",
            };
            let files = if self.clipboard_files.unwrap_or(true) {
                direction
            } else {
                "off"
            };
            command.arg(format!(
                "/clipboard:direction-to:{direction},files-to:{files}"
            ));
        }
        if self.security_keys {
            command.arg("/tune:FreeRDP_RedirectWebAuthN:TRUE");
        }
        if self.smart_cards.unwrap_or(self.security_keys) {
            command.arg("/smartcard");
        }
        command.arg(match self.audio_mode {
            AudioMode::None => "/audio-mode:none",
            AudioMode::Redirect => "/audio-mode:redirect",
            AudioMode::Server => "/audio-mode:server",
        });
        if self.microphone {
            command.arg("/microphone");
        }
        if self.camera {
            command.arg("/dvc:rdpecam");
        }
        if self.printers {
            command.arg("/printer");
        }
        if !self.shared_folder.is_empty() {
            check_folder(&self.shared_folder)?;
            command.arg(format!("/drive:Shared,{}", self.shared_folder));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn args(options: serde_json::Value) -> Vec<String> {
        let sharing: Sharing = serde_json::from_value(options).unwrap();
        let mut command = Command::new("freerdp");
        sharing.apply(&mut command).unwrap();
        command
            .get_args()
            .map(|value| value.to_str().unwrap().to_string())
            .collect()
    }

    #[test]
    fn new_devices_are_opt_in_and_old_settings_keep_both_devices() {
        assert_eq!(args(json!({})), ["/audio-mode:none"]);
        assert_eq!(
            args(json!({"clipboard":true,"securityKeys":true})),
            [
                "/clipboard:direction-to:all,files-to:all",
                "/tune:FreeRDP_RedirectWebAuthN:TRUE",
                "/smartcard",
                "/audio-mode:none",
            ]
        );
    }

    #[test]
    fn device_choices_are_independent() {
        assert_eq!(
            args(json!({"securityKeys":true,"smartCards":false,"audioMode":"server"})),
            ["/tune:FreeRDP_RedirectWebAuthN:TRUE", "/audio-mode:server"]
        );
        assert_eq!(
            args(
                json!({"smartCards":true,"audioMode":"redirect","microphone":true,
            "camera":true,"printers":true})
            ),
            [
                "/smartcard",
                "/audio-mode:redirect",
                "/microphone",
                "/dvc:rdpecam",
                "/printer"
            ]
        );
        assert!(serde_json::from_value::<Sharing>(json!({"audioMode":"invalid"})).is_err());
    }

    #[test]
    fn files_follow_clipboard_direction_or_stay_disabled() {
        assert_eq!(
            args(json!({"clipboard":true,"clipboardDirection":"local","clipboardFiles":false}))[0],
            "/clipboard:direction-to:local,files-to:off"
        );
        assert_eq!(
            args(json!({"clipboard":true,"clipboardDirection":"remote","clipboardFiles":true}))[0],
            "/clipboard:direction-to:remote,files-to:remote"
        );
        assert_eq!(
            args(json!({"clipboard":false,"clipboardFiles":true})),
            ["/audio-mode:none"]
        );
    }

    #[test]
    fn share_one_local_directory_as_one_argument() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().canonicalize().unwrap().join("Shared files");
        std::fs::create_dir(&dir).unwrap();
        assert_eq!(
            args(json!({"sharedFolder":dir}))[1],
            format!("/drive:Shared,{}", dir.display())
        );
        let link = root.path().join("link");
        std::os::unix::fs::symlink(&dir, &link).unwrap();
        assert!(check_folder(link.to_str().unwrap()).is_err());
        for path in [
            "/",
            "relative",
            "*",
            "/tmp/bad,name",
            "/tmp/bad\"name",
            "/tmp/a\nb",
        ] {
            assert!(check_folder(path).is_err());
        }
        std::fs::remove_dir(&dir).unwrap();
        assert!(check_folder(dir.to_str().unwrap()).is_err());
    }
}
