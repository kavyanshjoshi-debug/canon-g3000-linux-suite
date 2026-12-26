#!/usr/bin/env python3
"""Live status monitor and desktop notifier for Canon PIXMA G3000."""

from __future__ import annotations

import argparse
import html
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any

DEFAULT_HOST = "192.168.16.151"
DEFAULT_QUEUE = "G3000"
CACHE_DIR = Path.home() / ".cache" / "canon-g3000-status"
ERROR_CACHE_FILE = CACHE_DIR / "error_messages.json"

BST_STATES = {
    "0": ("idle", "Ready to print."),
    "1": ("busy", "The printer is executing another task."),
    "2": ("printing", "The printer is in operation."),
    "3": ("error", "An error has occurred."),
    "4": ("warning", "Check the printer."),
    "5": ("cleaning", "Cleaning is in progress."),
    "6": ("test_print", "Test printing is in progress."),
    "7": ("busy", "The printer is busy."),
    "8": ("busy", "Preparing SSL/TLS. Please wait a while."),
}

KNOWN_ERR_IDS = {
    "HTTP_ERR_DISP_IDLE": "",
    "HTTP_ERR_DISP_WU": "Warming up...",
    "HTTP_ERR_DISP_SL": "Sleeping / energy-saving mode.",
    "HTTP_ERR_DISP_CL": "Cleaning in progress...",
}


@dataclass(frozen=True)
class PrinterStatus:
    online: bool
    host: str
    state_key: str
    state_label: str
    err_id: str = ""
    support_code: str = ""
    err_detail: str = ""
    signal_strength: str = ""
    link_quality: str = ""
    ink_empty: bool = False
    cups_jobs: tuple[str, ...] = ()
    error_message: str = ""

    def signature(self) -> tuple[Any, ...]:
        return (
            self.online,
            self.state_key,
            self.err_id,
            self.support_code,
            self.err_detail,
            self.ink_empty,
            self.cups_jobs,
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "online": self.online,
            "host": self.host,
            "state": self.state_key,
            "state_label": self.state_label,
            "err_id": self.err_id,
            "support_code": self.support_code,
            "err_detail": self.err_detail,
            "signal_strength": self.signal_strength,
            "link_quality": self.link_quality,
            "ink_empty": self.ink_empty,
            "cups_jobs": list(self.cups_jobs),
            "error_message": self.error_message,
        }


def fetch_text(url: str, timeout: float = 3.0) -> str:
    req = urllib.request.Request(url, headers={"Cache-Control": "no-cache"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", errors="replace")


def parse_js_vars(js_text: str) -> dict[str, str]:
    values: dict[str, str] = {}
    for match in re.finditer(r"var\s+(g_\w+)\s*=\s*['\"]([^'\"]*)['\"]", js_text):
        values[match.group(1)] = html.unescape(match.group(2))
    return values


def extract_support_code(err_id: str, err_url: str) -> str:
    if err_url:
        parsed = urllib.parse.urlparse(err_url)
        query = urllib.parse.parse_qs(parsed.query)
        err_vals = query.get("ERR", [])
        if err_vals and err_vals[0] and err_vals[0].upper() != "NO":
            return err_vals[0]
    match = re.search(r"_(?:DOC|DSC)_([0-9A-Za-z]+)", err_id)
    if match:
        return match.group(1)
    return ""


def load_error_table(host: str, force_refresh: bool = False) -> dict[str, str]:
    if not force_refresh and ERROR_CACHE_FILE.is_file():
        try:
            data = json.loads(ERROR_CACHE_FILE.read_text(encoding="utf-8"))
            if isinstance(data, dict) and data:
                return {str(k): str(v) for k, v in data.items()}
        except (OSError, json.JSONDecodeError):
            pass

    table: dict[str, str] = dict(KNOWN_ERR_IDS)
    try:
        err_tbl_js = fetch_text(f"http://{host}/rui/JS_TBL/table_error.js", timeout=4.0)
        mess_js = fetch_text(f"http://{host}/LANG/messID.js", timeout=4.0)

        messages: dict[str, str] = {}
        for m in re.finditer(r"(MES[A-Z0-9]+)\s*:\s*\"((?:\\.|[^\"])*)\"", mess_js):
            text = m.group(2).replace('\\"', '"').replace("<br>", " ").replace("<BR>", " ")
            text = re.sub(r"<[^>]+>", "", text).strip()
            messages[m.group(1)] = html.unescape(text)

        for m in re.finditer(r"(HTTP_ERR_[A-Z0-9_]+)\s*:\s*new ErrDtlMsg\(\{\s*errmsg:\s*'([^']*)'", err_tbl_js):
            err_id, mes_key = m.group(1), m.group(2)
            if mes_key and mes_key in messages:
                table[err_id] = messages[mes_key]
            elif err_id not in table:
                table[err_id] = ""

        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        ERROR_CACHE_FILE.write_text(json.dumps(table, indent=2, sort_keys=True), encoding="utf-8")
    except Exception:
        pass

    return table


def get_cups_jobs(queue: str) -> tuple[str, ...]:
    try:
        proc = subprocess.run(
            ["lpstat", "-o", queue],
            capture_output=True,
            text=True,
            timeout=2.0,
            check=False,
        )
        if proc.returncode != 0:
            return ()
        lines = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
        return tuple(lines)
    except (OSError, subprocess.SubprocessError):
        return ()


def poll_printer(host: str, queue: str, error_table: dict[str, str], timeout: float = 3.0) -> PrinterStatus:
    cups_jobs = get_cups_jobs(queue)
    try:
        model_js = fetch_text(f"http://{host}/JS_MDL/model.js", timeout=timeout)
    except Exception as exc:
        return PrinterStatus(
            online=False,
            host=host,
            state_key="offline",
            state_label="Printer is offline or unreachable.",
            cups_jobs=cups_jobs,
            error_message=str(exc),
        )

    vars_map = parse_js_vars(model_js)
    bst_st = vars_map.get("g_bst_st", "")
    err_id = vars_map.get("g_err_msg_id", "")
    err_url = vars_map.get("g_err_url", "")
    signal = vars_map.get("g_signal_strength", "")
    link = vars_map.get("g_link_quality", "")
    ink_empty = vars_map.get("g_ink_empty", "0") not in ("", "0")

    state_key, state_label = BST_STATES.get(bst_st, ("unknown", f"Unknown state ({bst_st or 'empty'})"))
    support_code = extract_support_code(err_id, err_url)
    err_detail = error_table.get(err_id, KNOWN_ERR_IDS.get(err_id, ""))

    if err_id == "HTTP_ERR_DISP_SL" and state_key == "idle":
        state_key = "sleeping"
        state_label = "Sleeping (ready when a job arrives)."
    elif err_id == "HTTP_ERR_DISP_WU" and state_key == "idle":
        state_key = "warming"
        state_label = "Warming up..."

    return PrinterStatus(
        online=True,
        host=host,
        state_key=state_key,
        state_label=state_label,
        err_id=err_id,
        support_code=support_code,
        err_detail=err_detail,
        signal_strength=signal,
        link_quality=link,
        ink_empty=ink_empty,
        cups_jobs=cups_jobs,
    )


def format_status(status: PrinterStatus) -> str:
    lines = [f"Canon G3000 ({status.host}): {status.state_label}"]
    if not status.online:
        if status.error_message:
            lines.append(f"  Reason: {status.error_message}")
    else:
        if status.support_code:
            lines.append(f"  Support Code: {status.support_code}")
        if status.err_detail:
            lines.append(f"  Detail: {status.err_detail}")
        elif status.err_id and status.err_id not in ("HTTP_ERR_DISP_IDLE", "HTTP_ERR_DISP_SL"):
            lines.append(f"  Status ID: {status.err_id}")
        if status.ink_empty:
            lines.append("  Ink Warning: Printer reports ink empty.")
        if status.signal_strength or status.link_quality:
            lines.append(f"  Wi-Fi: signal {status.signal_strength}% / link quality {status.link_quality}%")
    if status.cups_jobs:
        lines.append(f"  CUPS Queue ({len(status.cups_jobs)} active):")
        for job in status.cups_jobs:
            lines.append(f"    - {job}")
    return "\n".join(lines)


def send_notification(title: str, body: str, urgency: str = "normal", icon: str = "printer") -> None:
    try:
        subprocess.run(
            ["notify-send", "-a", "Canon G3000", "-u", urgency, "-i", icon, title, body],
            check=False,
            timeout=3.0,
        )
    except (OSError, subprocess.SubprocessError):
        pass


def notify_transition(
    prev: PrinterStatus | None,
    curr: PrinterStatus,
    own_jobs_only: bool = True,
    is_own_job: bool = False,
) -> None:
    if prev is None:
        if curr.state_key in ("error", "warning") and (not own_jobs_only or is_own_job):
            body = curr.err_detail or curr.state_label
            if curr.support_code:
                body = f"Support Code {curr.support_code}: {body}"
            send_notification("Canon G3000 Error", body, urgency="critical", icon="printer-error")
        return

    if not prev.online and curr.online:
        if not own_jobs_only:
            send_notification("Canon G3000 Online", curr.state_label, urgency="low", icon="printer")
        return
    if prev.online and not curr.online:
        if not own_jobs_only or is_own_job:
            send_notification("Canon G3000 Offline", "Cannot reach printer at " + curr.host, urgency="low", icon="printer-error")
        return

    if own_jobs_only and not is_own_job:
        return

    if curr.state_key in ("error", "warning") and (
        curr.state_key != prev.state_key
        or curr.support_code != prev.support_code
        or curr.err_id != prev.err_id
    ):
        body = curr.err_detail or curr.state_label
        if curr.support_code:
            body = f"Support Code {curr.support_code}: {body}"
        send_notification("Canon G3000 Error", body, urgency="critical", icon="printer-error")
    elif curr.state_key == "printing" and prev.state_key != "printing":
        job_info = f"\nJob: {curr.cups_jobs[0]}" if curr.cups_jobs else ""
        send_notification("Canon G3000 Printing", curr.state_label + job_info, urgency="normal", icon="printer-printing")
    elif curr.state_key == "cleaning" and prev.state_key != "cleaning":
        send_notification("Canon G3000 Cleaning", curr.state_label, urgency="normal", icon="printer")
    elif curr.state_key == "test_print" and prev.state_key != "test_print":
        send_notification("Canon G3000 Test Print", curr.state_label, urgency="normal", icon="printer")
    elif curr.state_key in ("idle", "sleeping") and prev.state_key in ("printing", "cleaning", "test_print", "error", "warning"):
        msg = "Finished printing." if prev.state_key == "printing" else curr.state_label
        if prev.state_key in ("error", "warning"):
            msg = "Error cleared — ready to print."
        send_notification("Canon G3000 Ready", msg, urgency="normal", icon="printer")

    if curr.ink_empty and not prev.ink_empty:
        send_notification("Canon G3000 Ink Alert", "The printer reports ink is empty.", urgency="critical", icon="printer-warning")


def main() -> int:
    parser = argparse.ArgumentParser(description="Live status monitor for Canon PIXMA G3000.")
    parser.add_argument("--host", default=os.environ.get("CANON_G3000_HOST", DEFAULT_HOST), help="Printer IP/hostname")
    parser.add_argument("--queue", default=os.environ.get("CANON_G3000_QUEUE", DEFAULT_QUEUE), help="CUPS queue name")
    parser.add_argument("--interval", type=float, default=3.0, help="Idle poll interval in seconds")
    parser.add_argument("--watch", action="store_true", help="Continuously print status changes")
    parser.add_argument("--notify", action="store_true", help="Send desktop notifications on status changes")
    parser.add_argument("--all-jobs", action="store_true", help="Notify even when other network devices print")
    parser.add_argument("--json", action="store_true", help="Output JSON instead of plain text")
    parser.add_argument("--refresh-errors", action="store_true", help="Re-fetch error code table from printer")
    args = parser.parse_args()

    error_table = load_error_table(args.host, force_refresh=args.refresh_errors)

    if not args.watch and not args.notify:
        status = poll_printer(args.host, args.queue, error_table)
        if args.json:
            print(json.dumps(status.to_dict(), indent=2))
        else:
            print(format_status(status))
        return 0 if status.online else 1

    prev: PrinterStatus | None = None
    last_own_job_ts = 0.0
    try:
        while True:
            curr = poll_printer(args.host, args.queue, error_table)
            now = time.monotonic()
            if curr.cups_jobs:
                last_own_job_ts = now
            is_own_job = bool(curr.cups_jobs) or (last_own_job_ts > 0 and (now - last_own_job_ts) < 90.0)
            if prev is None or curr.signature() != prev.signature():
                if args.watch or not args.notify:
                    ts = time.strftime("%H:%M:%S")
                    if args.json:
                        payload = curr.to_dict()
                        payload["timestamp"] = ts
                        print(json.dumps(payload), flush=True)
                    else:
                        print(f"[{ts}] {format_status(curr)}\n", flush=True)
                if args.notify:
                    notify_transition(prev, curr, own_jobs_only=not args.all_jobs, is_own_job=is_own_job)
                prev = curr

            active = curr.state_key in ("printing", "busy", "cleaning", "test_print", "warming") or bool(curr.cups_jobs)
            sleep_for = min(args.interval, 1.5) if active else args.interval
            time.sleep(max(0.5, sleep_for))
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
