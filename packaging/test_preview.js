// Installed over the extension entry point only in the isolated test Shell.
import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import Extension from './installed.js';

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
        await pause(300);
        menu.open({animate: false});
        await pause(300);
        assert(!preview._clone && preview._toggle.visible, 'Preview must start off');
        preview._toggle.activate();
        await until(() => preview._clone?.mapped, 'Preview did not appear');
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
    }
}
