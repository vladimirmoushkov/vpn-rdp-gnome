# Repository guide

VPN Remote Desktop for GNOME targets GNOME Shell 51 on Linux. It uses NetworkManager to start an OpenVPN split tunnel and FreeRDP 3.33.1 or later in the 3.x series to open up to four Windows desktops on that tunnel.

## Code map

- `src/main.rs` provides the Rust CLI and FreeRDP launcher. `src/service.rs` owns the session D-Bus API, VPN recovery, and RDP process lifetime.
- `src/profile.rs`, `src/network.rs`, and `src/vpn_sign_in.rs` handle profile staging and import, kernel route checks, and NetworkManager sign-in. `src/keyring.rs` handles saved credentials. `src/rdp_ui.rs` handles FreeRDP configuration and certificate review.
- `extension/` contains the GNOME Shell extension, shared Adwaita preferences, standalone settings app, autostart, and GSettings schema. Keep `configFrom()` in `extension/connection.js`, Rust's `Settings`, and schema defaults compatible with existing installations.
- `packaging/` contains the systemd user and D-Bus units, Polkit and `/etc/hosts` helper, Entra helpers, and common install staging. Package entry points are `PKGBUILD`, `packaging/vpn-rdp-gnome.spec`, and `debian/rules`.
- Home and the top-bar menu use `sessionView()` and `watchSession()` in `extension/connection.js`. Keep the older single-desktop D-Bus methods available during upgrades. Only the Shell extension activates a tracked desktop window or selects among the tracked machine windows.

The selected connection uses the original GSettings keys. `extension/profiles.js` saves inactive profiles atomically. Decide whether new keys belong in its per-profile list. Keep credentials in GNOME Keyring. The clipboard report in `extension/diagnostics.js` uses fixed labels and validated version numbers.

## Behavior to preserve

- Keep imported profiles temporary and private. Limit routing to configured destination prefixes, ignore VPN-pushed DNS and routes, and check IPv4 and IPv6 tunnel routes before launching FreeRDP.
- Keep certificate verification enabled and preserve the distinction between the RDP hostname used for identity and the IP used for routing. Keep credentials and complete OAuth callback URLs out of arguments and logs.
- Keep per-profile sharing opt-in. Match `sharingFrom()` to `src/sharing.rs` and keep redirection out of certificate probes. Use temporary folders in tests.
- Keep desktop preview on by default per profile. Mirror only tracked signed-in windows in the open Shell menu. Never store frames or send them over D-Bus.
- Machines are the desktop tabs of each profile (`desktop-machines`, `desktop-machine`), keyed by profile and tab name. Route only their configured destinations, cap concurrent desktops at four, and mirror the selected tab into the original GSettings keys.
- Title-bar Maximize enters full screen on the desktop workspace. Pass logical window dimensions and scale separately. Register only the extension's two shortcuts. Leave display brightness with GNOME and let the focused RDP client receive other shortcuts.
- Require a user action for a new RDP sign-in. Closing RDP leaves the VPN up, and VPN recovery or wake can preserve a surviving session on the same tunnel.
- Use synthetic fixtures for profiles and credentials. Live tunnel, GNOME window, and sign-in checks require a configured test session. Use a temporary staging root for package checks.

## Checks

```sh
cargo fmt --all -- --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
python3 -B packaging/test_hosts.py
python3 -B packaging/test_certificate_renewal.py
xvfb-run -a gjs -m packaging/test_preferences.js
bash packaging/test_preview.sh
bash packaging/test_preview.sh x11
glib-compile-schemas --strict --dry-run extension/schemas
desktop-file-validate packaging/*.desktop
```

The Rust network tests use Linux netlink and loopback TCP. The preferences test uses a private D-Bus service, in-memory GSettings and a simulated keyring. The preview test needs GNOME Shell 51 and launches its own headless Wayland session with a synthetic GTK window. The Entra tests use a temporary Unix socket and the patched FreeRDP source. With a copy of the pinned archive in the project root, run the Entra tests using a fresh temporary directory.

```sh
scratch=$(mktemp -d)
sh packaging/prepare-entra.sh freerdp-3.33.1.tar.gz "$scratch/freerdp"
python3 -B packaging/test_entra.py "$scratch/freerdp/client/common/xdg-aad-helper/xdg-aad-helper.py"
```

`bash packaging/build-release.sh {arch|fedora|ubuntu} OUTPUT_DIRECTORY` uses Docker and builds the committed `HEAD`. Keep the Cargo, Arch, RPM, and Debian versions aligned when preparing a release.
