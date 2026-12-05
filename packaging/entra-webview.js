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
const input = new Gio.DataInputStream({base_stream: GioUnix.InputStream.new(0, false)});
const [line] = input.read_line_utf8(null);
const request = JSON.parse(line);
const expected = GLib.Uri.parse(request.redirect, GLib.UriFlags.NONE);
const app = new Gtk.Application({application_id: 'io.github.vladimirmoushkov.VpnRdpGnome.Entra',
    flags: Gio.ApplicationFlags.NON_UNIQUE});

app.connect('activate', () => {
    const network = WebKit.NetworkSession.new(
        GLib.build_filenamev([request.profile, 'data']),
        GLib.build_filenamev([request.profile, 'cache']));
    network.get_cookie_manager().set_persistent_storage(
        GLib.build_filenamev([request.profile, 'cookies.sqlite']), WebKit.CookiePersistentStorage.SQLITE);
    const view = new WebKit.WebView({network_session: network, vexpand: true});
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
        print(JSON.stringify(result));
        app.quit();
    }

    function showSignIn() {
        phase = 'interactive';
        printerr('[vpn-rdp-entra] sign-in-window');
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
        printerr('[vpn-rdp-entra] session-check');
        timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 8, () => {
            timer = 0;
            openInteractive();
            return GLib.SOURCE_REMOVE;
        });
        view.load_uri(request.silent.url);
    } else {
        showSignIn();
    }
});
System.exit(app.run([]));
