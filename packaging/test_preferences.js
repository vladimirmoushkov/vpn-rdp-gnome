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

const {configFrom, exportDesktopControl, sessionView} = await import('../extension/connection.js');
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

async function checkPreferences(window) {
    Gio.Subprocess.new(['glib-compile-schemas', '--strict', '--targetdir', directory, 'extension/schemas'],
        Gio.SubprocessFlags.NONE).wait_check(null);
    const source = Gio.SettingsSchemaSource.new_from_directory(directory, null, false);
    const settings = new Gio.Settings({settings_schema: source.lookup(name, false)});
    const external = new Gio.Settings({settings_schema: settings.settings_schema});
    GLib.file_set_contents(profile, '');
    GLib.file_set_contents(helper, `#!/bin/sh
case "$2" in
    status)
        case "$*" in
            *saved-password*)
                if [ -f "$0.lookups" ]; then echo saved; else echo unavailable; fi
                echo lookup >> "$0.lookups" ;;
            *) echo unavailable ;;
        esac ;;
    store)
        cat >/dev/null
        echo "Synthetic save failure" >&2
        exit 1 ;;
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
    update('connecting', 'closed', 'Preparing VPN…', false, 0, 0, '');
    await waitFor(() => button(window, 'Cancel VPN')?.sensitive, 'Missing VPN cancellation');
    update('connected', 'closed', 'VPN connected', false, 0, 3900, '');
    await waitFor(() => button(window, 'Connect RDP')?.sensitive, 'Missing RDP action for an active VPN');
    assert(row('Split-tunnel VPN').subtitle.includes('1 h 5 min'), 'Incorrect VPN duration');
    const connect = button(window, 'Connect RDP');
    external.set_uint('port', 3399);
    external.set_string('auth', 'entra');
    assert(row('RDP port').value === 3399, 'Stale RDP port');
    assert(row('Sign-in method').selected === 1 && row('Reuse Microsoft sign-in').visible, 'Stale sign-in method');

    row('Desktop hostname').text = 'second.example.invalid';
    assert(!connect.sensitive, 'Connect RDP could launch the previous hostname');
    assert(button(window, 'Disconnect VPN').sensitive, 'Editing the address disabled Disconnect VPN');
    button(row('Apply desktop address'), 'Save').emit('clicked');
    await waitFor(() => connect.sensitive, 'Saving the address did not restore Connect RDP');
    connect.emit('clicked');
    await waitFor(() => launches.length > 0, 'No RDP request received');
    assert(launches.length === 1 && launches[0].host === 'second.example.invalid' &&
        launches[0].port === 3399 && launches[0].auth === 'entra', 'Incorrect RDP target or settings');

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
    for (const file of [helper, profile, `${helper}.lookups`, `${directory}/gschemas.compiled`])
        GLib.unlink(file);
    GLib.rmdir(directory);
}
