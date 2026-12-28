#!/bin/bash
# Exercise the real panel in a disposable Shell with no access to the user's session bus.
set -eu
cd "$(dirname "$0")/.."
backend=${1:-wayland}
case "$backend" in
    wayland|x11) ;;
    *) echo "Use wayland or x11" >&2; exit 2 ;;
esac
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
mkdir -m 700 "$root/run"
cat > "$root/bus.conf" <<'BUS'
<busconfig>
  <type>session</type>
  <listen>unix:tmpdir=/tmp</listen>
  <policy context="default">
    <allow own="*"/>
    <allow send_destination="*"/>
    <allow receive_sender="*"/>
  </policy>
</busconfig>
BUS

env -i HOME="$root" PATH="$PATH" USER="$(id -un)" LANG=C.UTF-8 \
    XDG_CONFIG_HOME="$root/config" XDG_DATA_HOME="$root/data" XDG_CACHE_HOME="$root/cache" \
    XDG_STATE_HOME="$root/state" XDG_RUNTIME_DIR="$root/run" GSETTINGS_BACKEND=keyfile \
    GTK_A11Y=none GIO_USE_VFS=local XDG_SESSION_TYPE=wayland WAYLAND_DISPLAY=test-vpn \
    LIBGL_ALWAYS_SOFTWARE=1 VPN_RDP_PREVIEW_TEST=1 VPN_RDP_TEST_BACKEND="$backend" \
    timeout -k 5 35 dbus-run-session --config-file="$root/bus.conf" -- bash -eu <<'TEST'
uuid=vpn-rdp-gnome@vladimirmoushkov.github.io
ext="$XDG_DATA_HOME/gnome-shell/extensions/$uuid"
mkdir -p "$ext"
cp -r extension/. "$ext/"
mv "$ext/extension.js" "$ext/installed.js"
cp packaging/preview-window.js "$ext/"
cp packaging/test_preview.js "$ext/extension.js"
glib-compile-schemas --strict "$ext/schemas"
gsettings set org.gnome.shell enabled-extensions "['$uuid']"
gsettings set org.gnome.shell welcome-dialog-last-shown-version "'99.0'"
# Match the common multi-monitor setup that used to drag full screen to the primary monitor.
gsettings set org.gnome.mutter workspaces-only-on-primary true
args=()
if [ "$VPN_RDP_TEST_BACKEND" = wayland ]; then args+=(--no-x11); fi
gnome-shell --headless --wayland "${args[@]}" --wayland-display=test-vpn \
    --virtual-monitor=1280x800 --virtual-monitor=1280x800 >"$HOME/shell.log" 2>&1 &
shellpid=$!
cleanup() {
    if [ "$?" -ne 0 ]; then tail -n 40 "$HOME/shell.log"; fi
    kill -TERM "$shellpid" 2>/dev/null || true
    wait "$shellpid" || true
}
trap cleanup EXIT
gdbus wait --session --timeout 12 io.github.vladimirmoushkov.VpnRdpGnome.Shell
for i in {1..200}; do
    if grep -q 'Desktop preview failed' "$HOME/shell.log"; then exit 1; fi
    if grep -q 'Desktop preview passed' "$HOME/shell.log"; then
        if grep -q 'JS ERROR.*vpn-rdp' "$HOME/shell.log"; then exit 1; fi
        echo "Desktop preview, window and shortcut checks passed ($VPN_RDP_TEST_BACKEND)"
        exit 0
    fi
    sleep 0.1
done
exit 1
TEST
