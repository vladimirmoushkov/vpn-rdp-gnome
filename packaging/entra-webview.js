import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import WebKit from 'gi://WebKit?version=6.0';
import System from 'system';

const interactionRequired = new Set(['interaction_required', 'login_required',
    'consent_required', 'account_selection_required']);
const entraAuthorities = new Set(['login.microsoftonline.com', 'login.microsoftonline.us',
    'login.chinacloudapi.cn']);
const app = new Gtk.Application({application_id: 'io.github.vladimirmoushkov.VpnRdpGnome.Entra',
    flags: Gio.ApplicationFlags.NON_UNIQUE});

let browserSession;
function networkFor(profile) {
    if (browserSession?.profile === profile)
        return browserSession.network;
    const network = WebKit.NetworkSession.new(
        GLib.build_filenamev([profile, 'data']),
        GLib.build_filenamev([profile, 'cache']));
    network.get_cookie_manager().set_persistent_storage(
        GLib.build_filenamev([profile, 'cookies.sqlite']), WebKit.CookiePersistentStorage.SQLITE);
    browserSession = {profile, network};
    return network;
}

function signIn(request, progress, reply) {
    const expected = GLib.Uri.parse(request.redirect, GLib.UriFlags.NONE);
    const view = new WebKit.WebView({network_session: networkFor(request.profile), vexpand: true});
    const window = new Gtk.ApplicationWindow({application: app, title: 'Microsoft Entra sign-in',
        default_width: 660, default_height: 680});
    const header = new Gtk.HeaderBar();
    const origin = new Gtk.Label({label: GLib.Uri.parse(request.interactive.url, GLib.UriFlags.NONE).get_host()});
    header.set_title_widget(origin);
    const browser = new Gtk.Button({label: 'Open in Browser'});
    header.pack_start(browser);
    window.set_titlebar(header);
    window.set_child(view);

    let finished = false;
    let phase = request.silent ? 'silent' : 'interactive';
    let timer = 0;
    function finish(result) {
        if (finished) return;
        finished = true;
        if (timer) GLib.source_remove(timer);
        view.stop_loading();
        window.destroy();
        reply(result);
    }

    function showSignIn() {
        phase = 'interactive';
        progress('sign-in-window');
        window.present();
        view.load_uri(request.interactive.url);
    }

    function openInteractive() {
        if (timer) GLib.source_remove(timer);
        timer = 0;
        phase = 'transition';
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            if (!finished && phase === 'transition') showSignIn();
            return GLib.SOURCE_REMOVE;
        });
    }

    view.connect('decide-policy', (_, decision, type) => {
        if (type === WebKit.PolicyDecisionType.RESPONSE) {
            if (decision.is_mime_type_supported()) return false;
            decision.ignore();
            finish({result: 'browser'});
            return true;
        }
        const address = decision.get_navigation_action().get_request().get_uri();
        let uri;
        try {
            uri = GLib.Uri.parse(address, GLib.UriFlags.NONE);
        } catch {
            decision.ignore();
            return true;
        }
        if (uri.get_scheme() === expected.get_scheme() &&
            uri.get_host()?.toLowerCase() === expected.get_host()?.toLowerCase() &&
            uri.get_path() === expected.get_path()) {
            decision.ignore();
            if (phase === 'transition' || finished) return true;
            let query;
            try {
                query = GLib.Uri.parse_params(uri.get_query() ?? '', -1, '&', GLib.UriParamsFlags.WWW_FORM);
            } catch {
                return true;
            }
            if (query.state !== request[phase].state) return true;
            if (phase === 'silent' && interactionRequired.has(query.error))
                openInteractive();
            else
                finish({result: 'redirect', address, phase});
            return true;
        }
        const host = uri.get_host()?.toLowerCase();
        if (type === WebKit.PolicyDecisionType.NAVIGATION_ACTION && uri.get_scheme() === 'https' &&
            entraAuthorities.has(host) && (uri.get_port() === -1 || uri.get_port() === 443) && !uri.get_userinfo()) {
            origin.label = host;
            return false;
        }
        decision.ignore();
        if (phase !== 'transition') finish({result: 'browser'});
        return true;
    });
    view.connect('load-failed', (_, _event, _address, error) => {
        if (!finished && phase !== 'transition' &&
            !error.matches(WebKit.NetworkError, WebKit.NetworkError.CANCELLED) &&
            !error.matches(WebKit.PolicyError, WebKit.PolicyError.FRAME_LOAD_INTERRUPTED_BY_POLICY_CHANGE))
            finish({result: 'browser'});
        return true;
    });
    view.connect('web-process-terminated', () => finish({result: 'browser'}));
    window.connect('close-request', () => {
        finish({result: 'cancelled'});
        return true;
    });
    browser.connect('clicked', () => finish({result: 'browser'}));

    if (request.silent) {
        progress('session-check');
        timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 8, () => {
            timer = 0;
            openInteractive();
            return GLib.SOURCE_REMOVE;
        });
        view.load_uri(request.silent.url);
    } else {
        showSignIn();
    }
    return () => finish({result: 'cancelled'});
}

function serve(socket) {
    const service = new Gio.SocketService();
    service.add_address(Gio.UnixSocketAddress.new(socket), Gio.SocketType.STREAM,
        Gio.SocketProtocol.DEFAULT, null);
    let active = null;
    service.connect('incoming', (_, connection) => {
        const input = new Gio.DataInputStream({base_stream: connection.get_input_stream()});
        const output = connection.get_output_stream();
        const pending = new Gio.Cancellable();
        const write = data => output.write_all(JSON.stringify(data) + '\n', null);
        input.read_line_async(GLib.PRIORITY_DEFAULT, pending, (_, result) => {
            try {
                const [line] = input.read_line_finish_utf8(result);
                if (!line || active) {
                    if (line) write({result: 'busy'});
                    connection.close(null);
                    return;
                }
                const request = JSON.parse(line);
                active = connection;
                const cancel = signIn(request, event => {
                    try {
                        write({event});
                    } catch {
                        // The pending input read handles disconnects.
                    }
                }, result => {
                    active = null;
                    pending.cancel();
                    try {
                        write(result);
                    } catch {
                        // FreeRDP already closed the connection.
                    }
                    connection.close(null);
                });
                // Closing the caller's socket cancels the visible or silent sign-in.
                input.read_line_async(GLib.PRIORITY_DEFAULT, pending, cancel);
            } catch {
                if (active === connection) active = null;
                connection.close(null);
            }
        });
        return true;
    });
    service.start();
    app.hold();
    return service;
}

let socketService;
app.connect('activate', () => {
    if (ARGV[0] === '--socket') {
        socketService = serve(ARGV[1]);
        return;
    }
    const input = new Gio.DataInputStream({base_stream: GioUnix.InputStream.new(0, false)});
    const [line] = input.read_line_utf8(null);
    signIn(JSON.parse(line), event => printerr(`[vpn-rdp-entra] ${event}`), result => {
        print(JSON.stringify(result));
        app.quit();
    });
});
System.exit(app.run([]));
