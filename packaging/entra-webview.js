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

// Protocol, host, port and pathname only: never log query strings, fragments, or userinfo.
function describeUri(address) {
    try {
        const uri = GLib.Uri.parse(address ?? '', GLib.UriFlags.NONE);
        const scheme = (uri.get_scheme() ?? '').toLowerCase();
        if (scheme !== 'https' && scheme !== 'http')
            return scheme ? `${scheme}:` : 'unknown:';
        const host = (uri.get_host() ?? '').replace(/[\x00-\x1f\x7f]/g, '');
        const port = uri.get_port();
        const path = (uri.get_path() ?? '').replace(/[\x00-\x1f\x7f]/g, '');
        return `${scheme}://${host}${port !== -1 ? ':' + port : ''}${path}`;
    } catch {
        return 'unparseable-uri';
    }
}

function federatedHttpsAllowed(uri) {
    const host = uri.get_host()?.toLowerCase() ?? '';
    const local = host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0' ||
        host === '::1' || host.startsWith('127.') || host.startsWith('169.254.') ||
        host.startsWith('fe80:');
    return uri.get_scheme() === 'https' && (uri.get_port() === -1 || uri.get_port() === 443) &&
        !uri.get_userinfo() && host.length > 0 && !local;
}

let browserSession;
function networkFor(profile) {
    if (browserSession?.profile === profile)
        return browserSession.network;
    const network = WebKit.NetworkSession.new(
        GLib.build_filenamev([profile, 'data']),
        GLib.build_filenamev([profile, 'cache']));
    network.get_cookie_manager().set_persistent_storage(
        GLib.build_filenamev([profile, 'cookies.sqlite']), WebKit.CookiePersistentStorage.SQLITE);
    network.connect('download-started', (_, download) => {
        console.error('Blocking file download in Entra sign-in view');
        download.cancel();
    });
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
    function finish(result) {
        if (finished) return;
        finished = true;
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
        phase = 'transition';
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            if (!finished && phase === 'transition') showSignIn();
            return GLib.SOURCE_REMOVE;
        });
    }

    view.connect('decide-policy', (_, decision, type) => {
        if (type === WebKit.PolicyDecisionType.RESPONSE) {
            if (decision.is_mime_type_supported()) return false;
            console.error('Blocking unsupported response in Entra sign-in:',
                describeUri(decision.get_request()?.get_uri()));
            decision.ignore();
            finish({result: phase === 'interactive' ? 'browser' : 'load-failed'});
            return true;
        }
        const action = decision.get_navigation_action();
        const address = action?.get_request()?.get_uri();
        if (type !== WebKit.PolicyDecisionType.NAVIGATION_ACTION) {
            // Block popups/new windows and never let them run outside this sign-in policy.
            console.error('Ignoring non-navigation decision in Entra sign-in:', type, describeUri(address));
            decision.ignore();
            if (phase !== 'transition')
                finish({result: phase === 'interactive' ? 'browser' : 'unavailable'});
            return true;
        }
        let uri;
        try {
            uri = GLib.Uri.parse(address, GLib.UriFlags.NONE);
        } catch {
            uri = null;
        }
        if (!uri) {
            console.error('Ignoring unparseable navigation URI in Entra sign-in');
            decision.ignore();
            if (phase !== 'transition')
                finish({result: phase === 'interactive' ? 'browser' : 'unavailable'});
            return true;
        }
        if (uri.get_scheme() === expected.get_scheme() &&
            uri.get_host()?.toLowerCase() === expected.get_host()?.toLowerCase() &&
            uri.get_path() === expected.get_path()) {
            decision.ignore();
            if (uri.get_port() !== expected.get_port() || uri.get_userinfo() !== null ||
                uri.get_fragment() !== null) {
                console.error('Ignoring callback with invalid port, userinfo or fragment in phase', phase);
                return true;
            }
            if (phase === 'transition' || finished) return true;
            let query;
            try {
                query = GLib.Uri.parse_params(uri.get_query() ?? '', -1, '&', GLib.UriParamsFlags.WWW_FORM);
            } catch {
                console.error('Ignoring callback with unparseable query in phase', phase);
                return true;
            }
            if (query.state !== request[phase].state) {
                console.error('Ignoring callback with mismatched state in phase', phase);
                return true;
            }
            if (phase === 'silent' && !request.silentOnly && interactionRequired.has(query.error))
                openInteractive();
            else
                finish({result: 'redirect', address, phase});
            return true;
        }
        // Federated SSO chains may visit non-Microsoft IdPs over normal HTTPS page navigations.
        // New windows, non-HTTPS schemes, non-default ports, credentials and local hosts stay blocked.
        if (federatedHttpsAllowed(uri)) {
            const host = uri.get_host().toLowerCase();
            origin.label = host;
            if (!entraAuthorities.has(host))
                log(`Entra federated navigation to ${describeUri(address)} (${phase})`);
            return false;
        }
        console.error('Ignoring disallowed Entra navigation:', describeUri(address), 'phase:', phase);
        decision.ignore();
        if (phase !== 'transition')
            finish({result: phase === 'interactive' ? 'browser' : 'unavailable'});
        return true;
    });
    view.connect('create', (_, action) => {
        console.error('Blocking new Entra sign-in window:', describeUri(action?.get_request()?.get_uri()));
        return null;
    });
    view.connect('load-failed', (_, _event, _address, error) => {
        if (!finished && phase !== 'transition' &&
            !error.matches(WebKit.NetworkError, WebKit.NetworkError.CANCELLED) &&
            !error.matches(WebKit.PolicyError, WebKit.PolicyError.FRAME_LOAD_INTERRUPTED_BY_POLICY_CHANGE)) {
            console.error('Entra sign-in page load failed:', error.message);
            finish({result: 'load-failed'});
        }
        return true;
    });
    view.connect('web-process-terminated', (_, reason) => {
        console.error('Entra sign-in web process terminated, reason:', reason);
        finish({result: 'load-failed'});
    });
    window.connect('close-request', () => {
        finish({result: 'cancelled'});
        return true;
    });
    browser.connect('clicked', () => finish({result: 'browser'}));

    if (request.silent) {
        progress('session-check');
        view.load_uri(request.silent.url);
    } else {
        showSignIn();
    }
    return () => finish({result: 'cancelled'});
}

function serve(socket) {
    try {
        const service = new Gio.SocketService();
        service.add_address(Gio.UnixSocketAddress.new(socket), Gio.SocketType.STREAM,
            Gio.SocketProtocol.DEFAULT, null);
        let active = null;
        service.connect('incoming', (_, connection) => {
            try {
                const input = new Gio.DataInputStream({base_stream: connection.get_input_stream()});
                const output = connection.get_output_stream();
                const pending = new Gio.Cancellable();
                const write = data => output.write_all(JSON.stringify(data) + '\n', null);
                input.read_line_async(GLib.PRIORITY_DEFAULT, pending, (_, result) => {
                    try {
                        const [line] = input.read_line_finish_utf8(result);
                        if (!line || active) {
                            if (line) {
                                console.error('Rejecting concurrent Entra sign-in socket request (busy)');
                                write({result: 'busy'});
                            } else {
                                console.error('Entra sign-in socket closed before sending a request');
                            }
                            connection.close(null);
                            return;
                        }
                        const request = JSON.parse(line);
                        active = connection;
                        const cancel = signIn(request, event => {
                            try {
                                write({event});
                            } catch (error) {
                                // The pending input read handles disconnects.
                                if (!error?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                                    console.error('Failed to write sign-in progress event:', error.message);
                            }
                        }, result => {
                            active = null;
                            pending.cancel();
                            try {
                                write(result);
                            } catch (error) {
                                // FreeRDP already closed the connection.
                                if (!error?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                                    console.error('Failed to write sign-in result:', error.message);
                            }
                            try {
                                connection.close(null);
                            } catch (error) {
                                console.error('Failed to close sign-in connection:', error.message);
                            }
                        });
                        // Closing the caller's socket cancels the visible or silent sign-in.
                        input.read_line_async(GLib.PRIORITY_DEFAULT, pending, cancel);
                    } catch (error) {
                        if (!error?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                            console.error('Entra sign-in socket request failed:', error.message);
                        if (active === connection) active = null;
                        try {
                            connection.close(null);
                        } catch (closeError) {
                            console.error('Failed to close failed sign-in connection:', closeError.message);
                        }
                    }
                });
            } catch (error) {
                console.error('Entra sign-in socket connection error:', error.message);
                try {
                    connection.close(null);
                } catch {}
            }
            return true;
        });
        service.start();
        app.hold();
        return service;
    } catch (error) {
        console.error('Failed to start Entra sign-in socket service:', error.message);
        throw error;
    }
}

let socketService;
app.connect('activate', () => {
    try {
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
    } catch (error) {
        console.error('Entra sign-in startup failed:', error.message);
        System.exit(1);
    }
});
System.exit(app.run([]));
