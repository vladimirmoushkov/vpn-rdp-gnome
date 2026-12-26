# VPN Remote Desktop for GNOME

A GNOME 51 top-bar extension and Rust user service for connecting one OpenVPN split tunnel to one Windows desktop. Based on the workflow in [VPN Remote Desktop for Windows](https://github.com/vladimirmoushkov/vpn-rdp-tray).

## Install

Download the x86-64 package for your distribution from [GitHub Releases](https://github.com/vladimirmoushkov/vpn-rdp-gnome/releases). The packages require GNOME Shell 51 and FreeRDP 3.33.1 or later in the FreeRDP 3 series. Apply your distribution's security updates first. The same minimum applies if you installed FreeRDP separately. [FreeRDP certificate fix](https://github.com/FreeRDP/FreeRDP/security/advisories/GHSA-jq25-3374-4262) · [FreeRDP WebAuthn fix](https://github.com/FreeRDP/FreeRDP/security/advisories/GHSA-52rf-pppx-qm55)

Verify the package's signed GitHub build attestation before installing. Replace the filename with the package you downloaded. [GitHub artifact attestation verification](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations)

```sh
gh attestation verify ./vpn-rdp-gnome-0.5.10-1-x86_64.pkg.tar.zst \
  --repo vladimirmoushkov/vpn-rdp-gnome \
  --signer-workflow vladimirmoushkov/vpn-rdp-gnome/.github/workflows/release-packages.yml \
  --source-ref refs/tags/v0.5.10
```

Use the tag corresponding to the package version. If you download a separate Sigstore bundle, add `--bundle ./arch.sigstore.jsonl` or the corresponding Fedora or Ubuntu filename.

```sh
# CachyOS or Arch Linux with GNOME 51
sudo pacman -U ./vpn-rdp-gnome-0.5.10-1-x86_64.pkg.tar.zst

# Fedora Workstation 45
sudo dnf install ./vpn-rdp-gnome-0.5.10-1.fc45.x86_64.rpm

# Ubuntu Desktop 26.10 with a compatible FreeRDP SDL package installed
sudo apt install ./vpn-rdp-gnome_0.5.10.ubuntu26.10_amd64.deb
```

Ubuntu needs a separately installed FreeRDP SDL package that meets the minimum when its archive version is older.

From a GNOME terminal, enable the extension:

```sh
gnome-extensions enable vpn-rdp-gnome@vladimirmoushkov.github.io
```

If GNOME has not discovered the system extension yet, log out and back in, then run the enable command. Open the VPN icon in the top bar and choose **Preferences**, or press **Super** and search for **VPN Remote Desktop**. The app-menu launcher provides the same settings and can connect the VPN while the extension is disabled.

## Connect

1. In **General**, enter the desktop hostname, its VPN IP, or both. Select **Save**. Microsoft Entra requires the registered hostname. The app routes to the IP you enter, or resolves the hostname before connecting if the IP field is blank. Saving both fields updates that hostname in `/etc/hosts` through GNOME's administrator prompt. A mapping that already matches saves without another prompt.
2. In **VPN**, choose the original `.ovpn` file and enter the VPN username. Enter your password in **VPN password** and select **Save** to store it in GNOME Keyring for that account (or leave it unsaved to be prompted at sign-in). For a work account, keep **Use saved credentials and password prompt** off so you enter the password and a current code from a separate authenticator in the NetworkManager prompt.
3. In **Remote Desktop**, choose **Classic Windows** or **Microsoft Entra**, then enter the port and username. You can enable full-screen or multi-monitor display, clipboard sharing, and security-key or smart-card redirection.
4. When the Windows PC is available, choose **Connect VPN + RDP** on **General** or in the top-bar menu. If the VPN is already up, choose **Connect RDP**. Use **Connect VPN** for VPN access alone. For Entra, finish sign-in in your browser when Microsoft asks and let the browser return control to FreeRDP.

For a profile that permits local authenticator enrollment, save the TOTP seed in GNOME Keyring and enable **Use saved credentials and password prompt**. Enter a Base32 seed or use the `hex:` prefix and match the enrollment algorithm and period. Save the VPN password in the **VPN password** row or enter it in the sign-in prompt; **Remember this password in GNOME Keyring** in the prompt saves it persistently, while the password row only saves when you select **Save**. The app adds a fresh six-digit code from the saved seed and gives the combined credential to NetworkManager once. Saved passwords are stored per profile and VPN username in the default persistent keyring, so they remain available after sign-out and restart. Use **Remove** on the **Password in Keyring** row to clear a saved password and get a fresh password prompt on the next sign-in. The saved password and TOTP seed are both accessible to your signed-in account. If a saved password is rejected by the VPN server, the next interactive sign-in prompts for a new password instead of silently reusing the rejected one.

To switch an existing work profile to a separate authenticator, verify that the separate device can generate usable codes. Turn off **Use saved credentials and password prompt**, then use **Remove** on the TOTP seed and Password in Keyring rows to clear both entries for the selected profile and account.

**General → VPN routing → VPN subnet** is blank by default. The VPN then routes only to the desktop IP using an IPv4 `/32` or IPv6 `/128` route. To reach a network through the tunnel, enter its subnet, such as `10.20.0.0/16` or `10.20.0.0/255.255.0.0`, apply it and reconnect the VPN. The app adds an individual route for any desktop IP outside that subnet.

The original profile is staged privately and imported through NetworkManager. NetworkManager maintains a separate route for the OpenVPN transport endpoint. The app ignores VPN-pushed routes and DNS, checks IPv4 and IPv6 default routes, and verifies TCP reachability through the tunnel before launching FreeRDP. Closing RDP leaves the VPN connected. Disconnecting the VPN or losing its route closes the FreeRDP client launched by the app.

**Start VPN with the GNOME session** starts the VPN at GNOME login. **Recover VPN after a network interruption** starts sign-in once the network returns. Enter your credentials when prompted. The app shows desktop notifications for connection steps and slow operations (transient), and persistent high-urgency desktop notifications for sign-in and connection failures so errors remain in the notification tray. Failures and secret-agent decisions are also written to the user journal (`journalctl --user -u vpn-rdp-gnome.service -u vpn-rdp-entra.service`), without logging passwords or TOTP seeds. If systemd-resolved has cached a failed VPN server lookup but an uncached lookup succeeds, the app refreshes its DNS cache and retries. If the server name still cannot be resolved, check the network DNS and the server address in the selected OpenVPN profile. If another sign-in failure occurs while the network is up, choose **Connect VPN** to retry. Choosing **Disconnect VPN** cancels recovery for the current service run.

**Restore VPN after sleep** reconnects a VPN that was active before sleep once the uplink is available. If a new VPN sign-in needs credentials, complete the VPN prompt. The app keeps the existing RDP session when the same tunnel and route survive wake. It waits for **Connect RDP** after a tunnel replacement or a Windows session disconnect, since a fresh sign-in could interrupt someone using the Windows PC.

An existing RDP connection stays open as long as the same live tunnel still carries its traffic. If Windows ends that connection or the tunnel is replaced, the app waits for **Connect RDP** again. A new RDP sign-in can interrupt someone using the Windows PC. FreeRDP automatic redial and the older automatic-open setting are disabled so a later sign-in on Windows cannot trigger an unattended takeover.

FreeRDP validates the configured hostname and reuses certificates saved for that host and port. With **Review unknown or changed certificates** enabled, the GNOME dialog for Entra connections offers **Trust and Remember** after you verify the SHA-256 fingerprint with your administrator. Windows issues short-lived Entra device certificates. The app can reuse an approval when the renewed certificate still uses the approved public key and matches the saved device identity and hostname. It re-checks the hostname, validity period, and server-auth usage over the VPN tunnel before storing the renewal, so a stale or repurposed certificate never replaces the approval. A different key requires review. Classic Windows connections use FreeRDP's certificate dialog. The shield shows when Microsoft sign-in is pending and displays the open status once FreeRDP initializes the desktop window. Browser mode uses your existing browser profile and supplies your configured account as a sign-in hint. Microsoft Entra controls whether a fresh confirmation or MFA prompt is required.

For Entra connections, turn on **Reuse Microsoft sign-in** under **Remote Desktop**. The app asks Microsoft silently first, using its HTTPS callback for embedded desktop browsers. If Microsoft accepts the saved session, the next window you see is the Windows desktop. If Microsoft asks you to sign in, approve access, or complete MFA, the private sign-in window appears. **Open in Browser** starts sign-in in your normal browser if your organization requires it. The private WebKitGTK 6.0 session survives a restart of the VPN and Remote Desktop service and keeps its profile under `$XDG_DATA_HOME/vpn-rdp-gnome/entra` (usually `~/.local/share/vpn-rdp-gnome/entra`). Your normal browser has its own sign-in session.

The first desktop connection opens full screen. FreeRDP uses the last display mode on later connections and requests that display size during sign-in. With the top-bar extension enabled, both full-screen and windowed mode offer a minimize button and a full-screen toggle. Full screen moves the desktop to its own GNOME workspace. Exiting full screen restores the window and its previous workspace. Drag the full-screen controls by the grip to dock the strip flush to the top, left, or right edge. **Ctrl+Shift+F** toggles full screen and **Ctrl+Shift+N** minimizes the window. SDL3 follows GNOME's natural scrolling preference.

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

An embedded live desktop preview and additional device redirection are follow-up work.
