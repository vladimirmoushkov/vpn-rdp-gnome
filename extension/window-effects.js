import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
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

function targetState(id, pid, multimon) {
    return {
        id,
        pid,
        multimon: Boolean(multimon),
        window: null,
        glow: null,
        controls: null,
        windowSignals: [],
        desktopWorkspace: null,
        returnWorkspace: null,
        glowGeometry: null,
        fullscreen: false,
        fullscreenAfterMaximize: 0,
    };
}

export class WindowEffects {
    constructor(settings, windowChanged) {
        this._windowChanged = windowChanged;
        this._settings = settings;
        this._targets = new Map();
        this._bindings = new Set();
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
            [global.window_manager, global.window_manager.connect('map', () => this._pickAll())],
            [global.window_manager, global.window_manager.connect('filter-keybinding', (_, binding) =>
                this._filterKeybinding(binding.get_name()))],
            [Main.overview, Main.overview.connect('showing', () => this._update())],
            [Main.overview, Main.overview.connect('hidden', () => this._update())],
            [settings, settings.connect('changed', (_, key) => { if (effectKeys.has(key)) this._update(); })],
        ];
    }

    setPid(pid) {
        // Compatibility for single-desktop callers and the preview test.
        const desktops = new Map();
        if (pid > 0)
            desktops.set('', {pid, multimon: this._settings.get_boolean('multimon')});
        this.setDesktops(desktops);
    }

    setDesktops(desktops) {
        for (const [id, target] of [...this._targets]) {
            const info = desktops.get(id);
            if (!info || info.pid !== target.pid) {
                this._detachTarget(target);
                this._targets.delete(id);
            }
        }
        for (const [id, info] of desktops) {
            let target = this._targets.get(id);
            if (!target) {
                target = targetState(id, info.pid, info.multimon);
                this._targets.set(id, target);
            } else {
                target.multimon = Boolean(info.multimon);
            }
            this._pickWindow(target);
        }
        this._windowChanged();
        this._update();
    }

    _primaryTarget() {
        const focused = global.display.focus_window;
        const focusedTarget = [...this._targets.values()].find(target => target.window === focused);
        return focusedTarget ?? [...this._targets.values()].find(target => target.window) ?? null;
    }

    _targetForWindow(window) {
        return [...this._targets.values()].find(target => target.window === window) ?? null;
    }

    _targetForPid(pid) {
        return [...this._targets.values()].find(target => target.pid === pid && target.window) ?? null;
    }

    get desktopActor() {
        const target = this._primaryTarget();
        return target?.window?.get_compositor_private() ?? null;
    }

    desktopActorForPid(pid) {
        return this._targetForPid(pid)?.window?.get_compositor_private() ?? null;
    }

    get _window() {
        return this._primaryTarget()?.window ?? null;
    }

    get _controls() {
        return this._primaryTarget()?.controls ?? null;
    }

    get _desktopWorkspace() {
        const target = this._primaryTarget();
        return target?.desktopWorkspace ??
            [...this._targets.values()].find(item => item.desktopWorkspace)?.desktopWorkspace ?? null;
    }

    showDesktop(machineId, toggleFullscreen = false) {
        if (typeof machineId === 'boolean' || machineId === undefined) {
            toggleFullscreen = Boolean(machineId);
            machineId = null;
        }
        const target = machineId !== null ? this._targets.get(machineId) : this._primaryTarget();
        if (!target) return false;
        this._pickWindow(target);
        const window = target.window;
        if (!window || !this._isDesktopWindow(window, target.pid) || !window.get_workspace()) return false;
        if (window.minimized) window.unminimize();
        Main.activateWindow(window);
        if (toggleFullscreen) this._changeFullscreen(window);
        return true;
    }

    _isDesktopWindow(window, pid) {
        return pid > 0 && window?.get_pid() === pid &&
            !window.get_transient_for() && window.get_window_type() === Meta.WindowType.NORMAL;
    }

    _pickAll() {
        for (const target of this._targets.values()) this._pickWindow(target);
        this._windowChanged();
        this._update();
    }

    _pickWindow(target) {
        let selected = null;
        let area = 0;
        if (target.pid) {
            for (const actor of global.get_window_actors()) {
                const candidate = actor.get_meta_window();
                if (!this._isDesktopWindow(candidate, target.pid)) continue;
                const frame = candidate.get_frame_rect();
                if (frame.width * frame.height > area) {
                    selected = candidate;
                    area = frame.width * frame.height;
                }
            }
        }
        if (selected === target.window) return;

        this._detachAttachment(target);
        if (!selected) return;
        target.window = selected;
        const actor = selected.get_compositor_private();
        target.glow = new St.DrawingArea({name: 'vpn-rdp-glow', reactive: false, visible: false});
        target.glow.connect('repaint', drawing => paintGlow(drawing, target.fullscreen));
        target.glow.connect('destroy', () => { target.glow = null; });
        target.controls = new St.BoxLayout({name: 'vpn-rdp-fullscreen-controls',
            style_class: 'vpn-rdp-window-controls', reactive: true, visible: false});
        target.controls.connect('destroy', () => {
            target.controls = null;
            this._endDrag(target);
        });
        const handle = new St.Bin({child: new St.Icon({icon_name: 'list-drag-handle-symbolic', icon_size: 16}),
            accessible_name: 'Move full-screen controls', style_class: 'vpn-rdp-window-button', reactive: true});
        handle.connect('button-press-event', (_, event) => this._beginDrag(target, handle, event));
        handle.connect('captured-event', (_, event) => this._dragEvent(event));
        target.controls.add_child(handle);
        target.controls.add_child(control('view-restore-symbolic', () =>
            this._toggleFullscreenFor(target), 'Exit full screen'));
        target.controls.add_child(control('window-minimize-symbolic', () =>
            this._minimizeFor(target), 'Minimize Remote Desktop'));
        actor.add_child(target.glow);
        actor.add_child(target.controls);
        target.windowSignals = ['position-changed', 'size-changed', 'notify::minimized', 'notify::resizeable']
            .map(signal => selected.connect(signal, () => this._update()));
        target.windowSignals.push(selected.connect('notify::maximized-horizontally', () =>
            this._maximizeChanged(target)));
        target.windowSignals.push(selected.connect('notify::maximized-vertically', () =>
            this._maximizeChanged(target)));
        target.windowSignals.push(selected.connect('notify::fullscreen', () => this._fullscreenChanged(target)));
        target.windowSignals.push(selected.connect('unmanaged', () => {
            if (target.desktopWorkspace === global.display.get_workspace_manager().get_active_workspace())
                this._workspaceToReturnTo(target)?.activate(global.get_current_time());
            this._detachTarget(target);
            this._targets.delete(target.id);
            this._windowChanged();
        }));
        // A session that opens in full screen takes the monitor it was last
        // used on instead of always claiming the primary one.
        if (selected.is_fullscreen() && !target.multimon) {
            const remembered = this._settings.get_int('fullscreen-monitor');
            if (remembered >= 0 && remembered < global.display.get_n_monitors() &&
                remembered !== selected.get_monitor())
                selected.move_to_monitor(remembered);
        }
        this._windowChanged();
        if (selected.is_fullscreen()) this._fullscreenChanged(target);
        this._update();
    }

    _maximizeChanged(target) {
        const window = target.window;
        // The title-bar maximize button (and double-click) opens the dedicated
        // full-screen workspace instead of filling the current workspace.
        if (!window || target.fullscreenAfterMaximize || target.multimon ||
            window.is_fullscreen() || !window.is_maximized())
            return;
        // Mutter queues unmaximize and fullscreen requests; wait for the
        // unmaximize to settle before entering full screen.
        window.unmaximize();
        target.fullscreenAfterMaximize = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            target.fullscreenAfterMaximize = 0;
            if (target.window === window && !window.is_maximized() &&
                !window.is_fullscreen() && !target.multimon)
                this._changeFullscreen(window);
            return GLib.SOURCE_REMOVE;
        });
    }

    _fullscreenChanged(target) {
        const window = target.window;
        if (!window) return;
        const fullscreen = window.is_fullscreen();
        const manager = global.display.get_workspace_manager();
        const time = global.get_current_time();
        if (fullscreen && !target.desktopWorkspace) {
            this._rememberMonitor(target);
            // Keep the window on the monitor it is on. A dedicated desktop
            // workspace cannot isolate a window on another monitor when
            // workspaces follow the primary one, so only the primary monitor
            // gets the workspace swap.
            const isolate = !Meta.prefs_get_workspaces_only_on_primary() || window.is_on_primary_monitor();
            if (isolate && !window.is_on_all_workspaces()) {
                target.returnWorkspace = window.get_workspace();
                const activate = manager.get_active_workspace() === target.returnWorkspace;
                target.desktopWorkspace = manager.append_new_workspace(false, time);
                window.change_workspace(target.desktopWorkspace);
                if (activate) target.desktopWorkspace.activate_with_focus(window, time);
            }
        } else if (!fullscreen && target.desktopWorkspace) {
            const previous = this._workspaceToReturnTo(target);
            const activate = manager.get_active_workspace() === target.desktopWorkspace;
            target.desktopWorkspace = target.returnWorkspace = null;
            if (previous) {
                window.change_workspace(previous);
                if (activate) previous.activate_with_focus(window, time);
            }
        }
        this._update();
    }

    _rememberMonitor(target) {
        const window = target.window;
        if (target.multimon || !window?.is_fullscreen()) return;
        const monitor = window.get_monitor();
        if (monitor >= 0 && monitor !== this._settings.get_int('fullscreen-monitor'))
            this._settings.set_int('fullscreen-monitor', monitor);
    }

    _workspaceToReturnTo(target) {
        const manager = global.display.get_workspace_manager();
        const previous = target.returnWorkspace;
        if (previous && manager.get_workspace_by_index(previous.index()) === previous)
            return previous;
        const index = target.desktopWorkspace?.index() ?? 0;
        return index > 0 ? manager.get_workspace_by_index(index - 1) : null;
    }

    _focusedDesktop() {
        const focused = global.display.focus_window;
        if (!focused || focused.minimized || Main.overview.visible) return null;
        const target = [...this._targets.values()].find(item => item.window &&
            item.pid === focused.get_pid() && (item.multimon || item.window === focused));
        return target ? focused : null;
    }

    _update() {
        const focused = this._focusedDesktop();
        const remoteFocused = Boolean(focused);
        this._setRemoteKeyboardFocus(remoteFocused);
        this._setBindings(remoteFocused);
        for (const target of this._targets.values()) {
            this._rememberMonitor(target);
            const window = target.window;
            if (!window || !target.glow || !target.controls) continue;
            const fullscreen = window.is_fullscreen();
            const frame = window.get_frame_rect();
            const buffer = window.get_buffer_rect();
            const x = frame.x - buffer.x;
            const y = frame.y - buffer.y;
            const margin = fullscreen ? 0 : outerWidth;
            const showGlow = !window.minimized && this._settings.get_boolean(fullscreen ? 'fullscreen-glow' : 'window-glow');
            const geometry = `${fullscreen}:${frame.width}:${frame.height}`;
            if (target.glowGeometry !== geometry) {
                target.glowGeometry = geometry;
                target.fullscreen = fullscreen;
                target.glow.set_size(frame.width + 2 * margin, frame.height + 2 * margin);
                target.glow.queue_repaint();
            }
            target.glow.set_position(x - margin, y - margin);
            target.glow.visible = showGlow;
            // Windowed sessions use the standard Mutter title-bar buttons; the
            // floating controls only complement the borderless full-screen view.
            target.controls.visible = focused === window && fullscreen &&
                this._settings.get_boolean('fullscreen-controls');
            if (target.controls.visible) this._positionControls(target, x, y, frame);
            else this._endDrag(target);
        }
    }

    _positionControls(target, x, y, frame) {
        const position = this._drag?.target === target ? this._drag.position : null;
        const edge = position?.edge ?? this._settings.get_string('controls-edge');
        const vertical = edge !== 'top';
        target.controls.orientation = vertical ? Clutter.Orientation.VERTICAL : Clutter.Orientation.HORIZONTAL;
        const [, width] = target.controls.get_preferred_width(-1);
        const [, height] = target.controls.get_preferred_height(width);
        const track = Math.max(0, vertical ? frame.height - height : frame.width - width);
        let offset = this._settings.get_double('controls-offset');
        if (position) {
            const alongEdge = vertical ? position.y - this._drag.gripY : position.x - this._drag.gripX;
            offset = track ? Math.max(0, Math.min(1, alongEdge / track)) : 0;
            position.offset = offset;
        }
        const move = Math.round(track * offset);
        target.controls.set_position(x + (edge === 'right' ? frame.width - width : vertical ? 0 : move),
            y + (vertical ? move : 0));
    }

    _beginDrag(target, handle, event) {
        if (event.get_button() !== 1 || !target.window || this._drag) return Clutter.EVENT_PROPAGATE;
        const grab = global.stage.grab(handle);
        if (grab.is_revoked()) {
            grab.dismiss();
            return Clutter.EVENT_PROPAGATE;
        }
        const [startX, startY] = event.get_coords();
        const [controlsX, controlsY] = target.controls.get_transformed_position();
        const revoked = grab.connect('notify::revoked', () => {
            if (grab.is_revoked()) {
                this._endDrag(target);
                this._update();
            }
        });
        this._drag = {target, grab, revoked, startX, startY,
            gripX: startX - controlsX, gripY: startY - controlsY, position: null};
        return Clutter.EVENT_STOP;
    }

    _dragEvent(event) {
        if (!this._drag) return Clutter.EVENT_PROPAGATE;
        const type = event.type();
        if (type === Clutter.EventType.KEY_PRESS && event.get_key_symbol() === Clutter.KEY_Escape) {
            this._endDrag(this._drag.target);
            this._update();
            return Clutter.EVENT_STOP;
        }
        const released = type === Clutter.EventType.BUTTON_RELEASE && event.get_button() === 1;
        if (type !== Clutter.EventType.MOTION && !released) return Clutter.EVENT_PROPAGATE;
        const [stageX, stageY] = event.get_coords();
        const target = this._drag.target;
        if (this._drag.position || Math.hypot(stageX - this._drag.startX, stageY - this._drag.startY) >= 4) {
            const frame = target.window.get_frame_rect();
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
            this._endDrag(target);
            if (position) {
                this._settings.set_string('controls-edge', position.edge);
                this._settings.set_double('controls-offset', position.offset);
            }
            this._update();
        }
        return Clutter.EVENT_STOP;
    }

    _endDrag(target = null) {
        const drag = this._drag;
        if (!drag || (target && drag.target !== target)) return;
        this._drag = null;
        drag.grab.disconnect(drag.revoked);
        drag.grab.dismiss();
    }

    _toggleFullscreen() {
        const window = this._focusedDesktop();
        if (window) this._changeFullscreen(window);
    }

    _toggleFullscreenFor(target) {
        if (target.window) this._changeFullscreen(target.window);
    }

    _changeFullscreen(window) {
        // SDL can change state during setup and teardown. Only remember
        // explicit actions from our shortcut, menu or full-screen controls.
        const enter = !window.is_fullscreen();
        if (!enter) window.unmake_fullscreen();
        else window.make_fullscreen();
        const target = this._targetForWindow(window);
        if (window.is_fullscreen() === enter && !(target?.multimon ?? false))
            this._settings.set_boolean('fullscreen', enter);
    }

    _minimize() {
        const window = this._focusedDesktop();
        if (window) this._minimizeFor(this._targetForWindow(window));
    }

    _minimizeFor(target) {
        const window = target?.window;
        if (!window) return;
        window.minimize();
        if (target.desktopWorkspace === global.display.get_workspace_manager().get_active_workspace())
            this._workspaceToReturnTo(target)?.activate(global.get_current_time());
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

    _detachAttachment(target) {
        if (target.fullscreenAfterMaximize) {
            GLib.source_remove(target.fullscreenAfterMaximize);
            target.fullscreenAfterMaximize = 0;
        }
        this._endDrag(target);
        if (target.window) {
            for (const id of target.windowSignals) target.window.disconnect(id);
        }
        target.windowSignals = [];
        target.window = null;
        target.desktopWorkspace = target.returnWorkspace = null;
        target.glowGeometry = null;
        target.glow?.destroy();
        target.controls?.destroy();
        target.glow = target.controls = null;
    }

    _detachTarget(target) {
        this._detachAttachment(target);
    }

    _detachWindow() {
        for (const target of this._targets.values()) this._detachTarget(target);
        this._targets.clear();
        this._setBindings(false);
        this._setRemoteKeyboardFocus(false);
        this._windowChanged();
    }

    destroy() {
        this._detachWindow();
        this._keyboardOverride.clear();
        for (const [object, id] of this._signals) object.disconnect(id);
        this._signals = [];
    }
}
