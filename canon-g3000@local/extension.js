import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const CACHE_DIR = GLib.build_filenamev([GLib.get_user_cache_dir(), 'canon-g3000-status']);
const ERROR_CACHE_FILE = GLib.build_filenamev([CACHE_DIR, 'error_messages.json']);
const CMD_DIR = '/usr/local/share/cmdtocanonij2';
const DUPLEX_SPOOL_DIR = '/var/tmp/canon-g3000-duplex';

const BST_STATES = {
    '0': {key: 'idle', pill: 'Ready', label: 'Ready to print.', icon: 'printer-symbolic'},
    '1': {key: 'busy', pill: 'Busy', label: 'Executing another task.', icon: 'printer-printing-symbolic'},
    '2': {key: 'printing', pill: 'Printing', label: 'The printer is in operation.', icon: 'printer-printing-symbolic'},
    '3': {key: 'error', pill: 'Error', label: 'An error has occurred.', icon: 'printer-error-symbolic'},
    '4': {key: 'warning', pill: 'Check', label: 'Check the printer.', icon: 'printer-warning-symbolic'},
    '5': {key: 'cleaning', pill: 'Cleaning', label: 'Cleaning is in progress.', icon: 'printer-printing-symbolic'},
    '6': {key: 'test_print', pill: 'Test Print', label: 'Test printing is in progress.', icon: 'printer-printing-symbolic'},
    '7': {key: 'busy', pill: 'Busy', label: 'The printer is busy.', icon: 'printer-printing-symbolic'},
    '8': {key: 'busy', pill: 'Starting', label: 'Preparing SSL/TLS connection.', icon: 'printer-symbolic'},
};

const KNOWN_ERR_IDS = {
    HTTP_ERR_DISP_IDLE: '',
    HTTP_ERR_DISP_WU: 'Warming up…',
    HTTP_ERR_DISP_SL: 'Sleeping (ready when a job arrives).',
    HTTP_ERR_DISP_CL: 'Cleaning in progress…',
};

const STATE_CLASSES = ['idle', 'sleeping', 'printing', 'cleaning', 'test_print', 'warming', 'busy', 'warning', 'error', 'offline'];

function decodeHtmlEntities(str) {
    return str
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'");
}

function parseJsVars(jsText) {
    const vars = {};
    const re = /var\s+(g_\w+)\s*=\s*['"]([^'"]*)['"]/g;
    let match;
    while ((match = re.exec(jsText)) !== null)
        vars[match[1]] = decodeHtmlEntities(match[2]);
    return vars;
}

function extractSupportCode(errId, errUrl) {
    if (errUrl) {
        const m = /[?&]ERR=([^&]+)/i.exec(errUrl);
        if (m && m[1] && m[1].toUpperCase() !== 'NO')
            return decodeURIComponent(m[1]);
    }
    const idMatch = /_(?:DOC|DSC)_([0-9A-Za-z]+)/.exec(errId || '');
    return idMatch ? idMatch[1] : '';
}

function createLevelBar(labelText) {
    const container = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'canon-metric-row'});

    const header = new St.BoxLayout({x_expand: true});
    const label = new St.Label({text: labelText, style_class: 'canon-metric-label', x_expand: true});
    const value = new St.Label({text: '—', style_class: 'canon-metric-value'});
    header.add_child(label);
    header.add_child(value);

    const track = new St.Widget({
        style_class: 'canon-bar-track',
        x_expand: true,
        layout_manager: new Clutter.BinLayout(),
    });
    const fill = new St.Widget({
        style_class: 'canon-bar-fill',
        x_align: Clutter.ActorAlign.START,
        y_expand: true,
    });
    fill.set_width(0);
    track.add_child(fill);

    container.add_child(header);
    container.add_child(track);

    return {
        actor: container,
        update(percent) {
            const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));
            value.text = Number.isFinite(percent) ? `${Math.round(clamped)}%` : '—';
            const barWidth = Math.round((clamped / 100) * 292);
            fill.set_width(Number.isFinite(percent) ? barWidth : 0);
            fill.remove_style_class_name('canon-bar-fill-good');
            fill.remove_style_class_name('canon-bar-fill-warn');
            fill.remove_style_class_name('canon-bar-fill-low');
            if (clamped >= 60)
                fill.add_style_class_name('canon-bar-fill-good');
            else if (clamped >= 30)
                fill.add_style_class_name('canon-bar-fill-warn');
            else if (Number.isFinite(percent))
                fill.add_style_class_name('canon-bar-fill-low');
        },
    };
}

const CanonIndicator = GObject.registerClass(
class CanonIndicator extends PanelMenu.Button {
    _init(extension) {
        super._init(0.5, 'Canon G3000 Monitor');
        this._extension = extension;
        this._settings = extension.getSettings();
        this._httpSession = new Soup.Session({timeout: 4});
        this._cancellable = new Gio.Cancellable();
        this._pollTimeoutId = null;
        this._toastTimeoutId = null;
        this._destroyed = false;
        this._prevStatus = null;
        this._notifiedDuplexIds = new Set();
        this._pendingDuplex = null;
        this._lastOwnJobMs = 0;
        this._lastIvecPollMs = 0;
        this._lastDiscoverMs = 0;
        this._ivecInfo = null;
        this._ivecInFlight = false;
        this._discoverInFlight = false;
        this._errorTable = {...KNOWN_ERR_IDS};
        this._errorTableLoaded = false;
        this._settingsSignalIds = [];

        this._loadErrorCache();
        this._buildPanelButton();
        this._buildMenu();

        this._settingsSignalIds.push(
            this._settings.connect('changed', () => {
                this._updatePanelLabelVisibility();
                this._scheduleNextPoll(0.2);
            })
        );

        this.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen)
                this._refreshNow();
        });

        this._refreshErrorTableAsync();
        this._refreshNow();
    }

    _buildPanelButton() {
        const box = new St.BoxLayout({style_class: 'canon-panel-box', y_align: Clutter.ActorAlign.CENTER});

        this._panelIcon = new St.Icon({
            icon_name: 'printer-symbolic',
            style_class: 'system-status-icon canon-panel-icon canon-panel-icon-idle',
        });
        this._panelLabel = new St.Label({
            text: 'Ready',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'canon-panel-label',
        });
        this._panelBadge = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'canon-panel-badge',
            visible: false,
        });

        box.add_child(this._panelIcon);
        box.add_child(this._panelLabel);
        box.add_child(this._panelBadge);
        this.add_child(box);

        this._updatePanelLabelVisibility();
    }

    _updatePanelLabelVisibility() {
        this._panelLabel.visible = this._settings.get_boolean('show-panel-label');
    }

    _buildMenu() {
        const section = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(section);

        const container = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'canon-menu-container',
        });

        // Header Card
        const headerCard = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'canon-card'});
        const headerRow = new St.BoxLayout({style_class: 'canon-header-row', x_expand: true, y_align: Clutter.ActorAlign.CENTER});

        this._heroIconWrap = new St.Bin({style_class: 'canon-hero-icon-wrap'});
        this._heroIcon = new St.Icon({icon_name: 'printer-symbolic', style_class: 'canon-hero-icon'});
        this._heroIconWrap.set_child(this._heroIcon);

        const titleBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_align: Clutter.ActorAlign.CENTER, style_class: 'canon-title-box'});
        this._titleLabel = new St.Label({text: 'Canon PIXMA G3000', style_class: 'canon-title'});
        this._subtitleLabel = new St.Label({text: '', style_class: 'canon-subtitle'});
        titleBox.add_child(this._titleLabel);
        titleBox.add_child(this._subtitleLabel);

        const refreshBtn = new St.Button({
            style_class: 'canon-icon-button',
            child: new St.Icon({icon_name: 'view-refresh-symbolic', icon_size: 14}),
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        refreshBtn.connect('clicked', () => {
            this._refreshNow();
            const host = this._settings.get_string('printer-host');
            this._maybePollIvec(host, true);
            this._showToast('Refreshing status…');
        });

        headerRow.add_child(this._heroIconWrap);
        headerRow.add_child(titleBox);
        headerRow.add_child(refreshBtn);

        const statusRow = new St.BoxLayout({style_class: 'canon-status-row', y_align: Clutter.ActorAlign.CENTER});
        this._statusPill = new St.Label({text: 'Checking…', style_class: 'canon-status-pill canon-pill-busy'});
        this._statusCaption = new St.Label({text: '', style_class: 'canon-status-caption', x_expand: true});
        statusRow.add_child(this._statusPill);
        statusRow.add_child(this._statusCaption);

        headerCard.add_child(headerRow);
        headerCard.add_child(statusRow);
        container.add_child(headerCard);

        // Dynamic Alert Card (Errors / Warnings)
        this._alertCard = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'canon-alert-card', visible: false});
        this._alertTitle = new St.Label({text: '', style_class: 'canon-alert-title'});
        this._alertBody = new St.Label({text: '', style_class: 'canon-alert-body'});
        this._alertBody.clutter_text.set_line_wrap(true);
        this._alertCard.add_child(this._alertTitle);
        this._alertCard.add_child(this._alertBody);
        container.add_child(this._alertCard);

        // Manual Duplex Ready Card
        this._duplexCard = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'canon-duplex-card', visible: false});
        this._duplexTitle = new St.Label({text: 'Manual Duplex — Flip Stack', style_class: 'canon-duplex-title'});
        this._duplexBody = new St.Label({text: '', style_class: 'canon-alert-body'});
        this._duplexBody.clutter_text.set_line_wrap(true);
        const duplexBtns = new St.BoxLayout({style_class: 'canon-action-row', x_expand: true});
        const printBacksBtn = new St.Button({
            label: 'Print Back Sides',
            style_class: 'canon-primary-btn',
            x_expand: true,
            can_focus: true,
        });
        printBacksBtn.connect('clicked', () => this._printDuplexPass2());
        const cancelDuplexBtn = new St.Button({
            label: 'Cancel',
            style_class: 'canon-danger-btn',
            can_focus: true,
        });
        cancelDuplexBtn.connect('clicked', () => this._cancelDuplexPass2());
        duplexBtns.add_child(printBacksBtn);
        duplexBtns.add_child(cancelDuplexBtn);
        this._duplexCard.add_child(this._duplexTitle);
        this._duplexCard.add_child(this._duplexBody);
        this._duplexCard.add_child(duplexBtns);
        container.add_child(this._duplexCard);

        // Active CUPS Queue Card
        this._queueCard = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'canon-card', visible: false});
        const queueHeader = new St.BoxLayout({x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this._queueTitle = new St.Label({text: 'ACTIVE JOBS', style_class: 'canon-section-label', x_expand: true});
        const cancelBtn = new St.Button({label: 'Cancel All', style_class: 'canon-danger-btn', can_focus: true});
        cancelBtn.connect('clicked', () => this._cancelAllJobs());
        queueHeader.add_child(this._queueTitle);
        queueHeader.add_child(cancelBtn);
        this._queueList = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL});
        this._queueProgress = new St.Label({text: '', style_class: 'canon-history-label', visible: false});
        this._queueProgress.clutter_text.set_ellipsize(3);
        this._queueCard.add_child(queueHeader);
        this._queueCard.add_child(this._queueProgress);
        this._queueCard.add_child(this._queueList);
        container.add_child(this._queueCard);

        // Connection & Health Card
        const healthCard = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'canon-card'});
        healthCard.add_child(new St.Label({text: 'CONNECTION & INK', style_class: 'canon-section-label'}));
        this._signalBar = createLevelBar('Wi-Fi Signal');
        this._linkBar = createLevelBar('Link Quality');
        healthCard.add_child(this._signalBar.actor);
        healthCard.add_child(this._linkBar.actor);

        const inkRow = new St.BoxLayout({x_expand: true, style_class: 'canon-metric-row'});
        inkRow.add_child(new St.Label({text: 'Ink Status', style_class: 'canon-metric-label', x_expand: true}));
        this._inkValue = new St.Label({text: '—', style_class: 'canon-metric-value'});
        inkRow.add_child(this._inkValue);
        healthCard.add_child(inkRow);

        const headsRow = new St.BoxLayout({x_expand: true, style_class: 'canon-metric-row'});
        headsRow.add_child(new St.Label({text: 'Heads / Tanks', style_class: 'canon-metric-label', x_expand: true}));
        this._headsValue = new St.Label({text: '—', style_class: 'canon-metric-value'});
        headsRow.add_child(this._headsValue);
        healthCard.add_child(headsRow);

        const powerStateRow = new St.BoxLayout({x_expand: true, style_class: 'canon-metric-row'});
        powerStateRow.add_child(new St.Label({text: 'Auto Power On', style_class: 'canon-metric-label', x_expand: true}));
        this._autoOnValue = new St.Label({text: '—', style_class: 'canon-metric-value'});
        powerStateRow.add_child(this._autoOnValue);
        healthCard.add_child(powerStateRow);
        container.add_child(healthCard);

        // Quick Print Presets Card
        const presetsCard = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'canon-card'});
        presetsCard.add_child(new St.Label({text: 'QUICK PRESETS', style_class: 'canon-section-label'}));
        const pGrid = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'canon-actions-grid'});
        const pRow1 = new St.BoxLayout({style_class: 'canon-action-row', x_expand: true});
        pRow1.layout_manager.homogeneous = true;
        pRow1.add_child(this._createActionTile('Normal A4', 'document-page-setup-symbolic', () =>
            this._applyPreset('Normal A4', ['-o', 'G3000Preset=Normal', '-o', 'G3000Borderless=False', '-o', 'G3000InkSaver=Off', '-o', 'G3000GrayscaleMode=Off', '-o', 'MediaType=plain', '-o', 'PageSize=A4'])));
        pRow1.add_child(this._createActionTile('Draft Saver', 'document-properties-symbolic', () =>
            this._applyPreset('Draft / Ink Saver', ['-o', 'G3000Preset=DraftInkSaver', '-o', 'G3000Borderless=False', '-o', 'MediaType=plain', '-o', 'PageSize=A4'])));
        const pRow2 = new St.BoxLayout({style_class: 'canon-action-row', x_expand: true});
        pRow2.layout_manager.homogeneous = true;
        pRow2.add_child(this._createActionTile('Crisp B&W', 'format-text-bold-symbolic', () =>
            this._applyPreset('Crisp B&W Text', ['-o', 'G3000Preset=CrispText', '-o', 'G3000Borderless=False', '-o', 'MediaType=plain', '-o', 'PageSize=A4'])));
        pRow2.add_child(this._createActionTile('4×6 Photo', 'image-x-generic-symbolic', () =>
            this._applyPreset('Borderless 4×6 Photo', ['-o', 'G3000Preset=PhotoHigh', '-o', 'G3000Borderless=True', '-o', 'MediaType=glossygold', '-o', 'PageSize=4x6.bl'])));
        pGrid.add_child(pRow1);
        pGrid.add_child(pRow2);
        presetsCard.add_child(pGrid);
        container.add_child(presetsCard);

        // Maintenance Actions Card
        const actionsCard = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'canon-card'});
        actionsCard.add_child(new St.Label({text: 'MAINTENANCE', style_class: 'canon-section-label'}));

        const grid = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'canon-actions-grid'});
        const row1 = new St.BoxLayout({style_class: 'canon-action-row', x_expand: true});
        row1.layout_manager.homogeneous = true;
        row1.add_child(this._createActionTile('Nozzle Check', 'view-grid-symbolic', () =>
            this._runUtl('nozzlecheck.utl', 'Nozzle check sent to printer.')));
        row1.add_child(this._createActionTile('Clean Head', 'edit-clear-all-symbolic', () =>
            this._runUtl('cleaning.utl', 'Head cleaning started.')));

        const row2 = new St.BoxLayout({style_class: 'canon-action-row', x_expand: true});
        row2.layout_manager.homogeneous = true;
        row2.add_child(this._createActionTile('Align Head', 'object-flip-horizontal-symbolic', () =>
            this._runUtl('autoalign.utl', 'Print head alignment started.')));
        row2.add_child(this._createActionTile('Test Page', 'document-print-symbolic', () =>
            this._printTestPage()));

        grid.add_child(row1);
        grid.add_child(row2);
        const row3 = new St.BoxLayout({style_class: 'canon-action-row', x_expand: true});
        row3.layout_manager.homogeneous = true;
        row3.add_child(this._createActionTile('Sync Clock', 'preferences-system-time-symbolic', () =>
            this._syncPrinterClock()));
        row3.add_child(this._createActionTile('Kill Job', 'process-stop-symbolic', () =>
            this._cancelFirmwareJob()));
        grid.add_child(row3);
        actionsCard.add_child(grid);
        container.add_child(actionsCard);

        // Recent Completed History Card
        this._historyCard = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'canon-card', visible: false});
        this._historyCard.add_child(new St.Label({text: 'RECENT PRINTS', style_class: 'canon-section-label'}));
        this._historyList = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL});
        this._historyCard.add_child(this._historyList);
        container.add_child(this._historyCard);

        // Toast Feedback
        this._toastLabel = new St.Label({text: '', style_class: 'canon-toast-label', visible: false});
        container.add_child(this._toastLabel);

        // Footer Buttons
        const footer = new St.BoxLayout({style_class: 'canon-footer-row', x_expand: true});
        footer.add_child(this._createFooterBtn('Scan', 'scanner-symbolic', () => {
            this._spawnDetached(['simple-scan']);
            this.menu.close();
        }));
        footer.add_child(this._createFooterBtn('Web UI', 'web-browser-symbolic', () => {
            const host = this._settings.get_string('printer-host');
            Gio.AppInfo.launch_default_for_uri(`http://${host}/`, null);
            this.menu.close();
        }));
        footer.add_child(this._createFooterBtn('Printers', 'preferences-system-symbolic', () => {
            this._spawnDetached(['gnome-control-center', 'printers']);
            this.menu.close();
        }));
        const powerBtn = new St.Button({
            style_class: 'canon-footer-btn canon-power-btn',
            child: new St.Icon({icon_name: 'system-shutdown-symbolic', style_class: 'canon-power-btn-icon'}),
            can_focus: true,
        });
        powerBtn.connect('clicked', () => this._powerOffPrinter());
        footer.add_child(powerBtn);
        const prefsBtn = new St.Button({
            style_class: 'canon-footer-btn',
            child: new St.Icon({icon_name: 'emblem-system-symbolic', style_class: 'canon-footer-btn-icon'}),
            can_focus: true,
        });
        prefsBtn.connect('clicked', () => {
            this.menu.close();
            this._extension.openPreferences();
        });
        footer.add_child(prefsBtn);
        container.add_child(footer);

        section.box.add_child(container);
    }

    _createActionTile(label, iconName, onClick) {
        const box = new St.BoxLayout({y_align: Clutter.ActorAlign.CENTER, style_class: 'canon-action-tile-inner'});
        box.add_child(new St.Icon({icon_name: iconName, style_class: 'canon-action-tile-icon'}));
        box.add_child(new St.Label({text: label, style_class: 'canon-action-tile-label'}));
        const btn = new St.Button({
            style_class: 'canon-action-tile',
            child: box,
            x_expand: true,
            can_focus: true,
        });
        btn.connect('clicked', onClick);
        return btn;
    }

    _createFooterBtn(label, iconName, onClick) {
        const box = new St.BoxLayout({y_align: Clutter.ActorAlign.CENTER, x_align: Clutter.ActorAlign.CENTER, style_class: 'canon-footer-btn-inner'});
        box.add_child(new St.Icon({icon_name: iconName, style_class: 'canon-footer-btn-icon'}));
        box.add_child(new St.Label({text: label}));
        const btn = new St.Button({
            style_class: 'canon-footer-btn',
            child: box,
            x_expand: true,
            can_focus: true,
        });
        btn.connect('clicked', onClick);
        return btn;
    }

    _showToast(message, isError = false) {
        this._toastLabel.text = message;
        if (isError)
            this._toastLabel.add_style_class_name('canon-toast-error');
        else
            this._toastLabel.remove_style_class_name('canon-toast-error');
        this._toastLabel.visible = true;
        if (this._toastTimeoutId) {
            GLib.source_remove(this._toastTimeoutId);
            this._toastTimeoutId = null;
        }
        this._toastTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 4, () => {
            this._toastTimeoutId = null;
            if (!this._destroyed)
                this._toastLabel.visible = false;
            return GLib.SOURCE_REMOVE;
        });
    }

    _spawnDetached(argv) {
        try {
            Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE);
        } catch (e) {
            logError(e, 'Canon G3000 spawn failed');
        }
    }

    _runUtl(filename, toastMsg) {
        const queue = this._settings.get_string('cups-queue');
        const path = GLib.build_filenamev([CMD_DIR, filename]);
        if (!GLib.file_test(path, GLib.FileTest.EXISTS)) {
            this._showToast(`Missing file: ${filename}`);
            return;
        }
        this._spawnDetached(['lpr', '-P', queue, path]);
        this._showToast(toastMsg);
        this._scheduleNextPoll(1.2);
    }

    _applyPreset(label, extraArgs) {
        const queue = this._settings.get_string('cups-queue');
        this._spawnDetached(['lpoptions', '-p', queue, ...extraArgs]);
        this._showToast(`Preset set: ${label}`);
    }

    _getIvecScriptPath() {
        const candidates = [];
        try {
            const extPath = this._extension.path;
            const resolved = GLib.file_test(extPath, GLib.FileTest.IS_SYMLINK)
                ? GLib.file_read_link(extPath)
                : extPath;
            const absExt = GLib.path_is_absolute(resolved)
                ? resolved
                : GLib.build_filenamev([GLib.path_get_dirname(extPath), resolved]);
            candidates.push(GLib.build_filenamev([GLib.path_get_dirname(absExt), 'canon_ivec.py']));
        } catch (_e) {
            // Fall through to home-relative path.
        }
        candidates.push(GLib.build_filenamev([GLib.get_home_dir(), '.local', 'share', 'canon-g3000-suite', 'canon_ivec.py']));
        for (const p of candidates) {
            if (GLib.file_test(p, GLib.FileTest.EXISTS))
                return p;
        }
        return null;
    }

    _syncPrinterClock() {
        const host = this._settings.get_string('printer-host');
        if (!this._getIvecScriptPath()) {
            this._showToast('Missing canon_ivec.py helper.', true);
            return;
        }
        this._runIvecAction(['--host', host, '--set-time', '--json'], 'Printer clock synced.');
    }

    _cancelFirmwareJob() {
        const host = this._settings.get_string('printer-host');
        if (!this._getIvecScriptPath()) {
            this._showToast('Missing canon_ivec.py helper.', true);
            return;
        }
        const jobId = (this._ivecInfo && this._ivecInfo.job_id) ? this._ivecInfo.job_id : '00000001';
        this._runIvecAction(['--host', host, '--cancel-job', jobId, '--json'], 'Cancel command sent to printer.');
    }

    _runIvecAction(extraArgs, okMessage) {
        const ivecScript = this._getIvecScriptPath();
        if (!ivecScript) {
            this._showToast('Missing canon_ivec.py helper.', true);
            return;
        }
        this._ivecInFlight = true;
        try {
            const proc = Gio.Subprocess.new(
                ['/usr/bin/timeout', '-k', '2', '8', '/usr/bin/python3', ivecScript, ...extraArgs],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                this._ivecInFlight = false;
                try {
                    const [, stdout] = p.communicate_utf8_finish(res);
                    if (this._destroyed)
                        return;
                    const data = JSON.parse(stdout || '{}');
                    if (data.error)
                        this._showToast(`Error: ${data.error}`, true);
                    else if (data.response && data.response !== 'OK')
                        this._showToast(`Printer replied: ${data.response}${data.detail ? ` (${data.detail})` : ''}`, true);
                    else
                        this._showToast(okMessage);
                } catch (_e) {
                    if (!this._destroyed)
                        this._showToast('Command failed.', true);
                }
            });
        } catch (_e) {
            this._ivecInFlight = false;
            this._showToast('Could not launch helper.', true);
        }
    }

    _formatHistoryLine(line) {
        // Input: "G3000-37   user   200704   Thu 24 Dec 2026 06:05:25 PM IST"
        const m = /^(\S+)\s+\S+\s+(\d+)\s+\S+\s+(\d+\s+\w+)\s+\d{4}\s+(\d+:\d+)(?::\d+)?\s*(AM|PM)?/i.exec(line);
        if (!m)
            return line;
        const jobTag = m[1].replace(/^[^-]+-/, 'Job #');
        const bytes = Number(m[2]);
        const sizeStr = bytes >= 1048576
            ? `${(bytes / 1048576).toFixed(1)} MB`
            : `${Math.max(1, Math.round(bytes / 1024))} KB`;
        const ampm = m[5] ? ` ${m[5].toUpperCase()}` : '';
        return `${jobTag}  •  ${sizeStr}  •  ${m[3]}, ${m[4]}${ampm}`;
    }

    _fetchHistoryAsync(queue) {
        return new Promise((resolve) => {
            try {
                const proc = Gio.Subprocess.new(
                    ['lpstat', '-W', 'completed', '-o', queue],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
                );
                proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                    try {
                        const [, stdout] = p.communicate_utf8_finish(res);
                        const lines = (stdout || '')
                            .split('\n')
                            .map(l => l.trim())
                            .filter(Boolean);
                        // lpstat -W completed lists newest jobs first
                        resolve(lines.slice(0, 3).map(l => this._formatHistoryLine(l)));
                    } catch (_e) {
                        resolve([]);
                    }
                });
            } catch (_e) {
                resolve([]);
            }
        });
    }

    _maybePollIvec(host, force = false) {
        const ivecScript = this._getIvecScriptPath();
        if (this._ivecInFlight || !ivecScript)
            return;
        const now = Date.now();
        if (!force && now - this._lastIvecPollMs < 60000)
            return;
        this._ivecInFlight = true;
        this._lastIvecPollMs = now;
        try {
            const proc = Gio.Subprocess.new(
                ['/usr/bin/timeout', '-k', '2', '7', '/usr/bin/python3', ivecScript, '--host', host, '--status', '--json'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                this._ivecInFlight = false;
                try {
                    const [, stdout] = p.communicate_utf8_finish(res);
                    if (this._destroyed || !stdout)
                        return;
                    const parsed = JSON.parse(stdout);
                    if (!parsed.error && parsed.response === 'OK') {
                        this._ivecInfo = parsed;
                        this._applyIvecInfo();
                    }
                } catch (_e) {
                    // Ignore transient IVEC read errors.
                }
            });
        } catch (_e) {
            this._ivecInFlight = false;
        }
    }

    _applyIvecInfo() {
        const info = this._ivecInfo;
        if (!info || !info.bscce || !info.bscce.raw) {
            this._headsValue.text = '—';
            this._autoOnValue.text = '—';
            return;
        }
        const b = info.bscce;
        const heads = (b.printheads || []).join('/') || '—';
        const tanks = Object.entries(b.cartridges || {}).map(([k, v]) => `${k}:${v}`).join(' ');
        this._headsValue.text = tanks ? `${heads} (${tanks})` : heads;
        this._autoOnValue.text = b.auto_power_on ? 'Enabled' : 'Disabled';
        if (info.job_progress && this._statusCaption)
            this._statusCaption.text = `${this._statusCaption.text} (${info.job_progress})`;
    }

    _maybeAutoDiscover() {
        const ivecScript = this._getIvecScriptPath();
        if (this._discoverInFlight || !ivecScript)
            return;
        const now = Date.now();
        if (now - this._lastDiscoverMs < 30000)
            return;
        this._discoverInFlight = true;
        this._lastDiscoverMs = now;
        try {
            const proc = Gio.Subprocess.new(
                ['/usr/bin/timeout', '-k', '2', '6', '/usr/bin/python3', ivecScript, '--discover', '--json'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                this._discoverInFlight = false;
                try {
                    const [, stdout] = p.communicate_utf8_finish(res);
                    if (this._destroyed || !stdout)
                        return;
                    const parsed = JSON.parse(stdout);
                    const currentHost = this._settings.get_string('printer-host');
                    if (parsed.ip && parsed.ip !== currentHost) {
                        this._settings.set_string('printer-host', parsed.ip);
                        this._showToast(`Found printer at ${parsed.ip}`);
                        this._scheduleNextPoll(0.3);
                    }
                } catch (_e) {
                    // Ignore discovery error.
                }
            });
        } catch (_e) {
            this._discoverInFlight = false;
        }
    }

    _powerOffPrinter() {
        const host = this._settings.get_string('printer-host');
        const ivecScript = this._getIvecScriptPath();
        if (!ivecScript) {
            this._showToast('Missing canon_ivec.py helper.', true);
            return;
        }
        this._spawnDetached(['/usr/bin/timeout', '-k', '2', '8', '/usr/bin/python3', ivecScript, '--host', host, '--power-off']);
        this._showToast('Power Off command sent.');
        this._scheduleNextPoll(2.0);
    }

    _printTestPage() {
        const queue = this._settings.get_string('cups-queue');
        const testPdf = '/usr/share/cups/data/testprint';
        if (GLib.file_test(testPdf, GLib.FileTest.EXISTS)) {
            this._spawnDetached(['lpr', '-P', queue, testPdf]);
            this._showToast('Test page sent to printer.');
        } else {
            this._runUtl('nozzlecheck.utl', 'Sent nozzle check (no testprint file found).');
        }
        this._scheduleNextPoll(1.2);
    }

    _scanPendingDuplex() {
        try {
            const dir = Gio.File.new_for_path(DUPLEX_SPOOL_DIR);
            if (!dir.query_exists(null))
                return null;
            const enumerator = dir.enumerate_children('standard::name,standard::type', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            const candidates = [];
            while ((info = enumerator.next_file(null)) !== null) {
                if (info.get_file_type() !== Gio.FileType.DIRECTORY)
                    continue;
                const name = info.get_name();
                if (!name.startsWith('job-'))
                    continue;
                const metaPath = GLib.build_filenamev([DUPLEX_SPOOL_DIR, name, 'meta.json']);
                const metaFile = Gio.File.new_for_path(metaPath);
                if (!metaFile.query_exists(null))
                    continue;
                try {
                    const [ok, bytes] = metaFile.load_contents(null);
                    if (!ok)
                        continue;
                    const meta = JSON.parse(new TextDecoder('utf-8').decode(bytes));
                    if (meta && meta.file && GLib.file_test(meta.file, GLib.FileTest.EXISTS)) {
                        meta.dirPath = GLib.build_filenamev([DUPLEX_SPOOL_DIR, name]);
                        candidates.push(meta);
                    }
                } catch (_e) {
                    // Ignore incomplete meta.json while CUPS is still writing.
                }
            }
            candidates.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
            return candidates.length > 0 ? candidates[0] : null;
        } catch (_e) {
            return null;
        }
    }

    _cleanupDuplexDir(dirPath) {
        if (!dirPath)
            return;
        try {
            this._spawnDetached(['rm', '-rf', dirPath]);
        } catch (_e) {
            // Non-fatal cleanup error.
        }
    }

    _printDuplexPass2() {
        const meta = this._pendingDuplex;
        if (!meta)
            return;
        const queue = meta.queue || this._settings.get_string('cups-queue');
        const argv = meta.raw
            ? ['lpr', '-P', queue, '-o', 'raw', meta.file]
            : ['lpr', '-P', queue, '-o', 'Duplex=None', meta.file];
        this._spawnDetached(argv);
        this._showToast(`Printing ${meta.back_pages} back page(s)…`);
        // Delay cleanup slightly so lpr reads the spool file completely.
        const dirPath = meta.dirPath;
        GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 10, () => {
            this._cleanupDuplexDir(dirPath);
            return GLib.SOURCE_REMOVE;
        });
        this._pendingDuplex = null;
        this._duplexCard.visible = false;
        this._scheduleNextPoll(1.2);
    }

    _cancelDuplexPass2() {
        const meta = this._pendingDuplex;
        if (!meta)
            return;
        this._cleanupDuplexDir(meta.dirPath);
        this._pendingDuplex = null;
        this._duplexCard.visible = false;
        this._showToast('Cancelled pending back pages.');
    }

    _cancelAllJobs() {
        const queue = this._settings.get_string('cups-queue');
        this._spawnDetached(['cancel', '-a', queue]);
        this._showToast(`Cancelled jobs on ${queue}.`);
        this._scheduleNextPoll(1.0);
    }

    _loadErrorCache() {
        try {
            const file = Gio.File.new_for_path(ERROR_CACHE_FILE);
            if (!file.query_exists(null))
                return;
            const [ok, bytes] = file.load_contents(null);
            if (!ok)
                return;
            const text = new TextDecoder('utf-8').decode(bytes);
            const parsed = JSON.parse(text);
            if (parsed && typeof parsed === 'object') {
                this._errorTable = {...KNOWN_ERR_IDS, ...parsed};
                this._errorTableLoaded = true;
            }
        } catch (_e) {
            // Will refresh asynchronously from printer.
        }
    }

    _saveErrorCache() {
        try {
            GLib.mkdir_with_parents(CACHE_DIR, 0o755);
            const file = Gio.File.new_for_path(ERROR_CACHE_FILE);
            const contents = new TextEncoder().encode(JSON.stringify(this._errorTable, null, 2));
            file.replace_contents(contents, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        } catch (_e) {
            // Non-fatal cache write error.
        }
    }

    _fetchTextAsync(url) {
        return new Promise((resolve, reject) => {
            if (this._destroyed) {
                reject(new Error('destroyed'));
                return;
            }
            const msg = Soup.Message.new('GET', url);
            msg.request_headers.append('Cache-Control', 'no-cache');
            this._httpSession.send_and_read_async(
                msg,
                GLib.PRIORITY_DEFAULT,
                this._cancellable,
                (session, res) => {
                    try {
                        const bytes = session.send_and_read_finish(res);
                        if (msg.get_status() !== Soup.Status.OK) {
                            reject(new Error(`HTTP ${msg.get_status()}`));
                            return;
                        }
                        const data = bytes.get_data();
                        resolve(new TextDecoder('utf-8').decode(data));
                    } catch (err) {
                        reject(err);
                    }
                }
            );
        });
    }

    async _refreshErrorTableAsync() {
        if (this._errorTableLoaded)
            return;
        const host = this._settings.get_string('printer-host');
        try {
            const [errTblJs, messJs] = await Promise.all([
                this._fetchTextAsync(`http://${host}/rui/JS_TBL/table_error.js`),
                this._fetchTextAsync(`http://${host}/LANG/messID.js`),
            ]);
            const messages = {};
            const msgRe = /(MES[A-Z0-9]+)\s*:\s*"((?:\\.|[^"])*)"/g;
            let m;
            while ((m = msgRe.exec(messJs)) !== null) {
                const cleaned = m[2]
                    .replace(/\\"/g, '"')
                    .replace(/<br\s*\/?>/gi, ' ')
                    .replace(/<[^>]+>/g, '')
                    .trim();
                messages[m[1]] = decodeHtmlEntities(cleaned);
            }
            const table = {...KNOWN_ERR_IDS};
            const errRe = /(HTTP_ERR_[A-Z0-9_]+)\s*:\s*new ErrDtlMsg\(\{\s*errmsg:\s*'([^']*)'/g;
            while ((m = errRe.exec(errTblJs)) !== null) {
                if (m[2] && messages[m[2]])
                    table[m[1]] = messages[m[2]];
            }
            this._errorTable = table;
            this._errorTableLoaded = true;
            this._saveErrorCache();
        } catch (_e) {
            // Retry later if printer is currently offline.
        }
    }

    _fetchIppPageCountAsync(queue) {
        return new Promise((resolve) => {
            try {
                const testFile = '/usr/share/cups/ipptool/get-jobs.test';
                if (!GLib.file_test(testFile, GLib.FileTest.EXISTS)) {
                    resolve(null);
                    return;
                }
                const proc = Gio.Subprocess.new(
                    ['ipptool', '-tv', `ipp://localhost:631/printers/${encodeURIComponent(queue)}`, testFile],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
                );
                proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                    try {
                        const [, stdout] = p.communicate_utf8_finish(res);
                        const text = stdout || '';
                        const idMatch = /job-id\s*\(integer\)\s*=\s*(\d+)/.exec(text);
                        const impMatch = /job-impressions-completed\s*\(integer\)\s*=\s*(\d+)/.exec(text);
                        const shtMatch = /job-media-sheets-completed\s*\(integer\)\s*=\s*(\d+)/.exec(text);
                        const count = impMatch ? Number(impMatch[1]) : (shtMatch ? Number(shtMatch[1]) : 0);
                        if (count > 0) {
                            const jobPart = idMatch ? `Job #${idMatch[1]}  •  ` : '';
                            resolve(`${jobPart}Page ${count} processed`);
                        } else {
                            resolve(null);
                        }
                    } catch (_e) {
                        resolve(null);
                    }
                });
            } catch (_e) {
                resolve(null);
            }
        });
    }

    _fetchCupsProgressAsync(queue) {
        return new Promise((resolve) => {
            this._fetchIppPageCountAsync(queue).then((ippText) => {
                if (ippText) {
                    resolve(ippText);
                    return;
                }
                try {
                    const proc = Gio.Subprocess.new(
                        ['lpstat', '-p', queue],
                        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
                    );
                    proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                        try {
                            const [, stdout] = p.communicate_utf8_finish(res);
                            const lines = (stdout || '').split('\n').map(l => l.trim()).filter(Boolean);
                            const msg = lines.length >= 2 ? lines[1] : '';
                            resolve(msg && msg !== 'Ready to print.' ? msg : '');
                        } catch (_e) {
                            resolve('');
                        }
                    });
                } catch (_e) {
                    resolve('');
                }
            });
        });
    }

    _fetchCupsJobsAsync(queue) {
        return new Promise((resolve) => {
            try {
                const proc = Gio.Subprocess.new(
                    ['lpstat', '-o', queue],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
                );
                proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                    try {
                        const [, stdout] = p.communicate_utf8_finish(res);
                        const lines = (stdout || '')
                            .split('\n')
                            .map(l => l.trim())
                            .filter(Boolean);
                        resolve(lines);
                    } catch (_e) {
                        resolve([]);
                    }
                });
            } catch (_e) {
                resolve([]);
            }
        });
    }

    _scheduleNextPoll(delaySeconds) {
        if (this._pollTimeoutId) {
            GLib.source_remove(this._pollTimeoutId);
            this._pollTimeoutId = null;
        }
        if (this._destroyed)
            return;
        const ms = Math.max(500, Math.round(delaySeconds * 1000));
        this._pollTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._pollTimeoutId = null;
            this._refreshNow();
            return GLib.SOURCE_REMOVE;
        });
    }

    async _refreshNow() {
        if (this._destroyed)
            return;
        const host = this._settings.get_string('printer-host');
        const queue = this._settings.get_string('cups-queue');
        this._subtitleLabel.text = `${host}  •  Queue: ${queue}`;

        const jobsPromise = this._fetchCupsJobsAsync(queue);
        const progressPromise = this._fetchCupsProgressAsync(queue);
        const historyPromise = this.menu.isOpen ? this._fetchHistoryAsync(queue) : Promise.resolve(null);
        let status;
        try {
            const modelJs = await this._fetchTextAsync(`http://${host}/JS_MDL/model.js`);
            if (!this._errorTableLoaded)
                this._refreshErrorTableAsync();

            const vars = parseJsVars(modelJs);
            const bst = vars.g_bst_st || '0';
            const stateMeta = BST_STATES[bst] || {
                key: 'busy',
                pill: 'Busy',
                label: `State ${bst}`,
                icon: 'printer-symbolic',
            };
            const errId = vars.g_err_msg_id || '';
            const supportCode = extractSupportCode(errId, vars.g_err_url || '');
            const errDetail = this._errorTable[errId] || KNOWN_ERR_IDS[errId] || '';

            let key = stateMeta.key;
            let pill = stateMeta.pill;
            let label = stateMeta.label;
            let icon = stateMeta.icon;

            if (errId === 'HTTP_ERR_DISP_SL' && key === 'idle') {
                key = 'sleeping';
                pill = 'Sleeping';
                label = 'Energy-saving mode.';
            } else if (errId === 'HTTP_ERR_DISP_WU' && key === 'idle') {
                key = 'warming';
                pill = 'Warming';
                label = 'Warming up…';
            }

            const [jobs, cupsProgress] = await Promise.all([jobsPromise, progressPromise]);
            status = {
                online: true,
                host,
                queue,
                key,
                pill,
                label,
                icon,
                errId,
                supportCode,
                errDetail,
                signal: vars.g_signal_strength !== undefined ? Number(vars.g_signal_strength) : NaN,
                link: vars.g_link_quality !== undefined ? Number(vars.g_link_quality) : NaN,
                inkEmpty: vars.g_ink_empty !== undefined && vars.g_ink_empty !== '' && vars.g_ink_empty !== '0',
                jobs,
                cupsProgress,
            };
        } catch (_e) {
            const [jobs, cupsProgress] = await Promise.all([jobsPromise, progressPromise]);
            status = {
                online: false,
                host,
                queue,
                key: 'offline',
                pill: 'Offline',
                label: 'Printer unreachable.',
                icon: 'printer-error-symbolic',
                errId: '',
                supportCode: '',
                errDetail: '',
                signal: NaN,
                link: NaN,
                inkEmpty: false,
                jobs,
                cupsProgress,
            };
        }

        if (this._destroyed)
            return;

        this._applyStatus(status);
        this._updateDuplexCard();
        const history = await historyPromise;
        if (history !== null)
            this._applyHistory(history);
        if (!status.online)
            this._maybeAutoDiscover();
        // Do NOT auto-poll libcnnet2/IVEC in the background: Canon's closed-source
        // library can spin inside C on stalled sockets. Users can trigger it with
        // the Refresh, Sync Clock, Kill Job, or Power Off buttons (all hard-timed out).
        this._maybeNotify(this._prevStatus, status);
        this._prevStatus = status;

        const active = ['printing', 'cleaning', 'test_print', 'warming', 'busy'].includes(status.key) || status.jobs.length > 0;
        const idleInterval = Math.max(1, this._settings.get_int('poll-interval'));
        this._scheduleNextPoll(active ? Math.min(idleInterval, 1.5) : idleInterval);
    }

    _applyHistory(lines) {
        this._historyList.destroy_all_children();
        this._historyCard.visible = lines.length > 0;
        for (const line of lines) {
            const row = new St.BoxLayout({style_class: 'canon-job-row'});
            row.add_child(new St.Icon({icon_name: 'document-open-recent-symbolic', icon_size: 13}));
            const lbl = new St.Label({text: line, style_class: 'canon-history-label', x_expand: true});
            lbl.clutter_text.set_ellipsize(3);
            row.add_child(lbl);
            this._historyList.add_child(row);
        }
    }

    _updateDuplexCard() {
        const pending = this._scanPendingDuplex();
        this._pendingDuplex = pending;
        if (!pending) {
            this._duplexCard.visible = false;
            return;
        }
        const flipHint = pending.binding === 'short-edge'
            ? 'Flip stack along the short edge and reload into the rear tray.'
            : 'Flip stack like a book (long edge) and reload into the rear tray.';
        const docTitle = pending.title || `Job #${pending.job_id}`;
        this._duplexTitle.text = `Manual Duplex — ${pending.back_pages} Back Page${pending.back_pages === 1 ? '' : 's'} Ready`;
        this._duplexBody.text = `${docTitle}\n${flipHint}`;
        this._duplexCard.visible = true;

        const jobKey = `${pending.job_id}-${pending.created_at}`;
        if (this._settings.get_boolean('notifications-enabled') && !this._notifiedDuplexIds.has(jobKey)) {
            this._notifiedDuplexIds.add(jobKey);
            Main.notify(
                'Canon G3000: Flip Pages for Back Sides',
                `${docTitle} — ${flipHint} Open the Canon G3000 menu and click "Print Back Sides".`
            );
        }
    }

    _clearStateClasses(actor, prefix) {
        for (const key of STATE_CLASSES)
            actor.remove_style_class_name(`${prefix}${key}`);
    }

    _applyStatus(status) {
        // Panel icon & classes
        this._panelIcon.icon_name = status.icon;
        this._clearStateClasses(this._panelIcon, 'canon-panel-icon-');
        this._panelIcon.add_style_class_name(`canon-panel-icon-${status.key}`);
        this._panelLabel.text = status.pill;

        // Panel badge
        if (status.key === 'error') {
            this._panelBadge.text = '!';
            this._panelBadge.add_style_class_name('canon-panel-badge-error');
            this._panelBadge.visible = true;
        } else if (status.jobs.length > 0) {
            this._panelBadge.text = `${status.jobs.length}`;
            this._panelBadge.remove_style_class_name('canon-panel-badge-error');
            this._panelBadge.visible = true;
        } else {
            this._panelBadge.visible = false;
        }

        // Hero icon & status pill
        this._heroIcon.icon_name = status.icon;
        this._clearStateClasses(this._heroIcon, 'canon-hero-icon-');
        this._clearStateClasses(this._heroIconWrap, 'canon-hero-icon-wrap-');
        if (['error', 'warning', 'offline'].includes(status.key)) {
            this._heroIcon.add_style_class_name(`canon-hero-icon-${status.key}`);
            this._heroIconWrap.add_style_class_name(`canon-hero-icon-wrap-${status.key}`);
        }

        this._statusPill.text = status.pill;
        this._clearStateClasses(this._statusPill, 'canon-pill-');
        this._statusPill.add_style_class_name(`canon-pill-${status.key}`);
        this._statusCaption.text = status.label;

        // Error / warning alert card
        const showAlert = status.online && (status.key === 'error' || status.key === 'warning' || status.inkEmpty);
        this._alertCard.visible = showAlert;
        if (showAlert) {
            const isWarning = status.key === 'warning' && !status.inkEmpty;
            this._alertCard.remove_style_class_name('canon-alert-card-warning');
            this._alertTitle.remove_style_class_name('canon-alert-title-warning');
            if (isWarning) {
                this._alertCard.add_style_class_name('canon-alert-card-warning');
                this._alertTitle.add_style_class_name('canon-alert-title-warning');
            }
            const titleText = status.supportCode
                ? `Support Code ${status.supportCode}`
                : status.inkEmpty ? 'Ink Alert' : 'Printer Attention';
            const bodyText = status.errDetail || (status.inkEmpty ? 'The printer reports ink is empty.' : status.label);
            this._alertTitle.text = titleText;
            this._alertBody.text = bodyText;
        }

        // Queue card
        this._queueCard.visible = status.jobs.length > 0;
        this._queueProgress.text = status.cupsProgress || '';
        this._queueProgress.visible = status.jobs.length > 0 && Boolean(status.cupsProgress);
        this._queueList.destroy_all_children();
        if (status.jobs.length > 0) {
            this._queueTitle.text = `ACTIVE JOBS (${status.jobs.length})`;
            for (const jobLine of status.jobs.slice(0, 4)) {
                const row = new St.BoxLayout({style_class: 'canon-job-row'});
                row.add_child(new St.Icon({icon_name: 'document-print-symbolic', icon_size: 14}));
                const lbl = new St.Label({text: jobLine, style_class: 'canon-job-label', x_expand: true});
                lbl.clutter_text.set_ellipsize(3); // Pango.EllipsizeMode.END
                row.add_child(lbl);
                this._queueList.add_child(row);
            }
        }

        // Health metrics
        this._signalBar.update(status.online ? status.signal : NaN);
        this._linkBar.update(status.online ? status.link : NaN);
        if (!status.online) {
            this._inkValue.text = 'Unavailable';
            this._headsValue.text = '—';
            this._autoOnValue.text = '—';
            this._ivecInfo = null;
        } else if (status.inkEmpty) {
            this._inkValue.text = 'Low / Empty';
            this._applyIvecInfo();
        } else {
            this._inkValue.text = 'OK';
            this._applyIvecInfo();
        }
    }

    _maybeNotify(prev, curr) {
        if (!this._settings.get_boolean('notifications-enabled') || !prev)
            return;

        const now = Date.now();
        if (curr.jobs.length > 0 || (this._pendingDuplex && curr.key === 'printing'))
            this._lastOwnJobMs = now;
        const isOwnJob = curr.jobs.length > 0 || (now - this._lastOwnJobMs) < 90000;
        const ownOnly = this._settings.get_boolean('notify-own-jobs-only');

        if (!prev.online && curr.online) {
            if (!ownOnly)
                Main.notify('Canon G3000 Online', curr.label);
            return;
        }
        if (prev.online && !curr.online) {
            if (!ownOnly || isOwnJob)
                Main.notify('Canon G3000 Offline', `Cannot reach ${curr.host}`);
            return;
        }

        // Ignore printing / finished / error popups caused by other devices on the network
        if (ownOnly && !isOwnJob)
            return;

        if (
            (curr.key === 'error' || curr.key === 'warning') &&
            (curr.key !== prev.key || curr.supportCode !== prev.supportCode || curr.errId !== prev.errId)
        ) {
            const detail = curr.errDetail || curr.label;
            const msg = curr.supportCode ? `Support Code ${curr.supportCode}: ${detail}` : detail;
            Main.notify('Canon G3000 Error', msg);
            return;
        }
        if (curr.key === 'printing' && prev.key !== 'printing') {
            Main.notify('Canon G3000 Printing', curr.jobs.length ? `Job: ${curr.jobs[0]}` : curr.label);
            return;
        }
        if (['idle', 'sleeping'].includes(curr.key) && ['printing', 'cleaning', 'test_print'].includes(prev.key)) {
            Main.notify('Canon G3000 Ready', prev.key === 'printing' ? 'Finished printing.' : 'Task completed.');
            return;
        }
        if (['idle', 'sleeping'].includes(curr.key) && ['error', 'warning'].includes(prev.key)) {
            Main.notify('Canon G3000 Ready', 'Error cleared — ready to print.');
            return;
        }
        if (curr.inkEmpty && !prev.inkEmpty)
            Main.notify('Canon G3000 Ink Alert', 'The printer reports ink is empty.');
    }

    destroy() {
        this._destroyed = true;
        if (this._pollTimeoutId) {
            GLib.source_remove(this._pollTimeoutId);
            this._pollTimeoutId = null;
        }
        if (this._toastTimeoutId) {
            GLib.source_remove(this._toastTimeoutId);
            this._toastTimeoutId = null;
        }
        for (const id of this._settingsSignalIds)
            this._settings.disconnect(id);
        this._settingsSignalIds = [];
        this._cancellable.cancel();
        this._httpSession.abort();
        super.destroy();
    }
});

export default class CanonG3000Extension extends Extension {
    enable() {
        this._indicator = new CanonIndicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
