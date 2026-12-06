import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import NM from 'gi://NM?version=1.0';
import System from 'system';

const service = 'org.freedesktop.NetworkManager.openvpn';

function readFile(path) {
    return new TextDecoder().decode(GLib.file_get_contents(path)[1]);
}

function loadEditor() {
    const info = NM.VpnPluginInfo.new_search_file(null, service);
    if (info)
        return info.load_editor_plugin();

    // When root is unmapped, the read-only system package appears owned by
    // the kernel's overflow UID. Keep libnm's file checks for that owner.
    const rootIsMapped = readFile('/proc/self/uid_map').trim().split('\n')
        .some(line => Number(line.trim().split(/\s+/)[0]) === 0);
    if (rootIsMapped)
        throw new Error('Install the NetworkManager OpenVPN plugin');
    const owner = Number(readFile('/proc/sys/kernel/overflowuid').trim());
    const library = '/usr/lib/NetworkManager/libnm-vpn-plugin-openvpn.so';
    return NM.VpnEditorPlugin.load_from_file(library, service, owner, () => true);
}

function configureRoutes(connection, addressFamily, routes) {
    const ipv4 = addressFamily === Gio.SocketFamily.IPV4;
    const setting = ipv4 ? connection.get_setting_ip4_config() : connection.get_setting_ip6_config();
    setting.set_property('never-default', true);
    setting.set_property('ignore-auto-routes', true);
    setting.set_property('ignore-auto-dns', true);
    setting.gateway = null;
    setting.set_property('route-table', 254);
    setting.clear_routes();
    setting.clear_routing_rules();
    setting.clear_dns();
    setting.clear_dns_searches();
    for (const {address, prefix} of routes)
        setting.add_route(NM.IPRoute.new(addressFamily, address, prefix, null, -1));
}

try {
    const [profilePath, optionsPath, action] = ARGV;
    const options = JSON.parse(readFile(optionsPath));
    const connection = loadEditor().import(profilePath);
    const metadata = connection.get_setting_connection();
    metadata.set_property('id', options.id);
    metadata.set_property('uuid', options.uuid);
    metadata.set_property('autoconnect', false);
    metadata.add_permission('user', GLib.get_user_name(), null);

    const vpn = connection.get_setting_vpn();
    if (vpn.get_service_type() !== service || !vpn.get_data_item('verify-x509-name'))
        throw new Error('The import must preserve OpenVPN server-name verification');
    if (options.username)
        vpn.add_data_item('username', options.username);
    // Let OpenVPN try the next DNS address within NetworkManager's VPN activation timeout.
    if (vpn.get_data_item('connect-timeout') === null)
        vpn.add_data_item('connect-timeout', '10');
    vpn.set_secret_flags('password', NM.SettingSecretFlags.NOT_SAVED);
    vpn.set_secret_flags('cert-pass', NM.SettingSecretFlags.NOT_SAVED);

    // Normalize first so libnm creates an IP settings object for each family.
    connection.normalize(null);
    configureRoutes(connection, Gio.SocketFamily.IPV4, options.ipv4);
    configureRoutes(connection, Gio.SocketFamily.IPV6, options.ipv6);
    connection.verify();

    if (action === 'register') {
        Gio._promisify(NM.Client.prototype, 'add_connection_async', 'add_connection_finish');
        const client = NM.Client.new(null);
        await client.add_connection_async(connection, false, null);
    }
} catch (error) {
    printerr(`OpenVPN import failed (${error.name}). Check the OpenVPN plugin and profile.`);
    System.exit(1);
}
