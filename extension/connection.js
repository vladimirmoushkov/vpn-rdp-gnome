import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const name = 'io.github.vladimirmoushkov.VpnRdpGnome';
const path = '/io/github/vladimirmoushkov/VpnRdpGnome';

export function request(method, cancellable, config) {
    const parameters = config instanceof GLib.Variant ? config :
        config === undefined ? null : new GLib.Variant('(s)', [JSON.stringify(config)]);
    return call(name, method, parameters, cancellable);
}

function call(destination, method, parameters, cancellable, timeout = 5000) {
    return new Promise((resolve, reject) => Gio.DBus.session.call(destination, path, destination, method, parameters,
        null, Gio.DBusCallFlags.NONE, timeout, cancellable, (bus, result) => {
            try {
                resolve(bus.call_finish(result).deepUnpack());
            } catch (error) {
                Gio.DBusError.strip_remote_error(error);
                reject(error);
            }
        }));
}

// Use logical units here. The service applies the scale once for XWayland.
// Leave space for the GNOME panel and window decorations on small screens.
export function windowSize(settings, {width, height}) {
    const fraction = settings.get_uint('window-percent') / 100;
    const availableHeight = Math.max(1, height - 90);
    return [Math.round(width * fraction), Math.round(Math.min(height * fraction, availableHeight))];
}

function shellMonitor() {
    if (typeof global === 'undefined' || !global.display) return null;
    const primary = global.display.get_primary_monitor();
    if (primary < 0) return null;
    const {width, height} = global.display.get_monitor_geometry(primary);
    return {width, height, scale: global.display.get_monitor_scale(primary)};
}

// GTK's monitor list need not put the primary display first. Prefer the
// panel's measurement, with a GTK fallback for standalone use and upgrades.
export async function desktopMonitor(display, shellAvailable, cancel) {
    if (shellAvailable) {
        try {
            const [width, height, scale] = await call(shellName, 'GetPrimaryMonitor', null, cancel, 500);
            if (width > 0 && height > 0 && scale > 0) return {width, height, scale};
        } catch (error) {
            if (cancel?.is_cancelled()) throw error;
        }
    }
    const monitor = display.get_monitors().get_item(0);
    if (!monitor) return null;
    const {width, height} = monitor.get_geometry();
    return {width, height, scale: monitor.get_scale()};
}

// The original switches included clipboard files and both authentication devices.
// Resolve legacy values per profile, including snapshots saved by older versions.
export function sharingFrom(settings) {
    const mode = settings.get_string('clipboard-mode');
    const clipboard = mode === 'legacy' ? settings.get_boolean('clipboard') : mode !== 'off';
    const devices = settings.get_string('auth-devices');
    const both = devices === 'legacy' ? settings.get_boolean('security-keys') : devices === 'both';
    return {
        clipboard,
        clipboardDirection: mode === 'legacy' || !clipboard ? 'all' : mode,
        clipboardFiles: clipboard && (mode === 'legacy' || settings.get_boolean('clipboard-files')),
        securityKeys: both || devices === 'keys',
        smartCards: both || devices === 'cards',
        audioMode: settings.get_string('audio-mode'),
        microphone: settings.get_boolean('microphone'),
        camera: settings.get_boolean('camera'),
        printers: settings.get_boolean('printers'),
        sharedFolder: settings.get_string('shared-folder'),
    };
}

export function sharingSummary(config) {
    const shared = [];
    if (config.clipboard) {
        const direction = {all: 'both ways', local: 'to this computer', remote: 'to Windows'};
        const contents = config.clipboardFiles ? 'clipboard and files' : 'clipboard';
        shared.push(contents + ' ' + direction[config.clipboardDirection]);
    }
    if (config.sharedFolder) shared.push('folder');
    if (config.microphone) shared.push('microphone');
    if (config.camera) shared.push('cameras');
    if (config.printers) shared.push('printers');
    if (config.securityKeys) shared.push('security keys');
    if (config.smartCards) shared.push('smart cards');
    return shared.join(', ');
}

export function desktopConfigFrom(settings, monitor = shellMonitor()) {
    const {host, ip} = desktopAddress(settings);
    return {
        connectionName: machineIdFor(settings),
        windowScale: monitor?.scale,
        windowSize: monitor ? windowSize(settings, monitor) : undefined,
        host,
        desktopIp: ip || null,
        port: settings.get_uint('port'),
        rdpUser: settings.get_string('rdp-user').trim(),
        auth: settings.get_string('auth'),
        reuseEntraSession: settings.get_boolean('reuse-entra-session'),
        reviewCertificate: settings.get_boolean('review-certificate'),
        openFullscreen: settings.get_boolean('fullscreen'),
        multimon: settings.get_boolean('multimon'),
        ...sharingFrom(settings),
    };
}

export function profileConfigFrom(settings, monitor = shellMonitor()) {
    return {
        profile: settings.get_string('profile'),
        vpnSubnet: settings.get_string('vpn-subnet'),
        vpnUser: settings.get_string('vpn-user').trim(),
        useKeyring: settings.get_boolean('use-keyring'),
        totpMode: settings.get_string('totp-mode'),
        recoverVpn: settings.get_boolean('recover-vpn'),
        resumeVpn: settings.get_boolean('resume-vpn'),
        machines: machineTargets(settings),
    };
}

export function configFrom(settings, monitor = shellMonitor()) {
    return {
        ...desktopConfigFrom(settings, monitor),
        ...profileConfigFrom(settings, monitor),
        desktops: desktopConfigs(settings, monitor),
    };
}

function profileSettingsView(settings, name) {
    const current = settings.get_string('connection-name');
    if (name === current) return settings;
    const saved = new Map(settings.get_value('saved-connections').deepUnpack()).get(name);
    if (!saved) return null;
    const lookup = key => saved[key] ?? settings.get_default_value(key);
    return {
        get_string: key => key === 'connection-name' ? name : lookup(key).unpack(),
        get_uint: key => lookup(key).unpack(),
        get_int: key => lookup(key).unpack(),
        get_boolean: key => lookup(key).unpack(),
        get_value: key => key === 'connection-name' ? new GLib.Variant('s', name) : lookup(key),
        get_default_value: key => settings.get_default_value(key),
    };
}

// Profiles using the same OpenVPN file share one tunnel and can run together.
export function profileViews(settings) {
    const selected = settings.get_string('connection-name');
    const vpn = settings.get_string('profile');
    const saved = settings.get_value('saved-connections').deepUnpack();
    const names = [selected, ...saved.map(([name]) => name).filter(name => name !== selected)]
        .sort((a, b) => a.localeCompare(b));
    const views = [];
    for (const name of names) {
        const view = profileSettingsView(settings, name);
        if (!view) continue;
        if (name === selected || (vpn && view.get_string('profile') === vpn))
            views.push({name, selected: name === selected, settings: view});
    }
    if (!views.some(view => view.selected)) {
        const view = profileSettingsView(settings, selected);
        if (view) views.unshift({name: selected, selected: true, settings: view});
    }
    return views;
}

// The desktops stored for one profile. The selected desktop is always
// mirrored into the original host, port and sign-in keys. Labels are derived
// from the saved hostname or VPN address, never from a separate display name.
export function rdpDesktopIdentity(machine) {
    const host = machine.host.trim().toLowerCase();
    if (host) return host;
    return machine.desktopIp.trim();
}

export function desktopLabelFor(machine) {
    const host = machine.host.trim().toLowerCase();
    if (host) return host;
    const ip = machine.desktopIp.trim();
    if (ip) return ip;
    return 'New desktop';
}

export function normalizeMachines(machines) {
    const used = new Set();
    return machines.map(machine => {
        const base = desktopLabelFor(machine);
        let name = base;
        let serial = 2;
        while (used.has(name)) name = `${base} ${serial++}`;
        used.add(name);
        return {...machine, name, baseName: base};
    });
}

export function machinesFrom(settings) {
    const raw = settings.get_value('desktop-machines')?.deepUnpack?.() ?? [];
    const rawName = settings.get_string('desktop-machine').trim();
    if (raw.length > 0)
        return normalizeMachines(raw.map(([storedName, values]) => {
            const field = (key, fallback) => {
                const value = values[key];
                return value && typeof value.unpack === 'function' ? value.unpack() : value ?? fallback;
            };
            return {
                storedName,
                host: field('host', ''),
                desktopIp: field('desktop-ip', ''),
                addressSaved: field('address-saved', false),
                port: field('port', 3389),
                rdpUser: field('rdp-user', ''),
                auth: field('auth', 'classic'),
            };
        }));
    const {host, ip} = desktopAddress(settings);
    return normalizeMachines([{
        storedName: rawName,
        host,
        desktopIp: ip,
        addressSaved: settings.get_boolean('address-saved'),
        port: settings.get_uint('port'),
        rdpUser: settings.get_string('rdp-user').trim(),
        auth: settings.get_string('auth'),
    }]);
}

function machineMulti(settings) {
    const raw = settings.get_value('desktop-machines')?.deepUnpack?.() ?? [];
    return raw.length > 1;
}

export function selectedMachineFrom(settings, machines = machinesFrom(settings)) {
    const stored = settings.get_string('desktop-machine').trim();
    return machines.find(machine => machine.name === stored || machine.storedName === stored) ??
        machines[0] ?? null;
}

export function machineIdFor(settings) {
    const profile = settings.get_string('connection-name');
    if (!machineMulti(settings)) return profile;
    const machine = selectedMachineFrom(settings);
    const name = machine?.name || settings.get_string('desktop-machine').trim() || 'New desktop';
    return `${profile} · ${name}`;
}

export function machineInfos(settings) {
    const views = profileViews(settings);
    const infos = [];
    for (const view of views) {
        const machines = machinesFrom(view.settings);
        const selectedMachine = selectedMachineFrom(view.settings, machines)?.name;
        for (const machine of machines) {
            infos.push({
                id: machineMulti(view.settings) ? `${view.name} · ${machine.name}` : view.name,
                profile: view.name,
                name: machine.name,
                machine,
                view,
                selected: view.selected && machine.name === selectedMachine,
            });
        }
    }
    return infos;
}

export function machineTargets(settings) {
    return machineInfos(settings).map(info => ({
        name: info.id,
        host: info.machine.host,
        desktopIp: info.machine.desktopIp || null,
        port: info.machine.port,
    })).filter(machine => machine.host || machine.desktopIp);
}

function machineView(base, machine, multi) {
    const values = {
        host: machine.host,
        'desktop-ip': machine.desktopIp,
        'address-saved': machine.addressSaved,
        port: machine.port,
        'rdp-user': machine.rdpUser,
        auth: machine.auth,
    };
    return {
        get_string: key => {
            if (key === 'connection-name') return base.get_string('connection-name');
            if (key === 'desktop-machine') return machine.name;
            if (key === 'host') return machine.host;
            if (key === 'desktop-ip') return machine.desktopIp;
            if (key === 'rdp-user') return machine.rdpUser;
            if (key === 'auth') return machine.auth;
            return base.get_string(key);
        },
        get_uint: key => (key === 'port' ? machine.port : base.get_uint(key)),
        get_int: key => base.get_int(key),
        get_boolean: key => (key === 'address-saved' ? machine.addressSaved : base.get_boolean(key)),
        get_value: key => key === 'desktop-machines' ?
            {deepUnpack: () => (multi ? [[machine.name, values], [machine.name, values]] : [[machine.name, values]])} :
            base.get_value?.(key),
        get_default_value: key => base.get_default_value(key),
    };
}

export function profileDesktopConfig(settings, id) {
    const info = machineInfos(settings).find(machine => machine.id === id);
    if (!info) return null;
    const view = machineView(info.view.settings, info.machine, machineMulti(info.view.settings));
    return {...desktopConfigFrom(view), connectionName: info.id};
}

export function profileMachineConfig(settings, id, monitor = shellMonitor()) {
    const info = machineInfos(settings).find(machine => machine.id === id);
    if (!info) return null;
    const view = machineView(info.view.settings, info.machine, machineMulti(info.view.settings));
    return {
        ...configFrom(settings, monitor),
        ...desktopConfigFrom(view, monitor),
        connectionName: info.id,
        desktops: desktopConfigs(settings, monitor),
    };
}

export function desktopConfigs(settings, monitor = shellMonitor()) {
    return machineInfos(settings).map(info => {
        const view = machineView(info.view.settings, info.machine, machineMulti(info.view.settings));
        return {...desktopConfigFrom(view, monitor), connectionName: info.id};
    }).filter(config => config.host || config.desktopIp);
}

export function connectionIssue(method, config) {
    if (method !== 'OpenDesktopWithSettings' && !config.profile.startsWith('/'))
        return 'Choose an OpenVPN profile on the VPN tab.';
    if (!config.host && !config.desktopIp)
        return 'Save a desktop hostname or IP address on the Remote Desktop tab.';
    if (method === 'Connect') return '';
    if (config.auth === 'entra' && (!config.host || Gio.InetAddress.new_from_string(config.host)))
        return 'Save the registered hostname for Microsoft Entra on the Remote Desktop tab.';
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

export const shellName = name + '.Shell';

// Only the Shell extension can activate a Wayland window across workspaces.
// The caller cannot select an arbitrary PID or cause a new RDP sign-in.
export function exportDesktopControl(show, showById = show) {
    const object = Gio.DBusExportedObject.wrapJSObject(`
        <node><interface name="${shellName}">
            <method name="ShowDesktop"><arg type="b" direction="out"/></method>
            <method name="ShowDesktopById"><arg type="s" direction="in"/><arg type="b" direction="out"/></method>
            <method name="GetPrimaryMonitor">
                <arg type="u" direction="out"/><arg type="u" direction="out"/><arg type="d" direction="out"/>
            </method>
        </interface></node>`, {
        ShowDesktop: show,
        ShowDesktopById: showById,
        GetPrimaryMonitor() {
            const monitor = shellMonitor();
            return monitor ? [monitor.width, monitor.height, monitor.scale] : [0, 0, 0];
        },
    });
    object.export(Gio.DBus.session, path);
    const owner = Gio.bus_own_name_on_connection(Gio.DBus.session, shellName,
        Gio.BusNameOwnerFlags.NONE, null, null);
    return () => {
        Gio.bus_unown_name(owner);
        object.unexport();
    };
}

export async function showDesktop(cancel) {
    const [shown] = await call(shellName, 'ShowDesktop', null, cancel);
    if (!shown) throw new Error('The desktop window is not available yet.');
}

export async function showDesktopById(machineId, cancel) {
    try {
        const [shown] = await call(shellName, 'ShowDesktopById', new GLib.Variant('(s)', [machineId]), cancel);
        if (!shown) throw new Error('The desktop window is not available yet.');
    } catch (error) {
        if (!error.matches(Gio.DBusError, Gio.DBusError.UNKNOWN_METHOD)) throw error;
        await showDesktop(cancel);
    }
}

export async function closeDesktopById(machineId, cancel) {
    try {
        await request('CloseDesktopById', cancel, new GLib.Variant('(s)', [machineId]));
    } catch (error) {
        if (!error.matches(Gio.DBusError, Gio.DBusError.UNKNOWN_METHOD)) throw error;
        await request('CloseDesktop', cancel);
    }
}

export async function readSession(cancel) {
    try {
        const [vpn, rdp, message, error, pid, seconds, target] = await request('GetSessionInfo', cancel);
        const state = {vpn, rdp, message, error, pid, seconds, target};
        try {
            const [json] = await request('GetDesktops', cancel);
            state.desktops = JSON.parse(json);
        } catch (error) {
            if (!error.matches(Gio.DBusError, Gio.DBusError.UNKNOWN_METHOD)) throw error;
        }
        return state;
    } catch (error) {
        // The previous service can still be running immediately after an upgrade.
        if (!error.matches(Gio.DBusError, Gio.DBusError.UNKNOWN_METHOD)) throw error;
        const [vpn, rdp, message] = await request('GetStatus', cancel);
        const [pid] = rdp === 'open' || rdp === 'signed-in' ? await request('GetWindowPid', cancel) : [0];
        return {vpn, rdp, message, pid};
    }
}

export function watchSession(cancel, update) {
    let refreshing = false;
    let pending = false;
    async function refresh() {
        if (cancel.is_cancelled()) return;
        if (refreshing) {
            pending = true;
            return;
        }
        refreshing = true;
        let state;
        try {
            state = await readSession(cancel);
        } catch {
            state = {message: 'VPN service unavailable', error: true};
        } finally {
            refreshing = false;
        }
        if (cancel.is_cancelled()) return;
        update(state);
        if (pending) {
            pending = false;
            refresh();
        }
    }
    const signal = Gio.DBus.session.signal_subscribe(name, name, 'StatusChanged', path, null,
        Gio.DBusSignalFlags.NONE, refresh);
    // Refresh the duration, notice service restarts and support older services.
    const timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
        refresh();
        return GLib.SOURCE_CONTINUE;
    });
    cancel.connect(() => {
        GLib.source_remove(timer);
        Gio.DBus.session.signal_unsubscribe(signal);
    });
    refresh();
    return refresh;
}

export function sessionView(state, config) {
    const {vpn, seconds} = state;
    let {rdp, message, error, pid, target: liveTarget} = state;
    if (state.desktops !== undefined) {
        const entry = state.desktops[config.connectionName];
        if (entry) {
            ({state: rdp, message, error, pid} = entry);
            liveTarget = entry.target || liveTarget;
        } else {
            rdp = state.vpn === 'connected' ? 'closed' : (state.rdp ?? 'closed');
            pid = 0;
            liveTarget = '';
            const empty = Object.keys(state.desktops).length === 0;
            message = empty && state.error ? state.message : '';
            error = empty ? state.error : false;
        }
    }
    const active = rdp === 'open' || rdp === 'signed-in';
    const connected = vpn === 'connected';
    const opening = rdp === 'opening';
    const busy = vpn === 'connecting' || vpn === 'recovering';
    const canLaunch = (connected || vpn === 'off') && !active && !opening;
    const method = connected ? 'OpenDesktopWithSettings' : 'ConnectAndOpenDesktop';
    let vpnText = {off: 'Disconnected', connecting: 'Connecting…', connected: 'Connected',
        disconnecting: 'Disconnecting…', recovering: 'Recovering…'}[vpn] ?? 'Unavailable';
    if (connected && seconds !== undefined) {
        const minutes = Math.floor(seconds / 60);
        const time = minutes < 1 ? 'Just now' : minutes < 60 ? `${minutes} min` :
            `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
        vpnText += ' · ' + time;
    }
    const rdpText = {closed: 'Disconnected', opening: 'Signing in…', open: 'Connected',
        'signed-in': 'Signed in'}[rdp] ?? 'Unavailable';
    const saved = desktopLabel(config);
    const target = active || opening ? liveTarget || 'Remote Desktop' : saved;
    const connectLabel = connected ? 'Connect RDP' : 'Connect VPN + RDP';
    const disconnectLabel = vpn === 'recovering' ? 'Cancel recovery' : busy ? 'Cancel VPN' : 'Disconnect VPN';
    const closeLabel = opening ? 'Cancel RDP sign-in' : 'Disconnect RDP';
    const routine = ['VPN disconnected', 'VPN connected', 'Remote Desktop connected',
        'Remote Desktop signed in', 'VPN connected. Choose Connect RDP when the Windows PC is available.'];
    const detail = routine.includes(message) && !error ? '' : message || '';
    return {active, connected, opening, busy, canLaunch, method, vpnText, rdpText, detail,
        saved, target, pid, connectLabel, disconnectLabel, closeLabel};
}
