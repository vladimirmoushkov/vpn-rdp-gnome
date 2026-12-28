import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import {getKeyboardManager} from 'resource:///org/gnome/shell/misc/keyboardManager.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const outerWidth = 18;
const innerWidth = 9;
// GNOME owns these bindings. Never register or remove them with our schema.
const brightnessKeys = new Set(['screen-brightness-up', 'screen-brightness-down']);
const effectKeys = new Set(['window-glow', 'fullscreen-glow', 'fullscreen-controls', 'controls-edge', 'controls-offset']);
const altShiftOptions = new Set(['grp:alt_shift_toggle', 'grp:alt_shift_toggle_bidir',
    'grp:lalt_lshift_toggle', 'grp:ralt_rshift_toggle']);

function paintGlow(area, fullscreen) {
    const [width, height] = area.get_surface_size();
    const context = area.get_context();
    try {
        context.setFillRule(Cairo.FillRule.EVEN_ODD);
        const spread = Math.min(fullscreen ? innerWidth : outerWidth, Math.floor(Math.min(width, height) / 2));
        for (let depth = 0; depth < spread; depth++) {
            const offset = fullscreen ? depth : spread - depth - 1;
            const w = width - 2 * offset;
            const h = height - 2 * offset;
            context.rectangle(offset, offset, w, h);
            if (w > 2 && h > 2) context.rectangle(offset + 1, offset + 1, w - 2, h - 2);
            const strength = (1 - depth / spread) ** 2;
            context.setSourceRGBA(0.22, 0.67, 1, strength * (fullscreen ? 0.8 : 0.64));
            context.fill();
        }
    } finally {
        context.$dispose();
    }
}

function control(icon, action, label) {
    const button = new St.Button({child: new St.Icon({icon_name: icon, icon_size: 16}),
        accessible_name: label, style_class: 'vpn-rdp-window-button', can_focus: false});
    button.connect('clicked', action);
    return button;
}

export class WindowEffects {
    constructor(settings, windowChanged) {
        this._windowChanged = windowChanged;
        this._settings = settings;
        this._pid = 0;
        this._bindings = new Set();
        this._windowSignals = [];
        this._inputSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.input-sources'});
        this._keyboard = getKeyboardManager();
        this._remoteKeyboardFocus = false;
        this._keyboardOverride = new InjectionManager();
        const effects = this;
        // Mutter handles the XKB layout switch even when a Wayland client grabs shortcuts.
        this._keyboardOverride.overrideMethod(this._keyboard, '_buildOptionsString', original => function () {
            const options = original.call(this);
            return effects._remoteKeyboardFocus ? options.split(',')
                .filter(option => !altShiftOptions.has(option)).join(',') : options;
        });
        this._signals = [
            [global.display, global.display.connect('notify::focus-window', () => this._update())],
            [global.window_manager, global.window_manager.connect('map', () => this._pickWindow())],
            [global.window_manager, global.window_manager.connect('filter-keybinding', (_, binding) =>
                this._filterKeybinding(binding.get_name()))],
            [Main.overview, Main.overview.connect('showing', () => this._update())],
            [Main.overview, Main.overview.connect('hidden', () => this._update())],
            [settings, settings.connect('changed', (_, key) => { if (effectKeys.has(key)) this._update(); })],
        ];
    }

    setPid(pid) {
        // Changes to the profile's monitor choice apply to the next session.
        if (pid !== this._pid) this._multimon = pid > 0 && this._settings.get_boolean('multimon');
        this._pid = pid;
        this._pickWindow();
    }

    get desktopActor() {
        return this._isDesktopWindow(this._window) ? this._window.get_compositor_private() : null;
    }

    showDesktop(toggleFullscreen = false) {
        this._pickWindow();
        const window = this._window;
        if (!this._isDesktopWindow(window) || !window.get_workspace()) return false;
        if (window.minimized) window.unminimize();
        Main.activateWindow(window);
        if (toggleFullscreen) this._changeFullscreen(window);
        return true;
    }

    _isDesktopWindow(window) {
        return this._pid > 0 && window?.get_pid() === this._pid &&
            !window.get_transient_for() && window.get_window_type() === Meta.WindowType.NORMAL;
    }

    _pickWindow() {
        let selected = null;
        let area = 0;
        if (this._pid) {
            for (const actor of global.get_window_actors()) {
                const candidate = actor.get_meta_window();
                if (!this._isDesktopWindow(candidate)) continue;
                const frame = candidate.get_frame_rect();
                if (frame.width * frame.height > area) {
                    selected = candidate;
                    area = frame.width * frame.height;
                }
            }
        }
        if (selected === this._window) return;

        this._detachWindow();
        if (!selected) return;
        this._window = selected;
        const actor = selected.get_compositor_private();
        this._glow = new St.DrawingArea({name: 'vpn-rdp-glow', reactive: false, visible: false});
        this._glow.connect('repaint', drawing => paintGlow(drawing, this._fullscreen));
        this._glow.connect('destroy', () => this._glow = null);
        this._controls = new St.BoxLayout({name: 'vpn-rdp-fullscreen-controls',
            style_class: 'vpn-rdp-window-controls', reactive: true, visible: false});
        this._controls.connect('destroy', () => {
            this._controls = null;
            this._endDrag();
        });
        const handle = new St.Bin({child: new St.Icon({icon_name: 'list-drag-handle-symbolic', icon_size: 16}),
            accessible_name: 'Move full-screen controls', style_class: 'vpn-rdp-window-button', reactive: true});
        handle.connect('button-press-event', (_, event) => this._beginDrag(handle, event));
        handle.connect('captured-event', (_, event) => this._dragEvent(event));
        this._controls.add_child(handle);
        this._controls.add_child(control('view-restore-symbolic', () => this._toggleFullscreen(), 'Exit full screen'));
        this._controls.add_child(control('window-minimize-symbolic', () => this._minimize(), 'Minimize Remote Desktop'));
        actor.add_child(this._glow);
        actor.add_child(this._controls);
        this._windowSignals = ['position-changed', 'size-changed', 'notify::minimized', 'notify::resizeable']
            .map(signal => selected.connect(signal, () => this._update()));
        this._windowSignals.push(selected.connect('notify::fullscreen', () => this._fullscreenChanged()));
        this._windowSignals.push(selected.connect('unmanaged', () => {
            if (this._desktopWorkspace === global.display.get_workspace_manager().get_active_workspace())
                this._workspaceToReturnTo()?.activate(global.get_current_time());
            this._detachWindow();
        }));
        // A session that opens in full screen takes the monitor it was last
        // used on instead of always claiming the primary one.
        if (selected.is_fullscreen() && !this._multimon) {
            const remembered = this._settings.get_int('fullscreen-monitor');
            if (remembered >= 0 && remembered < global.display.get_n_monitors() &&
                remembered !== selected.get_monitor())
                selected.move_to_monitor(remembered);
        }
        this._windowChanged();
        if (selected.is_fullscreen()) this._fullscreenChanged();
        this._update();
    }

    _fullscreenChanged() {
        const window = this._window;
        const fullscreen = window.is_fullscreen();
        const manager = global.display.get_workspace_manager();
        const time = global.get_current_time();
        if (fullscreen && !this._desktopWorkspace) {
            this._rememberMonitor();
            // Keep the window on the monitor it is on. A dedicated desktop
            // workspace cannot isolate a window on another monitor when
            // workspaces follow the primary one, so only the primary monitor
            // gets the workspace swap.
            const isolate = !Meta.prefs_get_workspaces_only_on_primary() || window.is_on_primary_monitor();
            if (isolate && !window.is_on_all_workspaces()) {
                this._returnWorkspace = window.get_workspace();
                const activate = manager.get_active_workspace() === this._returnWorkspace;
                this._desktopWorkspace = manager.append_new_workspace(false, time);
                window.change_workspace(this._desktopWorkspace);
                if (activate) this._desktopWorkspace.activate_with_focus(window, time);
            }
        } else if (!fullscreen && this._desktopWorkspace) {
            const previous = this._workspaceToReturnTo();
            const activate = manager.get_active_workspace() === this._desktopWorkspace;
            this._desktopWorkspace = this._returnWorkspace = null;
            if (previous) {
                window.change_workspace(previous);
                if (activate) previous.activate_with_focus(window, time);
            }
        }
        this._update();
    }

    _rememberMonitor() {
        const window = this._window;
        if (this._multimon || !window?.is_fullscreen()) return;
        const monitor = window.get_monitor();
        if (monitor >= 0 && monitor !== this._settings.get_int('fullscreen-monitor'))
            this._settings.set_int('fullscreen-monitor', monitor);
    }

    _workspaceToReturnTo() {
        const manager = global.display.get_workspace_manager();
        const previous = this._returnWorkspace;
        if (previous && manager.get_workspace_by_index(previous.index()) === previous)
            return previous;
        const index = this._desktopWorkspace?.index() ?? 0;
        return index > 0 ? manager.get_workspace_by_index(index - 1) : null;
    }

    _focusedDesktop() {
        // SDL creates a separate normal window per monitor. The panel tracks
        // the largest one, but shortcuts must follow focus across them.
        const focused = global.display.focus_window;
        if (!this._multimon && focused !== this._window) return null;
        return this._isDesktopWindow(focused) && !focused.minimized && !Main.overview.visible ? focused : null;
    }

    _update() {
        const window = this._window;
        const focused = this._focusedDesktop();
        const remoteFocused = Boolean(focused);
        this._setRemoteKeyboardFocus(remoteFocused);
        this._setBindings(remoteFocused);
        this._rememberMonitor();
        if (!window || !this._glow || !this._controls) return;

        const fullscreen = window.is_fullscreen();
        const frame = window.get_frame_rect();
        const buffer = window.get_buffer_rect();
        const x = frame.x - buffer.x;
        const y = frame.y - buffer.y;
        const margin = fullscreen ? 0 : outerWidth;
        const showGlow = !window.minimized && this._settings.get_boolean(fullscreen ? 'fullscreen-glow' : 'window-glow');
        const geometry = `${fullscreen}:${frame.width}:${frame.height}`;
        if (this._glowGeometry !== geometry) {
            this._glowGeometry = geometry;
            this._fullscreen = fullscreen;
            this._glow.set_size(frame.width + 2 * margin, frame.height + 2 * margin);
            this._glow.queue_repaint();
        }
        this._glow.set_position(x - margin, y - margin);
        this._glow.visible = showGlow;
        // Windowed sessions use the standard Mutter title-bar buttons; the
        // floating controls only complement the borderless full-screen view.
        this._controls.visible = focused === window && fullscreen && this._settings.get_boolean('fullscreen-controls');
        if (this._controls.visible) this._positionControls(x, y, frame);
        else this._endDrag();
    }

    _positionControls(x, y, frame) {
        const position = this._drag?.position;
        const edge = position?.edge ?? this._settings.get_string('controls-edge');
        const vertical = edge !== 'top';
        this._controls.orientation = vertical ? Clutter.Orientation.VERTICAL : Clutter.Orientation.HORIZONTAL;
        const [, width] = this._controls.get_preferred_width(-1);
        const [, height] = this._controls.get_preferred_height(width);
        const track = Math.max(0, vertical ? frame.height - height : frame.width - width);
        let offset = this._settings.get_double('controls-offset');
        if (position) {
            const alongEdge = vertical ? position.y - this._drag.gripY : position.x - this._drag.gripX;
            offset = track ? Math.max(0, Math.min(1, alongEdge / track)) : 0;
            position.offset = offset;
        }
        const move = Math.round(track * offset);
        this._controls.set_position(x + (edge === 'right' ? frame.width - width : vertical ? 0 : move),
            y + (vertical ? move : 0));
    }

    _beginDrag(handle, event) {
        if (event.get_button() !== 1 || !this._window || this._drag) return Clutter.EVENT_PROPAGATE;
        const grab = global.stage.grab(handle);
        if (grab.is_revoked()) {
            grab.dismiss();
            return Clutter.EVENT_PROPAGATE;
        }
        const [startX, startY] = event.get_coords();
        const [controlsX, controlsY] = this._controls.get_transformed_position();
        const revoked = grab.connect('notify::revoked', () => {
            if (grab.is_revoked()) {
                this._endDrag();
                this._update();
            }
        });
        this._drag = {grab, revoked, startX, startY, gripX: startX - controlsX, gripY: startY - controlsY, position: null};
        return Clutter.EVENT_STOP;
    }

    _dragEvent(event) {
        if (!this._drag) return Clutter.EVENT_PROPAGATE;
        const type = event.type();
        if (type === Clutter.EventType.KEY_PRESS && event.get_key_symbol() === Clutter.KEY_Escape) {
            this._endDrag();
            this._update();
            return Clutter.EVENT_STOP;
        }
        const released = type === Clutter.EventType.BUTTON_RELEASE && event.get_button() === 1;
        if (type !== Clutter.EventType.MOTION && !released) return Clutter.EVENT_PROPAGATE;
        const [stageX, stageY] = event.get_coords();
        if (this._drag.position || Math.hypot(stageX - this._drag.startX, stageY - this._drag.startY) >= 4) {
            const frame = this._window.get_frame_rect();
            const x = Math.max(0, Math.min(frame.width, stageX - frame.x));
            const y = Math.max(0, Math.min(frame.height, stageY - frame.y));
            const right = frame.width - x;
            const sideZone = Math.min(24, frame.width / 4);
            const edge = right <= sideZone ? 'right' : x <= sideZone ? 'left' :
                y <= Math.min(x, right) ? 'top' : x <= right ? 'left' : 'right';
            this._drag.position = {edge, x, y};
            this._update();
        }
        if (released && this._drag) {
            const position = this._drag.position;
            this._endDrag();
            if (position) {
                this._settings.set_string('controls-edge', position.edge);
                this._settings.set_double('controls-offset', position.offset);
            }
            this._update();
        }
        return Clutter.EVENT_STOP;
    }

    _endDrag() {
        const drag = this._drag;
        this._drag = null;
        if (drag) {
            drag.grab.disconnect(drag.revoked);
            drag.grab.dismiss();
        }
    }

    _toggleFullscreen() {
        const window = this._focusedDesktop();
        if (window) this._changeFullscreen(window);
    }

    _changeFullscreen(window) {
        // SDL can change state during setup and teardown. Only remember
        // explicit actions from our shortcut, menu or full-screen controls.
        const enter = !window.is_fullscreen();
        if (!enter) window.unmake_fullscreen();
        else window.make_fullscreen();
        if (window.is_fullscreen() === enter && !this._multimon)
            this._settings.set_boolean('fullscreen', enter);
    }

    _minimize() {
        const window = this._focusedDesktop();
        if (!window) return;
        window.minimize();
        if (window === this._window &&
            this._desktopWorkspace === global.display.get_workspace_manager().get_active_workspace())
            this._workspaceToReturnTo()?.activate(global.get_current_time());
    }

    // True suppresses Mutter's shortcut action so the focused client gets the key.
    _filterKeybinding(name) {
        return this._remoteKeyboardFocus && Main.actionMode === Shell.ActionMode.NORMAL &&
            !this._bindings.has(name) && !brightnessKeys.has(name);
    }

    _setBindings(focused) {
        if (focused && this._bindings.size === 0) {
            const actions = {
                'rdp-toggle-fullscreen': () => this._toggleFullscreen(),
                'rdp-minimize': () => this._minimize(),
            };
            for (const [name, action] of Object.entries(actions)) {
                if (Main.wm.addKeybinding(name, this._settings, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                    Shell.ActionMode.NORMAL, action)) this._bindings.add(name);
            }
        } else if (!focused) {
            for (const name of this._bindings) Main.wm.removeKeybinding(name);
            this._bindings.clear();
        }
    }

    _setRemoteKeyboardFocus(focused) {
        if (this._remoteKeyboardFocus === focused) return;
        this._remoteKeyboardFocus = focused;
        if (this._inputSettings.get_strv('xkb-options').some(option => altShiftOptions.has(option)))
            this._keyboard.reapply();
    }

    _detachWindow() {
        this._endDrag();
        this._setBindings(false);
        this._setRemoteKeyboardFocus(false);
        for (const id of this._windowSignals) this._window.disconnect(id);
        this._windowSignals = [];
        this._window = null;
        this._windowChanged();
        this._desktopWorkspace = this._returnWorkspace = null;
        this._glow?.destroy();
        this._controls?.destroy();
        this._glow = this._controls = null;
        this._glowGeometry = null;
    }

    destroy() {
        this._detachWindow();
        this._keyboardOverride.clear();
        for (const [object, id] of this._signals) object.disconnect(id);
        this._signals = [];
    }
}
