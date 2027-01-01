import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {configFrom, connectionIssue, desktopConfigFrom, exportDesktopControl,
    machineIdFor, machineInfos, profileDesktopConfig, profileMachineConfig, request, sessionView,
    sharingSummary, watchSession} from './connection.js';
import {changeProfile, profileNames} from './profiles.js';
import {DesktopPreview} from './desktop-preview.js';
import {WindowEffects} from './window-effects.js';

function infoRow(menu) {
    const row = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false});
    row.label.clutter_text.set_line_wrap(true);
    row.label.set_width(305);
    menu.addMenuItem(row);
    return row;
}

export default class VpnRdpGnome extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._cancel = new Gio.Cancellable();
        this._state = {message: 'Checking connection…'};
        this._indicator = new PanelMenu.Button(0, 'VPN Remote Desktop');
        this._icon = new St.Icon({icon_name: 'network-vpn-disabled-symbolic', style_class: 'system-status-icon'});
        this._indicator.add_child(this._icon);
        const menu = this._indicator.menu;
        this._target = infoRow(menu);
        this._target.label.add_style_class_name('heading');
        this._status = infoRow(menu);
        this._message = infoRow(menu);
        this._sharing = infoRow(menu);
        this._profiles = new PopupMenu.PopupSubMenuMenuItem('Profile', false);
        this._profiles.label.set_width(265);
        menu.addMenuItem(this._profiles);
        this._syncProfiles();
        this._settings.connectObject('changed::connection-name', () => {
            this._syncProfiles();
            this._render();
        }, this._indicator);
        this._settings.connectObject('changed::saved-connections', () => {
            this._syncProfiles();
            this._render();
        }, this._indicator);
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._connectMenu = new PopupMenu.PopupSubMenuMenuItem('Connect VPN', false);
        this._connectMenu.label.set_width(265);
        menu.addMenuItem(this._connectMenu);
        this._openAll = menu.addAction('Connect VPN + RDP (all)', () => this._startAll());
        this._preview = new DesktopPreview(menu, this._settings, machineId => this._activate(false, machineId));
        this._effects = new WindowEffects(this._settings, () => this._updatePreview());
        Main.sessionMode.connectObject('updated', () => this._updatePreview(), this._indicator);
        this._showDesktop = menu.addAction('Show desktop', () => this._activate(false));
        this._fullscreen = menu.addAction('Toggle full screen', () => this._activate(true));
        this._close = menu.addAction('Disconnect RDP', () => this._closeSelected());
        this._disconnect = menu.addAction('Disconnect VPN', () => this._disconnectVpn());
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction('Preferences', () => this.openPreferences(), 'emblem-system-symbolic');
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        this._settings.connectObject('changed', () => this._render(), this._indicator);
        this._unexport = exportDesktopControl(
            () => this._effects.showDesktop(),
            machineId => this._effects.showDesktop(machineId, false));
        this._render();
        this._refresh = watchSession(this._cancel, state => {
            this._state = state;
            this._syncEffects();
            this._render();
        });
        menu.connect('open-state-changed', (_, open) => {
            if (open) this._refresh();
            else this._preview?.clear();
        });
    }

    _syncEffects() {
        if (this._state.desktops !== undefined) {
            const desktops = new Map();
            for (const [id, desktop] of Object.entries(this._state.desktops)) {
                if (desktop.pid > 0)
                    desktops.set(id, {pid: desktop.pid, multimon: Boolean(desktop.multimon)});
            }
            this._effects.setDesktops(desktops);
        } else {
            this._effects.setPid(this._state.pid || 0);
        }
    }

    _updatePreview() {
        if (!this._preview) return;
        const machines = machineInfos(this._settings).map(machine => ({
            id: machine.id,
            name: machine.name,
            selected: machine.selected,
            enabled: machine.view.settings.get_boolean('desktop-preview'),
        }));
        this._preview.setMachines(machines);
        this._preview.update(this._state, pid => this._effects?.desktopActorForPid(pid));
    }

    _syncProfiles() {
        const selected = this._settings.get_string('connection-name');
        const names = profileNames(this._settings);
        this._profiles.visible = names.length > 1 || selected !== 'Default';
        this._profiles.label.text = 'Profile · ' + selected;
        this._profiles.menu.removeAll();
        for (const name of names) {
            const item = this._profiles.menu.addAction(name, () => {
                if (name === selected) return;
                const cancel = this._cancel;
                changeProfile(this._settings, 'select', name, cancel).catch(error => {
                    if (!cancel.is_cancelled()) Main.notify('VPN Remote Desktop', error.message);
                });
            });
            item.label.set_width(245);
            item.setOrnament(name === selected ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
        }
    }

    _renderConnectMenu() {
        const menu = this._connectMenu.menu;
        menu.removeAll();
        const machines = machineInfos(this._settings);
        const connected = this._state.vpn === 'connected';
        const busy = this._state.vpn === 'connecting' || this._state.vpn === 'recovering';
        const currentProfile = this._settings.get_string('connection-name');
        if (!connected && !busy) {
            const vpnOnly = menu.addAction('Connect VPN only', () => this._startConnection('Connect'));
            vpnOnly.label.set_width(245);
            if (machines.length > 0) menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        }
        for (const machine of machines) {
            const entry = this._state.desktops?.[machine.id];
            const state = entry?.state ?? 'closed';
            const label = machine.profile === currentProfile ? machine.name : `${machine.name} (${machine.profile})`;
            let text;
            let callback;
            if (state === 'opening') {
                text = `Cancel sign-in · ${label}`;
                callback = () => this._call('CloseDesktopById', new GLib.Variant('(s)', [machine.id]));
            } else if (state === 'open' || state === 'signed-in') {
                text = `Show desktop · ${label} · ${state === 'signed-in' ? 'Signed in' : 'Connected'}`;
                callback = () => this._activate(false, machine.id);
            } else {
                const config = profileDesktopConfig(this._settings, machine.id);
                const issue = config ? connectionIssue('OpenDesktopWithSettings', config) :
                    'Save a desktop hostname or IP address on the Remote Desktop tab.';
                if (issue) {
                    text = `Set up ${label}…`;
                    callback = () => {
                        Main.notify('VPN Remote Desktop', issue);
                        this.openPreferences();
                    };
                } else {
                    const action = connected ? 'Connect RDP' : 'Connect VPN + RDP';
                    text = `${entry?.error ? 'Reconnect' : action} · ${label}`;
                    callback = () => this._startMachine(machine);
                }
            }
            const item = menu.addAction(text, callback);
            item.label.set_width(245);
            item.sensitive = !busy || state === 'opening';
        }
        if (machines.length === 0) {
            const empty = new PopupMenu.PopupMenuItem('Add a desktop in Preferences…', {reactive: true});
            empty.connect('activate', () => this.openPreferences());
            menu.addMenuItem(empty);
        }
    }

    _startMachine(machine) {
        const connected = this._state.vpn === 'connected';
        const config = connected ? profileDesktopConfig(this._settings, machine.id) :
            profileMachineConfig(this._settings, machine.id);
        if (!config) {
            Main.notify('VPN Remote Desktop', 'Save a desktop hostname or IP address on the Remote Desktop tab.');
            this.openPreferences();
            return;
        }
        const method = connected ? 'OpenDesktopWithSettings' : 'ConnectAndOpenDesktop';
        const issue = connectionIssue(method, config);
        if (issue) {
            Main.notify('VPN Remote Desktop', issue);
            this.openPreferences();
            return;
        }
        this._call(method, config);
    }

    _startAll() {
        const config = configFrom(this._settings);
        if (!config.profile.startsWith('/')) {
            Main.notify('VPN Remote Desktop', 'Choose an OpenVPN profile on the VPN tab.');
            this.openPreferences();
            return;
        }
        const desktops = config.desktops ?? [];
        if (desktops.length === 0) {
            Main.notify('VPN Remote Desktop', 'Save a desktop hostname or IP address on the Remote Desktop tab.');
            this.openPreferences();
            return;
        }
        for (const desktop of desktops) {
            const issue = connectionIssue('OpenDesktopWithSettings', desktop);
            if (issue) {
                Main.notify('VPN Remote Desktop', issue);
                this.openPreferences();
                return;
            }
        }
        const method = this._state.vpn === 'connected' ? 'OpenAllDesktops' : 'ConnectAndOpenAllDesktops';
        this._call(method, config);
    }

    _activate(fullscreen, machineId = null) {
        this._indicator.menu.close();
        const id = machineId ?? machineIdFor(this._settings);
        if (!this._effects.showDesktop(id, fullscreen) && !this._effects.showDesktop(fullscreen))
            Main.notify('VPN Remote Desktop', 'The desktop window is not available yet.');
    }

    _disconnectVpn() {
        const desktops = this._state.desktops ? Object.values(this._state.desktops) : null;
        const active = desktops ? desktops.some(desktop => desktop.state === 'open' || desktop.state === 'signed-in') :
            this._view.active;
        const opening = desktops ? desktops.some(desktop => desktop.state === 'opening') : this._view.opening;
        if (!active && !opening) {
            this._call('Disconnect');
            return;
        }
        if (this._dialog) return;
        const dialog = new ModalDialog.ModalDialog();
        this._dialog = dialog;
        dialog.connect('destroy', () => this._dialog = null);
        dialog.contentLayout.add_child(new Dialog.MessageDialogContent({
            title: 'Disconnect VPN?',
            description: opening ? 'This will cancel Remote Desktop sign-in.' :
                'This will also close your Remote Desktop connections.',
        }));
        dialog.addButton({label: 'Cancel', key: Clutter.KEY_Escape, action: () => dialog.close()});
        dialog.addButton({label: 'Disconnect VPN', action: () => {
            dialog.close();
            if (this._view.connected) this._call('Disconnect');
        }}).add_style_class_name('destructive-action');
        this._indicator.menu.close();
        if (!dialog.open()) dialog.destroy();
    }

    async _call(method, config) {
        const cancel = this._cancel;
        try {
            await request(method, cancel, config);
            if (!cancel.is_cancelled()) this._refresh();
        } catch (error) {
            if (!cancel.is_cancelled()) Main.notify('VPN Remote Desktop', error.message);
        }
    }

    async _closeSelected() {
        const cancel = this._cancel;
        const id = machineIdFor(this._settings);
        try {
            try {
                await request('CloseDesktopById', cancel, new GLib.Variant('(s)', [id]));
            } catch (error) {
                if (!error.matches(Gio.DBusError, Gio.DBusError.UNKNOWN_METHOD)) throw error;
                await request('CloseDesktop', cancel);
            }
            if (!cancel.is_cancelled()) this._refresh();
        } catch (error) {
            if (!cancel.is_cancelled()) Main.notify('VPN Remote Desktop', error.message);
        }
    }

    _startConnection(method) {
        const config = method === 'OpenDesktopWithSettings' ? desktopConfigFrom(this._settings) : configFrom(this._settings);
        const issue = connectionIssue(method, config);
        if (issue) {
            Main.notify('VPN Remote Desktop', issue);
            this.openPreferences();
            return;
        }
        this._call(method, config);
    }

    _render() {
        const config = configFrom(this._settings);
        const view = sessionView(this._state, config);
        this._view = view;
        this._updatePreview();
        this._renderConnectMenu();
        const {connected, active, opening, busy, canLaunch} = view;
        const {vpn} = this._state;
        this._profiles.setSensitive(vpn === 'off' || vpn === 'connected');
        const issue = canLaunch && connectionIssue(view.method, config);
        const sharing = canLaunch && !issue ? sharingSummary(config) : '';
        const allReady = config.desktops.length > 0;
        const updates = [
            [this._sharing, 'visible', Boolean(sharing)],
            [this._sharing.label, 'text', sharing ? 'Next RDP session · ' + sharing : ''],
            [this._icon, 'icon_name', connected ? 'network-vpn-symbolic' : busy ? 'network-vpn-acquiring-symbolic' : 'network-vpn-disabled-symbolic'],
            [this._target.label, 'text', view.target || 'VPN Remote Desktop'],
            [this._status.label, 'text', `VPN · ${view.vpnText}\nRDP · ${view.rdpText}`],
            [this._message, 'visible', Boolean(view.detail)],
            [this._message.label, 'text', view.detail],
            [this._connectMenu, 'visible', true],
            [this._openAll, 'visible', (vpn === 'off' || connected) && !busy && allReady],
            [this._openAll.label, 'text', connected ? 'Connect RDP (all)' : 'Connect VPN + RDP (all)'],
            [this._showDesktop, 'visible', connected && active],
            [this._fullscreen, 'visible', connected && active],
            [this._close, 'visible', connected && (active || opening)],
            [this._close.label, 'text', view.closeLabel],
            [this._disconnect, 'visible', connected || busy],
            [this._disconnect.label, 'text', view.disconnectLabel],
        ];
        for (const [widget, property, value] of updates) {
            if (widget[property] !== value) widget[property] = value;
        }
    }

    disable() {
        this._cancel?.cancel();
        this._cancel = null;
        this._unexport?.();
        this._unexport = null;
        this._dialog?.destroy();
        this._preview?.clear();
        this._preview = null;
        this._effects?.destroy();
        this._effects = null;
        this._indicator?.destroy();
        this._indicator = null;
        this._settings = null;
        this._refresh = null;
    }
}
