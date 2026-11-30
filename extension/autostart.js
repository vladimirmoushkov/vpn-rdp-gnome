import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {bundledSettings, configFrom, request} from './connection.js';

const settings = bundledSettings(import.meta.url);
if (settings.get_boolean('start-with-session')) {
    const config = configFrom(settings);
    if (config.profile && (config.host || config.desktopIp)) {
        // GNOME may still be starting the session bus activation service at login.
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                await request('ConnectOnLogin', null, config);
                break;
            } catch (error) {
                const transient = error.matches(Gio.DBusError, Gio.DBusError.SERVICE_UNKNOWN) ||
                    error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.TIMED_OUT);
                if (!transient || attempt === 2) {
                    console.error(`VPN session startup: ${error.message}`);
                    break;
                }
                await new Promise(resolve => GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
                    resolve();
                    return GLib.SOURCE_REMOVE;
                }));
            }
        }
    }
}
