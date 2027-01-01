import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {readSession} from './connection.js';

// A temporary bus name lets the panel and other windows see pending edits
// without writing drafts to disk. Ownership ends if the editor exits.
const draftName = 'io.github.vladimirmoushkov.VpnRdpGnome.Editing';

export function draftGuard(cancel) {
    let owner = 0;
    function setPending(pending) {
        if (pending && !owner && !cancel.is_cancelled())
            owner = Gio.bus_own_name_on_connection(Gio.DBus.session, draftName, Gio.BusNameOwnerFlags.NONE, null, null);
        else if (!pending && owner) {
            Gio.bus_unown_name(owner);
            owner = 0;
        }
    }
    cancel.connect(() => setPending(false));
    return setPending;
}

function hasDrafts(cancel) {
    return new Promise((resolve, reject) => Gio.DBus.session.call('org.freedesktop.DBus',
        '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'NameHasOwner',
        new GLib.Variant('(s)', [draftName]), null, Gio.DBusCallFlags.NONE, 3000, cancel,
        (bus, result) => {
            try {
                resolve(bus.call_finish(result).deepUnpack()[0]);
            } catch (error) {
                reject(error);
            }
        }));
}

// The selected profile stays in the original keys, so existing installations,
// autostart and live settings bindings need no migration. Only inactive
// profiles have snapshots. Glow, full-screen controls and keyboard shortcuts are global.
const optInKeys = [
    'clipboard', 'security-keys', 'clipboard-mode', 'clipboard-files', 'auth-devices',
    'microphone', 'camera', 'printers', 'shared-folder',
];
const keys = [
    'profile', 'routes', 'vpn-subnet', 'vpn-user', 'use-keyring', 'totp-mode',
    'start-with-session', 'recover-vpn', 'resume-vpn',
    'host', 'desktop-ip', 'address-saved', 'port', 'rdp-user', 'auth',
    'reuse-entra-session', 'review-certificate', 'fullscreen', 'fullscreen-monitor', 'multimon', 'window-percent',
    'desktop-machines', 'desktop-machine',
    'audio-mode', ...optInKeys,
];

function inactive(settings) {
    return new Map(settings.get_value('saved-connections').deepUnpack());
}

export function profileNames(settings) {
    return [settings.get_string('connection-name'), ...inactive(settings).keys()]
        .sort((a, b) => a.localeCompare(b));
}

export function profileNameIssue(settings, name, rename = false) {
    name = name.trim().normalize();
    if (!name || name.length > 64 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name))
        return 'Enter a name of 1 to 64 characters on one line.';
    const current = settings.get_string('connection-name');
    if (profileNames(settings).some(other => (!rename || other !== current) &&
        other.toLowerCase() === name.toLowerCase()))
        return 'A profile with this name already exists.';
    return '';
}

export async function changeProfile(settings, action, name, cancel, canChange = () => true) {
    const current = settings.get_string('connection-name');
    if (await hasDrafts(cancel))
        throw new Error('Save or revert pending edits in Preferences before switching profiles.');
    const {vpn} = await readSession(cancel);
    if (cancel.is_cancelled()) return;
    if (vpn !== 'off') {
        const target = action === 'select' ? inactive(settings).get(name) : null;
        const currentVpn = settings.get_string('profile');
        const targetVpn = target?.profile?.unpack?.();
        if (action !== 'select' || !currentVpn || targetVpn !== currentVpn)
            throw new Error(currentVpn && targetVpn === currentVpn ?
                'Disconnect the VPN before changing profiles.' :
                'Disconnect the VPN before switching to a profile on another VPN.');
    }
    if (current !== settings.get_string('connection-name') || !canChange())
        throw new Error('Settings changed. Review your edits and try again.');

    const saved = inactive(settings);
    const edit = new Gio.Settings({settings_schema: settings.settings_schema, backend: settings.backend});
    edit.delay();
    if (['add', 'duplicate', 'rename'].includes(action)) {
        const issue = profileNameIssue(settings, name, action === 'rename');
        if (issue) throw new Error(issue);
        name = name.trim().normalize();
    } else if (action === 'remove') {
        name = profileNames(settings).find(other => other !== current);
        if (!name) throw new Error('Keep at least one profile.');
    } else if (action !== 'select' || !saved.has(name)) {
        throw new Error('This profile is no longer available.');
    }
    const write = (key, value) => {
        if (!edit.is_writable(key) || !edit.set_value(key, value))
            throw new Error('Could not save this profile. Check your settings permissions.');
    };
    if (action !== 'rename') {
        const original = Object.fromEntries(keys.map(key => [key, settings.get_value(key)]));
        const next = action === 'duplicate' ? original : saved.get(name);
        if (action !== 'remove') saved.set(current, original);
        saved.delete(name);
        for (const key of keys) {
            // A copy may be used for a different computer. Require fresh consent.
            const reset = action === 'duplicate' && optInKeys.includes(key);
            write(key, (!reset && next?.[key]) || settings.get_default_value(key));
        }
        write('saved-connections', new GLib.Variant('a(sa{sv})', [...saved]));
    }
    write('connection-name', new GLib.Variant('s', name));
    edit.apply();
}
