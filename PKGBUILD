# Local Arch Linux / CachyOS package for the VPN Remote Desktop extension.
pkgname=vpn-rdp-gnome
pkgver=0.5.10
pkgrel=1
pkgdesc='GNOME OpenVPN split-tunnel and FreeRDP launcher with GNOME Keyring integration'
arch=('x86_64' 'aarch64')
license=('LicenseRef-Unspecified' 'Apache-2.0')
depends=('gnome-shell' 'gjs' 'libadwaita' 'glib2' 'libsecret' 'gnome-keyring'
         'networkmanager' 'networkmanager-openvpn' 'iproute2' 'freerdp>=2:3.33.1' 'python' 'openssl' 'polkit' 'xdg-utils' 'desktop-file-utils' 'coreutils')
makedepends=('cargo')
optdepends=('webkitgtk-6.0: reuse Microsoft Entra sign-in in the app')
options=('!debug' '!lto')
_freerdp_version=3.33.1
source=("freerdp-${_freerdp_version}.tar.gz::https://codeload.github.com/FreeRDP/FreeRDP/tar.gz/refs/tags/${_freerdp_version}")
sha256sums=('6b6da1e7217f924b033da6896e70eb4c4a447c3900d03c0d10179062f0a7d495')

prepare() {
    local helper="$srcdir/FreeRDP-${_freerdp_version}/client/common/xdg-aad-helper"
    patch --forward -d "$helper" -p1 < "$startdir/packaging/entra-helper.patch"
}

build() {
    sh "$startdir/packaging/cargo.sh" build --release --locked --manifest-path "$startdir/Cargo.toml" --target-dir "$srcdir/rust-target"
}

check() {
    sh "$startdir/packaging/cargo.sh" test --release --locked --manifest-path "$startdir/Cargo.toml" --target-dir "$srcdir/rust-target"
    python -B "$startdir/packaging/test_hosts.py"
    python -B "$startdir/packaging/test_entra.py" "$srcdir/FreeRDP-${_freerdp_version}/client/common/xdg-aad-helper/xdg-aad-helper.py"
    python -B "$startdir/packaging/test_certificate_renewal.py"
    glib-compile-schemas --strict --dry-run "$startdir/extension/schemas"
    desktop-file-validate "$startdir/packaging/io.github.vladimirmoushkov.VpnRdpGnome.Settings.desktop"
    desktop-file-validate "$startdir/packaging/io.github.vladimirmoushkov.VpnRdpGnome.Autostart.desktop"
}

package() {
    sh "$startdir/packaging/stage.sh" "$pkgdir" "$srcdir/rust-target/release/vpn-rdp-gnome" \
        "$srcdir/FreeRDP-${_freerdp_version}" "/usr/share/licenses/$pkgname"
}
