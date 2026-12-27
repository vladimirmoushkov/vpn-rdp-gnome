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
        this._toggle = new PreviewSwitch('Desktop preview', false);
        this._toggle.visible = false;
        this._toggle.connect('toggled', (_, enabled) => {
            if (enabled !== settings.get_boolean('desktop-preview'))
                settings.set_boolean('desktop-preview', enabled);
        });
        menu.addMenuItem(this._toggle);

        this._item = new PopupMenu.PopupBaseMenuItem({style_class: 'vpn-rdp-preview'});
        this._item.visible = false;
        this._item.accessible_name = 'Show remote desktop';
        this._frame = new St.Bin({style_class: 'vpn-rdp-preview-frame',
            x_expand: true, clip_to_allocation: true});
        this._item.add_child(this._frame);
        this._item.connect('activate', activate);
        menu.addMenuItem(this._item);
    }

    update(state, actor) {
        const enabled = this._settings.get_boolean('desktop-preview');
        const available = !Main.sessionMode.isLocked && !Main.sessionMode.isGreeter &&
            state.vpn === 'connected' && state.rdp === 'signed-in' && state.pid > 0 &&
            actor?.get_meta_window()?.get_pid() === state.pid;
        this._toggle.visible = available;
        this._toggle.state = enabled;
        if (!available || !enabled || !this._menu.isOpen) {
            this.clear();
            return;
        }
        if (this._clone?.source === actor) return;
        this.clear();

        // Mirror only the tracked window, as in GNOME's window switcher. The
        // compositor owns the content. No screenshots, frame polling or IPC.
        const clone = new Clutter.Clone({source: actor, reactive: false,
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
            x_expand: true, y_expand: true});
        this._clone = clone;
        this._frame.child = clone;
        const theme = St.ThemeContext.get_for_stage(global.stage);
        const resize = () => {
            const [width, height] = actor.get_size();
            this._item.visible = width > 0 && height > 0;
            if (!this._item.visible) return;
            const scale = Math.min(1, theme.scale_factor * 305 / width, theme.scale_factor * 172 / height);
            clone.set_size(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
        };
        actor.connectObject('notify::allocation', resize, 'destroy', () => this.clear(), clone);
        theme.connectObject('notify::scale-factor', resize, clone);
        resize();
    }

    clear() {
        this._item.visible = false;
        this._clone?.destroy();
        this._clone = null;
    }
}
