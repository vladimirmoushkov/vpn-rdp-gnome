import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {configFrom, connectionIssue, desktopConfigFrom, desktopLabel, request} from './connection.js';
import {WindowEffects} from './window-effects.js';

export default class VpnRdpGnome extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._effects = new WindowEffects(this._settings);
        this._cancel = new Gio.Cancellable();
        this._indicator = new PanelMenu.Button(0, 'VPN Remote Desktop');
        this._icon = new St.Icon({icon_name: 'network-vpn-disabled-symbolic', style_class: 'system-status-icon'});
        this._indicator.add_child(this._icon);
        const menu = this._indicator.menu;
        this._status = new PopupMenu.PopupMenuItem('VPN disconnected', {reactive: false, can_focus: false});
        this._status.label.clutter_text.set_line_wrap(true);
        this._status.label.set_width(305);
        menu.addMenuItem(this._status);
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._connect = menu.addAction('Connect VPN', () => this._startConnection('Connect'));
        this._disconnect = menu.addAction('Disconnect VPN', () => this._call('Disconnect'));
        this._open = menu.addAction('Connect RDP', () => {
            this._startConnection(this._vpn === 'connected' ? 'OpenDesktopWithSettings' : 'ConnectAndOpenDesktop');
        });
        this._open.label.clutter_text.set_line_wrap(true);
        this._open.label.set_width(305);
        this._settings.connectObject('changed', () => this._updateOpenLabel(), this._indicator);
        this._close = menu.addAction('Close Remote Desktop', () => this._call('CloseDesktop'));
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction('Preferences', () => this.openPreferences(), 'emblem-system-symbolic');
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        this._show('', '', 'VPN disconnected');
        this._statusErrorLogged = false;
        this._refresh();
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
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

    _updateOpenLabel() {
        const target = desktopLabel(desktopConfigFrom(this._settings));
        const action = this._vpn === 'connected' ? 'Connect RDP' : 'Connect VPN + RDP';
        const label = target ? `${action} · ${target}` : action;
        if (this._open.label.text !== label) this._open.label.text = label;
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

    async _refresh() {
        const cancel = this._cancel;
        if (!cancel || this._refreshing === cancel) return;
        this._refreshing = cancel;
        try {
            const [vpn, rdp, message] = await request('GetStatus', cancel);
            if (cancel.is_cancelled()) return;
            this._statusErrorLogged = false;
            this._show(vpn, rdp, message);
            const active = rdp === 'open' || rdp === 'signed-in';
            const [pid] = active ? await request('GetWindowPid', cancel).catch(() => [0]) : [0];
            if (!cancel.is_cancelled()) this._effects.setPid(pid);
        } catch (error) {
            if (!cancel.is_cancelled()) {
                if (!this._statusErrorLogged) {
                    console.error('VPN Remote Desktop status refresh failed:', error.message);
                    this._statusErrorLogged = true;
                }
                this._effects.setPid(0);
                this._show('', '', 'VPN service unavailable');
            }
        } finally {
            if (this._refreshing === cancel) this._refreshing = null;
        }
    }

    // Polling repaints nothing unless the state really changed, so the menu
    // stays steady between steps instead of jumping on every refresh.
    _show(vpn, rdp, message) {
        this._vpn = vpn;
        this._updateOpenLabel();
        const connected = vpn === 'connected';
        const busy = vpn === 'connecting' || vpn === 'disconnecting' || vpn === 'recovering';
        const desktop = rdp === 'open' || rdp === 'signed-in';
        const opening = rdp === 'opening';
        const updates = [
            [this._icon, 'icon_name', connected ? 'network-vpn-symbolic' : busy ? 'network-vpn-acquiring-symbolic' : 'network-vpn-disabled-symbolic'],
            [this._status.label, 'text', message || 'VPN disconnected'],
            [this._connect, 'visible', vpn === 'off'],
            [this._disconnect, 'visible', connected || vpn === 'connecting' || vpn === 'recovering'],
            [this._disconnect.label, 'text', connected ? 'Disconnect VPN' : vpn === 'recovering' ? 'Cancel VPN recovery' : 'Cancel VPN sign-in'],
            [this._open, 'visible', (connected || vpn === 'off') && !desktop && !opening],
            [this._close, 'visible', connected && (desktop || opening)],
            [this._close.label, 'text', opening ? 'Cancel RDP sign-in' : 'Close Remote Desktop'],
        ];
        for (const [widget, property, value] of updates) {
            if (widget[property] !== value)
                widget[property] = value;
        }
    }

    disable() {
        if (this._timer) GLib.source_remove(this._timer);
        this._timer = 0;
        this._cancel?.cancel();
        this._cancel = null;
        this._effects?.destroy();
        this._effects = null;
        this._indicator?.destroy();
        this._indicator = null;
        this._settings = null;
    }
}
