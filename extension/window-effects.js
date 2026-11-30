import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const outerWidth = 18;
const innerWidth = 9;
const bindings = ['rdp-toggle-fullscreen', 'rdp-minimize'];
const effectKeys = new Set(['window-glow', 'fullscreen-glow', 'fullscreen-controls', 'controls-edge', 'controls-offset']);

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
    constructor(settings) {
        this._settings = settings;
        this._pid = 0;
        this._bindings = new Set();
        this._windowSignals = [];
        this._signals = [
            [global.display, global.display.connect('notify::focus-window', () => this._update())],
            [global.window_manager, global.window_manager.connect('map', () => this._pickWindow())],
            [Main.overview, Main.overview.connect('showing', () => this._update())],
            [Main.overview, Main.overview.connect('hidden', () => this._update())],
            [settings, settings.connect('changed', (_, key) => { if (effectKeys.has(key)) this._update(); })],
        ];
    }

    setPid(pid) {
        this._pid = pid;
        this._pickWindow();
    }

    _pickWindow() {
        let selected = null;
        let area = 0;
        if (this._pid) {
            for (const actor of global.get_window_actors()) {
                const candidate = actor.get_meta_window();
                if (!candidate || candidate.get_pid() !== this._pid || candidate.get_transient_for() ||
                    candidate.get_window_type() !== Meta.WindowType.NORMAL)
                    continue;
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
        this._controls.add_child(control('window-minimize-symbolic', () => this._window?.minimize(), 'Minimize Remote Desktop'));
        actor.add_child(this._glow);
        actor.add_child(this._controls);
        this._windowSignals = ['position-changed', 'size-changed', 'notify::fullscreen', 'notify::minimized']
            .map(signal => selected.connect(signal, () => this._update()));
        this._windowSignals.push(selected.connect('unmanaged', () => this._detachWindow()));
        this._update();
    }

    _update() {
        const window = this._window;
        const focused = Boolean(window && this._controls && !window.minimized &&
            !Main.overview.visible && global.display.focus_window === window);
        this._setBindings(focused);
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
        this._controls.visible = focused && fullscreen && this._settings.get_boolean('fullscreen-controls');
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
            const edge = y <= Math.min(x, right) ? 'top' : x <= right ? 'left' : 'right';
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
        if (!this._window || global.display.focus_window !== this._window) return;
        if (this._window.is_fullscreen()) this._window.unmake_fullscreen();
        else this._window.make_fullscreen();
    }

    _setBindings(focused) {
        if (focused && this._bindings.size === 0) {
            const actions = [() => this._toggleFullscreen(), () => {
                if (this._window && global.display.focus_window === this._window) this._window.minimize();
            }];
            bindings.forEach((name, index) => {
                if (Main.wm.addKeybinding(name, this._settings, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                    Shell.ActionMode.NORMAL, actions[index])) this._bindings.add(name);
            });
        } else if (!focused) {
            for (const name of this._bindings) Main.wm.removeKeybinding(name);
            this._bindings.clear();
        }
    }

    _detachWindow() {
        this._endDrag();
        this._setBindings(false);
        for (const id of this._windowSignals) this._window.disconnect(id);
        this._windowSignals = [];
        this._window = null;
        this._glow?.destroy();
        this._controls?.destroy();
        this._glow = this._controls = null;
        this._glowGeometry = null;
    }

    destroy() {
        this._detachWindow();
        for (const [object, id] of this._signals) object.disconnect(id);
        this._signals = [];
    }
}
