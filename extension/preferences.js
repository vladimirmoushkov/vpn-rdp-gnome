import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import {configFrom, desktopAddress, request} from './connection.js';

const hostsHelper = '/usr/lib/vpn-rdp-gnome/hosts-helper';

function entry(group, settings, key, title) {
    const row = new Adw.EntryRow({title});
    settings.bind(key, row, 'text', Gio.SettingsBindFlags.DEFAULT);
    group.add(row);
    return row;
}

function choice(group, title, values, selected) {
    const row = new Adw.ComboRow({title, model: Gtk.StringList.new(values), selected});
    group.add(row);
    return row;
}

function toggle(group, settings, key, title, subtitle = '') {
    const row = new Adw.SwitchRow({title, subtitle});
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    group.add(row);
    return row;
}

function button(label, callback) {
    const widget = new Gtk.Button({label, valign: Gtk.Align.CENTER});
    widget.connect('clicked', callback);
    return widget;
}

function runHelper(argv, value = null) {
    const flags = Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE;
    const process = Gio.Subprocess.new(argv, flags);
    return new Promise((resolve, reject) => process.communicate_utf8_async(value, null, (child, result) => {
        try {
            const [, out, err] = child.communicate_utf8_finish(result);
            if (!child.get_successful()) throw new Error(err.trim().replace(/^Error: /, ''));
            resolve(out.trim());
        } catch (error) {
            reject(error);
        }
    }));
}

function runHostsCommand(argv) {
    const process = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_PIPE);
    return new Promise((resolve, reject) => process.communicate_utf8_async(null, null, (child, result) => {
        try {
            const [, , error] = child.communicate_utf8_finish(result);
            if (!child.get_if_exited()) throw new Error('The host mapping update was interrupted.');
            resolve([child.get_exit_status(), error?.trim() ?? '']);
        } catch (error) {
            reject(error);
        }
    }));
}

function desktopAddressGroup(page, settings) {
    const group = new Adw.PreferencesGroup({title: 'Desktop address',
        description: 'Enter the hostname, the VPN IP, or both. Microsoft Entra requires the hostname. Saving both also updates /etc/hosts.'});
    page.add(group);
    const address = desktopAddress(settings);
    const hostRow = new Adw.EntryRow({title: 'Desktop hostname', text: address.host});
    const ipRow = new Adw.EntryRow({title: 'Desktop IP address', text: address.ip});
    group.add(hostRow);
    group.add(ipRow);
    const saveRow = new Adw.ActionRow({title: 'Apply desktop address'});
    const save = button('Save', apply);
    save.add_css_class('suggested-action');
    saveRow.add_suffix(save);
    group.add(saveRow);
    let applying = false;
    const changed = () => {
        const host = hostRow.text.trim();
        const ip = ipRow.text.trim();
        save.sensitive = !applying && (host !== address.host || ip !== address.ip || Boolean(host && ip));
    };
    hostRow.connect('changed', changed);
    ipRow.connect('changed', changed);
    changed();

    async function apply() {
        const host = hostRow.text.trim().replace(/\.$/, '').toLowerCase();
        const ip = ipRow.text.trim();
        if (!host && !ip) {
            saveRow.subtitle = 'Enter a desktop hostname or IP address.';
            return;
        }
        if (host && (host.length > 253 || Gio.InetAddress.new_from_string(host) ||
            !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))) {
            saveRow.subtitle = 'Enter a valid hostname in the hostname field.';
            return;
        }
        const parsed = ip && Gio.InetAddress.new_from_string(ip);
        if (ip && !parsed) {
            saveRow.subtitle = 'Enter a valid IPv4 or IPv6 address.';
            return;
        }
        applying = true;
        hostRow.sensitive = ipRow.sensitive = save.sensitive = false;
        try {
            if (host && ip) {
                const [status, error] = await runHostsCommand([hostsHelper, 'check', host, ip]);
                if (status === 3) {
                    saveRow.subtitle = 'Waiting for administrator authentication…';
                    const [exit, message] = await runHostsCommand(['/usr/bin/pkexec', hostsHelper, 'upsert', host, ip]);
                    if (exit === 126) throw new Error('Host mapping update cancelled.');
                    if (exit !== 0) throw new Error(message || 'Administrator authentication was not granted.');
                } else if (status !== 0) {
                    throw new Error(error || 'Could not check /etc/hosts.');
                }
            }
            address.host = host;
            address.ip = parsed ? parsed.to_string() : '';
            settings.set_string('host', address.host);
            settings.set_string('desktop-ip', address.ip);
            settings.set_boolean('address-saved', true);
            hostRow.set_text(address.host);
            ipRow.set_text(address.ip);
            saveRow.subtitle = host && ip ? 'Desktop address and /etc/hosts mapping saved.' : 'Desktop address saved.';
        } catch (error) {
            saveRow.subtitle = error.message;
        } finally {
            applying = false;
            hostRow.sensitive = ipRow.sensitive = true;
            changed();
        }
    }
}

function vpnRoutingGroup(page, settings, window, binary) {
    const group = new Adw.PreferencesGroup({title: 'VPN routing',
        description: 'Leave the subnet blank to route only to the desktop IP. Use CIDR or a dotted IPv4 netmask to reach a subnet.'});
    const row = new Adw.EntryRow({title: 'VPN subnet', text: settings.get_string('vpn-subnet'), show_apply_button: true});
    group.add(row);
    page.add(group);
    row.connect('changed', () => row.remove_css_class('error'));
    row.connect('apply', async () => {
        const input = row.text.trim();
        row.sensitive = false;
        try {
            const subnet = input ? await runHelper([binary, 'route-check', '--', input]) : '';
            settings.set_string('vpn-subnet', subnet);
            row.text = subnet;
            window.add_toast(new Adw.Toast({title: 'VPN routing saved. Reconnect the VPN to apply it.'}));
        } catch (error) {
            row.add_css_class('error');
            window.add_toast(new Adw.Toast({title: error.message}));
        } finally {
            row.sensitive = true;
        }
    });
}

function connectionGroup(page, settings, window) {
    const actions = new Adw.PreferencesGroup({title: 'Connection'});
    const vpnRow = new Adw.ActionRow({title: 'VPN'});
    const rdpRow = new Adw.ActionRow({title: 'Remote Desktop'});
    const status = new Adw.ActionRow({title: 'Connection status', subtitle: 'VPN disconnected'});
    const cancel = new Gio.Cancellable();
    let vpn = '';
    let rdp = '';
    let refreshing = false;
    const vpnButton = button('Connect VPN', () => {
        run(vpnBusy() || vpn === 'connected' ? 'Disconnect' : 'Connect');
    });
    const rdpButton = button('Connect VPN + RDP', () => {
        if (vpn !== 'connected')
            run('ConnectAndOpenDesktop');
        else if (rdpOpen() || rdp === 'opening')
            run('CloseDesktop');
        else
            run('OpenDesktopInMode', new GLib.Variant('(b)', [settings.get_boolean('fullscreen')]));
    });
    const vpnBusy = () => vpn === 'connecting' || vpn === 'recovering';
    const rdpOpen = () => rdp === 'open' || rdp === 'signed-in';
    vpnRow.add_suffix(vpnButton);
    rdpRow.add_suffix(rdpButton);
    actions.add(vpnRow);
    actions.add(rdpRow);
    actions.add(status);
    page.add(actions);

    toggle(actions, settings, 'start-with-session', 'Start VPN with the GNOME session',
        'Starts VPN sign-in when you log in to GNOME.');
    const resume = toggle(actions, settings, 'resume-vpn', 'Restore VPN after sleep',
        'Restores a VPN that was connected before sleep. An existing RDP session stays open if its tunnel survives.');
    resume.connect('notify::active', () => run('SetResume', new GLib.Variant('(b)', [resume.active])));
    const recovery = toggle(actions, settings, 'recover-vpn', 'Recover VPN after a network interruption',
        'Opens the VPN sign-in prompt when the network returns.');
    recovery.connect('notify::active', () => run('SetRecovery', new GLib.Variant('(b)', [recovery.active])));

    async function run(method, params) {
        try {
            const startsVpn = method === 'Connect' || method === 'ConnectAndOpenDesktop';
            await request(method, cancel, startsVpn ? configFrom(settings) : params);
            await refresh();
        } catch (error) {
            if (!cancel.is_cancelled()) window.add_toast(new Adw.Toast({title: error.message}));
        }
    }

    async function refresh() {
        if (refreshing || cancel.is_cancelled()) return;
        refreshing = true;
        try {
            const [newVpn, newRdp, message] = await request('GetStatus', cancel);
            if (cancel.is_cancelled()) return;
            vpn = newVpn;
            rdp = newRdp;
            status.subtitle = message || 'VPN disconnected';
        } catch (error) {
            if (cancel.is_cancelled()) return;
            console.error('VPN Remote Desktop status refresh failed:', error.message);
            vpn = rdp = '';
            status.subtitle = 'VPN service unavailable';
        } finally {
            refreshing = false;
        }
        vpnButton.label = vpn === 'connected' ? 'Disconnect VPN' : vpnBusy() ? 'Cancel VPN' : 'Connect VPN';
        vpnButton.sensitive = vpn !== 'disconnecting';
        rdpButton.label = vpn === 'connected' ?
            (rdpOpen() ? 'Disconnect RDP' : rdp === 'opening' ? 'Cancel RDP sign-in' : 'Connect RDP') :
            'Connect VPN + RDP';
        rdpButton.sensitive = vpn === 'connected' || vpn === 'off';
    }

    rdpButton.sensitive = false;
    refresh();
    const timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
        refresh();
        return GLib.SOURCE_CONTINUE;
    });
    window.connect('close-request', () => {
        if (!cancel.is_cancelled()) {
            cancel.cancel();
            GLib.source_remove(timer);
        }
        return false;
    });
}

function credential(group, settings, binary, {title, kind, algorithm, period}) {
    const row = new Adw.PasswordEntryRow({title});
    const status = new Adw.ActionRow({title: `${title} in Keyring`, subtitle: 'Select Save to keep the entered value.'});
    const save = button('Save', () => act('store'));
    const forget = button('Remove', () => act('forget'));
    save.sensitive = false;
    status.add_suffix(save);
    status.add_suffix(forget);
    group.add(row);
    group.add(status);

    let working = false;
    row.connect('changed', () => save.sensitive = !working && row.get_text().length > 0);
    async function act(action) {
        const profile = settings.get_string('profile');
        if (!profile.startsWith('/')) {
            status.subtitle = 'Choose your OpenVPN profile first.';
            return;
        }
        working = true;
        save.sensitive = forget.sensitive = false;
        status.subtitle = 'Contacting GNOME Keyring…';
        try {
            const params = [action, '--profile', profile, '--kind', kind];
            if (algorithm && action === 'store')
                params.push('--algorithm', ['sha1', 'sha256', 'sha512'][algorithm.selected], '--period', `${period.value}`);
            const operation = runHelper([binary, 'keyring', ...params], action === 'store' ? row.get_text() : null);
            row.set_text('');
            status.subtitle = await operation;
            if (action === 'store' && kind === 'totp-seed') settings.set_boolean('use-keyring', true);
        } catch (error) {
            console.error('VPN keyring helper failed:', error.message);
            status.subtitle = error.message || 'Could not update GNOME Keyring.';
        } finally {
            working = false;
            save.sensitive = row.get_text().length > 0;
            forget.sensitive = true;
        }
    }
    settings.connect('changed::profile', () => {
        row.set_text('');
        status.subtitle = 'Select Save to keep the entered value.';
    });
}

function passwordCredential(group, settings, window, binary) {
    const row = new Adw.PasswordEntryRow({title: 'VPN password'});
    const status = new Adw.ActionRow({title: 'Password in Keyring', subtitle: 'Checking GNOME Keyring…'});
    const save = button('Save', () => act('store'));
    const forget = button('Remove', () => act('forget'));
    save.sensitive = false;
    status.add_suffix(save);
    status.add_suffix(forget);
    group.add(row);
    group.add(status);

    let working = false;
    const savedText = 'Saved in GNOME Keyring for this account. Enter a new password above and select Save to replace it.';
    const emptyText = 'No password saved for this account. Enter it above and select Save, or type it at sign-in.';

    row.connect('changed', () => {
        save.sensitive = !working && row.get_text().length > 0;
    });

    async function refresh() {
        const profile = settings.get_string('profile');
        const user = settings.get_string('vpn-user').trim();
        if (!profile.startsWith('/') || !user) {
            status.subtitle = 'Choose a profile and enter the VPN username to save a password.';
            forget.sensitive = false;
            save.sensitive = false;
            return;
        }
        try {
            const state = await runHelper([binary, 'keyring', 'status', '--profile', profile,
                `--user=${user}`, '--kind', 'saved-password']);
            if (profile !== settings.get_string('profile') || user !== settings.get_string('vpn-user').trim())
                return;
            status.subtitle = state === 'saved' ? savedText : emptyText;
            forget.sensitive = !working && state === 'saved';
        } catch (error) {
            console.error('Could not check remembered VPN password:', error.message);
            status.subtitle = error.message || 'GNOME Keyring is unavailable.';
            forget.sensitive = false;
        } finally {
            if (!working) save.sensitive = row.get_text().length > 0 && Boolean(user);
        }
    }

    async function act(action) {
        const profile = settings.get_string('profile');
        const user = settings.get_string('vpn-user').trim();
        if (!profile.startsWith('/')) {
            status.subtitle = 'Choose your OpenVPN profile first.';
            return;
        }
        if (!user) {
            status.subtitle = 'Enter the VPN username first so the password matches the account.';
            return;
        }
        const password = row.get_text();
        row.set_text('');
        working = true;
        save.sensitive = forget.sensitive = false;
        status.subtitle = 'Contacting GNOME Keyring…';
        try {
            const argv = action === 'store'
                ? [binary, 'keyring', 'store', '--profile', profile, `--user=${user}`, '--kind', 'saved-password']
                : [binary, 'keyring', 'forget-password', '--profile', profile, `--user=${user}`];
            const message = await runHelper(argv, action === 'store' ? password : null);
            if (action === 'store') {
                settings.set_boolean('use-keyring', true);
                window.add_toast(new Adw.Toast({title: message || 'VPN password saved in GNOME Keyring'}));
            } else {
                window.add_toast(new Adw.Toast({title: message || 'Remembered VPN password removed'}));
            }
        } catch (error) {
            console.error(`Could not ${action} VPN password:`, error.message);
            status.subtitle = error.message || `Could not ${action} the VPN password.`;
        } finally {
            working = false;
            await refresh();
        }
    }

    const onIdentityChanged = () => {
        row.set_text('');
        if (!working) refresh();
    };
    settings.connect('changed::profile', onIdentityChanged);
    settings.connect('changed::vpn-user', onIdentityChanged);
    refresh();
}

export function buildPreferences(window, settings, binary = '/usr/bin/vpn-rdp-gnome') {
    const general = new Adw.PreferencesPage({title: 'General', icon_name: 'preferences-system-symbolic'});
    window.add(general);
    connectionGroup(general, settings, window);
    desktopAddressGroup(general, settings);
    vpnRoutingGroup(general, settings, window, binary);

    const vpn = new Adw.PreferencesPage({title: 'VPN', icon_name: 'network-vpn-symbolic'});
    const connection = new Adw.PreferencesGroup({title: 'OpenVPN profile'});
    const keyring = new Adw.PreferencesGroup({title: 'VPN sign-in',
        description: 'Save your VPN password and optionally a TOTP seed in GNOME Keyring. With Use saved credentials on, Connect uses them and adds a fresh six-digit code when a seed is saved; otherwise prompts for the password. You can also save the password when prompted at sign-in.'});
    vpn.add(connection);
    vpn.add(keyring);
    window.add(vpn);

    const profile = entry(connection, settings, 'profile', 'Original .ovpn file');
    profile.add_suffix(button('Choose…', () => {
        const chooser = new Gtk.FileDialog({title: 'Choose an OpenVPN profile'});
        const filter = new Gtk.FileFilter({name: 'OpenVPN profiles'});
        filter.add_pattern('*.ovpn');
        chooser.default_filter = filter;
        chooser.open(window, null, (dialog, result) => {
            try {
                const path = dialog.open_finish(result)?.get_path();
                if (path) settings.set_string('profile', path);
            } catch (error) {
                if (!error.matches(Gtk.DialogError, Gtk.DialogError.DISMISSED))
                    window.add_toast(new Adw.Toast({title: 'Could not open the selected profile'}));
            }
        });
    }));
    entry(connection, settings, 'vpn-user', 'VPN username');

    const algorithm = choice(keyring, 'Authenticator algorithm', ['SHA-1', 'SHA-256', 'SHA-512'], 0);
    const period = new Adw.SpinRow({title: 'Authenticator period (seconds)',
        adjustment: new Gtk.Adjustment({lower: 10, upper: 300, step_increment: 1, page_increment: 10, value: 30})});
    keyring.add(period);
    passwordCredential(keyring, settings, window, binary);
    credential(keyring, settings, binary, {title: 'TOTP seed', kind: 'totp-seed', algorithm, period});
    toggle(keyring, settings, 'use-keyring', 'Use saved credentials and password prompt',
        'Uses the saved VPN password and TOTP seed from GNOME Keyring. Without a saved password or seed, or when a saved password was rejected, prompts for the password at sign-in.');

    const desktop = new Adw.PreferencesPage({title: 'Remote Desktop', icon_name: 'video-display-symbolic'});
    window.add(desktop);
    const target = new Adw.PreferencesGroup({title: 'Windows desktop'});
    desktop.add(target);
    const port = new Adw.SpinRow({title: 'RDP port', adjustment: new Gtk.Adjustment({
        lower: 1, upper: 65535, step_increment: 1, page_increment: 100, value: settings.get_uint('port')})});
    port.connect('notify::value', () => settings.set_uint('port', Math.round(port.value)));
    target.add(port);
    const auth = choice(target, 'Sign-in method', ['Classic Windows', 'Microsoft Entra'], settings.get_string('auth') === 'entra' ? 1 : 0);
    auth.connect('notify::selected', () => settings.set_string('auth', auth.selected === 1 ? 'entra' : 'classic'));
    entry(target, settings, 'rdp-user', 'Windows username or Entra email');
    const reuse = toggle(target, settings, 'reuse-entra-session', 'Reuse Microsoft sign-in',
        'Use the app’s private sign-in window. Microsoft controls how long its session can be reused.');
    reuse.visible = auth.selected === 1;
    auth.connect('notify::selected', () => reuse.visible = auth.selected === 1);
    reuse.connect('notify::active', () => {
        request('SetEntraSessionReuse', null, new GLib.Variant('(b)', [reuse.active]))
            .catch(error => window.add_toast(new Adw.Toast({title: error.message})));
    });
    toggle(target, settings, 'review-certificate', 'Review unknown or changed certificates',
        'Trust a certificate only after checking its fingerprint. An accepted certificate is saved for this host.');

    const controls = new Adw.PreferencesGroup({title: 'Display and redirection'});
    desktop.add(controls);
    toggle(controls, settings, 'fullscreen', 'Open in full screen',
        'Starts in full screen until you switch to windowed mode. GNOME remembers your last choice.');
    toggle(controls, settings, 'multimon', 'Use multiple monitors');
    toggle(controls, settings, 'clipboard', 'Share clipboard');
    toggle(controls, settings, 'security-keys', 'Share security keys and smart cards');
    const appearance = new Adw.PreferencesGroup({title: 'Window effects'});
    desktop.add(appearance);
    toggle(appearance, settings, 'window-glow', 'Glow around windowed Remote Desktop');
    toggle(appearance, settings, 'fullscreen-glow', 'Glow inside the full-screen edges');
    toggle(appearance, settings, 'fullscreen-controls', 'Show full-screen controls',
        'Drag the handle to move the controls along the top, left, or right edge.');
    const edges = ['top', 'left', 'right'];
    const edge = choice(appearance, 'Full-screen controls edge', ['Top', 'Left', 'Right'],
        edges.indexOf(settings.get_string('controls-edge')));
    edge.connect('notify::selected', () => settings.set_string('controls-edge', edges[edge.selected]));

}
