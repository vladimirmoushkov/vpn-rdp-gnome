import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import {buildPreferences} from './preferences.js';
import {bundledSettings} from './connection.js';

const app = new Adw.Application({application_id: 'io.github.vladimirmoushkov.VpnRdpGnome.Settings',
    flags: Gio.ApplicationFlags.NON_UNIQUE});
app.connect('activate', () => {
    const settings = bundledSettings(import.meta.url);
    const window = new Adw.PreferencesWindow({application: app, title: 'VPN Remote Desktop',
        default_width: 650, default_height: 730});
    buildPreferences(window, settings, ARGV[0]);
    window.present();
});
app.run([]);
