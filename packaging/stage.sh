#!/bin/sh
set -eu

root=$1
binary=$2
freerdp=$3
license_dir=$4
source_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
packaging=$source_dir/packaging
uuid=vpn-rdp-gnome@vladimirmoushkov.github.io
ext=$root/usr/share/gnome-shell/extensions/$uuid
service=io.github.vladimirmoushkov.VpnRdpGnome
lib=$root/usr/lib/vpn-rdp-gnome

install -Dm755 "$binary" "$root/usr/bin/vpn-rdp-gnome"
install -d "$ext/schemas"
install -m644 "$source_dir/extension/"*.js "$source_dir/extension/metadata.json" \
    "$source_dir/extension/stylesheet.css" "$ext/"
install -m644 "$source_dir/extension/schemas/"*.gschema.xml "$ext/schemas/"
glib-compile-schemas --strict "$ext/schemas"

install -Dm644 "$packaging/$service.service" "$root/usr/share/dbus-1/services/$service.service"
install -Dm644 "$packaging/vpn-rdp-gnome.service" "$root/usr/lib/systemd/user/vpn-rdp-gnome.service"
install -Dm644 "$packaging/vpn-rdp-entra.service" "$root/usr/lib/systemd/user/vpn-rdp-entra.service"
install -Dm644 "$packaging/$service.Settings.desktop" "$root/usr/share/applications/$service.Settings.desktop"
install -Dm644 "$packaging/$service.Autostart.desktop" "$root/etc/xdg/autostart/$service.Autostart.desktop"
install -Dm644 "$packaging/$service.hosts.policy" "$root/usr/share/polkit-1/actions/$service.hosts.policy"

install -Dm755 "$packaging/hosts-helper" "$lib/hosts-helper"
install -Dm644 "$packaging/entra-browser.js" "$lib/entra-browser.js"
install -Dm644 "$packaging/entra-webview.js" "$lib/entra-webview.js"
install -Dm644 "$packaging/certificate-review.js" "$lib/certificate-review.js"
install -Dm755 "$packaging/renew-certificate" "$lib/renew-certificate"
install -Dm755 "$freerdp/client/common/xdg-aad-helper/xdg-aad-helper.py" "$lib/freerdp-xdg-aad-helper"
install -Dm755 "$freerdp/client/common/xdg-aad-helper/freerdp_aad_handler.py" "$lib/freerdp-aad-handler"
install -Dm644 "$freerdp/LICENSE" "$root$license_dir/FreeRDP-LICENSE"
