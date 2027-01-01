import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango';
import {addSharingPage} from './sharing-page.js';
import {showChecks} from './diagnostics.js';
import {changeProfile, draftGuard, profileNameIssue, profileNames} from './profiles.js';
import {closeDesktopById, configFrom, connectionIssue, desktopAddress, desktopConfigFrom,
    desktopMonitor, machineIdFor, machinesFrom, rdpDesktopIdentity, request, selectedMachineFrom,
    sessionView, sharingSummary, shellName, showDesktopById, watchSession} from './connection.js';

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

function machineRecords(settings) {
    return machinesFrom(settings);
}

function machineVariant(machine) {
    return [machine.name, {
        host: new GLib.Variant('s', machine.host),
        'desktop-ip': new GLib.Variant('s', machine.desktopIp),
        'address-saved': new GLib.Variant('b', machine.addressSaved),
        port: new GLib.Variant('u', machine.port),
        'rdp-user': new GLib.Variant('s', machine.rdpUser),
        auth: new GLib.Variant('s', machine.auth),
    }];
}

// One profile holds up to four Windows desktops. The selected desktop stays
// mirrored into the original GSettings keys for Home, the service and upgrades.
function desktopMachinesGroup(page, settings, window, binary, onPending, onCredentialsChanged) {
    const group = new Adw.PreferencesGroup({title: 'Remote desktops',
        description: 'Add up to four Windows desktops for this OpenVPN profile. Each tab keeps its own address and Windows sign-in.'});
    page.add(group);
    const host = new Adw.PreferencesRow({activatable: false, selectable: false});
    const notebook = new Gtk.Notebook({scrollable: false});
    host.set_child(notebook);
    group.add(host);
    const addRow = new Adw.ActionRow({title: 'RDP tabs'});
    const add = button('Add desktop', addMachine);
    add.add_css_class('flat');
    addRow.add_suffix(add);
    group.add(addRow);

    let machines = machineRecords(settings);
    let applying = false;
    let syncing = false;
    const pages = new Map();
    const authListeners = new Set();
    const emitAuth = () => { for (const callback of authListeners) callback(); };
    const dirty = () => [...pages.values()].some(item => item.dirty());
    const credentialsPending = () => [...pages.values()].some(item => item.credentialPending?.());
    const emitPending = () => onPending(applying || dirty());
    const emitCredentialChanged = () => onCredentialsChanged?.(credentialsPending());
    const emitChanged = () => { emitPending(); emitAuth(); emitCredentialChanged(); };

    function selectedName() {
        const name = settings.get_string('desktop-machine').trim();
        if (machines.some(machine => machine.name === name || machine.storedName === name)) {
            const match = machines.find(machine => machine.name === name || machine.storedName === name);
            return match.name;
        }
        return machines[0]?.name ?? 'New desktop';
    }

    function persist(machinesToSave, name) {
        const edit = new Gio.Settings({settings_schema: settings.settings_schema, backend: settings.backend});
        edit.delay();
        edit.set_value('desktop-machines', new GLib.Variant('a(sa{sv})',
            machinesToSave.map(machine => machineVariant(machine))));
        edit.set_string('desktop-machine', name);
        edit.apply();
    }

    function mirror(machine) {
        const edit = new Gio.Settings({settings_schema: settings.settings_schema, backend: settings.backend});
        edit.delay();
        edit.set_string('desktop-machine', machine.name);
        edit.set_string('host', machine.host);
        edit.set_string('desktop-ip', machine.desktopIp);
        edit.set_boolean('address-saved', machine.addressSaved);
        edit.set_uint('port', machine.port);
        edit.set_string('rdp-user', machine.rdpUser);
        edit.set_string('auth', machine.auth);
        edit.apply();
    }

    function replaceMachine(machine, oldName = machine.name) {
        const storedSelected = settings.get_string('desktop-machine').trim();
        const selectedBefore = selectedMachineFrom(settings, machines)?.name;
        const follows = storedSelected === '' || selectedBefore === oldName;
        const index = machines.findIndex(item => item.name === oldName);
        if (index >= 0) machines[index] = machine;
        else machines.push(machine);
        const selected = follows ? machine.name :
            (machines.some(item => item.name === storedSelected || item.storedName === storedSelected) ?
                (machines.find(item => item.name === storedSelected || item.storedName === storedSelected).name) :
                machines[0]?.name ?? machine.name);
        syncing = true;
        persist(machines, selected);
        if (follows) mirror(machine);
        syncing = false;
    }

    function uniqueMachineName(base, excludeName) {
        let name = base;
        let serial = 2;
        while (machines.some(machine => machine.name !== excludeName && machine.name === name))
            name = `${base} ${serial++}`;
        return name;
    }

    function attachRdpCredential(item, desktopGroup) {
        const row = new Adw.PasswordEntryRow({title: 'Windows password'});
        const status = new Adw.ActionRow({title: 'Windows password in Keyring', use_markup: false});
        const save = button('Save', () => update(true));
        const forget = button('Remove', () => update(false));
        status.add_suffix(save);
        status.add_suffix(forget);
        desktopGroup.add(row);
        desktopGroup.add(status);
        let saved = false;
        let working = false;
        let revision = 0;
        let timer = 0;

        function identity() {
            const profile = settings.get_string('profile');
            const desktop = rdpDesktopIdentity(item.machine);
            const user = item.machine.rdpUser.trim();
            if (!profile.startsWith('/') || !desktop || !user) return null;
            return ['--profile', profile, '--desktop', desktop, `--user=${user}`];
        }

        function updateButtons() {
            save.sensitive = !working && Boolean(identity()) && row.get_text().length > 0;
            forget.sensitive = !working && saved;
            emitCredentialChanged();
        }

        function showStatus() {
            status.remove_css_class('error');
            status.subtitle = saved ? 'Saved for this desktop and Windows account.' :
                'No password saved for this desktop and Windows account.';
            updateButtons();
        }

        function cancelLookup() {
            revision++;
            if (timer) GLib.source_remove(timer);
            timer = 0;
        }

        async function lookup(args, version, keepError = false) {
            if (!args) return;
            try {
                const result = await runHelper([binary, 'keyring', 'status', ...args, '--kind', 'rdp-password']);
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

        function refresh(immediate = false) {
            cancelLookup();
            saved = false;
            status.remove_css_class('error');
            const visible = item.auth.selected !== 1;
            row.visible = status.visible = visible;
            updateButtons();
            if (!visible) return;
            const args = identity();
            if (!args) {
                status.subtitle = 'Save the desktop address and Windows username first.';
                return;
            }
            status.subtitle = 'Checking GNOME Keyring…';
            if (working) return;
            const run = () => {
                timer = 0;
                lookup(args, revision);
                return GLib.SOURCE_REMOVE;
            };
            if (immediate) run();
            else timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, run);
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
            const action = store ? 'store' : 'forget';
            args.push('--kind', 'rdp-password');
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
                if (version === revision) updateButtons();
                else refresh();
            }
        }

        row.connect('changed', updateButtons);
        item.rdpRefresh = refresh;
        item.rdpDestroy = cancelLookup;
        item.credentialPending = () => item.auth.selected !== 1 && (working || row.text.length > 0);
        refresh(true);
    }

    function buildPage(machine) {
        const item = {
            machine,
            box: new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 12,
                margin_top: 6, margin_bottom: 6, margin_start: 6, margin_end: 6}),
            tab: new Gtk.Label({label: machine.name, xalign: 0}),
        };
        const address = new Adw.PreferencesGroup({title: 'Desktop address',
            description: 'Enter the hostname, the VPN IP, or both. Microsoft Entra requires the hostname. Saving both also updates /etc/hosts.'});
        item.hostRow = new Adw.EntryRow({title: 'Desktop hostname', text: machine.host});
        item.ipRow = new Adw.EntryRow({title: 'Desktop IP address', text: machine.desktopIp});
        const saveRow = new Adw.ActionRow({title: 'Apply desktop address'});
        const save = button('Save', () => apply(item));
        const revert = button('Revert', () => reload(item));
        save.add_css_class('suggested-action');
        saveRow.add_suffix(revert);
        saveRow.add_suffix(save);
        address.add(item.hostRow);
        address.add(item.ipRow);
        address.add(saveRow);
        const desktop = new Adw.PreferencesGroup({title: 'Windows desktop'});
        item.port = new Adw.SpinRow({title: 'RDP port', adjustment: new Gtk.Adjustment({
            lower: 1, upper: 65535, step_increment: 1, page_increment: 100, value: machine.port})});
        item.auth = new Adw.ComboRow({title: 'Sign-in method',
            model: Gtk.StringList.new(['Classic Windows', 'Microsoft Entra']),
            selected: machine.auth === 'entra' ? 1 : 0});
        item.user = new Adw.EntryRow({title: 'Windows username', text: machine.rdpUser});
        desktop.add(item.port);
        desktop.add(item.auth);
        desktop.add(item.user);
        attachRdpCredential(item, desktop);
        const removeGroup = new Adw.PreferencesGroup();
        const removeRow = new Adw.ActionRow({title: 'Remove desktop'});
        const removeButton = button('Remove desktop', () => removeMachine(item));
        removeButton.add_css_class('destructive-action');
        removeRow.add_suffix(removeButton);
        removeGroup.add(removeRow);
        item.box.append(address);
        item.box.append(desktop);
        item.box.append(removeGroup);
        item.saved = {...machine};
        item.saveSubtitle = text => { saveRow.subtitle = text; };
        item.dirty = () => {
            const authEntra = item.auth.selected === 1;
            return item.hostRow.text.trim() !== item.saved.host ||
                item.ipRow.text.trim() !== item.saved.desktopIp ||
                Math.round(item.port.value) !== item.saved.port ||
                authEntra !== (item.saved.auth === 'entra') ||
                item.user.text !== item.saved.rdpUser;
        };
        const updateTab = () => {
            if (syncing) return;
            item.tab.label = item.hostRow.text.trim().toLowerCase() ||
                item.ipRow.text.trim() || item.machine.name;
        };
        item.updateButtons = () => {
            const changedNow = item.dirty();
            revert.visible = changedNow;
            revert.sensitive = !applying;
            save.sensitive = !applying && (changedNow ||
                Boolean(item.saved.host && item.saved.desktopIp));
            saveRow.subtitle = changedNow ? 'Unsaved changes. Save or revert before connecting.' : '';
            emitChanged();
        };
        item.updateButtons();
        item.hostRow.connect('changed', () => { updateTab(); item.updateButtons(); });
        item.ipRow.connect('changed', () => { updateTab(); item.updateButtons(); });
        item.user.connect('changed', () => {
            if (syncing) return;
            const current = machines.find(value => value.name === item.machine.name) ?? item.machine;
            replaceMachine({...current, rdpUser: item.user.text});
            item.machine = machines.find(value => value.name === current.name) ?? item.machine;
            item.saved = {...machines.find(value => value.name === item.machine.name)};
            item.updateButtons();
            item.rdpRefresh?.();
        });
        item.port.connect('notify::value', () => {
            if (syncing) return;
            const current = machines.find(value => value.name === item.machine.name) ?? item.machine;
            replaceMachine({...current, port: Math.round(item.port.value)});
            item.machine = machines.find(value => value.name === current.name) ?? item.machine;
            item.saved = {...machines.find(value => value.name === item.machine.name)};
        });
        item.auth.connect('notify::selected', () => {
            if (syncing) return;
            const current = machines.find(value => value.name === item.machine.name) ?? item.machine;
            replaceMachine({...current, auth: item.auth.selected === 1 ? 'entra' : 'classic'});
            item.machine = machines.find(value => value.name === current.name) ?? item.machine;
            item.saved = {...machines.find(value => value.name === item.machine.name)};
            item.rdpRefresh?.();
            emitAuth();
        });
        pages.set(machine.name, item);
        notebook.append_page(item.box, item.tab);
        return item;
    }

    function reload(item) {
        const saved = machines.find(value => value.name === item.machine.name) ?? item.machine;
        item.machine = saved;
        item.saved = {...saved};
        const wasSyncing = syncing;
        syncing = true;
        item.hostRow.text = saved.host;
        item.ipRow.text = saved.desktopIp;
        item.port.value = saved.port;
        item.auth.selected = saved.auth === 'entra' ? 1 : 0;
        item.user.text = saved.rdpUser;
        item.tab.label = saved.name;
        syncing = wasSyncing;
        item.updateButtons();
        item.rdpRefresh?.();
    }

    async function apply(item) {
        const original = settings.get_string('connection-name');
        const hostValue = item.hostRow.text.trim().replace(/\.$/, '').toLowerCase();
        const ip = item.ipRow.text.trim();
        if (!hostValue && !ip) {
            item.saveSubtitle('Enter a desktop hostname or IP address.');
            return;
        }
        if (hostValue && (hostValue.length > 253 || Gio.InetAddress.new_from_string(hostValue) ||
            !hostValue.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))) {
            item.saveSubtitle('Enter a valid hostname in the hostname field.');
            return;
        }
        const parsed = ip && Gio.InetAddress.new_from_string(ip);
        if (ip && !parsed) {
            item.saveSubtitle('Enter a valid IPv4 or IPv6 address.');
            return;
        }
        applying = true;
        item.hostRow.sensitive = item.ipRow.sensitive = false;
        item.updateButtons();
        try {
            if (hostValue && ip) {
                const [status, error] = await runHostsCommand([hostsHelper, 'check', hostValue, ip]);
                if (status === 3) {
                    item.saveSubtitle('Waiting for administrator authentication…');
                    const [exit, message] = await runHostsCommand(['/usr/bin/pkexec', hostsHelper, 'upsert', hostValue, ip]);
                    if (exit === 126) throw new Error('Host mapping update cancelled.');
                    if (exit !== 0) throw new Error(message || 'Administrator authentication was not granted.');
                } else if (status !== 0) {
                    throw new Error(error || 'Could not check /etc/hosts.');
                }
            }
            if (settings.get_string('connection-name') !== original)
                throw new Error('The active profile changed while saving the address.');
            const oldName = item.machine.name;
            const current = machines.find(value => value.name === oldName) ?? item.machine;
            const name = uniqueMachineName(hostValue || parsed.to_string(), oldName);
            replaceMachine({...current, name, host: hostValue,
                desktopIp: parsed ? parsed.to_string() : '', addressSaved: true}, oldName);
            const saved = machines.find(value => value.name === name);
            if (saved && saved.name !== oldName) {
                pages.delete(oldName);
                pages.set(name, item);
            }
            item.machine = saved;
            reload(item);
            item.saveSubtitle(hostValue && ip ? 'Desktop address and /etc/hosts mapping saved.' : 'Desktop address saved.');
        } catch (error) {
            item.saveSubtitle(error.message);
        } finally {
            applying = false;
            item.hostRow.sensitive = item.ipRow.sensitive = true;
            item.updateButtons();
        }
    }

    function addMachine() {
        if (machines.length >= 4 || applying) return;
        let serial = 1;
        let name;
        do { name = serial === 1 ? 'New desktop' : `New desktop ${serial}`; serial++; }
        while (machines.some(machine => machine.name === name));
        const machine = {storedName: name, name, host: '', desktopIp: '', addressSaved: false,
            port: 3389, rdpUser: '', auth: 'classic'};
        machines.push(machine);
        syncing = true;
        persist(machines, name);
        mirror(machine);
        syncing = false;
        add.sensitive = machines.length < 4;
        const wasSyncing = syncing;
        syncing = true;
        const item = buildPage(machine);
        notebook.set_current_page(notebook.get_n_pages() - 1);
        syncing = wasSyncing;
        item.hostRow.grab_focus();
        emitChanged();
    }

    function removeMachine(item) {
        if (machines.length <= 1 || applying) return;
        const index = machines.findIndex(value => value.name === item.machine.name);
        if (index < 0) return;
        const selectedBefore = settings.get_string('desktop-machine').trim();
        const removingSelected = selectedBefore === item.machine.name || selectedBefore === item.machine.storedName;
        machines.splice(index, 1);
        const fallback = removingSelected ? machines[Math.min(index, machines.length - 1)] :
            (machines.find(machine => machine.name === selectedBefore || machine.storedName === selectedBefore) ??
                machines[Math.min(index, machines.length - 1)]);
        syncing = true;
        persist(machines, fallback.name);
        mirror(fallback);
        syncing = false;
        const wasSyncing = syncing;
        syncing = true;
        const pageIndex = notebook.page_num(item.box);
        if (pageIndex >= 0) notebook.remove_page(pageIndex);
        pages.delete(item.machine.name);
        item.rdpDestroy?.();
        for (const saved of [...machines]) reload(pages.get(saved.name));
        const next = pages.get(fallback.name);
        if (next) notebook.set_current_page(notebook.page_num(next.box));
        syncing = wasSyncing;
        add.sensitive = true;
        emitChanged();
    }

    function migrateRecords(records) {
        const raw = settings.get_value('desktop-machines')?.deepUnpack?.() ?? [];
        const storedSelected = settings.get_string('desktop-machine').trim();
        const selected = selectedMachineFrom(settings, records);
        if (raw.length === 0) {
            if (selected && storedSelected !== '' && storedSelected !== selected.name) {
                const edit = new Gio.Settings({settings_schema: settings.settings_schema, backend: settings.backend});
                edit.delay();
                edit.set_string('desktop-machine', selected.name);
                edit.apply();
            }
            return;
        }
        const rawChanged = raw.length !== records.length ||
            raw.some(([oldName], index) => records[index]?.name !== oldName);
        const selectedNeedsRename = selected && storedSelected !== '' &&
            storedSelected !== selected.name && raw.some(([oldName]) => oldName === storedSelected);
        if (!rawChanged && !selectedNeedsRename) return;
        syncing = true;
        persist(records, selected?.name ?? records[0]?.name ?? 'New desktop');
        syncing = false;
    }

    function loadAll() {
        if (syncing) return;
        const records = machineRecords(settings);
        migrateRecords(records);
        machines = records;
        syncing = true;
        for (const [oldName, item] of [...pages]) {
            if (!records.some(machine => machine.name === item.machine.name)) {
                const pageIndex = notebook.page_num(item.box);
                if (pageIndex >= 0) notebook.remove_page(pageIndex);
                item.rdpDestroy?.();
                pages.delete(oldName);
            }
        }
        // Only the selected desktop mirrors into the original keys; refresh
        // rows whose saved values changed and keep unsaved edits in place.
        for (const machine of records) {
            let item = pages.get(machine.name);
            if (!item) {
                item = buildPage(machine);
                continue;
            } else if (!item.dirty()) {
                reload(item);
            }
        }
        const selected = selectedMachineFrom(settings, records)?.name ?? records[0]?.name;
        const selectedPage = selected ? pages.get(selected) : null;
        if (selectedPage) {
            const pageIndex = notebook.page_num(selectedPage.box);
            if (notebook.get_current_page() !== pageIndex) notebook.set_current_page(pageIndex);
        }
        syncing = false;
        add.sensitive = records.length < 4 && !applying;
        emitChanged();
    }

    notebook.connect('switch-page', (_, pageWidget, index) => {
        if (syncing) return;
        const item = [...pages.values()].find(value => notebook.page_num(value.box) === index);
        if (!item) return;
        const machine = machines.find(value => value.name === item.machine.name) ?? item.machine;
        syncing = true;
        settings.set_string('desktop-machine', machine.name);
        mirror(machine);
        syncing = false;
        emitAuth();
        emitPending();
    });
    migrateRecords(machines);
    syncing = true;
    settings.set_string('desktop-machine', selectedName());
    for (const machine of machines) buildPage(machine);
    const selectedPage = pages.get(selectedName());
    if (selectedPage) notebook.set_current_page(notebook.page_num(selectedPage.box));
    syncing = false;
    add.sensitive = machines.length < 4;
    emitAuth();
    emitPending();
    const changedKeys = ['desktop-machines', 'desktop-machine', 'connection-name',
        'profile', 'host', 'desktop-ip', 'address-saved', 'port', 'rdp-user', 'auth', 'routes'];
    for (const key of changedKeys) settings.connect(`changed::${key}`, loadAll);

    return {
        currentEntra() {
            const selected = selectedMachineFrom(settings, machines)?.name ?? selectedName();
            const item = [...pages.values()].find(value => value.machine.name === selected);
            return item?.auth.selected === 1;
        },
        onAuthChanged(callback) {
            authListeners.add(callback);
        },
        credentialPending: credentialsPending,
    };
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
            credentials.some(check => check()) ? 'Save or clear the pending credentials first.' : '';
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
                return await showDesktopById(machineIdFor(settings), cancel);
            if (method === 'CloseDesktop') {
                await closeDesktopById(machineIdFor(settings), cancel);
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
    const credentials = [passwordPending, seedPending];
    actions = connectionGroup(home, vpn, desktop, settings, window, credentials, binary);
    vpnRoutingGroup(vpn, settings, window, binary, actions.subnetChanged);
    const machines = desktopMachinesGroup(desktop, settings, window, binary,
        actions.addressChanged, () => actions.updateActions());
    credentials.push(machines.credentialPending);
    actions.updateActions();
    const entourage = new Adw.PreferencesGroup({title: 'Microsoft Entra'});
    desktop.add(entourage);
    const reuse = toggle(entourage, settings, 'reuse-entra-session', 'Reuse Microsoft sign-in',
        'Use the app’s private sign-in window. Microsoft controls how long its session can be reused.');
    toggle(entourage, settings, 'review-certificate', 'Review unknown or changed certificates',
        'Trust a certificate only after checking its fingerprint. An accepted certificate is saved for this host.');
    function updateIdentity() {
        reuse.visible = machines.currentEntra();
    }
    machines.onAuthChanged(updateIdentity);
    updateIdentity();
    reuse.connect('notify::active', () => {
        request('SetEntraSessionReuse', null, new GLib.Variant('(b)', [reuse.active]))
            .catch(error => window.add_toast(new Adw.Toast({title: error.message})));
    });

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
