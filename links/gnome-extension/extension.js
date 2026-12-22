// Hides the pointer while workwire-input says Sakura has control. Cursor visibility is
// inhibited inside the compositor, so no theme reload reaches the apps. If the caller
// leaves the bus (crash, stop), the pointer comes back.
//
// Also keeps GNOME's yellow "screen shared" pill for real screen sharing and recording. Mutter
// reports the WorkWire edge (an InputCapture session, which carries no picture) as a remote-access
// handle, so without this the pill appears each time the pointer crosses to Sakura.
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const IFACE = `<node><interface name="dev.aramac.WorkWire.Pointer">
  <method name="SetHidden"><arg type="b" name="hidden" direction="in"/></method>
</interface></node>`;

const isInputCapture = handle =>
    GObject.type_name_from_instance(handle) === 'MetaInputCaptureSessionHandle';

export default class WorkWirePointer extends Extension {
    enable() {
        this._hidden = false;
        this._watch = 0;
        this._dbus = Gio.DBusExportedObject.wrapJSObject(IFACE, this);
        this._dbus.export(Gio.DBus.session, '/dev/aramac/WorkWire/Pointer');
        this._filterPill();
    }

    _filterPill() {
        const pill = Main.panel.statusArea.screenSharing;
        if (!pill?._handles || !pill._onNewHandle)
            return;
        this._pill = pill;
        const original = pill._onNewHandle;
        pill._onNewHandle = function (handle) {
            if (!isInputCapture(handle))
                original.call(this, handle);
        };
        for (const handle of [...pill._handles].filter(isInputCapture))
            pill._handles.delete(handle);
        pill._sync();
    }

    SetHiddenAsync([hidden], invocation) {
        this._unwatch();
        if (hidden)
            this._watch = Gio.bus_watch_name(Gio.BusType.SESSION, invocation.get_sender(),
                Gio.BusNameWatcherFlags.NONE, null, () => this._set(false));
        this._set(hidden);
        invocation.return_value(null);
    }

    _set(hidden) {
        if (hidden === this._hidden)
            return;
        this._hidden = hidden;
        const tracker = global.backend.get_cursor_tracker();
        if (hidden)
            tracker.inhibit_cursor_visibility();
        else
            tracker.uninhibit_cursor_visibility();
    }

    _unwatch() {
        if (this._watch)
            Gio.bus_unwatch_name(this._watch);
        this._watch = 0;
    }

    disable() {
        if (this._pill)
            delete this._pill._onNewHandle; // back to the class's own method
        this._pill = null;
        this._unwatch();
        this._set(false);
        this._dbus.unexport();
        this._dbus = null;
    }
}
