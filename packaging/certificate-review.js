import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';
import System from 'system';

const [target, fingerprint, kind] = ARGV;
if (!target || !/^[0-9A-F]{64}$/.test(fingerprint ?? '')) System.exit(1);

const app = new Adw.Application({application_id: 'io.github.vladimirmoushkov.VpnRdpGnome.Certificate',
    flags: Gio.ApplicationFlags.NON_UNIQUE});
let trusted = false;
app.connect('activate', () => {
    const window = new Adw.ApplicationWindow({application: app, title: 'Remote Desktop Certificate',
        default_width: 510, default_height: 320});
    const mark = fingerprint.match(/.{1,2}/g);
    const label = new Gtk.Label({label: `${mark.slice(0, 16).join(':')}\n${mark.slice(16).join(':')}`,
        selectable: true, justify: Gtk.Justification.CENTER, wrap: true});
    label.add_css_class('monospace');
    const dialog = new Adw.AlertDialog({
        heading: kind === 'changed' ? 'Remote Desktop certificate changed' : 'Review Remote Desktop certificate',
        body: `${target}\n\nCompare the SHA-256 fingerprint with the one from your administrator before trusting this certificate.`,
        extra_child: label,
    });
    dialog.add_response('cancel', 'Cancel');
    dialog.add_response('trust', 'Trust and Remember');
    dialog.set_default_response('cancel');
    dialog.set_close_response('cancel');
    dialog.set_response_appearance('trust', Adw.ResponseAppearance.SUGGESTED);
    dialog.connect('response', (_, response) => {
        trusted = response === 'trust';
        app.quit();
    });
    window.present();
    dialog.present(window);
});
app.run([]);
System.exit(trusted ? 0 : 3);
