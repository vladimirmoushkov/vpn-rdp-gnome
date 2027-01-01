import Adw from 'gi://Adw?version=1';
import Gtk from 'gi://Gtk?version=4.0';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import {buildPreferences} from './preferences.js';

export default class VpnRdpPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        try {
            buildPreferences(window, this.getSettings());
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
    }
}
