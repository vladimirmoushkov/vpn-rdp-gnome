import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import System from 'system';

const input = new Gio.DataInputStream({base_stream: GioUnix.InputStream.new(0, false)});
const [uri] = input.read_line_utf8(null);
if (!uri || GLib.Uri.parse_scheme(uri)?.toLowerCase() !== 'https') {
    printerr('Entra sign-in requires an HTTPS URL');
    System.exit(1);
}

const candidates = [
    Gio.AppInfo.get_default_for_uri_scheme('https'),
    ...Gio.AppInfo.get_all_for_type('x-scheme-handler/https'),
    ...Gio.AppInfo.get_all(),
];
const attempted = new Set();
for (const app of candidates) {
    if (!app?.get_categories?.()?.split(';').includes('WebBrowser') || !app.supports_uris())
        continue;
    const id = app.get_id();
    if (attempted.has(id))
        continue;
    attempted.add(id);
    try {
        if (app.launch_uris([uri], null))
            System.exit(0);
    } catch {
        // The desktop entry could not be launched. Try the next browser.
    }
}
printerr('No installed web browser could open Entra sign-in');
System.exit(1);
