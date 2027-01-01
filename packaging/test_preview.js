// Installed over the extension entry point only in the isolated test Shell.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import Extension from './installed.js';
import {desktopConfigFrom} from './connection.js';

if (GLib.getenv('VPN_RDP_PREVIEW_TEST') !== '1' || GLib.getenv('GSETTINGS_BACKEND') !== 'keyfile' ||
    GLib.getenv('WAYLAND_DISPLAY') !== 'test-vpn')
    throw new Error('Run using packaging/test_preview.sh');

function assert(value, message) {
    if (!value) throw new Error(message);
}

function pause(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

async function until(test, message) {
    for (let n = 0; n < 100; n++) {
        if (test()) return;
        await pause(50);
    }
    throw new Error(message);
}

export default class TestPreview extends Extension {
    enable() {
        super.enable();
        this._test().then(() => console.log('Desktop preview passed'))
            .catch(error => console.error('Desktop preview failed', error.message, error.stack));
    }

    async _test() {
        assert(global.backend.is_headless(), 'Virtual keys require a headless Shell');
        // Launch from the isolated compositor so the client gets its private
        // XWayland display and never inherits the real desktop's DISPLAY.
        const backend = GLib.getenv('VPN_RDP_TEST_BACKEND');
        const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
        launcher.setenv('GDK_BACKEND', backend, true);
        if (backend === 'x11') {
            assert(GLib.getenv('DISPLAY'), 'Missing test XWayland');
            launcher.setenv('GTK_CSD', '0', true);
        }
        const child = launcher.spawnv(['gjs', '-m', this.path + '/preview-window.js']);
        const menu = this._indicator.menu;
        const preview = this._preview;
        await until(() => this._effects.desktopActor && this._state.rdp === 'signed-in',
            'No signed-in test window');
        const actor = this._effects.desktopActor;
        const win = actor.get_meta_window();
        assert(win.get_title() === 'Test desktop', 'Unexpected window');
        Main.overview.hide();
        const effects = this._effects;
        await until(() => effects._filterKeybinding('switch-applications'), 'Alt+Tab stayed local');
        assert(effects._bindings.size === 2, 'Expected exactly two extension shortcuts');
        for (const name of ['rdp-toggle-fullscreen', 'rdp-minimize', 'screen-brightness-up', 'screen-brightness-down'])
            assert(!effects._filterKeybinding(name), name + ' should stay local');
        assert(this._settings.get_strv('rdp-toggle-fullscreen').join() === '<Ctrl><Shift>f' &&
            this._settings.get_strv('rdp-minimize').join() === '<Ctrl><Shift>m', 'Wrong shortcut defaults');
        const config = desktopConfigFrom(this._settings);
        assert(config.windowScale === 1 && config.windowSize.join() === '1088,680',
            'Panel did not size the desktop for the virtual monitor');
        await this._testShortcuts(win);
        await this._testFullscreenMonitor(win);
        menu.open({animate: false});
        await until(() => preview._clone?.mapped, 'Default preview did not appear');
        assert(preview._toggle.visible && preview._toggle.state, 'Preview should default on');
        preview._toggle.activate();
        assert(!preview._clone && !this._settings.get_boolean('desktop-preview'),
            'Turning preview off from the menu failed');
        preview._toggle.activate();
        await until(() => preview._clone?.mapped, 'Turning preview on from the menu failed');
        assert(preview._clone.source === actor, 'Wrong preview source');
        const checkSize = () => {
            const [w, h] = preview._clone.get_size();
            const [sw, sh] = actor.get_size();
            return w > 0 && h > 0 && w <= 305 && h <= 172 && Math.abs(w - h * sw / sh) < 2;
        };
        assert(checkSize(), 'Source aspect ratio lost');
        preview.update({...this._state, vpn: 'off'}, actor);
        assert(!preview._clone && !preview._toggle.visible, 'Disconnected desktop still visible');
        this._updatePreview();
        preview.update({...this._state, rdp: 'opening'}, actor);
        assert(!preview._clone, 'Sign-in must not be previewed');
        this._updatePreview();
        preview.update({...this._state, pid: this._state.pid + 1}, actor);
        assert(!preview._clone, 'Wrong process accepted');
        this._updatePreview();
        assert(preview._clone, 'Preview failed to return');
        this._settings.set_boolean('desktop-preview', false);
        assert(!preview._clone, 'Turning off preview retained the clone');
        this._settings.set_boolean('desktop-preview', true);
        menu.close({animate: false});
        assert(!preview._clone, 'Closing menu retained the clone');

        win.move_resize_frame(true, 12, 72, 440, 590);
        await until(() => actor.height > actor.width, 'Window did not resize');
        menu.open({animate: false});
        await until(() => preview._clone?.mapped, 'No portrait preview');
        assert(checkSize(), 'Portrait preview distorted');
        win.move_resize_frame(true, 12, 72, 760, 420);
        await until(() => preview._clone?.width > preview._clone?.height, 'Live resize missed');
        assert(checkSize(), 'Resize distorted the preview');
        menu.close({animate: false});
        win.minimize();
        await pause(600);
        assert(!effects._filterKeybinding('switch-applications') && !effects._bindings.size,
            'Minimized window still intercepts shortcuts');
        menu.open({animate: false});
        await until(() => preview._clone?.mapped, 'No minimized preview');
        preview._item.activate(null);
        await until(() => !win.minimized && !menu.isOpen, 'Preview did not restore window');
        assert(!preview._clone, 'Preview retained after activation');
        menu.open({animate: false});
        await until(() => preview._clone?.mapped, 'No preview after restoring');
        win.delete(global.display.get_current_time_roundtrip());
        await until(() => !preview._clone && !this._effects.desktopActor, 'Closed window retained');
        await new Promise((resolve, reject) => child.wait_check_async(null, (process, result) => {
            try {
                resolve(process.wait_check_finish(result));
            } catch (error) {
                reject(error);
            }
        }));

        const machine = (host, ip, user, auth) => [host, {
            host: new GLib.Variant('s', host),
            'desktop-ip': new GLib.Variant('s', ip),
            'address-saved': new GLib.Variant('b', true),
            port: new GLib.Variant('u', 3389),
            'rdp-user': new GLib.Variant('s', user),
            auth: new GLib.Variant('s', auth),
        }];
        this._settings.set_value('desktop-machines', new GLib.Variant('a(sa{sv})', [
            machine('aw-36152', '10.18.51.29', 'user@example.invalid', 'entra'),
            machine('aw-62639', '10.18.51.31', 'windows-user', 'classic'),
        ]));
        this._settings.set_string('desktop-machine', 'aw-62639');
        this._settings.set_string('host', 'aw-62639');
        this._settings.set_string('desktop-ip', '10.18.51.31');
        this._settings.set_boolean('address-saved', true);
        this._settings.set_string('rdp-user', 'windows-user');
        this._settings.set_string('auth', 'classic');
        await until(() => this._connectMenu.menu._getMenuItems().some(item =>
            item.label?.text?.includes('aw-62639')), 'Desktop submenu missed a configured desktop');
        const itemLabels = this._connectMenu.menu._getMenuItems().map(item => item.label?.text ?? '');
        assert(itemLabels.some(text => text.includes('aw-36152')), 'Desktop submenu missed the first desktop');
        assert(itemLabels.some(text => text.includes('aw-62639')), 'Desktop submenu missed the second desktop');
        assert(this._indicator.menu._getMenuItems().some(item => item === this._openAll &&
            item.label.text === 'Connect RDP (all)'), 'Missing all-desktops action');
        assert(this._connectMenu.visible && this._connectMenu.label.text === 'Connect VPN',
            'Connect VPN submenu missing');
    }

    async _testShortcuts(win) {
        const seat = global.stage.context.get_backend().get_default_seat();
        const keyboard = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        // Linux input event codes for the isolated virtual keyboard.
        const ctrl = 29, shift = 42, alt = 56, tab = 15, f4 = 62, f = 33, m = 50, n = 49;
        const chord = async (...keys) => {
            assert(global.display.focus_window === win, 'Synthetic window lost focus');
            for (const key of keys)
                keyboard.notify_key(GLib.get_monotonic_time(), key, Clutter.KeyState.PRESSED);
            for (const key of keys.reverse())
                keyboard.notify_key(GLib.get_monotonic_time(), key, Clutter.KeyState.RELEASED);
            await pause(450);
        };
        await until(() => !Main.overview.visible && global.display.focus_window === win, 'Not focused');
        await pause(800);
        await chord(ctrl, shift, n);
        await chord(alt, tab);
        await chord(alt, f4);
        this._settings.set_boolean('fullscreen', false);
        await chord(ctrl, shift, f);
        assert(win.is_fullscreen() && this._settings.get_boolean('fullscreen'), 'Full screen not saved');
        await chord(ctrl, shift, f);
        assert(!win.is_fullscreen() && !this._settings.get_boolean('fullscreen'), 'Windowed mode not saved');
        await chord(ctrl, shift, m);
        assert(win.minimized, 'Ctrl+Shift+M did not minimize');
        this._effects.showDesktop();
        await until(() => !win.minimized && global.display.focus_window === win, 'Restore failed');
        const workspace = win.get_workspace();
        win.maximize();
        await pause(600);
        assert(win.is_fullscreen() && !win.is_maximized() && win.get_workspace() !== workspace &&
            this._settings.get_boolean('fullscreen') && this._effects._controls?.visible,
            `Maximize did not open the full-screen workspace with controls: fullscreen=${win.is_fullscreen()} maximized=${win.is_maximized()} workspace=${win.get_workspace() !== workspace} saved=${this._settings.get_boolean('fullscreen')} controls=${this._effects._controls?.visible}`);
        this._effects._changeFullscreen(win);
        await pause(600);
        assert(!win.is_fullscreen() && win.get_workspace() === workspace &&
            !this._settings.get_boolean('fullscreen'),
            'Leaving full screen did not restore the previous workspace');
        win.make_fullscreen();
        await pause(500);
        assert(win.is_fullscreen() && !this._settings.get_boolean('fullscreen'),
            'Client-initiated full screen changed saved preferences');
        win.unmake_fullscreen();
        await pause(500);
    }

    async _testFullscreenMonitor(win) {
        if (global.display.get_n_monitors() < 2) return;
        const effects = this._effects;
        // Full screen must follow the window's monitor, and the extension
        // must remember the monitor for the next session.
        win.move_to_monitor(1);
        await pause(450);
        assert(win.get_monitor() === 1, 'Window did not move to the secondary monitor');
        this._settings.set_int('fullscreen-monitor', -1);
        effects._changeFullscreen(win);
        await pause(600);
        assert(win.is_fullscreen() && win.get_monitor() === 1,
            'Full screen moved to the primary monitor');
        assert(this._settings.get_int('fullscreen-monitor') === 1,
            'Secondary monitor not remembered');
        assert(!effects._desktopWorkspace, 'Secondary monitor got a desktop workspace');
        effects._changeFullscreen(win);
        await pause(600);
        assert(!win.is_fullscreen() && win.get_monitor() === 1,
            'Leaving full screen moved the window off its monitor');
        win.move_to_monitor(0);
        await pause(450);
        effects._changeFullscreen(win);
        await pause(600);
        assert(win.is_fullscreen() && win.get_monitor() === 0 && effects._desktopWorkspace,
            'Primary monitor lost its desktop workspace');
        assert(this._settings.get_int('fullscreen-monitor') === 0,
            'Primary monitor not remembered');
        effects._changeFullscreen(win);
        await pause(600);
        assert(!win.is_fullscreen() && !effects._desktopWorkspace,
            'Desktop workspace not restored');
        // A new session that opens in full screen is picked while already
        // full screen, mirroring a FreeRDP launch on the primary monitor.
        win.move_to_monitor(0);
        this._settings.set_int('fullscreen-monitor', 1);
        effects._detachWindow();
        win.make_fullscreen();
        await pause(450);
        effects.setPid(win.get_pid());
        await pause(450);
        assert(win.is_fullscreen() && win.get_monitor() === 1,
            'Full-screen session did not open on the remembered monitor');
        win.unmake_fullscreen();
        await pause(450);
        win.move_to_monitor(0);
    }
}
