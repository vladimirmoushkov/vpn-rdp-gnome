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

const name = 'io.github.vladimirmoushkov.VpnRdpGnome';
const directory = GLib.dir_make_tmp('vpn-rdp-preferences-XXXXXX');
const helper = `${directory}/helper`;
const profile = `${directory}/example.ovpn`;
const launches = [];
const service = Gio.DBusExportedObject.wrapJSObject(`
    <node><interface name="${name}">
        <method name="GetStatus">
            <arg type="s" direction="out"/><arg type="s" direction="out"/><arg type="s" direction="out"/>
        </method>
        <method name="OpenDesktopWithSettings"><arg type="s" direction="in"/></method>
    </interface></node>`, {
    GetStatus: () => ['connected', 'closed', 'VPN connected'],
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
    settings.set_string('host', 'first.example.invalid');
    settings.set_string('rdp-user', 'user@example.invalid');
    buildPreferences(window, settings, helper);
    window.present();
    const rows = new Map([...widgets(window)].filter(widget => widget instanceof Adw.PreferencesRow)
        .map(row => [row.title, row]));
    const row = title => rows.get(title);
    await waitFor(() => button(window, 'Connect RDP')?.sensitive, 'Missing RDP action for an active VPN');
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

    assert(!button(row('TOTP seed in Keyring'), 'Remove').sensitive, 'Remove available without a profile');
    settings.set_string('profile', profile);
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
const window = new Adw.PreferencesWindow();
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
