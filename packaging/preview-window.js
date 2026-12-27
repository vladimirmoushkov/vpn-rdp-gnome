import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';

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
const win = new Gtk.Window({title: 'Test desktop', default_width: 640, default_height: 400});
win.child = new Gtk.Label({label: 'Synthetic Windows desktop', css_classes: ['title-1']});
win.present();
service.export(Gio.DBus.session, '/io/github/vladimirmoushkov/VpnRdpGnome');
const owner = Gio.bus_own_name_on_connection(Gio.DBus.session, name, Gio.BusNameOwnerFlags.NONE,
    () => service.emit_signal('StatusChanged', null), null);
await new Promise(resolve => win.connect('close-request', () => { resolve(); return false; }));
Gio.bus_unown_name(owner);
service.unexport();
