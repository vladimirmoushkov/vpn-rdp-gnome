import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango';
import {addSharingPage} from './sharing-page.js';
import {showChecks} from './diagnostics.js';
import {changeProfile, draftGuard, profileNameIssue, profileNames} from './profiles.js';
import {closeDesktopById, configFrom, connectionIssue, desktopAddress, desktopConfigFrom,
    desktopMonitor, request, sessionView, sharingSummary, shellName, showDesktopById,
    watchSession} from './connection.js';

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
    function showTargetProfile() {
        group.title = 'Desktop address · ' + GLib.markup_escape_text(settings.get_string('connection-name'), -1);
        reload();
    }
    settings.connect('changed::connection-name', showTargetProfile);
    showTargetProfile();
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
        const original = settings.get_string('connection-name');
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
            if (settings.get_string('connection-name') !== original)
                throw new Error('The active profile changed while saving the address.');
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
    settings.connect('changed::connection-name', () => {
        saved = settings.get_string('vpn-subnet');
        row.text = saved;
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
        const original = settings.get_string('connection-name');
        row.sensitive = false;
        try {
            const subnet = input ? await runHelper([binary, 'route-check', '--', input]) : '';
            if (settings.get_string('connection-name') !== original)
                throw new Error('The active profile changed while applying the VPN subnet.');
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

function profileGroup(page, settings, window, cancel) {
    const group = new Adw.PreferencesGroup();
    const row = choice(group, 'Connection profile', [], 0);
    row.use_markup = false;
    const menu = new Gtk.MenuButton({icon_name: 'view-more-symbolic', tooltip_text: 'Manage profiles',
        valign: Gtk.Align.CENTER, css_classes: ['flat']});
    const options = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 2});
    menu.popover = new Gtk.Popover({child: options});
    row.add_suffix(menu);
    page.add(group);
    let updating = false;
    let saving = false;
    let blocked = '';
    let names = [];
    let selected;
    addAction('Add profile', 'add');
    addAction('Duplicate profile', 'duplicate');
    addAction('Rename profile', 'rename');
    const remove = addAction('Remove profile', 'remove');

    function addAction(label, action) {
        const item = button(label, () => {
            menu.popdown();
            const original = selected;
            const deleting = action === 'remove';
            const instruction = action === 'duplicate' ?
                'Choose a unique name. Clipboard, folder and device sharing will start off.' :
                'Choose a unique name for this connection.';
            const dialog = new Adw.AlertDialog({heading: deleting ? 'Remove this profile?' : label,
                body: deleting ? 'Only the saved settings for “' + original +
                    '” will be removed. The OpenVPN file and keyring entries will stay.' :
                    instruction, body_use_markup: false,
                close_response: 'cancel', default_response: deleting ? 'cancel' : 'apply'});
            dialog.add_response('cancel', 'Cancel');
            dialog.add_response('apply', deleting ? 'Remove' : 'Save');
            dialog.set_response_appearance('apply', deleting ?
                Adw.ResponseAppearance.DESTRUCTIVE : Adw.ResponseAppearance.SUGGESTED);
            let input;
            if (!deleting) {
                input = new Gtk.Entry({placeholder_text: 'Profile name', max_length: 64,
                    text: action === 'rename' ? original : '', activates_default: true});
                dialog.extra_child = input;
                const validate = () => {
                    const issue = profileNameIssue(settings, input.text, action === 'rename');
                    dialog.set_response_enabled('apply', !issue);
                    dialog.body = issue && input.text ? issue : instruction;
                };
                input.connect('changed', validate);
                validate();
            }
            dialog.connect('response', (_, response) => {
                if (response !== 'apply') return;
                if (selected !== original || blocked) {
                    window.add_toast(new Adw.Toast({title: blocked || 'The selected profile changed.'}));
                    return;
                }
                apply(action, input?.text);
            });
            dialog.present(window);
            input?.grab_focus();
        });
        item.add_css_class('flat');
        options.append(item);
        return item;
    }

    async function apply(action, name) {
        if (saving || blocked) return;
        saving = true;
        row.sensitive = false;
        try {
            await changeProfile(settings, action, name, cancel, () => !blocked);
        } catch (error) {
            if (!cancel.is_cancelled()) window.add_toast(new Adw.Toast({title: error.message}));
        } finally {
            saving = false;
            if (!cancel.is_cancelled()) sync();
        }
    }

    function sync() {
        updating = true;
        names = profileNames(settings);
        selected = settings.get_string('connection-name');
        row.model = Gtk.StringList.new(names);
        row.selected = names.indexOf(selected);
        remove.sensitive = names.length > 1;
        row.sensitive = !saving && !blocked;
        updating = false;
    }
    sync();
    row.connect('notify::selected', () => {
        if (updating) return;
        const name = names[row.selected];
        if (!name || name === selected) return;
        // The current selection stays visible until the service confirms it is idle.
        updating = true;
        row.selected = names.indexOf(selected);
        updating = false;
        apply('select', name);
    });
    const signal = settings.connect('changed::connection-name', sync);
    cancel.connect(() => settings.disconnect(signal));
    return reason => {
        blocked = reason;
        row.sensitive = !saving && !blocked;
        row.subtitle = reason;
    };
}

function connectionGroup(page, vpnPage, desktopPage, settings, window, credentials, binary) {
    const cancel = new Gio.Cancellable();
    let state = {message: 'Checking connection…'};
    let addressPending = false;
    let subnetPending = false;
    let shellAvailable = false;
    let primaryAction;
    const hero = new Adw.PreferencesGroup();
    const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 8,
        margin_top: 12, margin_bottom: 8});
    const icon = new Gtk.Image({icon_name: 'computer-symbolic', pixel_size: 64, css_classes: ['accent']});
    const title = new Gtk.Label({css_classes: ['title-1'], wrap: true, justify: Gtk.Justification.CENTER,
        wrap_mode: Pango.WrapMode.WORD_CHAR});
    const detail = new Gtk.Label({css_classes: ['dim-label'], wrap: true, justify: Gtk.Justification.CENTER,
        wrap_mode: Pango.WrapMode.WORD_CHAR});
    const primary = button('Connect VPN + RDP', () => primaryAction?.());
    primary.halign = Gtk.Align.CENTER;
    primary.margin_top = 12;
    primary.add_css_class('pill');
    primary.add_css_class('suggested-action');
    for (const widget of [icon, title, detail, primary]) box.append(widget);
    hero.add(box);
    page.add(hero);
    const blockProfiles = profileGroup(page, settings, window, cancel);
    const guard = draftGuard(cancel);

    const actions = new Adw.PreferencesGroup();
    const vpnRow = new Adw.ActionRow({title: 'Split-tunnel VPN'});
    vpnRow.add_prefix(new Gtk.Image({icon_name: 'network-vpn-symbolic'}));
    const rdpRow = new Adw.ActionRow({title: 'Remote Desktop', use_markup: false});
    rdpRow.add_prefix(new Gtk.Image({icon_name: 'video-display-symbolic'}));
    const vpnButton = button('Connect VPN', () => {
        if (state.vpn === 'off') run('Connect');
        else disconnect();
    });
    const closeButton = button('Disconnect RDP', () => run('CloseDesktop'));
    vpnRow.add_suffix(vpnButton);
    rdpRow.add_suffix(closeButton);
    actions.add(vpnRow);
    actions.add(rdpRow);
    const sharing = new Adw.ActionRow({title: 'Sharing on next connection', activatable: true});
    sharing.add_prefix(new Gtk.Image({icon_name: 'folder-publicshare-symbolic'}));
    sharing.add_suffix(new Gtk.Image({icon_name: 'go-next-symbolic'}));
    sharing.connect('activated', () => window.set_visible_page_name('sharing'));
    page.add(actions);
    const nextSession = new Adw.PreferencesGroup();
    nextSession.add(sharing);
    page.add(nextSession);
    const feedback = new Adw.PreferencesGroup();
    const message = new Gtk.Label({wrap: true, wrap_mode: Pango.WrapMode.WORD_CHAR, xalign: 0, selectable: true});
    feedback.add(message);
    const checks = button('Check setup', () => showChecks(window, settings,
        () => runHelper([binary, 'doctor', '--json']),
        path => runHelper([binary, 'folder-check', '--', path])));
    checks.halign = Gtk.Align.CENTER;
    checks.margin_top = 8;
    checks.add_css_class('flat');
    feedback.add(checks);
    page.add(feedback);

    const preferences = new Adw.PreferencesGroup({title: 'Startup and recovery'});
    vpnPage.add(preferences);
    toggle(preferences, settings, 'start-with-session', 'Start VPN with the GNOME session',
        'Starts VPN sign-in when you log in to GNOME.');
    const resume = toggle(preferences, settings, 'resume-vpn', 'Restore VPN after sleep',
        'Keeps an existing desktop open if the tunnel survives.');
    resume.connect('notify::active', () => run('SetResume', new GLib.Variant('(b)', [resume.active])));
    const recovery = toggle(preferences, settings, 'recover-vpn', 'Recover VPN after a network interruption',
        'Opens the VPN sign-in prompt when the network returns.');
    recovery.connect('notify::active', () => run('SetRecovery', new GLib.Variant('(b)', [recovery.active])));

    function launchIssue(method, config) {
        if (addressPending) return 'Save or revert the address on the Remote Desktop tab.';
        if (subnetPending && method !== 'OpenDesktopWithSettings') return 'Apply or revert the subnet on the VPN tab.';
        return connectionIssue(method, config);
    }

    function updateActions() {
        const config = configFrom(settings);
        const view = sessionView(state, config);
        const {connected, active, opening, busy, canLaunch, method, target, saved} = view;
        const issue = canLaunch ? launchIssue(method, config) : '';
        const drafts = addressPending ? 'Save or revert the desktop address first.' :
            subnetPending ? 'Apply or revert the VPN subnet first.' :
            credentials.some(check => check()) ? 'Save or clear the pending VPN credentials first.' : '';
        guard(Boolean(drafts));
        blockProfiles(drafts);
        const pending = addressPending || (subnetPending && !connected);
        title.label = target || 'VPN Remote Desktop';
        const auth = config.auth === 'entra' ? 'Microsoft Entra' : 'Classic Windows';
        const display = config.multimon ? 'Multiple monitors' : config.openFullscreen ? 'Full screen' : 'Windowed';
        detail.label = active || opening ?
            (saved && target !== saved ? 'Next connection · ' + saved : 'Remote Desktop') :
            target ? `${auth} · ${display}` : 'Connect to your Windows desktop over a private VPN.';
        vpnRow.subtitle = view.vpnText;
        rdpRow.subtitle = view.rdpText;
        sharing.subtitle = sharingSummary(config);
        nextSession.visible = Boolean(sharing.subtitle) && canLaunch;
        vpnButton.visible = connected || (state.vpn === 'off' && !launchIssue('Connect', config));
        vpnButton.label = connected ? 'Disconnect VPN' : 'Connect VPN';
        closeButton.visible = connected && active;
        let label = view.connectLabel;
        let action = () => run(method);
        let hint = '';
        if (busy) {
            label = view.disconnectLabel;
            action = () => run('Disconnect');
        } else if (connected && opening) {
            label = view.closeLabel;
            action = () => run('CloseDesktop');
        } else if (connected && active) {
            label = 'Show desktop';
            action = shellAvailable ? () => run('ShowDesktop') : null;
            if (!shellAvailable) hint = 'Enable the GNOME extension to show the desktop from here.';
        } else if (!canLaunch) {
            label = state.vpn === 'disconnecting' ? 'Disconnecting…' : 'Check connection';
            action = state.error ? () => refresh() : null;
        } else if (issue) {
            if (pending) {
                action = null;
            } else {
                const needsVpn = !connected && !config.profile.startsWith('/');
                label = needsVpn ? 'Set up VPN' : 'Set up Remote Desktop';
                action = () => window.set_visible_page(needsVpn ? vpnPage : desktopPage);
            }
        }
        primary.label = label;
        primaryAction = action;
        primary.sensitive = Boolean(action);
        message.label = state.error ? [view.detail, issue].filter(Boolean).join('\n') :
            issue || hint || view.detail;
        message.visible = Boolean(message.label);
        if (state.error) message.add_css_class('error');
        else message.remove_css_class('error');
    }

    function disconnect() {
        const {active, opening} = sessionView(state, configFrom(settings));
        if (!active && !opening) {
            run('Disconnect');
            return;
        }
        const dialog = new Adw.AlertDialog({heading: 'Disconnect VPN?',
            body: opening ? 'This will cancel Remote Desktop sign-in.' : 'This will also close your Remote Desktop connection.',
            default_response: 'cancel', close_response: 'cancel'});
        dialog.add_response('cancel', 'Cancel');
        dialog.add_response('disconnect', 'Disconnect VPN');
        dialog.set_response_appearance('disconnect', Adw.ResponseAppearance.DESTRUCTIVE);
        dialog.connect('response', (_, response) => {
            if (response === 'disconnect' && state.vpn === 'connected') run('Disconnect');
        });
        dialog.present(window);
    }

    async function run(method, params) {
        try {
            if (method === 'ShowDesktop')
                return await showDesktopById(settings.get_string('connection-name'), cancel);
            if (method === 'CloseDesktop') {
                await closeDesktopById(settings.get_string('connection-name'), cancel);
                await refresh();
                return;
            }
            if (['Connect', 'ConnectAndOpenDesktop', 'OpenDesktopWithSettings'].includes(method)) {
                const profile = settings.get_string('connection-name');
                const monitor = await desktopMonitor(window.get_display(), shellAvailable, cancel);
                if (cancel.is_cancelled()) return;
                if (profile !== settings.get_string('connection-name'))
                    throw new Error('The selected profile changed. Choose Connect again.');
                params = method === 'OpenDesktopWithSettings' ?
                    desktopConfigFrom(settings, monitor) : configFrom(settings, monitor);
                const issue = launchIssue(method, params);
                if (issue) throw new Error(issue);
            }
            await request(method, cancel, params);
            await refresh();
        } catch (error) {
            if (!cancel.is_cancelled()) window.add_toast(new Adw.Toast({title: error.message}));
        }
    }

    const changed = settings.connect('changed', updateActions);
    const watch = Gio.bus_watch_name(Gio.BusType.SESSION, shellName, Gio.BusNameWatcherFlags.NONE,
        () => { shellAvailable = true; updateActions(); },
        () => { shellAvailable = false; updateActions(); });
    const refresh = watchSession(cancel, next => {
        state = next;
        updateActions();
    });
    updateActions();
    window.connect('close-request', () => {
        if (!cancel.is_cancelled()) {
            cancel.cancel();
            Gio.bus_unwatch_name(watch);
            settings.disconnect(changed);
        }
        return false;
    });
    return {
        updateActions,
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

function credential(group, settings, window, binary, {kind, algorithm, period}, pendingChanged) {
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
        pendingChanged();
    }

    function showStatus() {
        status.remove_css_class('error');
        if (password)
            status.subtitle = saved ? 'Saved for this account.' : 'No password saved for this account.';
        else
            status.subtitle = saved ? 'Saved for this OpenVPN file.' : 'No seed saved for this OpenVPN file.';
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
        if (!group.visible) return;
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
    group.connect('notify::visible', onIdentityChanged);
    row.connect('changed', updateButtons);
    const signals = [settings.connect('changed::profile', onIdentityChanged),
        settings.connect('changed::connection-name', onIdentityChanged)];
    if (password) signals.push(settings.connect('changed::vpn-user', onIdentityChanged));
    window.connect('close-request', () => {
        closed = true;
        cancelLookup();
        for (const id of signals) settings.disconnect(id);
        return false;
    });
    refresh();
    return () => working || Boolean(row.get_text());
}

export function buildPreferences(window, settings, binary = '/usr/bin/vpn-rdp-gnome') {
    // Keep all four page titles visible at the initial size.
    window.default_width = Math.max(window.default_width, 780);
    const home = new Adw.PreferencesPage({title: 'Home', icon_name: 'go-home-symbolic'});
    window.add(home);
    const desktop = new Adw.PreferencesPage({title: 'Remote Desktop', icon_name: 'video-display-symbolic'});
    const vpn = new Adw.PreferencesPage({title: 'VPN', icon_name: 'network-vpn-symbolic'});
    const connection = new Adw.PreferencesGroup({title: 'OpenVPN profile'});
    const keyring = new Adw.PreferencesGroup({title: 'Saved password'});
    vpn.add(connection);
    vpn.add(keyring);
    window.add(vpn);

    function showProfile() {
        const name = GLib.markup_escape_text(settings.get_string('connection-name'), -1);
        connection.description = 'Editing profile · ' + name;
    }
    settings.connect('changed::connection-name', showProfile);
    showProfile();
    const profile = entry(connection, settings, 'profile', 'Original .ovpn file');
    profile.add_suffix(button('Choose…', () => {
        const original = settings.get_string('connection-name');
        const chooser = new Gtk.FileDialog({title: 'Choose an OpenVPN profile'});
        const filter = new Gtk.FileFilter({name: 'OpenVPN profiles'});
        filter.add_pattern('*.ovpn');
        chooser.default_filter = filter;
        chooser.open(window, null, (dialog, result) => {
            try {
                const path = dialog.open_finish(result)?.get_path();
                if (path && original === settings.get_string('connection-name')) settings.set_string('profile', path);
            } catch (error) {
                if (!error.matches(Gtk.DialogError, Gtk.DialogError.DISMISSED))
                    window.add_toast(new Adw.Toast({title: 'Could not open the selected profile'}));
            }
        });
    }));
    entry(connection, settings, 'vpn-user', 'VPN username');

    const methods = ['Ask every time', 'Saved password', 'Password + TOTP'];
    const signIn = choice(connection, 'VPN sign-in', methods, 0);
    const authenticator = new Adw.PreferencesGroup({title: 'Authenticator',
        description: 'Save a TOTP seed to add a six-digit code at sign-in. If the password is missing, you’ll be prompted for it.'});
    vpn.add(authenticator);
    // Retain automatic seed detection until an upgraded user chooses an explicit method.
    let syncing = false;
    function syncMethod() {
        syncing = true;
        const useKeyring = settings.get_boolean('use-keyring');
        const mode = settings.get_string('totp-mode');
        const auto = useKeyring && mode === 'auto';
        if (auto && signIn.model.get_n_items() === 3) signIn.model.append('Saved credentials (automatic)');
        signIn.selected = !useKeyring ? 0 : auto ? 3 : mode === 'required' ? 2 : 1;
        if (!auto && signIn.model.get_n_items() > 3) signIn.model.remove(3);
        keyring.visible = useKeyring;
        authenticator.visible = useKeyring && mode !== 'off';
        signIn.subtitle = [
            'Use NetworkManager for your password and any code from a separate authenticator.',
            'Use the password in GNOME Keyring without adding a code.',
            'Add a code from a saved authenticator seed.',
            'Use a saved code when available, as in previous versions.',
        ][signIn.selected];
        syncing = false;
    }
    signIn.connect('notify::selected', () => {
        if (syncing) return;
        const selected = signIn.selected;
        const edit = new Gio.Settings({settings_schema: settings.settings_schema, backend: settings.backend});
        edit.delay();
        edit.set_boolean('use-keyring', selected !== 0);
        edit.set_string('totp-mode', ['auto', 'off', 'required', 'auto'][selected]);
        edit.apply();
    });
    settings.connect('changed::use-keyring', syncMethod);
    settings.connect('changed::totp-mode', syncMethod);
    syncMethod();
    let actions;
    const pendingChanged = () => actions?.updateActions();
    const passwordPending = credential(keyring, settings, window, binary, {kind: 'saved-password'}, pendingChanged);
    const options = new Adw.ExpanderRow({title: 'Authenticator settings',
        subtitle: 'Choose the algorithm and period before saving a seed.'});
    const algorithm = new Adw.ComboRow({title: 'Algorithm', model: Gtk.StringList.new(['SHA-1', 'SHA-256', 'SHA-512'])});
    const period = new Adw.SpinRow({title: 'Period (seconds)',
        adjustment: new Gtk.Adjustment({lower: 10, upper: 300, step_increment: 1, page_increment: 10, value: 30})});
    options.add_row(algorithm);
    options.add_row(period);
    authenticator.add(options);
    const seedPending = credential(authenticator, settings, window, binary,
        {kind: 'totp-seed', algorithm, period}, pendingChanged);

    window.add(desktop);
    actions = connectionGroup(home, vpn, desktop, settings, window, [passwordPending, seedPending], binary);
    vpnRoutingGroup(vpn, settings, window, binary, actions.subnetChanged);
    desktopAddressGroup(desktop, settings, actions.addressChanged);
    const target = new Adw.PreferencesGroup({title: 'Windows desktop'});
    desktop.add(target);
    const port = new Adw.SpinRow({title: 'RDP port', adjustment: new Gtk.Adjustment({
        lower: 1, upper: 65535, step_increment: 1, page_increment: 100, value: settings.get_uint('port')})});
    port.connect('notify::value', () => settings.set_uint('port', Math.round(port.value)));
    settings.connect('changed::port', () => port.value = settings.get_uint('port'));
    const auth = choice(target, 'Sign-in method', ['Classic Windows', 'Microsoft Entra'], settings.get_string('auth') === 'entra' ? 1 : 0);
    auth.connect('notify::selected', () => settings.set_string('auth', auth.selected === 1 ? 'entra' : 'classic'));
    settings.connect('changed::auth', () => auth.selected = settings.get_string('auth') === 'entra' ? 1 : 0);
    const user = entry(target, settings, 'rdp-user', 'Windows username');
    target.add(port);
    const reuse = toggle(target, settings, 'reuse-entra-session', 'Reuse Microsoft sign-in',
        'Use the app’s private sign-in window. Microsoft controls how long its session can be reused.');
    function updateIdentity() {
        reuse.visible = auth.selected === 1;
        user.title = reuse.visible ? 'Microsoft Entra email' : 'Windows username';
    }
    auth.connect('notify::selected', updateIdentity);
    updateIdentity();
    reuse.connect('notify::active', () => {
        request('SetEntraSessionReuse', null, new GLib.Variant('(b)', [reuse.active]))
            .catch(error => window.add_toast(new Adw.Toast({title: error.message})));
    });
    toggle(target, settings, 'review-certificate', 'Review unknown or changed certificates',
        'Trust a certificate only after checking its fingerprint. An accepted certificate is saved for this host.');

    const controls = new Adw.PreferencesGroup({title: 'Display'});
    desktop.add(controls);
    const fullscreen = toggle(controls, settings, 'fullscreen', 'Open in full screen',
        'Ctrl+Shift+F switches modes and remembers your choice. Maximize and double-click also open full screen.');
    const multimon = toggle(controls, settings, 'multimon', 'Use multiple monitors',
        'Use all monitors in full screen. Your single-monitor settings are kept.');
    const size = Adw.SpinRow.new_with_range(50, 90, 5);
    size.title = 'Window size (%)';
    size.subtitle = 'Percentage of the screen to use the next time you connect in windowed mode.';
    settings.bind('window-percent', size, 'value', Gio.SettingsBindFlags.DEFAULT);
    controls.add(size);
    function updateDisplay() {
        fullscreen.sensitive = !multimon.active;
        size.sensitive = !multimon.active && !fullscreen.active;
    }
    fullscreen.connect('notify::active', updateDisplay);
    multimon.connect('notify::active', updateDisplay);
    updateDisplay();
    addSharingPage(window, settings, path => runHelper([binary, 'folder-check', '--', path]));
    const appearance = new Adw.PreferencesGroup({title: 'Window effects'});
    desktop.add(appearance);
    toggle(appearance, settings, 'desktop-preview', 'Preview desktop in the top bar',
        'Show this profile’s desktop while the menu is open after Windows sign-in. On by default. Select the preview to restore the window.');
    toggle(appearance, settings, 'window-glow', 'Glow around windowed Remote Desktop');
    toggle(appearance, settings, 'fullscreen-glow', 'Glow inside the full-screen edges');
    toggle(appearance, settings, 'fullscreen-controls', 'Show full-screen controls',
        'Drag the handle to move the controls. Ctrl+Shift+F toggles full screen. Ctrl+Shift+M minimizes the desktop.');
    const edges = ['top', 'left', 'right'];
    const edge = choice(appearance, 'Full-screen controls edge', ['Top', 'Left', 'Right'],
        edges.indexOf(settings.get_string('controls-edge')));
    edge.connect('notify::selected', () => settings.set_string('controls-edge', edges[edge.selected]));
    settings.connect('changed::controls-edge', () => edge.selected = edges.indexOf(settings.get_string('controls-edge')));

}
