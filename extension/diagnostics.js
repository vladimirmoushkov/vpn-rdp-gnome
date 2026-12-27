import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import {configFrom, connectionIssue, readSession} from './connection.js';

function readableProfile(path, cancel) {
    if (!path.startsWith('/')) return false;
    const file = Gio.File.new_for_path(path);
    return new Promise(resolve => file.query_info_async('standard::type,access::can-read',
        Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancel, (source, result) => {
            try {
                const info = source.query_info_finish(result);
                resolve(info.get_file_type() === Gio.FileType.REGULAR &&
                    info.get_attribute_boolean('access::can-read'));
            } catch {
                resolve(false);
            }
        }));
}

// Build both the screen and clipboard report from a fixed vocabulary. Never
// include subprocess logs, profile names, paths, server addresses or raw errors.
export function checkResults(config, session, readable, local, folderReady) {
    const rows = [];
    function check(title, ok, help) {
        rows.push({title, ok: ok === true, help: ok === true ? '' : help});
    }
    check('Session service', Boolean(session?.vpn), 'Sign out and back in to reload the service.');
    check('OpenVPN file', readable, 'Choose a readable .ovpn file on the VPN tab.');
    const issue = connectionIssue('OpenDesktopWithSettings', config);
    check('Desktop settings', !issue, issue);
    if (config.sharedFolder)
        check('Shared folder', folderReady, 'Choose an available folder or stop sharing it on the Sharing tab.');
    if (local) {
        check('NetworkManager', local.networkManager, 'Start NetworkManager and check that nmcli is installed.');
        check('Default route', local.defaultRoute, 'Check your network connection and the ip command.');
        check('FreeRDP', local.freeRdp, 'Install FreeRDP 3.33.1 or later in the 3.x series.');
        if (config.printers)
            check('Printers', local.printing, 'Use a FreeRDP build with CUPS support.');
        if (config.smartCards)
            check('Smart cards', local.smartCards, 'Use a FreeRDP build with PC/SC support.');
        if (config.auth === 'entra')
            check('Microsoft Entra', local.entra, 'Install FreeRDP with Entra support and a browser helper.');
    } else {
        check('Local dependencies', false, 'Update the app and its command-line helper together.');
    }
    const version = typeof local?.version === 'string' && /^\d+\.\d+\.\d+$/.test(local.version) ?
        ' ' + local.version : '';
    const report = ['VPN Remote Desktop' + version,
        ...rows.map(row => (row.ok ? 'OK' : 'Check') + ' · ' + row.title + (row.help ? ' — ' + row.help : '')),
    ].join('\n');
    return {rows, report};
}

export function showChecks(window, settings, doctor, checkFolder) {
    const dialog = new Adw.AlertDialog({heading: 'Connection checks', body: 'Checking saved settings and local dependencies…',
        close_response: 'close', default_response: 'close'});
    const cancel = new Gio.Cancellable();
    let report = '';
    dialog.add_response('close', 'Close');
    dialog.add_response('copy', 'Copy report');
    dialog.set_response_enabled('copy', false);
    dialog.connect('response', (_, response) => {
        cancel.cancel();
        if (response === 'copy' && report) {
            window.get_clipboard().set(report);
            window.add_toast(new Adw.Toast({title: 'Report copied'}));
        }
    });
    dialog.present(window);

    async function run() {
        const config = configFrom(settings);
        const [session, readable, local, folderReady] = await Promise.all([
            readSession(cancel).catch(() => null),
            readableProfile(config.profile, cancel),
            Promise.resolve().then(doctor).then(JSON.parse).catch(() => null),
            config.sharedFolder ? Promise.resolve().then(() => checkFolder(config.sharedFolder))
                .then(() => true).catch(() => false) : false,
        ]);
        if (cancel.is_cancelled()) return;
        if (settings.get_string('connection-name') !== config.connectionName) {
            dialog.body = 'The selected profile changed. Close this dialog and check the new profile.';
            return;
        }
        const results = checkResults(config, session, readable, local, folderReady);
        // Put actionable items above the fold, including Entra on smaller screens.
        results.rows.sort((a, b) => Number(a.ok) - Number(b.ok));
        const list = new Gtk.ListBox({selection_mode: Gtk.SelectionMode.NONE, css_classes: ['boxed-list']});
        for (const {title, ok, help} of results.rows) {
            const row = new Adw.ActionRow({title, subtitle: help});
            row.add_prefix(new Gtk.Image({icon_name: ok ? 'object-select-symbolic' : 'dialog-warning-symbolic',
                css_classes: [ok ? 'success' : 'warning']}));
            list.append(row);
        }
        dialog.extra_child = new Gtk.ScrolledWindow({child: list, propagate_natural_height: true,
            max_content_height: 340, hscrollbar_policy: Gtk.PolicyType.NEVER});
        const failures = results.rows.filter(row => !row.ok).length;
        dialog.body = (failures ? 'Review the highlighted checks.' : 'Local checks passed.') +
            ' No VPN or desktop connection was attempted.';
        report = results.report;
        dialog.set_response_enabled('copy', true);
    }
    run();
}
