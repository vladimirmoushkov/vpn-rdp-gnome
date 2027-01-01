import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';
import {buildPreferences} from './preferences.js';
import {bundledSettings} from './connection.js';

const app = new Adw.Application({application_id: 'io.github.vladimirmoushkov.VpnRdpGnome.Settings',
    flags: Gio.ApplicationFlags.NON_UNIQUE});
app.connect('activate', () => {
    const settings = bundledSettings(import.meta.url);
    const window = new Adw.PreferencesWindow({application: app, title: 'VPN Remote Desktop',
        default_height: 730});
    try {
        buildPreferences(window, settings, ARGV[0]);
    } catch (error) {
        console.error('Could not build the VPN Remote Desktop preferences:', error?.message, error?.stack);
        const page = new Adw.PreferencesPage();
        const group = new Adw.PreferencesGroup({title: 'Preferences could not load'});
        const label = new Gtk.Label({label: String(error?.message ?? error), wrap: true,
            selectable: true, xalign: 0});
        group.add(label);
        page.add(group);
        window.add(page);
    }
    window.present();
});
app.run([]);
