import Adw from 'gi://Adw?version=1';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';
import System from 'system';

const [target, fingerprint, kind] = ARGV;
if (!target || !/^[0-9A-F]{64}$/.test(fingerprint ?? '')) System.exit(1);

const app = new Adw.Application({application_id: 'io.github.vladimirmoushkov.VpnRdpGnome.Certificate',
    flags: Gio.ApplicationFlags.NON_UNIQUE});
let trusted = false;
app.connect('activate', () => {
    // A normal Adw window with content avoids the empty background and scrim
    // that used to show as a dark border around the fingerprint dialog.
    const window = new Adw.ApplicationWindow({application: app, title: 'Remote Desktop Certificate',
        default_width: 460});
    const toolbar = new Adw.ToolbarView();
    toolbar.add_top_bar(new Adw.HeaderBar());
    const content = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 12,
        margin_top: 12, margin_bottom: 24, margin_start: 24, margin_end: 24});
    const heading = new Gtk.Label({
        label: kind === 'changed' ? 'Remote Desktop certificate changed' : 'Review Remote Desktop certificate',
        css_classes: ['title-2'], wrap: true, xalign: 0});
    const body = new Gtk.Label({
        label: `${target}\n\nCompare the SHA-256 fingerprint with the one from your administrator before trusting this certificate.`,
        wrap: true, xalign: 0});
    const mark = fingerprint.match(/.{1,2}/g);
    const label = new Gtk.Label({label: `${mark.slice(0, 16).join(':')}\n${mark.slice(16).join(':')}`,
        selectable: true, justify: Gtk.Justification.CENTER, wrap: true,
        css_classes: ['monospace', 'card'], margin_top: 6, margin_bottom: 6,
        margin_start: 12, margin_end: 12});
    const buttons = new Gtk.Box({orientation: Gtk.Orientation.HORIZONTAL, spacing: 12,
        halign: Gtk.Align.END, margin_top: 6});
    const cancel = new Gtk.Button({label: 'Cancel', receives_default: true});
    const trust = new Gtk.Button({label: 'Trust and Remember', css_classes: ['suggested-action']});
    const finish = value => {
        trusted = value;
        app.quit();
    };
    cancel.connect('clicked', () => finish(false));
    trust.connect('clicked', () => finish(true));
    buttons.append(cancel);
    buttons.append(trust);
    for (const widget of [heading, body, label]) content.append(widget);
    content.append(buttons);
    toolbar.set_content(content);
    window.set_content(toolbar);
    window.set_default_widget(cancel);
    const keys = new Gtk.EventControllerKey();
    keys.connect('key-pressed', (_, keyval) => {
        if (keyval !== Gdk.KEY_Escape) return Gdk.EVENT_PROPAGATE;
        finish(false);
        return Gdk.EVENT_STOP;
    });
    window.add_controller(keys);
    window.connect('close-request', () => {
        finish(false);
        return false;
    });
    window.present();
    cancel.grab_focus();
});
app.run([]);
System.exit(trusted ? 0 : 3);
