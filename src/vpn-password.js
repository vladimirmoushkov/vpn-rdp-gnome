import Gtk from 'gi://Gtk?version=4.0';
import Gio from 'gi://Gio';

const app = new Gtk.Application({application_id: 'io.github.vladimirmoushkov.VpnRdpGnome.Prompt',
    flags: Gio.ApplicationFlags.NON_UNIQUE});
app.connect('activate', () => {
    const window = new Gtk.ApplicationWindow({application: app, title: 'VPN sign-in',
        default_width: 400, resizable: false});
    const layout = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 12,
        margin_top: 18, margin_bottom: 18, margin_start: 18, margin_end: 18});
    const label = new Gtk.Label({label: 'Enter only your VPN password. The app adds the six-digit code from GNOME Keyring.',
        wrap: true, xalign: 0});
    const password = new Gtk.PasswordEntry({placeholder_text: 'VPN password'});
    const remember = new Gtk.CheckButton({label: 'Remember this password in GNOME Keyring',
        active: true});
    const connect = new Gtk.Button({label: 'Connect', sensitive: false});
    connect.add_css_class('suggested-action');
    const cancel = new Gtk.Button({label: 'Cancel'});
    const actions = new Gtk.Box({spacing: 8, halign: Gtk.Align.END});
    actions.append(cancel);
    actions.append(connect);
    layout.append(label);
    layout.append(password);
    layout.append(remember);
    layout.append(actions);
    window.set_child(layout);
    function submit() {
        const value = password.get_text();
        if (value.length && new TextEncoder().encode(value).length <= 1024) {
            print(`${remember.active ? '1' : '0'}${value}`);
            password.set_text('');
            app.quit();
        }
    }
    password.connect('changed', () => {
        const size = new TextEncoder().encode(password.get_text()).length;
        connect.sensitive = size > 0 && size <= 1024;
    });
    password.connect('activate', submit);
    connect.connect('clicked', submit);
    cancel.connect('clicked', () => app.quit());
    window.present();
    password.grab_focus();
});
app.run([]);
