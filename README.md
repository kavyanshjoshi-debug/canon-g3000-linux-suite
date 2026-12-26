# Canon PIXMA G3000 Linux Suite

A complete open-source enhancement suite for the **Canon PIXMA G3000** on Linux (tested on **Fedora 45 / GNOME Shell 51 / Wayland**).

Canon's official Linux driver (`cnijfilter2` v5.30, dated 2015) is very barebones compared to Windows, and Gutenprint's G3000 driver is marked `EXPERIMENTAL`. This project closes the gap **without patching any proprietary binaries** by adding:

1. **A native GNOME Shell extension** (`canon-g3000@local`) in GNOME/Adwaita design language — live status, error codes, Wi-Fi signal, quick presets, print history, maintenance actions, remote Power Off, firmware Cancel Job, clock sync, scanner shortcut, mDNS auto-discovery, and Manual Duplex prompts.
2. **An enhanced CUPS raster wrapper filter + extended PPD** (`canon-g3000-enhanced/`) — adds **Ink-Saver**, **Presets**, **Brightness / Contrast / Saturation / Gamma / Color Balance**, **Enhanced Grayscale**, **Sharpening**, a proper **Borderless** checkbox, and **driver-level Manual Duplex** inside *every* app's Print dialog.
3. **A native IVEC/XML CLI helper** (`canon_ivec.py`) — unlocks hidden commands inside Canon's own `libcnbpcnclapicom2.so` / `libcnnet2.so` (`PowerOff`, `CancelJob`, `SetTime`, direct `SendData JPEG`, `BSCCe` status, and Avahi mDNS discovery).
4. **A standalone CLI status monitor & systemd notifier** (`canon_status.py`) — polls the printer's built-in Remote UI (`JS_MDL/model.js`) and caches all 89 official Canon error descriptions directly from the printer.

---

## Repository Structure

```text
.
├── canon-g3000@local/              # GNOME Shell 48–51 extension (Adwaita UI)
│   ├── extension.js
│   ├── prefs.js                    # Native libadwaita preferences window
│   ├── stylesheet.css
│   ├── metadata.json
│   └── schemas/
├── canon-g3000-enhanced/           # Custom CUPS filter + extended PPD
│   ├── rastertocanonij-enhanced    # Pure-stdlib Python CUPS RaS2/RaS3 filter
│   ├── build_ppd.py                # Generates extended PPD from official canong3000.ppd
│   ├── canong3000-enhanced.ppd     # Pre-built PPD with Enhanced Controls & Duplex
│   ├── install.sh                  # Installs filter, PPD, and duplex spool dir
│   └── uninstall.sh                # Restores stock Canon PPD cleanly
├── canon_ivec.py                   # Native IVEC/XML CLI (PowerOff, CancelJob, SetTime, JPEG, mDNS)
├── canon_status.py                 # Standalone HTTP status monitor & notify-send daemon
├── canon-g3000-monitor.service     # Optional systemd --user unit for canon_status.py
├── install-extension.sh            # Compiles schema & symlinks the GNOME extension
├── LICENSE                         # MIT
└── README.md
```

---

## Architecture

```mermaid
flowchart LR
    A["Any Linux App<br/>(Chrome, LibreOffice, Evince)"] --> B["CUPS Queue (G3000)<br/>canong3000-enhanced.ppd"]
    B --> C["rastertocanonij-enhanced<br/>(Tone, Ink-Saver, Borderless,<br/>Manual Duplex)"]
    C --> D["Canon rastertocanonij<br/>(cnijfilter2 v5.30)"]
    D --> E["cnijbe2:// Backend"]
    E --> F["Canon PIXMA G3000"]
    C -- "Pass 2 (pass2.prn)" --> G["/var/tmp/canon-g3000-duplex/"]
    G --> H["GNOME Extension<br/>canon-g3000@local"]
    F -- "HTTP JS_MDL/model.js<br/>(0% CPU polling)" --> H
    H -- "canon_ivec.py<br/>(PowerOff, CancelJob, SetTime)" --> F
```

---

## Prerequisites

- **Canon `cnijfilter2` v5.30** installed (provides `/usr/share/cups/model/canong3000.ppd`, `/usr/lib64/cups/filter/rastertocanonij`, `/usr/lib64/libcnnet2.so.1.2.3`, and `/usr/local/share/cmdtocanonij2/*.utl`).
- **CUPS** using Canon's bidirectional backend:
  ```bash
  lpinfo -v | grep cnijbe2
  # Example:
  # network cnijbe2://Canon/?port=net&serial=XX-XX-XX-XX-XX-XX
  sudo lpadmin -p G3000 -v 'cnijbe2://Canon/?port=net&serial=XX-XX-XX-XX-XX-XX' -E
  sudo lpadmin -d G3000
  ```
- **Python 3** (stdlib only — no pip packages needed).
- **GNOME Shell 48–51** with `glib-compile-schemas` (for the extension).
- Optional: `avahi-browse` (for mDNS auto-discovery), `notify-send` (for `canon_status.py --notify`), `simple-scan` (for the extension's **Scan** button).

---

## Installation

### 1. Install the Enhanced CUPS Filter & Extended PPD

```bash
chmod +x canon-g3000-enhanced/install.sh canon-g3000-enhanced/uninstall.sh canon-g3000-enhanced/rastertocanonij-enhanced
sudo ./canon-g3000-enhanced/install.sh G3000
```

*(Replace `G3000` if your CUPS queue has a different name. You can also use `pkexec` instead of `sudo`.)*

Verify live options:
```bash
lpoptions -p G3000 -l
```

Optional — fix face-up reverse stacking (`3 → 2 → 1` so page 1 ends up on top):
```bash
lpoptions -p G3000 -o outputorder=reverse
```

### 2. Install the GNOME Shell Extension

```bash
chmod +x install-extension.sh canon_ivec.py canon_status.py
./install-extension.sh
```

Then **log out and log back in** (required on Wayland to load new extensions) and enable **Canon G3000 Monitor** in the Extensions app (or via `gnome-extensions enable canon-g3000@local`).

Configure the printer IP, CUPS queue name, poll interval, notifications, and top-bar label in the extension's native **libadwaita Preferences** window.

### 3. Optional: Background Status Notifier (`systemd --user`)

If you don't use the GNOME extension and want lightweight desktop notifications:

```bash
mkdir -p ~/.config/systemd/user
cp canon-g3000-monitor.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now canon-g3000-monitor.service
```

---

## Features

### Enhanced Print Dialog Options (CUPS Filter + PPD)

Appears natively under **Enhanced Controls** in every app's Print dialog:

| Option | Values |
| :--- | :--- |
| **Print Preset** | `Normal`, `DraftInkSaver`, `PhotoHigh`, `CrispText` |
| **Borderless** | `Off`, `On` (auto-maps `A4`/`Letter`/`4x6`/`5x7`/`8x10` → `.bl` and switches unsupported `plain`/`envelope`/`highres` media to `matte`) |
| **Ink Saver** | `Off`, `Light` (15%), `Medium` (28%), `Heavy` (40%) |
| **Enhanced Grayscale** | `Off`, `Luminance`, `HighContrastBW`, `InkSaverGray` |
| **Sharpening** | `Off`, `Light`, `Medium` |
| **Brightness** | `-40`, `-20`, `-10`, `0`, `+10`, `+20`, `+40` |
| **Contrast** | `-30`, `-15`, `0`, `+15`, `+30` |
| **Saturation** | `0%`, `50%`, `80%`, `100%`, `120%`, `140%` |
| **Gamma** | `0.8`, `0.9`, `1.0`, `1.1`, `1.2`, `1.4` |
| **Color Balance** | `Neutral`, `Warm`, `Cool`, `Vivid` |
| **Duplex Printing** | `None`, `DuplexNoTumble` (Long-Edge Manual), `DuplexTumble` (Short-Edge Manual) |

### Driver-Level Manual Duplex

Because the G3000 has no physical duplexer and Canon never ported Windows' flip-page wizard to Linux, `rastertocanonij-enhanced` implements it right in the CUPS pipeline:

1. Select **Two-Sided → Long-Edge (Manual)** or **Short-Edge (Manual)** in any app.
2. If `outputorder=reverse` is enabled, the filter automatically restores logical `1..N` page order before splitting so fronts and backs never scramble.
3. **Pass 1** (odd pages) prints immediately with all color/ink-saver/sharpening adjustments baked in.
4. **Pass 2** (even pages in reverse order, rotated **180°** for Short-Edge) is pre-rendered to `/var/tmp/canon-g3000-duplex/job-<id>/pass2.prn`.
5. The GNOME extension notifies you to flip and reload the stack into the rear tray, then displays a **Manual Duplex** card with **Print Back Sides** and **Cancel** buttons.
6. Single-page jobs bypass Pass 2 automatically.

> For odd page counts (e.g., 5 pages), remove the final sheet from the top of the output stack before reloading the rest for Pass 2.

### GNOME Shell Extension (`canon-g3000@local`)

- **Color-coded top-bar icon** + optional status label & active job count / `!` error badge.
- **Live status pill** (`Ready`, `Sleeping`, `Warming`, `Printing`, `Cleaning`, `Test Print`, `Warning`, `Error`, `Offline`).
- **Dynamic error banner** showing the exact Canon **Support Code** and official description (auto-fetched and cached from the printer's own `table_error.js` + `messID.js`).
- **Connection & Ink card** with rounded **Wi-Fi Signal** and **Link Quality** bars, ink status, and native `BSCCe` fields when queried.
- **Quick Presets (2×2):** *Normal A4*, *Draft Saver*, *Crisp B&W*, *4×6 Photo*.
- **Maintenance grid:** *Nozzle Check*, *Clean Head*, *Align Head*, *Test Page*, *Sync Clock*, *Kill Job* (firmware `CancelJob`).
- **Recent Prints card:** latest 3 completed CUPS jobs formatted cleanly (`Job #37 • 196 KB • 24 Dec, 06:05 PM`).
- **Active Jobs card:** live queue list with **Cancel All**.
- **Footer actions:** *Scan* (`simple-scan`), *Web UI*, *Printers*, red *Power Off* (`CLSS_MakeCommand_PowerOff`), and *Preferences*.
- **mDNS auto-discovery:** automatically finds the printer via Avahi if its DHCP IP changes.

---

## CLI Reference

### `canon_ivec.py`

Talks directly to the printer using Canon's installed `libcnnet2.so.1.2.3` IVEC/XML channel (with `fcntl.flock` serialization and kernel-default `SIGALRM` hard timeout to protect against C-level busy loops):

```bash
# Fast stateless HTTP status check (0% CPU, never locks BJNP)
./canon_ivec.py --status --json

# Force native IVEC + BSCCe status (CHD/CTK/MSI/jobprogress)
./canon_ivec.py --status --ivec --json

# Power off the printer remotely over Wi-Fi
./canon_ivec.py --power-off

# Cancel an active firmware-side job
./canon_ivec.py --cancel-job 00000001

# Sync the printer's internal clock to local PC time
./canon_ivec.py --set-time

# Direct JPEG print (bypasses CUPS rasterization)
./canon_ivec.py --jpeg photo.jpg --paper-size 4x6 --paper-type glossy

# Discover the printer's IPv4 address via mDNS
./canon_ivec.py --discover
```

### `canon_status.py`

```bash
./canon_status.py               # One-shot status printout
./canon_status.py --json        # JSON output
./canon_status.py --watch       # Stream status changes in terminal
./canon_status.py --notify      # Send notify-send desktop alerts
./canon_status.py --refresh-errors  # Re-cache Canon's error message table
```

---

## Hidden Commands Discovered in Canon's Linux Driver

Auditing `libcnbpcnclapicom2.so.5.0.0`, `libcnnet2.so.1.2.3`, and `tocnpwg` revealed several commands Canon ships in the binary without exposing in the Linux PPD:

- **Wired up here:** `CLSS_MakeCommand_PowerOff`, `CLSS_MakeCommand_CancelJob`, `CLSS_MakeCommand_SetTime`, `CLSS_MakeCommand_GetStatusDevice`, `CLSS_MakeCommand_SendDataJPEG`.
- **Internal / firmware commands (intentionally not exposed):** `VendorCmd → FRomUpMode` (firmware update mode — do not send casually), `HandOverOff`, `ModeShift`, and `vcn:selfPLIagreement`.
- **Not present in `cnijfilter2` v5.30:** `DeepClean`, `RollerClean`, `QuietMode`, `AutoPowerOff` timer XML templates, or native Draft/4800×1200 dpi quality flags.

---

## Known Hardware / Firmware Limitations

- **No remote Power On:** once completely powered down, the printer's Wi-Fi radio is off. Enable **Auto Power On** on the physical panel (hold **Stop** until Alarm flashes **18 times**, then press **Color**) if you want print jobs to wake it from standby.
- **No exact ink percentage:** the G3000's refillable tanks have no level sensors, so firmware reports `OK` / `Low / Empty` only.
- **No automatic duplex:** physical hardware limitation — solved via the Manual Duplex workflow above.

---

## Troubleshooting

- **CPU spike with `libcnnet2.so.1.2.3`:** Canon's closed-source library can busy-loop in C if a BJNP session stalls. To avoid this, both `canon_ivec.py --status` and the GNOME extension default to stateless HTTP polling (`JS_MDL/model.js`), and every IVEC command runs under both kernel-default `SIG_DFL` `SIGALRM` and `/usr/bin/timeout -k 2`.
- **GNOME Shell 51+ error (`No property vertical on StBoxLayout`):** already fixed by using `orientation: Clutter.Orientation.VERTICAL` and `row.layout_manager.homogeneous = true`.
- **Extension menu looks faded / uneven padding:** already fixed by using `PopupMenu.PopupMenuSection` instead of `PopupBaseMenuItem({ reactive: false })`.
- **Roll back the CUPS driver anytime:**
  ```bash
  sudo ./canon-g3000-enhanced/uninstall.sh G3000
  ```

---

## License

MIT — see [LICENSE](LICENSE).

> *Disclaimer: Not affiliated with or endorsed by Canon Inc. Canon's proprietary `cnijfilter2` libraries are NOT included in this repository and must be installed separately.*
