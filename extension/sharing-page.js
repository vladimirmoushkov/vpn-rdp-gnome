import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import {sharingFrom} from './connection.js';

function folderRow(group, settings, window, checkFolder) {
    const row = new Adw.ActionRow({title: 'Shared folder', use_markup: false});
    const choose = new Gtk.Button({label: 'Choose…', valign: Gtk.Align.CENTER});
    const clear = new Gtk.Button({icon_name: 'edit-clear-symbolic', tooltip_text: 'Stop sharing folder',
        valign: Gtk.Align.CENTER, css_classes: ['flat']});
    row.add_suffix(clear);
    row.add_suffix(choose);
    group.add(row);

    function sync() {
        const path = settings.get_string('shared-folder');
        row.subtitle = path || 'No folder shared';
        clear.visible = Boolean(path);
    }
    settings.connect('changed::shared-folder', sync);
    sync();
    clear.connect('clicked', () => settings.reset('shared-folder'));
    choose.connect('clicked', () => {
        const original = settings.get_string('connection-name');
        const previous = settings.get_string('shared-folder');
        const unchanged = () => original === settings.get_string('connection-name') &&
            previous === settings.get_string('shared-folder');
        const chooser = new Gtk.FileDialog({title: 'Choose a folder for Windows'});
        chooser.select_folder(window, null, async (dialog, result) => {
            try {
                const path = dialog.select_folder_finish(result)?.get_path();
                if (!path) throw new Error('Choose a local folder.');
                await checkFolder(path);
                if (!unchanged() || !window.visible) return;
                const confirm = new Adw.AlertDialog({heading: 'Share this folder with Windows?',
                    body: `Windows can read, change and delete files in this folder on future connections with “${original}”.\n\n${path}`,
                    body_use_markup: false, default_response: 'cancel', close_response: 'cancel'});
                confirm.add_response('cancel', 'Cancel');
                confirm.add_response('share', 'Share folder');
                confirm.connect('response', (_, response) => {
                    if (response === 'share' && unchanged() && !settings.set_string('shared-folder', path))
                        window.add_toast(new Adw.Toast({title: 'Could not save the shared folder.'}));
                });
                confirm.present(window);
            } catch (error) {
                if (window.visible && !error.matches?.(Gtk.DialogError, Gtk.DialogError.DISMISSED))
                    window.add_toast(new Adw.Toast({title: error.message, use_markup: false}));
            }
        });
    });
}

export function addSharingPage(window, settings, checkFolder) {
    const page = new Adw.PreferencesPage({name: 'sharing', title: 'Sharing', icon_name: 'folder-publicshare-symbolic'});
    window.add(page);
    const files = new Adw.PreferencesGroup({title: 'Clipboard and files'});
    const media = new Adw.PreferencesGroup({title: 'Audio and video'});
    const devices = new Adw.PreferencesGroup({title: 'Devices'});
    page.add(files);
    page.add(media);
    page.add(devices);
    let syncing = false;

    function select(group, title, labels, values, key) {
        const row = new Adw.ComboRow({title, model: Gtk.StringList.new(labels)});
        group.add(row);
        row.connect('notify::selected', () => {
            if (syncing) return;
            const edit = new Gio.Settings({settings_schema: settings.settings_schema, backend: settings.backend});
            edit.delay();
            if (key === 'clipboard-mode' && settings.get_string(key) === 'legacy')
                edit.set_boolean('clipboard-files', settings.get_boolean('clipboard'));
            edit.set_string(key, values[row.selected]);
            edit.apply();
        });
        return value => row.selected = values.indexOf(value);
    }

    function toggle(group, title, subtitle, key) {
        const row = new Adw.SwitchRow({title, subtitle});
        settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(row);
    }

    const clipboard = select(files, 'Clipboard', ['Off', 'Both ways', 'To this computer', 'To Windows'],
        ['off', 'all', 'local', 'remote'], 'clipboard-mode');
    const transfers = new Adw.SwitchRow({title: 'Copy files via clipboard',
        subtitle: 'Uses the same direction as the clipboard.'});
    transfers.connect('notify::active', () => {
        if (syncing) return;
        const edit = new Gio.Settings({settings_schema: settings.settings_schema, backend: settings.backend});
        edit.delay();
        edit.set_string('clipboard-mode', sharingFrom(settings).clipboardDirection);
        edit.set_boolean('clipboard-files', transfers.active);
        edit.apply();
    });
    files.add(transfers);
    folderRow(files, settings, window, checkFolder);

    const playback = select(media, 'Windows audio', ['Muted', 'Play here', 'Play on Windows'],
        ['none', 'redirect', 'server'], 'audio-mode');
    toggle(media, 'Share microphone', 'Allow Windows apps to record local audio.', 'microphone');
    toggle(media, 'Share cameras', 'Make supported local cameras available to Windows apps.', 'camera');
    toggle(devices, 'Share printers', 'Allow Windows to print on local printers.', 'printers');
    const authentication = select(devices, 'Authentication devices',
        ['Off', 'Security keys', 'Smart cards', 'Both'], ['off', 'keys', 'cards', 'both'], 'auth-devices');

    function sync() {
        syncing = true;
        const config = sharingFrom(settings);
        const name = GLib.markup_escape_text(settings.get_string('connection-name'), -1);
        files.description = `Changes apply to the next RDP session for “${name}”.`;
        clipboard(config.clipboard ? config.clipboardDirection : 'off');
        transfers.visible = config.clipboard;
        transfers.active = config.clipboardFiles;
        playback(config.audioMode);
        authentication(config.securityKeys ? (config.smartCards ? 'both' : 'keys') :
            config.smartCards ? 'cards' : 'off');
        syncing = false;
    }
    const signal = settings.connect('changed', sync);
    window.connect('close-request', () => {
        settings.disconnect(signal);
        return false;
    });
    sync();
}
