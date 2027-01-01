import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

// Leave the menu open so the user can see the effect of this switch immediately.
const PreviewSwitch = GObject.registerClass(
class VpnRdpPreviewSwitch extends PopupMenu.PopupSwitchMenuItem {
    activate() {
        this.toggle();
    }
});

export class DesktopPreview {
    constructor(menu, settings, activate) {
        this._menu = menu;
        this._settings = settings;
        this._activate = activate;
        this._machines = new Map();
        this._selectedId = '';
        this._extras = new Map();
        this._toggle = new PreviewSwitch('Desktop preview', false);
        this._toggle.visible = false;
        this._toggle.connect('toggled', (_, enabled) => {
            if (enabled !== settings.get_boolean('desktop-preview'))
                settings.set_boolean('desktop-preview', enabled);
        });
        menu.addMenuItem(this._toggle);

        const selected = this._createItem('', false);
        this._item = selected.item;
        this._frame = selected.frame;
        this.item = this._item;
        this.frame = this._frame;
        this.clone = null;
        this._item.visible = false;
        this._item.accessible_name = 'Show remote desktop';
        menu.addMenuItem(this._item);
    }

    get _clone() {
        return this.clone;
    }

    _createItem(id, labelled) {
        const item = new PopupMenu.PopupBaseMenuItem({style_class: 'vpn-rdp-preview'});
        item.visible = false;
        const frame = new St.Bin({style_class: 'vpn-rdp-preview-frame',
            x_expand: true, clip_to_allocation: true});
        if (labelled) {
            const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL,
                x_expand: true, spacing: 6});
            const title = new St.Label({text: id, style_class: 'vpn-rdp-preview-title'});
            box.add_child(title);
            box.add_child(frame);
            item.add_child(box);
        } else {
            item.add_child(frame);
        }
        item.connect('activate', () => this._activate(id));
        return {item, frame};
    }

    setMachines(machines) {
        this._machines = new Map(machines.map(machine => [machine.id, machine]));
        this._selectedId = machines.find(machine => machine.selected)?.id ??
            this._settings.get_string('connection-name');
        for (const id of [...this._extras.keys()]) {
            if (!this._machines.has(id) || id === this._selectedId)
                this._removeExtra(id);
        }
    }

    _removeExtra(id) {
        const entry = this._extras.get(id);
        if (!entry) return;
        entry.clone?.destroy();
        entry.item.destroy();
        this._extras.delete(id);
    }

    _machineEnabled(id) {
        if (id === this._selectedId) return this._settings.get_boolean('desktop-preview');
        return this._machines.get(id)?.enabled ?? false;
    }

    update(state, actors) {
        const actorFor = typeof actors === 'function' ? actors : () => actors ?? null;
        const hidden = Main.sessionMode.isLocked || Main.sessionMode.isGreeter;
        const desktops = state.desktops ?? {
            [this._selectedId]: {state: state.rdp, pid: state.pid, target: state.target},
        };
        const available = id => {
            const desktop = desktops[id];
            const actor = desktop?.pid > 0 ? actorFor(desktop.pid) : null;
            return !hidden && state.vpn === 'connected' && desktop?.state === 'signed-in' &&
                actor?.get_meta_window()?.get_pid() === desktop.pid ? actor : null;
        };
        const selectedActor = available(this._selectedId);
        this._toggle.visible = Boolean(selectedActor);
        this._toggle.state = this._machineEnabled(this._selectedId);
        let usedSelected = false;
        const ids = new Set([...this._machines.keys(), ...Object.keys(desktops)]);
        for (const id of ids) {
            const actor = available(id);
            const show = Boolean(actor) && this._machineEnabled(id) && this._menu.isOpen;
            if (id === this._selectedId && !usedSelected) {
                if (!show) this._clearSelected();
                else this._show(actor, false);
                usedSelected = true;
                continue;
            }
            if (!id || id === this._selectedId) continue;
            const machine = this._machines.get(id);
            if (machine) {
                if (!show) this._clearExtra(id);
                else this._showExtra(id, actor);
            }
        }
        if (!usedSelected) this._clearSelected();
    }

    _show(actor, extra, id = '') {
        const target = extra ? this._extras.get(id) : this;
        if (!target) return;
        target.item.visible = true;
        if (target.clone?.source === actor) return;
        target.clone?.destroy();
        target.clone = this._createClone(actor, target);
    }

    _showExtra(id, actor) {
        let entry = this._extras.get(id);
        if (!entry) {
            const created = this._createItem(this._machines.get(id)?.name ?? id, true);
            entry = {...created, clone: null};
            this._extras.set(id, entry);
            this._menu.addMenuItem(entry.item);
        }
        if (!entry.item.visible || entry.clone?.source !== actor)
            this._show(actor, true, id);
    }

    _createClone(actor, target) {
        // Mirror only the tracked window, as in GNOME's window switcher. The
        // compositor owns the content. No screenshots, frame polling or IPC.
        const clone = new Clutter.Clone({source: actor, reactive: false,
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
            x_expand: true, y_expand: true});
        target.frame.child = clone;
        const theme = St.ThemeContext.get_for_stage(global.stage);
        const resize = () => {
            const [width, height] = actor.get_size();
            target.item.visible = width > 0 && height > 0;
            if (width <= 0 || height <= 0) return;
            const scale = Math.min(1, theme.scale_factor * 305 / width,
                theme.scale_factor * 172 / height);
            clone.set_size(Math.max(1, Math.round(width * scale)),
                Math.max(1, Math.round(height * scale)));
        };
        actor.connectObject('notify::allocation', resize, 'destroy', () => {
            if (target.frame.child === clone) target.frame.child = null;
        }, clone);
        theme.connectObject('notify::scale-factor', resize, clone);
        resize();
        return clone;
    }

    _clearEntry(target) {
        target.item.visible = false;
        target.clone?.destroy();
        target.clone = null;
        if (target.frame) target.frame.child = null;
    }

    _clearSelected() {
        this._clearEntry(this);
    }

    _clearExtra(id) {
        const entry = this._extras.get(id);
        if (!entry) return;
        this._clearEntry(entry);
        entry.item.visible = false;
    }

    clear() {
        this._clearSelected();
        for (const id of this._extras.keys()) this._clearExtra(id);
    }
}
