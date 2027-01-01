# VPN Remote Desktop for GNOME

A GNOME 51 top-bar extension and Rust user service for connecting saved Windows desktops over one OpenVPN split tunnel. Profiles that use the same OpenVPN file can run together, up to four desktops at once. Based on the workflow in [VPN Remote Desktop for Windows](https://github.com/vladimirmoushkov/vpn-rdp-tray).

## Install

Download the x86-64 package for your distribution from [GitHub Releases](https://github.com/vladimirmoushkov/vpn-rdp-gnome/releases). The packages require GNOME Shell 51 and FreeRDP 3.33.1 or later in the FreeRDP 3 series. Apply your distribution's security updates first. The same minimum applies if you installed FreeRDP separately. [FreeRDP certificate fix](https://github.com/FreeRDP/FreeRDP/security/advisories/GHSA-jq25-3374-4262) · [FreeRDP WebAuthn fix](https://github.com/FreeRDP/FreeRDP/security/advisories/GHSA-52rf-pppx-qm55)

Verify the package's signed GitHub build attestation before installing. Replace the filename with the package you downloaded. [GitHub artifact attestation verification](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations)

```sh
gh attestation verify ./vpn-rdp-gnome-0.11.2-1-x86_64.pkg.tar.zst \
  --repo vladimirmoushkov/vpn-rdp-gnome \
  --signer-workflow vladimirmoushkov/vpn-rdp-gnome/.github/workflows/release-packages.yml \
  --source-ref refs/tags/v0.11.2
```

Use the tag corresponding to the package version. If you download a separate Sigstore bundle, add `--bundle ./arch.sigstore.jsonl` or the corresponding Fedora or Ubuntu filename.

```sh
# CachyOS or Arch Linux with GNOME 51
sudo pacman -U ./vpn-rdp-gnome-0.11.2-1-x86_64.pkg.tar.zst

# Fedora Workstation 45
sudo dnf install ./vpn-rdp-gnome-0.11.2-1.fc45.x86_64.rpm

# Ubuntu Desktop 26.10 with a compatible FreeRDP SDL package installed
sudo apt install ./vpn-rdp-gnome_0.11.2.ubuntu26.10_amd64.deb
```

Ubuntu needs a separately installed FreeRDP SDL package that meets the minimum when its archive version is older.

From a GNOME terminal, enable the extension:

```sh
gnome-extensions enable vpn-rdp-gnome@vladimirmoushkov.github.io
```

If GNOME has not discovered the system extension yet, log out and back in, then run the enable command. Open the VPN icon in the top bar and choose **Preferences**, or press **Super** and search for **VPN Remote Desktop**. The app-menu launcher provides the same settings and can connect the VPN while the extension is disabled.

## Profiles and diagnostics

Your existing settings appear as **Default**. On **Home**, use the menu beside **Connection profile** to add a blank profile, duplicate the current one, rename it or remove it. Select a profile on Home or in the top-bar menu. Finish pending edits and disconnect the VPN before switching. Switching profiles never starts a connection.

Each profile remembers its OpenVPN file, VPN and desktop settings, display mode, device sharing, startup and recovery choices. Only the selected profile can start at login. Window glow, full-screen controls and shortcuts are shared. Removing a profile keeps the original OpenVPN file, system host mappings and GNOME Keyring entries. Profiles using the same OpenVPN file share its TOTP seed, use the same saved password when the VPN username matches, and form one machine group that can stay connected together. You can switch the selected profile while the VPN is connected when both profiles use that same OpenVPN file.

Choose **Check setup** on Home to check the session service, saved desktop settings, OpenVPN file readability, NetworkManager, default routing, FreeRDP and, when selected, Microsoft Entra support. These local checks leave the connection state alone. They cannot confirm that a VPN server or Windows PC is reachable. **Copy report** copies the app version and check results with troubleshooting hints. It omits names, addresses, paths, credentials and raw logs. For machine-readable dependency checks, run `vpn-rdp-gnome doctor --json`.

## Sharing

Open **Sharing** to choose what Windows can use for the selected profile. Home and the top bar summarize sharing before you connect. Changes take effect with the next **Connect RDP**. To stop sharing during a session, disconnect RDP, adjust the settings and reconnect. You can leave the VPN up.

- **Clipboard** supports both directions, one direction or off. File transfers have a separate switch and follow the same direction. Profiles upgraded from 0.7.0 keep their previous clipboard behavior.
- **Shared folder** makes one selected folder available as **Shared** in Windows Explorer under **This PC**. Windows can read, change and delete files in it. Choose a dedicated local folder, then confirm. The app rejects the filesystem root, your entire home directory, symbolic links and paths containing commas, quotes, backslashes or control characters. Use the clear button to stop sharing it on the next connection.
- **Windows audio** can play here, stay on the remote PC or be muted. Microphone and camera sharing are separate choices.
- **Devices** includes local printers, security keys and smart cards. The previous combined authentication switch maps to **Both** when enabled.

New profiles start with sharing off. Duplicate profiles retain audio playback preferences but require new permission for clipboard, folders and local devices. Windows policy, local hardware and FreeRDP build options determine which features work. **Check setup** checks the selected folder and looks for CUPS or PC/SC support when the corresponding device is enabled.

## Connect

1. On **Home**, choose **Set up VPN**. Select the original `.ovpn` file and enter the VPN username. Leave **Ask every time** selected if you use NetworkManager and a separate authenticator.
2. On **Remote Desktop**, enter the desktop hostname, its VPN IP, or both. Select **Save**. Microsoft Entra requires the registered hostname. The app routes to the IP you enter, or resolves the hostname before connecting if the IP field is blank. Saving both fields updates that hostname in `/etc/hosts` through GNOME's administrator prompt. A mapping that already matches saves without another prompt.
3. Choose **Classic Windows** or **Microsoft Entra**, enter your username or email and check the port. Choose your display mode and review the **Sharing** tab before connecting.
4. On **Home** or in the top-bar menu, choose **Connect VPN + RDP (all)** to open every configured desktop, or open the **Connect VPN** submenu to choose one desktop or connect the VPN alone. If the VPN is already up, choose **Connect RDP**. For Entra, finish sign-in in your browser when Microsoft asks and let the browser return control to FreeRDP.

**Home** and the top-bar menu show the VPN duration and desktop state separately. With the Shell extension enabled, **Show desktop** brings the existing window forward, including from another workspace, without signing in again. The top-bar menu's **Connect VPN** submenu lists every desktop and its state, with **Connect VPN + RDP (all)** above it for opening all configured desktops together. The menu also lets you toggle full screen. **Disconnect RDP** keeps the VPN connected. **Disconnect VPN** asks for confirmation if it would also close a desktop or interrupt its sign-in.

### Multiple machines

Each **Remote Desktop** tab is one Windows PC. Choose **Add desktop** to add up to four tabs. Tabs are labelled from their saved hostname, or from the VPN IP address when there is no hostname; there is no separate desktop name to maintain. Each tab keeps its own hostname/IP address, RDP port, Windows username, sign-in method and Windows password. Use **Apply desktop address** to save a tab's address. Connecting the VPN routes every configured desktop in the machine group — all tabs of profiles that use the same OpenVPN file. Up to four desktops can stay open at once; **Disconnect RDP** closes the selected desktop while the VPN keeps all other sessions running. Profiles on a different OpenVPN file still require a VPN reconnect before switching.

Classic Windows desktops can save a Windows password in GNOME Keyring per desktop, OpenVPN profile and Windows account. The password is passed to FreeRDP on standard input and is never placed on the command line or written to logs. Microsoft Entra desktops do not ask for or use a saved Windows password; Microsoft sign-in provides the credential.

### Desktop preview

**Desktop preview** starts on by default for each profile. After Windows sign-in, open the top-bar menu to see a preview for every signed-in desktop. Select a preview to bring that machine's window forward. The selected profile's **Desktop preview** switch and **Remote Desktop → Window effects → Preview desktop in the top bar** control whether its own preview appears. The choice takes effect immediately and is saved per profile, including duplicates.

The preview appears only while the menu is open and FreeRDP has reported a successful Windows sign-in. If the server does not report sign-in, use **Show desktop**. A minimized window may show its last frame until restored.

GNOME mirrors the window locally without saving images. Anyone who can see your screen, including during screen sharing, can see the preview while the menu is open.

### VPN sign-in

On **VPN**, choose **Saved password** to save and use a password without adding a code. Choose **Password + TOTP** to require a saved authenticator seed. Upgrades with saved credentials retain automatic seed detection until you select a different method.

Passwords are saved per OpenVPN file and VPN username. A TOTP seed belongs to the OpenVPN file. Both are stored in GNOME Keyring and accessible to your signed-in account. Switching methods keeps existing secrets. To delete one, select the method that shows it and choose **Remove**. Select **Ask every time** to return to manual sign-in.

If your profile permits local authenticator enrollment, enter a Base32 seed or use the `hex:` prefix. Match the algorithm and period to your enrollment before saving the seed. The app adds a fresh six-digit code to the saved password. With only a seed saved, it asks for your password and offers to remember it. If the VPN rejects saved credentials, choose **Connect VPN** to sign in again.

### Routing and desktop settings

**VPN → VPN routing → VPN subnet** is blank by default. The VPN then routes only to the desktop IP using an IPv4 `/32` or IPv6 `/128` route. To reach a network through the tunnel, enter its subnet, such as `10.20.0.0/16` or `10.20.0.0/255.255.0.0`, apply it and reconnect the VPN. The app adds an individual route for any desktop IP outside that subnet.

**Connect RDP** applies your current desktop settings over the active VPN. If you change the desktop address to one outside the active VPN routes, reconnect the VPN to update those routes.

The original profile is staged privately and imported through NetworkManager. NetworkManager maintains a separate route for the OpenVPN transport endpoint. The app ignores VPN-pushed routes and DNS, routes only the configured machine IPs, checks IPv4 and IPv6 default routes, and verifies TCP reachability through the tunnel before launching each FreeRDP client. Closing RDP leaves the VPN connected. Disconnecting the VPN or losing its route closes every FreeRDP client launched by the app.

**Start VPN with the GNOME session** starts the VPN at GNOME login. **Recover VPN after a network interruption** starts sign-in once the network returns. Enter your credentials when prompted. The app shows desktop notifications for connection steps and slow operations (transient), and persistent high-urgency desktop notifications for sign-in and connection failures so errors remain in the notification tray. Failures and secret-agent decisions are also written to the user journal (`journalctl --user -u vpn-rdp-gnome.service -u vpn-rdp-entra.service`), without logging passwords or TOTP seeds. If systemd-resolved has cached a failed VPN server lookup but an uncached lookup succeeds, the app refreshes its DNS cache and retries. If the server name still cannot be resolved, check the network DNS and the server address in the selected OpenVPN profile. If another sign-in failure occurs while the network is up, choose **Connect VPN** to retry. Choosing **Disconnect VPN** cancels recovery for the current service run.

**Restore VPN after sleep** reconnects a VPN that was active before sleep once the uplink is available. If a new VPN sign-in needs credentials, complete the VPN prompt. The app keeps the existing RDP session when the same tunnel and route survive wake. It waits for **Connect RDP** after a tunnel replacement or a Windows session disconnect, since a fresh sign-in could interrupt someone using the Windows PC.

An existing RDP connection stays open as long as the same live tunnel still carries its traffic. An unavailable Windows desktop leaves the VPN connected. VPN recovery follows NetworkManager's connection state, so silent transport failures depend on OpenVPN detecting the lost peer. If Windows ends the RDP connection or the tunnel is replaced, the app waits for **Connect RDP** again. A new RDP sign-in can interrupt someone using the Windows PC. FreeRDP automatic redial and the older automatic-open setting are disabled so a later sign-in on Windows cannot trigger an unattended takeover.

FreeRDP validates the configured hostname and reuses certificates saved for that host and port. With **Review unknown or changed certificates** enabled, the GNOME dialog for Entra connections offers **Trust and Remember** after you verify the SHA-256 fingerprint with your administrator. Windows issues short-lived Entra device certificates, often with a new key each day. The app accepts a renewal without prompting when it keeps the approved device identity (subject and issuer), the configured hostname, a valid period, and server-auth usage, checked over the VPN tunnel before storing it. A different device identity or issuer requires review. Classic Windows connections use FreeRDP's certificate dialog. The shield shows when Microsoft sign-in is pending and displays the open status once FreeRDP initializes the desktop window. Browser mode uses your existing browser profile and supplies your configured account as a sign-in hint. Microsoft Entra controls whether a fresh confirmation or MFA prompt is required.

For Entra connections, turn on **Reuse Microsoft sign-in** under **Remote Desktop**. The app asks Microsoft silently first, using its HTTPS callback for embedded desktop browsers. If Microsoft accepts the saved session, the next window you see is the Windows desktop. If Microsoft asks you to sign in, approve access, or complete MFA, the private sign-in window appears. **Open in Browser** starts sign-in in your normal browser if your organization requires it. The private WebKitGTK 6.0 session survives a restart of the VPN and Remote Desktop service and keeps its profile under `$XDG_DATA_HOME/vpn-rdp-gnome/entra` (usually `~/.local/share/vpn-rdp-gnome/entra`). Your normal browser has its own sign-in session.

### Desktop window and keyboard

The first connection opens full screen. Full screen follows the window's monitor and remembers the last monitor used for the profile. With the extension enabled, full screen on the primary monitor moves the desktop to its own GNOME workspace. Drag the controls by the grip to dock them along the top, left or right edge. Exiting full screen restores the previous workspace.

Turn off **Remote Desktop → Display → Open in full screen** to set **Window size (%)** for the selected profile. Choose 50–90% of the screen width and height. The default is 85%, with room for the panel and title bar. Changes apply on the next RDP connection. Multiple-monitor mode manages its own size. Home uses the primary display reported by the extension, falling back to the first GTK display if the extension is unavailable.

**Maximize** or double-clicking the title bar enters full screen on the desktop workspace. Use **Ctrl+Shift+F**, the top-bar menu or the floating controls to change the saved full-screen preference. FreeRDP may briefly disable resizing while Windows negotiates display support, so GNOME can hide the title-bar maximize button until sign-in finishes.

With the extension enabled, **Ctrl+Shift+F** toggles full screen and **Ctrl+Shift+M** minimizes the desktop. Display brightness up and down stay with GNOME. Other GNOME shortcuts, including **Alt+Tab** and **Ctrl+Shift+N**, pass through to the focused RDP window. SDL3 follows GNOME's natural scrolling preference.

With the RDP window focused, **Left Alt+Shift** switches input languages if the shortcut is enabled in Windows, and **Alt+F4** goes to Windows. Typing follows the selected Windows keyboard layout. The launcher disables FreeRDP's built-in Right Shift shortcuts by default. An explicit, nonempty `SDL_KeyModMask` in your FreeRDP preferences still applies.

To update the system hostname mapping from a terminal, use the same package helper with sudo:

```sh
sudo /usr/lib/vpn-rdp-gnome/hosts-helper upsert desktop.example.test 10.20.30.40
```

The helper updates the named alias and preserves other entries. Once written, the hosts entry is a system setting. Clearing either field in the app leaves the existing system entry in place.

## Build and check

```sh
cargo test --locked
cargo run --locked -- doctor
cargo run --locked -- import-check --profile '/path/to/original-client.ovpn' --allow-route 10.20.30.40/32
makepkg -s
```

For Ubuntu, install the build dependencies in `debian/control`, then download the pinned FreeRDP source and build the binary package from the project root.

```sh
curl --fail --location --output freerdp-3.33.1.tar.gz \
  https://codeload.github.com/FreeRDP/FreeRDP/tar.gz/refs/tags/3.33.1
dpkg-buildpackage -b -us -uc
```

For Fedora, use `packaging/vpn-rdp-gnome.spec`. Install its build dependencies, place the GitHub tag archive and FreeRDP archive listed in the spec in the RPM source directory, then run `rpmbuild -bb packaging/vpn-rdp-gnome.spec`.

The release workflow uses `bash packaging/build-release.sh arch /path/to/output` with Docker to package a clean Git checkout under neutral paths. Use `fedora` or `ubuntu` in place of `arch` for the other targets. GitHub Actions signs an attestation for each package built by the release workflow.

The `vpn-check` CLI subcommand can test a temporary connection and launch FreeRDP without the GNOME panel. Run `vpn-rdp-gnome vpn-check --help` for the options. If testing from a sandbox, set `VPN_RDP_RUNTIME_DIR` to a private directory visible to both the program and NetworkManager. In a regular graphical session it uses `$XDG_RUNTIME_DIR`.

On GNOME Shell 51, run `bash packaging/test_preview.sh` for Wayland and `bash packaging/test_preview.sh x11` for XWayland. Both check preview, shortcuts and window behavior with a synthetic GTK client and virtual keyboard in a private headless session.
