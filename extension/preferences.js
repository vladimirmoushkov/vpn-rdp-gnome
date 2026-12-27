import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import {configFrom, connectionIssue, desktopAddress, desktopConfigFrom, desktopLabel, request} from './connection.js';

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

function desktopAddressGroup(page, settings, onPending) {
    const group = new Adw.PreferencesGroup({title: 'Desktop address',
        description: 'Enter the hostname, the VPN IP, or both. Microsoft Entra requires the hostname. Saving both also updates /etc/hosts.'});
    page.add(group);
    let address = desktopAddress(settings);
    const hostRow = new Adw.EntryRow({title: 'Desktop hostname', text: address.host});
    const ipRow = new Adw.EntryRow({title: 'Desktop IP address', text: address.ip});
    group.add(hostRow);
    group.add(ipRow);
    const saveRow = new Adw.ActionRow({title: 'Apply desktop address'});
    const save = button('Save', apply);
    const revert = button('Revert', reload);
    save.add_css_class('suggested-action');
    saveRow.add_suffix(revert);
    saveRow.add_suffix(save);
    group.add(saveRow);
    let applying = false;
    const dirty = () => hostRow.text.trim() !== address.host || ipRow.text.trim() !== address.ip;
    function updateButtons() {
        revert.visible = dirty();
        revert.sensitive = !applying;
        // A saved hostname/IP pair can be applied again to repair its hosts entry.
        save.sensitive = !applying && (dirty() || Boolean(address.host && address.ip));
        onPending(applying || dirty());
    }
    function changed() {
        saveRow.subtitle = dirty() ? 'Unsaved changes. Save or revert before connecting.' : '';
        updateButtons();
    }
    function reload() {
        address = desktopAddress(settings);
        hostRow.text = address.host;
        ipRow.text = address.ip;
        changed();
    }
    hostRow.connect('changed', changed);
    ipRow.connect('changed', changed);
    for (const key of ['host', 'desktop-ip', 'address-saved', 'routes']) {
        settings.connect(`changed::${key}`, () => {
            if (applying) return;
            if (!dirty()) {
                reload();
                return;
            }
            address = desktopAddress(settings);
            changed();
            if (dirty()) saveRow.subtitle = 'Address changed elsewhere. Revert to load it or save your edits.';
        });
    }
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
        hostRow.sensitive = ipRow.sensitive = false;
        updateButtons();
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
            const current = desktopAddress(settings);
            if (current.host !== address.host || current.ip !== address.ip)
                throw new Error('Address changed elsewhere. Revert to load it or save your edits.');
            // Publish the hostname and address as one change to other windows and the panel.
            const edit = new Gio.Settings({settings_schema: settings.settings_schema, backend: settings.backend});
            edit.delay();
            if (!edit.set_string('host', host) || !edit.set_string('desktop-ip', parsed ? parsed.to_string() : '') ||
                !edit.set_boolean('address-saved', true))
                throw new Error('Could not save the desktop address.');
            edit.apply();
            reload();
            saveRow.subtitle = host && ip ? 'Desktop address and /etc/hosts mapping saved.' : 'Desktop address saved.';
        } catch (error) {
            address = desktopAddress(settings);
            saveRow.subtitle = error.message;
        } finally {
            applying = false;
            hostRow.sensitive = ipRow.sensitive = true;
            updateButtons();
        }
    }
}

function vpnRoutingGroup(page, settings, window, binary, onPending) {
    const group = new Adw.PreferencesGroup({title: 'VPN routing',
        description: 'Leave the subnet blank to route only to the desktop IP. Use CIDR or a dotted IPv4 netmask to reach a subnet.'});
    let saved = settings.get_string('vpn-subnet');
    const row = new Adw.EntryRow({title: 'VPN subnet', text: saved, show_apply_button: true});
    const revert = button('Revert', () => row.text = saved);
    revert.visible = false;
    row.add_suffix(revert);
    group.add(row);
    page.add(group);
    function updatePending() {
        revert.visible = row.text.trim() !== saved;
        onPending(revert.visible);
    }
    row.connect('changed', () => {
        row.remove_css_class('error');
        updatePending();
    });
    settings.connect('changed::vpn-subnet', () => {
        const dirty = row.text.trim() !== saved;
        saved = settings.get_string('vpn-subnet');
        if (!dirty) row.text = saved;
        if (row.text.trim() !== saved)
            window.add_toast(new Adw.Toast({title: 'VPN subnet changed elsewhere. Apply to overwrite it.'}));
        updatePending();
    });
    row.connect('apply', async () => {
        const input = row.text.trim();
        const previous = saved;
        row.sensitive = false;
        try {
            const subnet = input ? await runHelper([binary, 'route-check', '--', input]) : '';
            row.text = subnet;
            if (previous !== saved) throw new Error('VPN subnet changed elsewhere. Apply again to overwrite it.');
            if (!settings.set_string('vpn-subnet', subnet)) throw new Error('Could not save the VPN subnet.');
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
    const rdpRow = new Adw.ActionRow({title: 'Remote Desktop', use_markup: false});
    const status = new Adw.ActionRow({title: 'Connection status', subtitle: 'VPN disconnected'});
    const cancel = new Gio.Cancellable();
    let vpn = '';
    let rdp = '';
    let refreshing = false;
    let addressPending = false;
    let subnetPending = false;
    const vpnButton = button('Connect VPN', () => {
        run(vpnBusy() || vpn === 'connected' ? 'Disconnect' : 'Connect');
    });
    const rdpButton = button('Connect VPN + RDP', () => {
        if (vpn !== 'connected')
            run('ConnectAndOpenDesktop');
        else if (rdpOpen() || rdp === 'opening')
            run('CloseDesktop');
        else
            run('OpenDesktopWithSettings');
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

    function launchIssue(method, config) {
        if (addressPending) return 'Save or revert the desktop address below.';
        if (subnetPending && method !== 'OpenDesktopWithSettings') return 'Apply or revert the VPN subnet below.';
        return connectionIssue(method, config);
    }

    function updateActions() {
        const config = configFrom(settings);
        const connected = vpn === 'connected';
        const closing = connected && (rdpOpen() || rdp === 'opening');
        const vpnIssue = vpn === 'off' ? launchIssue('Connect', config) : '';
        const rdpIssue = launchIssue(connected ? 'OpenDesktopWithSettings' : 'ConnectAndOpenDesktop', config);
        vpnButton.label = connected ? 'Disconnect VPN' : vpnBusy() ? 'Cancel VPN' : 'Connect VPN';
        vpnButton.sensitive = connected || vpnBusy() || (vpn === 'off' && !vpnIssue);
        vpnRow.subtitle = vpnIssue;
        rdpButton.label = connected ?
            (rdpOpen() ? 'Disconnect RDP' : rdp === 'opening' ? 'Cancel RDP sign-in' : 'Connect RDP') :
            'Connect VPN + RDP';
        rdpButton.sensitive = closing || ((connected || vpn === 'off') && !rdpIssue);
        const showTarget = !closing && (connected || vpn === 'off') && !vpnIssue;
        rdpRow.subtitle = showTarget ? rdpIssue || desktopLabel(config) : '';
    }

    async function run(method, params) {
        try {
            if (method === 'Connect' || method === 'ConnectAndOpenDesktop' || method === 'OpenDesktopWithSettings') {
                params = method === 'OpenDesktopWithSettings' ? desktopConfigFrom(settings) : configFrom(settings);
                const issue = launchIssue(method, params);
                if (issue) throw new Error(issue);
            }
            await request(method, cancel, params);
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
        updateActions();
    }

    settings.connect('changed', updateActions);
    updateActions();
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
    return {
        addressChanged(pending) {
            addressPending = pending;
            updateActions();
        },
        subnetChanged(pending) {
            subnetPending = pending;
            updateActions();
        },
    };
}

function credential(group, settings, window, binary, {kind, algorithm, period}) {
    const password = kind === 'saved-password';
    const title = password ? 'VPN password' : 'TOTP seed';
    const row = new Adw.PasswordEntryRow({title});
    const status = new Adw.ActionRow({title: password ? 'Password in Keyring' : 'TOTP seed in Keyring',
        use_markup: false});
    const save = button('Save', () => update(true));
    const forget = button('Remove', () => update(false));
    status.add_suffix(save);
    status.add_suffix(forget);
    group.add(row);
    group.add(status);

    let saved = false;
    let working = false;
    let revision = 0;
    let timer = 0;
    let closed = false;

    function identity() {
        const profile = settings.get_string('profile');
        const user = settings.get_string('vpn-user').trim();
        if (!profile.startsWith('/') || (password && !user)) return null;
        const args = ['--profile', profile];
        if (password) args.push(`--user=${user}`);
        return args;
    }

    function updateButtons() {
        save.sensitive = !working && Boolean(identity()) && row.get_text().length > 0;
        forget.sensitive = !working && saved;
    }

    function showStatus() {
        status.remove_css_class('error');
        if (password)
            status.subtitle = saved ? 'Saved for this account.' : 'No password saved for this account.';
        else
            status.subtitle = saved ? 'Saved for this profile.' : 'No seed saved for this profile.';
        updateButtons();
    }

    function cancelLookup() {
        revision++;
        if (timer) GLib.source_remove(timer);
        timer = 0;
    }

    async function lookup(args, version, keepError = false) {
        try {
            const result = await runHelper([binary, 'keyring', 'status', ...args, '--kind', kind]);
            if (version !== revision) return;
            saved = result === 'saved';
            if (keepError) updateButtons();
            else showStatus();
        } catch (error) {
            if (version !== revision || keepError) return;
            status.add_css_class('error');
            status.subtitle = error.message || 'GNOME Keyring is unavailable.';
        }
    }

    function refresh() {
        cancelLookup();
        saved = false;
        status.remove_css_class('error');
        updateButtons();
        const args = identity();
        if (!args) {
            status.subtitle = password ? 'Choose a profile and enter the VPN username.' : 'Choose a profile first.';
            return;
        }
        status.subtitle = 'Checking GNOME Keyring…';
        if (working) return;
        // The profile and username fields write to GSettings on every keystroke.
        timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
            timer = 0;
            lookup(args, revision);
            return GLib.SOURCE_REMOVE;
        });
    }

    async function update(store) {
        const args = identity();
        if (!args || working) return;
        cancelLookup();
        const version = revision;
        working = true;
        updateButtons();
        status.remove_css_class('error');
        status.subtitle = 'Contacting GNOME Keyring…';
        const action = store ? 'store' : password ? 'forget-password' : 'forget';
        if (store || !password) args.push('--kind', kind);
        if (store && !password)
            args.push('--algorithm', ['sha1', 'sha256', 'sha512'][algorithm.selected], '--period', String(period.value));
        const value = store ? row.get_text() : null;
        row.set_text('');
        try {
            await runHelper([binary, 'keyring', action, ...args], value);
            if (version !== revision) return;
            saved = store;
            if (store) settings.set_boolean('use-keyring', true);
            showStatus();
        } catch (error) {
            if (version !== revision) return;
            status.add_css_class('error');
            status.subtitle = error.message || 'Could not update GNOME Keyring.';
            lookup(identity(), version, true);
        } finally {
            working = false;
            if (!closed) {
                if (version !== revision) refresh();
                else updateButtons();
            }
        }
    }

    function onIdentityChanged() {
        row.set_text('');
        refresh();
    }
    row.connect('changed', updateButtons);
    const signals = [settings.connect('changed::profile', onIdentityChanged)];
    if (password) signals.push(settings.connect('changed::vpn-user', onIdentityChanged));
    window.connect('close-request', () => {
        closed = true;
        cancelLookup();
        for (const id of signals) settings.disconnect(id);
        return false;
    });
    refresh();
}

export function buildPreferences(window, settings, binary = '/usr/bin/vpn-rdp-gnome') {
    const general = new Adw.PreferencesPage({title: 'General', icon_name: 'preferences-system-symbolic'});
    window.add(general);
    const actions = connectionGroup(general, settings, window);
    desktopAddressGroup(general, settings, actions.addressChanged);
    vpnRoutingGroup(general, settings, window, binary, actions.subnetChanged);

    const vpn = new Adw.PreferencesPage({title: 'VPN', icon_name: 'network-vpn-symbolic'});
    const connection = new Adw.PreferencesGroup({title: 'OpenVPN profile'});
    const keyring = new Adw.PreferencesGroup({title: 'VPN sign-in'});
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

    toggle(keyring, settings, 'use-keyring', 'Use saved credentials',
        'Saving a password or seed turns this on. Turn it off to enter a password and a code from a separate authenticator in NetworkManager.');
    credential(keyring, settings, window, binary, {kind: 'saved-password'});

    const authenticator = new Adw.PreferencesGroup({title: 'Authenticator (optional)',
        description: 'Save a TOTP seed to add a six-digit code at sign-in. If the password is missing, you’ll be prompted for it.'});
    vpn.add(authenticator);
    const options = new Adw.ExpanderRow({title: 'Authenticator settings',
        subtitle: 'Choose the algorithm and period before saving a seed.'});
    const algorithm = new Adw.ComboRow({title: 'Algorithm', model: Gtk.StringList.new(['SHA-1', 'SHA-256', 'SHA-512'])});
    const period = new Adw.SpinRow({title: 'Period (seconds)',
        adjustment: new Gtk.Adjustment({lower: 10, upper: 300, step_increment: 1, page_increment: 10, value: 30})});
    options.add_row(algorithm);
    options.add_row(period);
    authenticator.add(options);
    credential(authenticator, settings, window, binary, {kind: 'totp-seed', algorithm, period});

    const desktop = new Adw.PreferencesPage({title: 'Remote Desktop', icon_name: 'video-display-symbolic'});
    window.add(desktop);
    const target = new Adw.PreferencesGroup({title: 'Windows desktop'});
    desktop.add(target);
    const port = new Adw.SpinRow({title: 'RDP port', adjustment: new Gtk.Adjustment({
        lower: 1, upper: 65535, step_increment: 1, page_increment: 100, value: settings.get_uint('port')})});
    port.connect('notify::value', () => settings.set_uint('port', Math.round(port.value)));
    settings.connect('changed::port', () => port.value = settings.get_uint('port'));
    target.add(port);
    const auth = choice(target, 'Sign-in method', ['Classic Windows', 'Microsoft Entra'], settings.get_string('auth') === 'entra' ? 1 : 0);
    auth.connect('notify::selected', () => settings.set_string('auth', auth.selected === 1 ? 'entra' : 'classic'));
    settings.connect('changed::auth', () => auth.selected = settings.get_string('auth') === 'entra' ? 1 : 0);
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
    settings.connect('changed::controls-edge', () => edge.selected = edges.indexOf(settings.get_string('controls-edge')));

}
