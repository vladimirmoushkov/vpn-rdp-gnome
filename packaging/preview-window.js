import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gdk from 'gi://Gdk?version=4.0';
import Gtk from 'gi://Gtk?version=4.0';
import {desktopMonitor} from './connection.js';

if (GLib.getenv('VPN_RDP_PREVIEW_TEST') !== '1' || GLib.getenv('GSETTINGS_BACKEND') !== 'keyfile' ||
    GLib.getenv('WAYLAND_DISPLAY') !== 'test-vpn')
    throw new Error('Run using packaging/test_preview.sh');

// In the private bus this window also acts as the session service.
const name = 'io.github.vladimirmoushkov.VpnRdpGnome';
const pid = new Gio.Credentials().get_unix_pid();
const service = Gio.DBusExportedObject.wrapJSObject(`
    <node><interface name="${name}">
        <method name="GetSessionInfo">
            <arg type="s" direction="out"/><arg type="s" direction="out"/><arg type="s" direction="out"/>
            <arg type="b" direction="out"/><arg type="u" direction="out"/><arg type="t" direction="out"/>
            <arg type="s" direction="out"/>
        </method>
        <signal name="StatusChanged"/>
    </interface></node>`, {
    GetSessionInfo: () => ['connected', 'signed-in', 'Remote Desktop signed in', false, pid, 365, 'office.example.invalid'],
});

Gtk.init();
const monitor = await desktopMonitor(Gdk.Display.get_default(), true, null);
if (monitor.width !== 1280 || monitor.height !== 800 || monitor.scale !== 1)
    throw new Error('GTK and the panel disagree about the primary monitor');
const win = new Gtk.Window({title: 'Test desktop', default_width: 640, default_height: 400});
win.child = new Gtk.Label({label: 'Synthetic Windows desktop', css_classes: ['title-1']});
const keys = new Gtk.EventControllerKey({propagation_phase: Gtk.PropagationPhase.CAPTURE});
let receivedNew = false;
let receivedTab = false;
let receivedClose = false;
keys.connect('key-pressed', (_, keyval, _code, state) => {
    const ctrlShift = Gdk.ModifierType.CONTROL_MASK | Gdk.ModifierType.SHIFT_MASK;
    if (keyval === Gdk.KEY_N && (state & ctrlShift) === ctrlShift) receivedNew = true;
    if (keyval === Gdk.KEY_Tab && (state & Gdk.ModifierType.ALT_MASK)) receivedTab = true;
    if (keyval === Gdk.KEY_F4 && (state & Gdk.ModifierType.ALT_MASK)) {
        receivedClose = true;
        return true;
    }
    return false;
});
win.add_controller(keys);
win.present();
service.export(Gio.DBus.session, '/io/github/vladimirmoushkov/VpnRdpGnome');
const owner = Gio.bus_own_name_on_connection(Gio.DBus.session, name, Gio.BusNameOwnerFlags.NONE,
    () => service.emit_signal('StatusChanged', null), null);
await new Promise(resolve => win.connect('close-request', () => { resolve(); return false; }));
Gio.bus_unown_name(owner);
service.unexport();
if (!receivedNew || !receivedTab || !receivedClose)
    throw new Error(`Missing shortcut (Ctrl+Shift+N ${receivedNew}, Alt+Tab ${receivedTab}, Alt+F4 ${receivedClose})`);
