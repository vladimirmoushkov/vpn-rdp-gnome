%global debug_package %{nil}

Name:           vpn-rdp-gnome
Version:        0.11.2
Release:        1%{?dist}
Summary:        GNOME OpenVPN split tunnel and FreeRDP launcher
License:        LicenseRef-Unspecified AND Apache-2.0
URL:            https://github.com/vladimirmoushkov/vpn-rdp-gnome
Source0:        %{url}/archive/refs/tags/v%{version}.tar.gz#/%{name}-%{version}.tar.gz
Source1:        https://codeload.github.com/FreeRDP/FreeRDP/tar.gz/refs/tags/3.33.1#/freerdp-3.33.1.tar.gz

BuildRequires:  cargo, gcc, glib2-devel, desktop-file-utils, iproute, patch, python3, openssl
BuildRequires:  tar, gzip
Requires:       gnome-shell >= 51, gnome-shell < 52, gjs, libadwaita, gtk4
Requires:       NetworkManager, NetworkManager-openvpn-gnome, freerdp >= 2:3.33.1
Requires:       libsecret, gnome-keyring, iproute, python3, openssl, polkit, systemd
Requires:       xdg-utils, desktop-file-utils, /usr/bin/stdbuf
Recommends:     webkitgtk6.0

%description
Connect a split-tunnel OpenVPN profile and launch one Windows desktop from
GNOME Shell. Supports GNOME Keyring and Microsoft Entra sign-in.

%prep
%autosetup
sh packaging/prepare-entra.sh "%{SOURCE1}" build/freerdp

%build
sh packaging/cargo.sh build --release --locked

%install
sh packaging/stage.sh "%{buildroot}" target/release/vpn-rdp-gnome build/freerdp "%{_licensedir}/%{name}"

%check
sh packaging/cargo.sh test --release --locked
python3 -B packaging/test_hosts.py
python3 -B packaging/test_entra.py build/freerdp/client/common/xdg-aad-helper/xdg-aad-helper.py
python3 -B packaging/test_certificate_renewal.py
glib-compile-schemas --strict --dry-run extension/schemas
desktop-file-validate packaging/*.desktop

%files
%license %{_licensedir}/%{name}/FreeRDP-LICENSE
%doc README.md
%{_bindir}/vpn-rdp-gnome
%{_prefix}/lib/vpn-rdp-gnome/
%{_prefix}/lib/systemd/user/vpn-rdp-gnome.service
%{_prefix}/lib/systemd/user/vpn-rdp-entra.service
%{_datadir}/gnome-shell/extensions/vpn-rdp-gnome@vladimirmoushkov.github.io/
%{_datadir}/dbus-1/services/io.github.vladimirmoushkov.VpnRdpGnome.service
%{_datadir}/applications/io.github.vladimirmoushkov.VpnRdpGnome.Settings.desktop
%{_datadir}/polkit-1/actions/io.github.vladimirmoushkov.VpnRdpGnome.hosts.policy
%config(noreplace) %{_sysconfdir}/xdg/autostart/io.github.vladimirmoushkov.VpnRdpGnome.Autostart.desktop

%changelog
* Fri Jan 01 2027 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.11.2-1
- Store per-desktop Windows passwords in GNOME Keyring and pass them to classic FreeRDP over standard input.
- Keep Microsoft Entra desktops free of Windows password prompts.
- Derive desktop labels from hostnames or VPN addresses, migrate old names and keep the selected desktop in sync.
- Show every desktop in the top-bar Connect VPN submenu with its state, and add Connect VPN + RDP (all).
- Reconcile live machine identifiers and harden certificate review probes.

* Fri Jan 01 2027 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.11.1-1
- Accept renewed Entra device certificates for the approved device identity and issuer.
- Enter full screen on the desktop workspace when maximizing the desktop window.
- Show the fingerprint dialog in a normal window without a dark border.
- Enable desktop preview in the top-bar menu by default for each profile.
- Keep up to four Windows desktops per profile as tabs on the Remote Desktop tab.
- Route every configured desktop in the machine group and cap four concurrent sessions.
- Show a live preview for every signed-in desktop in the top-bar menu and focus the selected window.

* Mon Dec 28 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.10.1-1
- Keep full screen on the monitor the window is on and remember the last monitor per profile.

* Sun Dec 27 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.10.0-1
- Size windowed desktops using the current monitor and per-profile window percentage.
- Keep maximize separate from full screen and remember explicit mode changes.
- Route shortcuts to the focused remote window across monitors.

* Sun Dec 27 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.9.0-1
- Add an optional per-profile preview in the top-bar menu after Windows sign-in.
- Restore the existing window when the preview is selected.
- Keep display brightness local and minimize with Ctrl+Shift+M.

* Sun Dec 27 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.8.0-1
- Add per-profile clipboard, folder, audio, video, printer and authentication device settings.
- Summarize sharing before connection and check folder and device support.

* Sun Dec 27 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.7.0-1
- Add named connections, local setup checks and a copyable diagnostic report.
- Scope password rejection state to the OpenVPN file and account.

* Sun Dec 27 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.6.0-1
- Add Home, live VPN and desktop status, window restore and disconnect confirmation.
- Simplify manual, saved-password and authenticator sign-in.

* Sun Dec 27 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.5.14-1
- Apply current desktop settings over the active VPN and guard unsaved addresses.
- Improve sign-in feedback, keyring handling, login recovery and notifications.
- Keep VPN sessions active when Windows is offline and review changed certificate keys.

* Sat Dec 26 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.5.12-1
- Preserve legacy OpenVPN cipher profiles on modern OpenVPN by appending data-ciphers and data-ciphers-fallback during profile staging.

* Sat Dec 26 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.5.11-1
- Add a VPN password field in Preferences and re-prompt after saved-password rejection.
- Send persistent high-urgency failure notifications and log errors to the user journal.
- Fall back to browser Entra sign-in when the embedded WebView session is unavailable.

* Sun Dec 13 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.5.10-1
- Reuse an approved Entra certificate when its key persists across renewals.
- Require explicit server-auth usage and re-check the store around the swap.

* Thu Dec 10 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.5.9-1
- Add an optional VPN subnet and keep desktop-only routing by default.
- Forward Alt+F4 and the Windows layout shortcut to the focused RDP desktop.

* Tue Dec 08 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.5.8-1
- Remember selected VPN passwords in GNOME Keyring across restarts.
- Detect VPN DNS failures early and recover from stale resolver entries.
- Report the reason or exit code when FreeRDP closes during startup.

* Sun Dec 06 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.5.7-1
- Reuse Microsoft sign-in silently with the desktop HTTPS callback.
- Remember the VPN password for the GNOME session when requested.
- Improve Remote Desktop window controls and connection notifications.

* Sun Dec 06 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.5.6-1
- Forward Alt+Shift to the focused RDP session and disable FreeRDP's default typing shortcuts.
- Improve VPN endpoint failover and stop retrying a rejected authenticator code.

* Sat Dec 05 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.5.5-1
- Keep the private Entra browser session between connections and start FreeRDP in the saved display mode.

* Sat Dec 05 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.5.4-1
- Add an optional private Entra sign-in window with silent session reuse.

* Sat Dec 05 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.5.3-1
- Prompt for the VPN password and build packages with signed attestations.
- Open fullscreen from the title bar and keep GNOME shortcuts local.

* Sat Dec 05 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.5.2-1
- Restore VPN on service restart, add one-click VPN and RDP, and fix Entra certificate review.

* Sat Dec 05 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.5.1-1
- Restore Entra browser sign-in and show pending RDP attempts separately.

* Sat Dec 05 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.5.0-1
- Update RDP startup, window handling and VPN wake recovery.

* Mon Nov 30 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.4.2-1
- Require a patched FreeRDP client and remap Rust build paths.

* Mon Nov 30 2026 VPN RDP GNOME <vladimirmoushkov@users.noreply.github.com> - 0.4.1-1
- Package VPN Remote Desktop for GNOME 51 on Fedora 45.
