# VPN Remote Desktop for GNOME

A GNOME 51 top-bar extension and Rust user service for connecting one OpenVPN split tunnel to one Windows desktop. Based on the workflow in [VPN Remote Desktop for Windows](https://github.com/vladimirmoushkov/vpn-rdp-tray).

## Install

Download the x86-64 package for your distribution from [GitHub Releases](https://github.com/vladimirmoushkov/vpn-rdp-gnome/releases). It requires GNOME Shell 51 and FreeRDP 3.33.1 or later in the FreeRDP 3 series. That minimum includes upstream fixes for certificate identity checks and the WebAuthn channel. [Certificate advisory](https://github.com/FreeRDP/FreeRDP/security/advisories/GHSA-jq25-3374-4262) · [WebAuthn advisory](https://github.com/FreeRDP/FreeRDP/security/advisories/GHSA-52rf-pppx-qm55)

```sh
# CachyOS or Arch Linux with GNOME 51
sudo pacman -U ./vpn-rdp-gnome-0.4.2-1-x86_64.pkg.tar.zst

# Fedora Workstation 45
sudo dnf install ./vpn-rdp-gnome-0.4.2-1.fc45.x86_64.rpm
```

The Ubuntu package is on hold until Ubuntu 26.10 provides a FreeRDP build that meets the minimum.

From a GNOME terminal, enable the extension:

```sh
gnome-extensions enable vpn-rdp-gnome@vladimirmoushkov.github.io
```

If GNOME has not discovered the system extension yet, log out and back in, then run the enable command. Open the VPN icon in the top bar and choose **Preferences**, or press **Super** and search for **VPN Remote Desktop**. The app-menu launcher provides the same settings and can connect the VPN while the extension is disabled.

## Connect

1. In **General**, enter the desktop hostname, its VPN IP, or both. Select **Save**. Microsoft Entra requires the registered hostname. The app routes to the IP you enter, or resolves the hostname before connecting if the IP field is blank. Saving both fields updates that hostname in `/etc/hosts` through GNOME's administrator prompt. A mapping that already matches saves without another prompt.
2. In **VPN**, choose the original `.ovpn` file and enter the VPN username. For work accounts, leave **Use saved VPN credentials** off and enter the current code from a separate authenticator at sign-in. If your administrator permits unattended VPN sign-in, save the password and TOTP seed under **VPN sign-in** and enable **Use saved VPN credentials**. The seed accepts Base32 or a `hex:` prefix. Match the enrollment algorithm and period.
3. In **Remote Desktop**, choose **Classic Windows** or **Microsoft Entra**, then enter the port and username. You can enable full-screen or multi-monitor display, clipboard sharing, and security-key or smart-card redirection.
4. On **General** or in the top-bar menu, choose **Connect VPN**. When the VPN is up and the Windows PC is available, choose **Connect RDP** and confirm. For Entra, finish sign-in in your browser when requested and let it return control to FreeRDP.

With the Keyring option off or the seed unavailable, enter the password and current authenticator code together in the NetworkManager prompt. If both are saved in GNOME Keyring, software running as your account can gain access to both factors. The app generates a fresh six-digit code for each attempt and passes the combined password to NetworkManager through a private pipe. A saved seed with an unsaved password uses the app's password prompt. Use **Remove** beside a saved credential to delete it.

The original profile is staged privately and imported through NetworkManager. NetworkManager maintains a separate route for the OpenVPN transport endpoint. The app derives `/32` or `/128` tunnel routes from the desktop address, ignores VPN-pushed routes and DNS, checks IPv4 and IPv6 default routes, and verifies TCP reachability through the tunnel before launching FreeRDP. Closing RDP leaves the VPN connected. Disconnecting the VPN or losing its route closes the FreeRDP client launched by the app.

**Start VPN with the GNOME session** connects the VPN at login. **Recover VPN after a network interruption** restores the VPN once the network returns. Unattended VPN sign-in uses the saved password and TOTP seed. Choose **Connect VPN** if the saved credentials are unavailable or sign-in fails while the network is up. Choosing **Disconnect VPN** cancels recovery for the current session.

An existing RDP connection stays open as long as the same live tunnel still carries its traffic. If Windows ends that connection or the tunnel is replaced, the app waits for **Connect RDP** again. A new RDP sign-in can interrupt someone using the Windows PC. FreeRDP automatic redial and the older automatic-open setting are disabled so a later sign-in on Windows cannot trigger an unattended takeover.

FreeRDP uses certificate validation for the configured hostname and can use a previously trusted certificate. **Review unknown certificates in FreeRDP** lets you review a certificate in the native dialog after checking it with your administrator. The packaged Entra helper opens a web browser and handles the Microsoft broker callback. It uses the default HTTPS app when that app is a browser, or selects another installed browser. Allow the browser to hand the callback back to FreeRDP if asked. The standalone settings window and the GNOME extension share the same configuration and Keyring entries.

The **Window effects** switches control the glow around windowed RDP and inside the full-screen edges independently. The glow lets pointer input pass through. Drag the full-screen strip by its grip to dock it flush with the top, left, or right edge. You can also select an edge in **Remote Desktop** settings. **Ctrl+Shift+F** toggles full screen and **Ctrl+Shift+N** minimizes the app's FreeRDP window when it has focus. These effects and shortcuts need the top-bar extension enabled.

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

The `vpn-check` CLI subcommand can test a temporary connection and launch FreeRDP without the GNOME panel. Run `vpn-rdp-gnome vpn-check --help` for the options. If testing from a sandbox, set `VPN_RDP_RUNTIME_DIR` to a private directory visible to both the program and NetworkManager. In a regular graphical session it uses `$XDG_RUNTIME_DIR`.

An embedded live desktop preview and additional device redirection are follow-up work.
