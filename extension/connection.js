import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const name = 'io.github.vladimirmoushkov.VpnRdpGnome';
const path = '/io/github/vladimirmoushkov/VpnRdpGnome';

export function request(method, cancellable, config) {
    const parameters = config instanceof GLib.Variant ? config :
        config === undefined ? null : new GLib.Variant('(s)', [JSON.stringify(config)]);
    return new Promise((resolve, reject) => Gio.DBus.session.call(name, path, name, method, parameters,
        null, Gio.DBusCallFlags.NONE, 5000, cancellable, (bus, result) => {
            try {
                resolve(bus.call_finish(result).deepUnpack());
            } catch (error) {
                Gio.DBusError.strip_remote_error(error);
                reject(error);
            }
        }));
}

function primaryMonitorScale() {
    // Fractional scaling makes XWayland windows render at native pixels.
    // The service multiplies its windowed /size by this to look right.
    try {
        if (typeof global === 'undefined' || !global.display) return undefined;
        return global.display.get_monitor_scale(global.display.get_primary_monitor());
    } catch {
        return undefined;
    }
}

export function desktopConfigFrom(settings) {
    const {host, ip} = desktopAddress(settings);
    return {
        windowScale: primaryMonitorScale(),
        host,
        desktopIp: ip || null,
        port: settings.get_uint('port'),
        rdpUser: settings.get_string('rdp-user').trim(),
        auth: settings.get_string('auth'),
        reuseEntraSession: settings.get_boolean('reuse-entra-session'),
        reviewCertificate: settings.get_boolean('review-certificate'),
        openFullscreen: settings.get_boolean('fullscreen'),
        multimon: settings.get_boolean('multimon'),
        clipboard: settings.get_boolean('clipboard'),
        securityKeys: settings.get_boolean('security-keys'),
    };
}

export function configFrom(settings) {
    return {
        ...desktopConfigFrom(settings),
        profile: settings.get_string('profile'),
        vpnSubnet: settings.get_string('vpn-subnet'),
        vpnUser: settings.get_string('vpn-user').trim(),
        useKeyring: settings.get_boolean('use-keyring'),
        recoverVpn: settings.get_boolean('recover-vpn'),
        resumeVpn: settings.get_boolean('resume-vpn'),
    };
}

export function connectionIssue(method, config) {
    if (method !== 'OpenDesktopWithSettings' && !config.profile.startsWith('/'))
        return 'Choose an OpenVPN profile on the VPN tab.';
    if (!config.host && !config.desktopIp)
        return 'Save a desktop hostname or IP address on the General tab.';
    if (method === 'Connect') return '';
    if (config.auth === 'entra' && (!config.host || Gio.InetAddress.new_from_string(config.host)))
        return 'Save the registered hostname for Microsoft Entra on the General tab.';
    if (!config.rdpUser)
        return 'Enter a Windows username or Entra email on the Remote Desktop tab.';
    return '';
}

export function desktopLabel(config) {
    const address = config.host || config.desktopIp;
    if (!address) return '';
    const host = address.includes(':') ? `[${address}]` : address;
    return config.port === 3389 ? host : `${host}:${config.port}`;
}

export function bundledSettings(moduleUrl) {
    const source = Gio.SettingsSchemaSource.new_from_directory(
        Gio.File.new_for_uri(moduleUrl).get_parent().get_child('schemas').get_path(),
        Gio.SettingsSchemaSource.get_default(), false);
    const schema = source.lookup(name, false);
    return new Gio.Settings({settings_schema: schema});
}

export function desktopAddress(settings) {
    let host = settings.get_string('host').trim();
    let ip = settings.get_string('desktop-ip');
    if (!settings.get_boolean('address-saved')) {
        if (Gio.InetAddress.new_from_string(host)) {
            ip = host;
            host = '';
        } else if (!ip) {
            // The first release stored an explicit route. Reuse it when it was a single host.
            const match = settings.get_string('routes').trim().match(/^([^\s,/]+)\/(32|128)$/);
            const address = match && Gio.InetAddress.new_from_string(match[1]);
            if (address && (address.get_family() === Gio.SocketFamily.IPV4 ? match[2] === '32' : match[2] === '128'))
                ip = address.to_string();
        }
    }
    return {host, ip};
}
