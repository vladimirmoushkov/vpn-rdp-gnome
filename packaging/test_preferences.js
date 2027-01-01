// From the repository root, run xvfb-run -a gjs -m packaging/test_preferences.js
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';

// Start GTK and GSettings in a fresh process with a private bus and in-memory settings.
if (ARGV[0] !== '--isolated') {
    const data = GLib.dir_make_tmp('vpn-rdp-dbus-XXXXXX');
    const config = `${data}/session.conf`;
    // Omit service directories so the test cannot activate installed programs.
    GLib.file_set_contents(config, `<busconfig>
        <type>session</type><listen>unix:tmpdir=/tmp</listen>
        <policy context="default">
            <allow own="*"/><allow send_destination="*"/><allow receive_sender="*"/>
        </policy>
    </busconfig>`);
    const runner = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
    runner.setenv('GIO_USE_VFS', 'local', true);
    runner.setenv('GDK_BACKEND', 'x11', true);
    runner.setenv('GTK_A11Y', 'none', true);
    runner.setenv('GSK_RENDERER', 'cairo', true);
    runner.setenv('GSETTINGS_BACKEND', 'memory', true);
    const child = runner.spawnv(['dbus-run-session', `--config-file=${config}`, '--',
        'gjs', '-m', System.programPath, '--isolated']);
    child.wait(null);
    GLib.unlink(config);
    GLib.rmdir(data);
    System.exit(child.get_successful() ? 0 : 1);
}
if (GLib.getenv('GSETTINGS_BACKEND') !== 'memory' || !GLib.getenv('DBUS_SESSION_BUS_ADDRESS'))
    throw new Error('Tests require an isolated settings backend and D-Bus service');

const {default: Adw} = await import('gi://Adw?version=1');
const {default: Gtk} = await import('gi://Gtk?version=4.0');
const {buildPreferences} = await import('../extension/preferences.js');

const {configFrom, desktopConfigFrom, exportDesktopControl, machineInfos, machineTargets,
    profileMachineConfig, profileViews, sessionView, windowSize} = await import('../extension/connection.js');
const {changeProfile, profileNames} = await import('../extension/profiles.js');
const {checkResults} = await import('../extension/diagnostics.js');
const name = 'io.github.vladimirmoushkov.VpnRdpGnome';
const directory = GLib.dir_make_tmp('vpn-rdp-preferences-XXXXXX');
const helper = `${directory}/helper`;
const profile = `${directory}/example.ovpn`;
const launches = [];
let shown = 0;
let disconnects = 0;
let snapshot = ['off', 'closed', 'VPN disconnected', false, 0, 0, ''];
function update(...values) {
    snapshot = values;
    service.emit_signal('StatusChanged', null);
}
const service = Gio.DBusExportedObject.wrapJSObject(`
    <node><interface name="${name}">
        <method name="GetSessionInfo">
            <arg type="s" direction="out"/><arg type="s" direction="out"/><arg type="s" direction="out"/>
            <arg type="b" direction="out"/><arg type="u" direction="out"/><arg type="t" direction="out"/>
            <arg type="s" direction="out"/>
        </method>
        <signal name="StatusChanged"/>
        <method name="Disconnect"/>
        <method name="OpenDesktopWithSettings"><arg type="s" direction="in"/></method>
    </interface></node>`, {
    GetSessionInfo: () => snapshot,
    Disconnect() { disconnects++; },
    OpenDesktopWithSettings(config) {
        launches.push(JSON.parse(config));
    },
});

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

async function waitFor(condition, message) {
    const deadline = GLib.get_monotonic_time() + 5 * GLib.USEC_PER_SEC;
    while (!condition()) {
        assert(GLib.get_monotonic_time() < deadline, message);
        await new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 20, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        }));
    }
}

function* widgets(root) {
    yield root;
    for (let child = root.get_first_child(); child; child = child.get_next_sibling())
        yield* widgets(child);
}

function button(parent, label) {
    return [...widgets(parent)].find(widget => widget instanceof Gtk.Button && widget.label === label);
}

function currentRows(window, title) {
    return [...widgets(window)].filter(widget => widget instanceof Adw.PreferencesRow && widget.title === title);
}

function currentRow(window, title) {
    return currentRows(window, title)[0];
}

async function checkPreferences(window) {
    Gio.Subprocess.new(['glib-compile-schemas', '--strict', '--targetdir', directory, 'extension/schemas'],
        Gio.SubprocessFlags.NONE).wait_check(null);
    const source = Gio.SettingsSchemaSource.new_from_directory(directory, null, false);
    const settings = new Gio.Settings({settings_schema: source.lookup(name, false)});
    const external = new Gio.Settings({settings_schema: settings.settings_schema});
    GLib.file_set_contents(profile, '');
    GLib.file_set_contents(helper, `#!/bin/sh
printf '%s\n' "$*" >> "$0.calls"
if [ "$1" = folder-check ]; then
    test "$2" = -- && test "$3" = "${directory}"
    exit $?
fi
if [ "$1" = doctor ]; then
    echo '{"version":"0.10.0","networkManager":true,"defaultRoute":true,"freeRdp":true,"smartCards":true,"printing":true,"entra":false,"debug":"never-print"}'
    exit 0
fi
case "$2" in
    status)
        case "$*" in
            *rdp-password*)
                if [ -f "$0.rdp-saved" ]; then echo saved; else echo unavailable; fi
                echo lookup >> "$0.rdp-lookups" ;;
            *saved-password*)
                if [ -f "$0.lookups" ]; then echo saved; else echo unavailable; fi
                echo lookup >> "$0.lookups" ;;
            *) echo unavailable ;;
        esac ;;
    store)
        case "$*" in
            *rdp-password*)
                cat >"$0.stdin"
                touch "$0.rdp-saved"
                echo saved ;;
            *)
                cat >/dev/null
                echo "Synthetic save failure" >&2
                exit 1 ;;
        esac ;;
    forget)
        case "$*" in
            *rdp-password*)
                rm -f "$0.rdp-saved" ;;
        esac ;;
    *) exit 2 ;;
esac
`);
    GLib.chmod(helper, 0o700);
    buildPreferences(window, settings, helper);
    window.present();
    const rows = new Map([...widgets(window)].filter(widget => widget instanceof Adw.PreferencesRow)
        .map(row => [row.title, row]));
    const row = title => rows.get(title);
    const page = title => [...widgets(window)].find(widget => widget instanceof Adw.PreferencesPage && widget.title === title);
    assert(window.get_visible_page() === page('Home'), 'Preferences should open on Home');
    await waitFor(() => button(window, 'Set up VPN')?.sensitive, 'Missing setup action');
    button(window, 'Set up VPN').emit('clicked');
    assert(window.get_visible_page() === page('VPN'), 'Setup did not open VPN settings');
    settings.set_string('profile', profile);
    window.set_visible_page(page('Home'));
    button(window, 'Set up Remote Desktop').emit('clicked');
    assert(window.get_visible_page() === page('Remote Desktop'), 'Setup did not open Remote Desktop');
    settings.set_string('host', 'first.example.invalid');
    settings.set_string('rdp-user', 'user@example.invalid');
    window.set_visible_page(page('Home'));
    assert(button(window, 'Connect VPN + RDP')?.sensitive, 'Missing combined action');
    const preview = row('Preview desktop in the top bar');
    assert(preview.active, 'Desktop preview should default on');
    const size = row('Window size (%)');
    assert(!size.sensitive && size.value === 85, 'Unexpected full-screen window size controls');
    assert(windowSize(settings, {width: 1920, height: 1080}).join() === '1632,918', 'Wrong desktop size');
    const profiles = row('Connection profile');
    const cancel = new Gio.Cancellable();
    assert(profiles.selected_item.string === 'Default', 'Existing settings lost on upgrade');
    const change = (action, name) => changeProfile(settings, action, name, cancel);
    async function rejected(action, name) {
        try {
            await change(action, name);
        } catch {
            return;
        }
        throw new Error('Invalid profile change accepted');
    }
    const sharing = () => configFrom(settings);
    const clipboard = row('Clipboard');
    const files = row('Copy files via clipboard');
    const authDevices = row('Authentication devices');
    assert(!sharing().clipboard && !sharing().smartCards && !sharing().camera &&
        !sharing().microphone && !sharing().printers && !sharing().sharedFolder, 'New sharing must be opt-in');
    settings.set_boolean('clipboard', true);
    settings.set_boolean('security-keys', true);
    assert(clipboard.selected === 1 && files.active && authDevices.selected === 3 &&
        sharing().smartCards && sharing().securityKeys, 'Older profile sharing choices lost');
    row('Sharing on next connection').emit('activated');
    assert(window.get_visible_page() === page('Sharing'), 'Home shortcut did not open Sharing');
    files.active = false;
    assert(!sharing().clipboardFiles && sharing().clipboard, 'Cannot opt out of legacy file transfers');
    window.set_visible_page(page('Home'));
    settings.set_boolean('window-glow', false);
    const manage = [...widgets(profiles)].find(w => w instanceof Gtk.MenuButton);
    manage.popup();
    button(manage.popover, 'Add profile').emit('clicked');
    await waitFor(() => window.visible_dialog?.heading === 'Add profile', 'Missing profile dialog');
    const create = window.visible_dialog;
    create.extra_child.text = 'Default';
    assert(!create.get_response_enabled('apply'), 'Duplicate profile name accepted');
    create.extra_child.text = ' Lab ';
    button(create, 'Save').emit('clicked');
    await waitFor(() => !window.visible_dialog && settings.get_string('connection-name') === 'Lab',
        'Add profile failed');
    assert(!settings.get_string('profile') && !settings.get_string('host') &&
        !settings.get_boolean('clipboard') && !settings.get_boolean('window-glow'), 'New profile leaked settings');
    assert(preview.active, 'New profile lost default desktop preview');
    assert(profiles.selected_item.string === 'Lab', 'Selection failed to sync');
    await rejected('add', 'default');
    await rejected('rename', ' ');
    settings.set_string('host', 'lab.invalid');
    external.set_boolean('desktop-preview', false);
    assert(!preview.active, 'Preview switch did not follow the panel');
    external.set_boolean('desktop-preview', true);
    assert(preview.active, 'Preview switch did not follow the panel');
    row('Open in full screen').active = false;
    assert(size.sensitive, 'Window size unavailable');
    size.value = 90;
    assert(windowSize(settings, {width: 1280, height: 720}).join() === '1152,630', 'Missing title bar space');
    row('Use multiple monitors').active = true;
    assert(!size.sensitive, 'Window size enabled in multimon mode');
    row('Use multiple monitors').active = false;
    assert(!files.visible && clipboard.selected === 0, 'Clipboard enabled on a blank profile');
    clipboard.selected = 2;
    assert(sharing().clipboardDirection === 'local' && !files.active, 'Wrong clipboard defaults');
    files.active = true;
    authDevices.selected = 2;
    row('Share microphone').active = true;
    row('Share cameras').active = true;
    row('Share printers').active = true;
    // Replace the native picker in this isolated process. Exercise the real
    // confirmation dialog without invoking a desktop portal or touching files.
    const picker = Gtk.FileDialog.prototype;
    const select = picker.select_folder;
    const finish = picker.select_folder_finish;
    try {
        picker.select_folder = function (_window, _cancel, callback) { callback(this, null); };
        picker.select_folder_finish = () => Gio.File.new_for_path(directory);
        const choose = button(row('Shared folder'), 'Choose…');
        for (const response of ['Cancel', 'Share folder']) {
            choose.emit('clicked');
            await waitFor(() => window.visible_dialog?.heading === 'Share this folder with Windows?',
                'Folder sharing did not ask for confirmation');
            assert(!sharing().sharedFolder, 'Folder shared before confirmation');
            button(window.visible_dialog, response).emit('clicked');
            await waitFor(() => !window.visible_dialog, 'Folder dialog stayed open');
            assert(sharing().sharedFolder === (response === 'Cancel' ? '' : directory),
                'Unexpected folder sharing choice');
        }
    } finally {
        picker.select_folder = select;
        picker.select_folder_finish = finish;
    }
    assert(sharing().smartCards && !sharing().securityKeys && sharing().clipboardFiles, 'Sharing settings lost');
    await change('duplicate', 'Copy');
    assert(preview.active && settings.get_boolean('desktop-preview'), 'Copy lost desktop preview');
    assert(size.value === 90 && size.sensitive, 'Copy lost window size');
    assert(!sharing().clipboard && !sharing().smartCards && !sharing().camera && !sharing().printers &&
        !sharing().microphone && !sharing().sharedFolder, 'Copy inherited sharing permissions');
    assert(settings.get_string('host') === 'lab.invalid', 'Copy missing target');
    await change('rename', 'Test');
    await change('remove');
    assert(profileNames(settings).join() === 'Default,Lab', 'Wrong profile removed');
    assert(settings.get_string('host') === 'first.example.invalid' && settings.get_boolean('clipboard'),
        'Existing profile missing after restore');
    profiles.selected = 1;
    await waitFor(() => settings.get_string('connection-name') === 'Lab' && profiles.sensitive, 'Profile selector failed');
    assert(preview.active, 'Profile switch lost desktop preview');
    assert(size.value === 90 && size.sensitive, 'Profile switch lost window size');
    assert(files.active && clipboard.selected === 2 && authDevices.selected === 2 &&
        row('Share cameras').active && row('Share printers').active && row('Share microphone').active &&
        row('Shared folder').subtitle === directory, 'Profile switch did not restore devices');
    const clearFolder = [...widgets(row('Shared folder'))].find(w => w.tooltip_text === 'Stop sharing folder');
    clearFolder.emit('clicked');
    assert(!sharing().sharedFolder && !clearFolder.visible, 'Folder remained shared');
    assert(currentRow(window, 'Desktop hostname').text === 'lab.invalid', 'Profile address stayed stale');
    currentRow(window, 'Desktop hostname').text = 'draft.invalid';
    assert(!profiles.sensitive, 'Profile change enabled during an address edit');
    await rejected('select', 'Default');
    assert(currentRow(window, 'Desktop hostname').text === 'draft.invalid', 'External switch lost pending edits');
    button(currentRow(window, 'Apply desktop address'), 'Revert').emit('clicked');
    assert(profiles.sensitive, 'Revert failed to enable profiles');
    await change('remove');
    await rejected('remove');
    assert(preview.active, 'Default lost desktop preview');
    assert(size.value === 85 && !size.sensitive, 'Default inherited window size');
    assert(external.get_string('profile') === profile && profiles.selected_item.string === 'Default',
        'Original OpenVPN file not restored');
    await change('rename', 'Private label');
    button(window, 'Check setup').emit('clicked');
    await waitFor(() => window.visible_dialog?.get_response_enabled('copy'), 'Local checks did not finish');
    const checks = window.visible_dialog;
    assert(checks.body.startsWith('Local checks passed'), [...widgets(checks)]
        .filter(w => w instanceof Adw.ActionRow && w.subtitle).map(w => w.title).join(', '));
    button(checks, 'Copy report').emit('clicked');
    await waitFor(() => !window.visible_dialog, 'Report did not close');
    const report = await new Promise(resolve => window.get_clipboard().read_text_async(null,
        (clipboard, result) => resolve(clipboard.read_text_finish(result))));
    assert(report.startsWith('VPN Remote Desktop 0.10.0') && report.includes('OK · FreeRDP'), 'Missing check results');
    for (const secret of ['never-print', 'first.example.invalid', 'user@example.invalid', profile, 'Private label'])
        assert(!report.includes(secret), 'Private data in report');
    const unavailable = checkResults({...configFrom(settings), printers: true, sharedFolder: directory},
        null, false, {printing: false, smartCards: false}, false);
    assert(unavailable.report.includes('Check · Shared folder') && !unavailable.report.includes(directory) &&
        unavailable.report.includes('Check · Printers') && unavailable.report.includes('Check · Smart cards'),
        'Device checks were missing or exposed the folder path');
    const failed = checkResults({...configFrom(settings), auth: 'entra'}, null, false,
        {version: 'invalid-path', freeRdp: true, entra: false});
    assert(failed.report.includes('Check · Microsoft Entra') && !failed.report.includes('invalid-path'),
        'Missing Entra warning or unsafe version in report');
    assert(checkResults(configFrom(settings), null, false, null).report.includes('Check · Local dependencies'),
        'Missing CLI failure warning');
    update('connecting', 'closed', 'Preparing VPN…', false, 0, 0, '');
    await waitFor(() => button(window, 'Cancel VPN')?.sensitive, 'Missing VPN cancellation');
    update('connected', 'closed', 'VPN connected', false, 0, 3900, '');
    await waitFor(() => button(window, 'Connect RDP')?.sensitive, 'Missing RDP action for an active VPN');
    assert(profiles.sensitive, 'Profile change unavailable while connected');
    await rejected('add', 'Busy');
    assert(row('Split-tunnel VPN').subtitle.includes('1 h 5 min'), 'Incorrect VPN duration');
    const connect = button(window, 'Connect RDP');
    external.set_boolean('fullscreen', false);
    external.set_uint('window-percent', 75);
    assert(size.value === 75 && size.sensitive, 'Window size did not update');
    external.set_uint('port', 3399);
    external.set_string('auth', 'entra');
    assert(currentRow(window, 'RDP port').value === 3399, 'Stale RDP port');
    assert(currentRow(window, 'Sign-in method').selected === 1 && row('Reuse Microsoft sign-in').visible, 'Stale sign-in method');

    assert(!sharing().clipboardFiles && authDevices.selected === 3, 'Existing profile changed on switch');
    window.set_visible_page(page('Sharing'));
    external.set_string('audio-mode', 'redirect');
    row('Share microphone').active = true;
    row('Share printers').active = true;
    clipboard.selected = 3;
    authDevices.selected = 1;
    assert(row('Windows audio').selected === 1, 'External audio setting did not sync');
    window.set_visible_page(page('Home'));
    assert(row('Sharing on next connection').subtitle.includes('microphone'), 'Home does not show the sharing choices');
    currentRow(window, 'Desktop hostname').text = 'second.example.invalid';
    assert(!connect.sensitive, 'Connect RDP could launch the previous hostname');
    assert(button(window, 'Disconnect VPN').sensitive, 'Editing the address disabled Disconnect VPN');
    button(currentRow(window, 'Apply desktop address'), 'Save').emit('clicked');
    await waitFor(() => connect.sensitive && settings.get_string('host') === 'second.example.invalid',
        'Saving the address did not restore Connect RDP');
    connect.emit('clicked');
    await waitFor(() => launches.length > 0, 'No RDP request received');
    const monitor = window.get_display().get_monitors().get_item(0);
    assert(!launches[0].openFullscreen && launches[0].windowScale === monitor.get_scale() &&
        launches[0].windowSize.join() === windowSize(settings, monitor.get_geometry()).join(),
        'Connect RDP did not use the current display');
    assert(launches.length === 1 && launches[0].host === 'second.example.invalid' &&
        launches[0].port === 3399 && launches[0].auth === 'entra' && launches[0].connectionName === 'Private label', `Incorrect RDP target or settings: ${JSON.stringify(launches[0])}`);

    assert(launches[0].microphone && !launches[0].camera && launches[0].printers &&
        launches[0].audioMode === 'redirect' && launches[0].clipboardDirection === 'remote' &&
        !launches[0].clipboardFiles && launches[0].securityKeys && !launches[0].smartCards,
        'Connect RDP did not use the latest sharing settings');
    update('connected', 'opening', 'Signing in…', false, 0, 3900, 'second.example.invalid:3399');
    await waitFor(() => button(window, 'Cancel RDP sign-in')?.sensitive, 'Missing RDP cancellation');
    update('connected', 'signed-in', 'Remote Desktop signed in', false, 42, 3901, 'second.example.invalid:3399');
    await waitFor(() => button(window, 'Show desktop'), 'Missing restore action');
    assert(!button(window, 'Show desktop').sensitive, 'Restore enabled without the Shell extension');
    const unexport = exportDesktopControl(() => { shown++; return true; });
    try {
        await waitFor(() => button(window, 'Show desktop').sensitive, 'Restore disabled with Shell integration');
        external.set_string('host', 'next.example.invalid');
        const title = [...widgets(page('Home'))].find(w => w instanceof Gtk.Label && w.has_css_class('title-1'));
        assert(title.label === 'second.example.invalid:3399', 'Saved settings replaced the live session label');
        button(window, 'Show desktop').emit('clicked');
        await waitFor(() => shown === 1, 'Shell did not receive a restore request');
        assert(launches.length === 1, 'Showing the desktop opened another session');
        button(window, 'Disconnect VPN').emit('clicked');
        await waitFor(() => window.visible_dialog instanceof Adw.AlertDialog, 'No disconnect confirmation');
        window.visible_dialog.close();
        await waitFor(() => !window.visible_dialog, 'Confirmation did not close');
        assert(disconnects === 0, 'Cancelling confirmation disconnected the VPN');
    } finally {
        unexport();
    }
    update('connected', 'closed', 'Desktop offline', true, 0, 3902, '');
    await waitFor(() => button(window, 'Connect RDP')?.sensitive, 'No retry action after failure');
    assert([...widgets(page('Home'))].some(w => w instanceof Gtk.Label && w.label === 'Desktop offline' &&
        w.has_css_class('error')), 'Connection error was hidden');
    const view = sessionView({vpn: 'recovering', rdp: 'closed'}, configFrom(settings));
    assert(!view.canLaunch && view.busy, 'Recovery must only offer cancellation');
    settings.set_string('profile', '');
    assert(!button(row('TOTP seed in Keyring'), 'Remove').sensitive, 'Remove available without a profile');
    settings.set_string('profile', profile);
    const method = row('VPN sign-in');
    assert(method.selected === 0 && !configFrom(settings).useKeyring, 'Default sign-in is not manual');
    external.set_boolean('use-keyring', true);
    assert(method.selected === 3 && configFrom(settings).totpMode === 'auto', 'Lost legacy automatic seed detection');
    method.selected = 2;
    assert(configFrom(settings).totpMode === 'required' && configFrom(settings).useKeyring, 'TOTP mode lost');
    row('TOTP seed').text = 'synthetic';
    method.selected = 0;
    assert(!configFrom(settings).useKeyring && !row('TOTP seed').text, 'Manual mode retained a pending seed');
    method.selected = 1;
    assert(configFrom(settings).totpMode === 'off' && configFrom(settings).useKeyring, 'Password mode may use a seed');

    const shared = '/tmp/shared-machine.ovpn';
    const machineValues = {
        'connection-name': new GLib.Variant('s', 'Office'),
        profile: new GLib.Variant('s', shared),
        host: new GLib.Variant('s', 'office.example.invalid'),
        'desktop-ip': new GLib.Variant('s', '10.20.30.40'),
        'address-saved': new GLib.Variant('b', true),
        port: new GLib.Variant('u', 3389),
        'saved-connections': new GLib.Variant('a(sa{sv})', [
            ['Lab', {profile: new GLib.Variant('s', shared),
                host: new GLib.Variant('s', 'lab.example.invalid'),
                'desktop-ip': new GLib.Variant('s', '10.20.30.41'),
                'address-saved': new GLib.Variant('b', true),
                port: new GLib.Variant('u', 3390)}],
            ['Other', {profile: new GLib.Variant('s', '/tmp/other-machine.ovpn'),
                host: new GLib.Variant('s', 'other.example.invalid')}],
        ]),
    };
    const machineSettings = {
        get_string: key => (machineValues[key] ?? settings.get_default_value(key)).unpack(),
        get_uint: key => (machineValues[key] ?? settings.get_default_value(key)).unpack(),
        get_int: key => (machineValues[key] ?? settings.get_default_value(key)).unpack(),
        get_boolean: key => (machineValues[key] ?? settings.get_default_value(key)).unpack(),
        get_value: key => machineValues[key] ?? settings.get_default_value(key),
        get_default_value: key => settings.get_default_value(key),
    };
    assert(profileViews(machineSettings).map(view => view.name).join() === 'Lab,Office',
        'Machines on another VPN leaked into the group');
    const targets = machineTargets(machineSettings);
    assert(targets.length === 2 && targets.some(machine => machine.name === 'Lab' &&
        machine.desktopIp === '10.20.30.41' && machine.port === 3390), 'Missing machine routes');
    const machineConfig = desktopConfigFrom(machineSettings);
    const activeMachine = sessionView({vpn: 'connected', seconds: 5, desktops: {
        Office: {state: 'signed-in', pid: 42, target: 'office.example.invalid:3389',
            message: '', error: false},
        Lab: {state: 'opening', pid: 0, target: '', message: '', error: false},
    }}, machineConfig);
    assert(activeMachine.active && activeMachine.target === 'office.example.invalid:3389' &&
        activeMachine.method === 'OpenDesktopWithSettings', 'Selected machine state was lost');
    const closedMachine = sessionView({vpn: 'connected', desktops: {
        Lab: {state: 'signed-in', pid: 43, target: 'lab.example.invalid:3390',
            message: '', error: false},
    }}, machineConfig);
    assert(!closedMachine.active && closedMachine.target === 'office.example.invalid',
        'Another machine state leaked into the selected profile');

    for (const user of ['a', 'al', 'ali', 'alice']) row('VPN username').text = user;
    const status = row('Password in Keyring');
    await waitFor(() => status.subtitle.startsWith('No password saved'), 'Missing initial password status');
    const [, log] = GLib.file_get_contents(`${helper}.lookups`);
    assert(new TextDecoder().decode(log).trim() === 'lookup', 'Repeated password checks while typing');
    row('VPN password').text = 'synthetic';
    const save = button(status, 'Save');
    await waitFor(() => save.sensitive, 'Password save unavailable');
    save.emit('clicked');
    await waitFor(() => button(status, 'Remove').sensitive, 'Missing status refresh after password save failure');
    assert(status.subtitle.includes('Synthetic save failure'), 'Password save error was hidden');

    const oldMachineValues = {
        'connection-name': new GLib.Variant('s', 'Office'),
        profile: new GLib.Variant('s', shared),
        host: new GLib.Variant('s', 'aw-62639'),
        'desktop-ip': new GLib.Variant('s', '10.18.51.31'),
        'address-saved': new GLib.Variant('b', true),
        port: new GLib.Variant('u', 3389),
        'rdp-user': new GLib.Variant('s', 'vladimirm'),
        auth: new GLib.Variant('s', 'classic'),
        'desktop-machine': new GLib.Variant('s', 'Remote Desktop 2'),
        'desktop-machines': new GLib.Variant('a(sa{sv})', [
            ['Remote Desktop', {
                host: new GLib.Variant('s', 'aw-36152'),
                'desktop-ip': new GLib.Variant('s', '10.18.51.29'),
                'address-saved': new GLib.Variant('b', true),
                port: new GLib.Variant('u', 3389),
                'rdp-user': new GLib.Variant('s', 'vladimir.moushkov@ablera.com'),
                auth: new GLib.Variant('s', 'entra'),
            }],
            ['Remote Desktop 2', {
                host: new GLib.Variant('s', 'aw-62639'),
                'desktop-ip': new GLib.Variant('s', '10.18.51.31'),
                'address-saved': new GLib.Variant('b', true),
                port: new GLib.Variant('u', 3389),
                'rdp-user': new GLib.Variant('s', 'vladimirm'),
                auth: new GLib.Variant('s', 'classic'),
            }],
        ]),
        'saved-connections': new GLib.Variant('a(sa{sv})', []),
    };
    const oldMachineSettings = {
        get_string: key => (oldMachineValues[key] ?? settings.get_default_value(key)).unpack(),
        get_uint: key => (oldMachineValues[key] ?? settings.get_default_value(key)).unpack(),
        get_int: key => (oldMachineValues[key] ?? settings.get_default_value(key)).unpack(),
        get_boolean: key => (oldMachineValues[key] ?? settings.get_default_value(key)).unpack(),
        get_value: key => oldMachineValues[key] ?? settings.get_default_value(key),
        get_default_value: key => settings.get_default_value(key),
    };
    const oldMachines = machineInfos(oldMachineSettings);
    assert(oldMachines.map(machine => machine.name).join() === 'aw-36152,aw-62639' &&
        oldMachines.map(machine => machine.id).join() === 'Office · aw-36152,Office · aw-62639' &&
        oldMachines[1].selected && !oldMachines[0].selected,
        'Old desktop names were not derived from the hostnames or selected desktop was ignored');
    const oldSelected = profileMachineConfig(oldMachineSettings, 'Office · aw-62639');
    assert(oldSelected.connectionName === 'Office · aw-62639' && oldSelected.host === 'aw-62639' &&
        oldSelected.auth === 'classic' && oldSelected.desktops.length === 2,
        'Selected desktop configuration lost its fields or siblings');

    const rdpPage = page('Remote Desktop');
    window.set_visible_page(rdpPage);
    const addDesktop = button(window, 'Add desktop');
    const hostRows = () => [...widgets(rdpPage)].filter(widget =>
        widget instanceof Adw.EntryRow && widget.title === 'Desktop hostname');
    for (let count = 1; count < 4; count++) {
        addDesktop.emit('clicked');
        await waitFor(() => hostRows().length === count + 1, 'Desktop tab did not appear');
    }
    assert(!addDesktop.sensitive, 'More than four desktops accepted');
    settings.set_string('desktop-machine', 'New desktop');
    await waitFor(() => settings.get_string('desktop-machine') === 'New desktop',
        'Desktop tab selection did not apply');
    const second = hostRows()[1];
    const secondUsers = [...widgets(rdpPage)].filter(widget =>
        widget instanceof Adw.EntryRow && widget.title === 'Windows username');
    secondUsers[1].text = 'windows-user';
    const secondSave = [...widgets(rdpPage)].filter(widget =>
        widget instanceof Adw.ActionRow && widget.title === 'Apply desktop address')[1];
    second.text = 'pc2.example.invalid';
    button(secondSave, 'Save').emit('clicked');
    await waitFor(() => settings.get_string('desktop-machine') === 'pc2.example.invalid' &&
        settings.get_string('host') === 'pc2.example.invalid', 'Desktop tab did not save');
    const tabTargets = machineTargets(settings);
    assert(tabTargets.some(machine => machine.name === 'Private label · pc2.example.invalid' &&
        machine.host === 'pc2.example.invalid' && machine.port === 3389), 'Machine routes missed the tab');

    const statusRows = () => [...widgets(rdpPage)].filter(widget =>
        widget instanceof Adw.PreferencesRow && widget.title === 'Windows password in Keyring');
    const passwordRows = () => [...widgets(rdpPage)].filter(widget =>
        widget instanceof Adw.PreferencesRow && widget.title === 'Windows password');
    await waitFor(() => statusRows()[1]?.subtitle.startsWith('No password saved'),
        'Missing Windows password status');
    passwordRows()[1].text = 'windows-secret';
    const saveWindows = button(statusRows()[1], 'Save');
    await waitFor(() => saveWindows.sensitive, 'Windows password save unavailable');
    saveWindows.emit('clicked');
    await waitFor(() => statusRows()[1].subtitle.startsWith('Saved for this desktop'),
        'Windows password was not saved');
    const [, passwordInput] = GLib.file_get_contents(`${helper}.stdin`);
    assert(new TextDecoder().decode(passwordInput) === 'windows-secret',
        'Windows password was not passed on stdin');
    const [, calls] = GLib.file_get_contents(`${helper}.calls`);
    const callLog = new TextDecoder().decode(calls);
    assert(callLog.includes('rdp-password') && callLog.includes('--desktop pc2.example.invalid') &&
        callLog.includes('--user=windows-user') && !callLog.includes('windows-secret'),
        'Windows password lookup used the wrong desktop identity or exposed the secret');
    button(statusRows()[1], 'Remove').emit('clicked');
    await waitFor(() => statusRows()[1].subtitle.startsWith('No password saved'),
        'Windows password was not removed');
    const authRows = () => [...widgets(rdpPage)].filter(widget =>
        widget instanceof Adw.ComboRow && widget.title === 'Sign-in method');
    authRows()[1].selected = 1;
    await waitFor(() => !passwordRows()[1].visible && !statusRows()[1].visible,
        'Entra desktop kept the Windows password field');
    authRows()[1].selected = 0;
    await waitFor(() => passwordRows()[1].visible && statusRows()[1].visible,
        'Classic desktop lost the Windows password field');

    settings.set_string('desktop-machine', 'second.example.invalid');
    await waitFor(() => hostRows()[0].text === 'second.example.invalid', 'Tab switch lost the address');
    [...widgets(rdpPage)].filter(widget => widget instanceof Gtk.Button &&
        widget.label === 'Remove desktop')[1].emit('clicked');
    await waitFor(() => hostRows().length === 3, 'Desktop tab did not close');
    assert(addDesktop.sensitive && settings.get_string('desktop-machine') !== 'pc2.example.invalid',
        `Desktop removal left the list inconsistent: ${addDesktop.sensitive} ${settings.get_string('desktop-machine')}`);
    assert(machineTargets(settings).every(machine => !machine.name.includes('pc2.example.invalid')),
        'Removed desktop stayed in the machine routes');

    const migratedMachine = (host, ip, user, auth) => ({
        host: new GLib.Variant('s', host),
        'desktop-ip': new GLib.Variant('s', ip),
        'address-saved': new GLib.Variant('b', true),
        port: new GLib.Variant('u', 3389),
        'rdp-user': new GLib.Variant('s', user),
        auth: new GLib.Variant('s', auth),
    });
    const migration = new Gio.Settings({settings_schema: settings.settings_schema, backend: settings.backend});
    migration.delay();
    migration.set_value('desktop-machines', new GLib.Variant('a(sa{sv})', [
        ['Remote Desktop', migratedMachine('aw-alpha', '10.18.51.20', 'alpha-user', 'entra')],
        ['Remote Desktop 2', migratedMachine('aw-beta', '10.18.51.21', 'beta-user', 'classic')],
    ]));
    migration.set_string('desktop-machine', 'Remote Desktop 2');
    migration.apply();
    await waitFor(() => settings.get_string('desktop-machine') === 'aw-beta' &&
        settings.get_value('desktop-machines').deepUnpack().map(entry => entry[0]).join() ===
            'aw-alpha,aw-beta', 'Old desktop names were not migrated from the hostnames');
    assert(machineTargets(settings).some(machine => machine.name === 'Private label · aw-beta' &&
        machine.host === 'aw-beta') && hostRows().length === 2, 'Migrated desktops lost a tab or route');
}

Adw.init();
const window = new Adw.PreferencesWindow({default_width: 650, default_height: 730});
service.export(Gio.DBus.session, '/io/github/vladimirmoushkov/VpnRdpGnome');
const owner = await new Promise((resolve, reject) => {
    const id = Gio.bus_own_name_on_connection(Gio.DBus.session, name, Gio.BusNameOwnerFlags.NONE,
        () => resolve(id), () => reject(new Error('Could not start the test service')));
});
try {
    await checkPreferences(window);
    print('Preferences checks passed');
} finally {
    window.close();
    Gio.bus_unown_name(owner);
    service.unexport();
    for (const file of [helper, profile, `${helper}.lookups`, `${helper}.rdp-lookups`, `${helper}.calls`, `${helper}.stdin`, `${helper}.rdp-saved`, `${directory}/gschemas.compiled`])
        GLib.unlink(file);
    GLib.rmdir(directory);
}
