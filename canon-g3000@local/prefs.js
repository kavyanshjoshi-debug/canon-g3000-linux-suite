import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class CanonG3000Preferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(520, 440);

        const page = new Adw.PreferencesPage({
            title: 'Canon G3000',
            icon_name: 'printer-symbolic',
        });

        const connGroup = new Adw.PreferencesGroup({
            title: 'Printer Connection',
            description: 'Network address and CUPS queue used to monitor and maintain your Canon PIXMA G3000.',
        });

        const hostRow = new Adw.EntryRow({
            title: 'Printer IP or Hostname',
            text: settings.get_string('printer-host'),
        });
        hostRow.connect('changed', () => {
            const val = hostRow.get_text().trim();
            if (val.length > 0)
                settings.set_string('printer-host', val);
        });
        connGroup.add(hostRow);

        const queueRow = new Adw.EntryRow({
            title: 'CUPS Queue Name',
            text: settings.get_string('cups-queue'),
        });
        queueRow.connect('changed', () => {
            const val = queueRow.get_text().trim();
            if (val.length > 0)
                settings.set_string('cups-queue', val);
        });
        connGroup.add(queueRow);

        const intervalRow = new Adw.SpinRow({
            title: 'Idle Poll Interval (seconds)',
            subtitle: 'Automatically speeds up to 1.5s while printing or busy',
            adjustment: new Gtk.Adjustment({
                lower: 1,
                upper: 60,
                step_increment: 1,
                value: settings.get_int('poll-interval'),
            }),
        });
        intervalRow.connect('notify::value', () => {
            settings.set_int('poll-interval', Math.round(intervalRow.get_value()));
        });
        connGroup.add(intervalRow);

        page.add(connGroup);

        const uiGroup = new Adw.PreferencesGroup({
            title: 'Notifications & Panel',
        });

        const notifyRow = new Adw.SwitchRow({
            title: 'Desktop Notifications',
            subtitle: 'Alert when printing starts, finishes, or hits an error code',
            active: settings.get_boolean('notifications-enabled'),
        });
        notifyRow.connect('notify::active', () => {
            settings.set_boolean('notifications-enabled', notifyRow.get_active());
        });
        uiGroup.add(notifyRow);

        const labelRow = new Adw.SwitchRow({
            title: 'Show Status Label in Top Bar',
            subtitle: 'Display a compact status word next to the panel icon',
            active: settings.get_boolean('show-panel-label'),
        });
        labelRow.connect('notify::active', () => {
            settings.set_boolean('show-panel-label', labelRow.get_active());
        });
        uiGroup.add(labelRow);

        page.add(uiGroup);
        window.add(page);
    }
}
