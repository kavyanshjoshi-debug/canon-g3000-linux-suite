#!/usr/bin/env python3
"""Talk directly to a Canon PIXMA G3000 using Canon's libcnnet2 IVEC/XML channel.

Features:
  --status            Read-only native IVEC + parsed BSCCe status
  --power-off         Send Canon's CLSS_MakeCommand_PowerOff XML
  --cancel-job [ID]   Send Canon's CancelJob XML (cancels firmware-side job)
  --set-time          Sync the printer's internal clock to local PC time
  --jpeg FILE         Print a JPEG directly via SendData JPEG
  --discover          Discover the printer IP via mDNS/Avahi
  --json              Emit structured JSON (for --status / --discover)
  --raw XML           Send a custom IVEC XML command
"""

from __future__ import annotations

import argparse
import ctypes
import datetime
import fcntl
import json
import os
import re
import signal
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any

IVEC_LOCK_FILE = "/tmp/canon-g3000-ivec.lock"

DEFAULT_HOST = os.environ.get("CANON_G3000_HOST", "192.168.16.151")
LIBCNNET = "/usr/lib64/libcnnet2.so.1.2.3"

CMD_GET_STATUS_DEVICE = (
    '<?xml version="1.0" encoding="utf-8" ?>'
    '<cmd xmlns:ivec="http://www.canon.com/ns/cmd/2008/07/common/">'
    '<ivec:contents>'
    '<ivec:operation>GetStatus</ivec:operation>'
    '<ivec:param_set servicetype="device"></ivec:param_set>'
    '</ivec:contents></cmd>'
)

# Exact XML template from Canon's libcnbpcnclapicom2.so.5.0.0 (CLSS_MakeCommand_PowerOff)
CMD_POWER_OFF = (
    '<?xml version="1.0" encoding="utf-8" ?>'
    '<cmd xmlns:ivec="http://www.canon.com/ns/cmd/2008/07/common/">'
    '<ivec:contents>'
    '<ivec:operation>PowerOff</ivec:operation>'
    '<ivec:param_set servicetype="device"></ivec:param_set>'
    '</ivec:contents></cmd>'
)

BSCC_BST_MAP = {
    "00": "idle",
    "01": "printing",
    "02": "busy",
    "04": "error",
    "08": "cleaning",
    "10": "warming",
}


def build_cancel_job_xml(job_id: str = "00000001") -> str:
    safe_id = re.sub(r"[^0-9A-Za-z_-]", "", job_id) or "00000001"
    return (
        '<?xml version="1.0" encoding="utf-8" ?>'
        '<cmd xmlns:ivec="http://www.canon.com/ns/cmd/2008/07/common/">'
        '<ivec:contents>'
        '<ivec:operation>CancelJob</ivec:operation>'
        '<ivec:param_set servicetype="print">'
        f'<ivec:jobID>{safe_id}</ivec:jobID>'
        '</ivec:param_set>'
        '</ivec:contents></cmd>'
    )


def build_set_time_xml(dt: datetime.datetime | None = None) -> str:
    now = dt or datetime.datetime.now()
    ts = now.strftime("%Y%m%d%H%M%S")
    return (
        '<?xml version="1.0" encoding="utf-8"?>'
        '<cmd xmlns:ivec="http://www.canon.com/ns/cmd/2008/07/common/">'
        '<ivec:contents>'
        '<ivec:operation>SetJobConfiguration</ivec:operation>'
        '<ivec:param_set servicetype="print">'
        '<ivec:jobID>00000001</ivec:jobID>'
        '<ivec:mismatch_mode>none</ivec:mismatch_mode>'
        f'<ivec:datetime>{ts}</ivec:datetime>'
        '</ivec:param_set>'
        '</ivec:contents></cmd>'
    )


def build_start_job_xml(job_id: str = "00000001", job_name: str = "DirectJPEG") -> str:
    safe_name = job_name.replace("<", "").replace(">", "").replace("&", "and")[:64]
    return (
        '<?xml version="1.0" encoding="utf-8" ?>'
        '<cmd xmlns:ivec="http://www.canon.com/ns/cmd/2008/07/common/">'
        '<ivec:contents>'
        '<ivec:operation>StartJob</ivec:operation>'
        '<ivec:param_set servicetype="print">'
        f'<ivec:jobID>{job_id}</ivec:jobID>'
        '<ivec:bidi></ivec:bidi>'
        f'<ivec:jobname>{safe_name}</ivec:jobname>'
        '<ivec:username>linux</ivec:username>'
        '<ivec:computername>fedora</ivec:computername>'
        '</ivec:param_set>'
        '</ivec:contents></cmd>'
    )


def build_set_config_xml(
    job_id: str = "00000001",
    paper_size: str = "4x6",
    paper_type: str = "glossy",
    borderless: bool = True,
) -> str:
    bl = "ON" if borderless else "OFF"
    return (
        '<?xml version="1.0" encoding="utf-8" ?>'
        '<cmd xmlns:ivec="http://www.canon.com/ns/cmd/2008/07/common/" '
        'xmlns:vcn="http://www.canon.com/ns/cmd/2008/07/canon/">'
        '<ivec:contents>'
        '<ivec:operation>SetConfiguration</ivec:operation>'
        '<ivec:param_set servicetype="print">'
        f'<ivec:jobID>{job_id}</ivec:jobID>'
        f'<vcn:papersize>{paper_size}</vcn:papersize>'
        f'<vcn:papertype>{paper_type}</vcn:papertype>'
        f'<vcn:borderlessprint>{bl}</vcn:borderlessprint>'
        '</ivec:param_set>'
        '</ivec:contents></cmd>'
    )


def build_send_jpeg_header_xml(data_size: int, job_id: str = "00000001") -> str:
    return (
        '<?xml version="1.0" encoding="utf-8" ?>'
        '<cmd xmlns:ivec="http://www.canon.com/ns/cmd/2008/07/common/">'
        '<ivec:contents>'
        '<ivec:operation>SendData</ivec:operation>'
        '<ivec:param_set servicetype="print">'
        f'<ivec:jobID>{job_id}</ivec:jobID>'
        '<ivec:format>JPEG</ivec:format>'
        f'<ivec:datasize>{data_size}</ivec:datasize>'
        '</ivec:param_set>'
        '</ivec:contents></cmd>'
    )


def build_end_job_xml(job_id: str = "00000001") -> str:
    return (
        '<?xml version="1.0" encoding="utf-8" ?>'
        '<cmd xmlns:ivec="http://www.canon.com/ns/cmd/2008/07/common/">'
        '<ivec:contents>'
        '<ivec:operation>EndJob</ivec:operation>'
        '<ivec:param_set servicetype="print">'
        f'<ivec:jobID>{job_id}</ivec:jobID>'
        '</ivec:param_set>'
        '</ivec:contents></cmd>'
    )


def parse_bscce(raw: str) -> dict[str, Any]:
    """Parse Canon BSCCe status string into structured fields."""
    fields: dict[str, str] = {}
    for part in raw.split(";"):
        part = part.strip()
        if ":" in part:
            k, v = part.split(":", 1)
            fields[k.strip()] = v.strip()

    msi_tokens = [t.strip() for t in fields.get("MSI", "").split(",") if t.strip()]
    bst = fields.get("BST", "")
    doc = fields.get("DOC", "")
    doc_parts = doc.split(",") if doc else []
    support_code = ""
    if len(doc_parts) >= 3 and doc_parts[2] not in ("", "NO", "00"):
        support_code = doc_parts[2]

    ctk_raw = fields.get("CTK", "")
    cartridges: dict[str, str] = {}
    if ctk_raw:
        # Format like "CL,SET,/,BK,SET"
        for group in ctk_raw.split("/"):
            toks = [t for t in group.split(",") if t]
            if len(toks) >= 2:
                cartridges[toks[0]] = toks[1]

    printheads = [t for t in fields.get("CHD", "").split(",") if t and t != "NO"]

    return {
        "raw": raw,
        "bst": bst,
        "bst_state": BSCC_BST_MAP.get(bst, "unknown" if bst else ""),
        "printheads": printheads,
        "cartridges": cartridges,
        "doc": doc,
        "support_code": support_code,
        "auto_power_on": "AON" in msi_tokens,
        "msi_flags": msi_tokens,
        "model_id": fields.get("MID", ""),
        "fields": fields,
    }


def extract_tag(xml_text: str, tag: str) -> str:
    m = re.search(rf"<[^:>]*:?{re.escape(tag)}>([^<]*)</", xml_text)
    return m.group(1).strip() if m else ""


def discover_printer_ip(timeout_s: float = 3.0) -> str | None:
    """Discover Canon G3000 IPv4 address via avahi-browse."""
    try:
        proc = subprocess.run(
            ["avahi-browse", "-r", "-p", "-t", "_printer._tcp"],
            capture_output=True,
            text=True,
            timeout=timeout_s,
            check=False,
        )
        for line in proc.stdout.splitlines():
            if not line.startswith("="):
                continue
            parts = line.split(";")
            if len(parts) < 8:
                continue
            proto = parts[2]
            name = parts[3]
            ip = parts[7]
            if proto == "IPv4" and "G3000" in name and re.match(r"^\d+\.\d+\.\d+\.\d+$", ip):
                return ip
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def _acquire_lock(timeout_s: float = 4.0):
    lock_fd = open(IVEC_LOCK_FILE, "w")
    deadline = time.monotonic() + timeout_s
    while True:
        try:
            fcntl.flock(lock_fd.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            return lock_fd
        except BlockingIOError:
            if time.monotonic() >= deadline:
                lock_fd.close()
                raise TimeoutError("Another Canon IVEC command is currently running")
            time.sleep(0.1)


def _cnnl_open_session(host: str, job_name: str = "canon-ivec", timeout_s: int = 8):
    # Keep kernel-default SIG_DFL for SIGALRM so the OS kills the process even
    # if libcnnet2 enters a C-level spin loop (CPython handlers wait for C return).
    signal.signal(signal.SIGALRM, signal.SIG_DFL)
    signal.alarm(timeout_s)
    lock_fd = _acquire_lock(min(4.0, float(timeout_s)))

    lib = ctypes.CDLL(LIBCNNET)
    handle = ctypes.c_void_p()
    rc = lib.CNNL_Init(ctypes.byref(handle))
    if rc != 0:
        lock_fd.close()
        raise RuntimeError(f"CNNL_Init failed (rc={rc})")

    rc = lib.CNNL_Open(handle, ctypes.c_char_p(host.encode("ascii")))
    if rc != 0:
        lib.CNNL_Terminate(ctypes.byref(handle))
        lock_fd.close()
        raise RuntimeError(f"CNNL_Open({host}) failed (rc={rc})")

    pc = ctypes.create_string_buffer(b"linux", 64)
    user = ctypes.create_string_buffer(b"user", 64)
    job = ctypes.create_string_buffer(job_name.encode("utf-8")[:250], 256)
    last_rc = -1
    for attempt in range(2):
        to = (ctypes.c_ulong * 2)(2000, 0)
        last_rc = lib.CNNL_SessionStart(handle, pc, user, job, 1, ctypes.byref(to))
        if last_rc == 0:
            return lib, handle, lock_fd
        if attempt < 1:
            time.sleep(0.4)

    lib.CNNL_Close(handle)
    lib.CNNL_Terminate(ctypes.byref(handle))
    lock_fd.close()
    raise RuntimeError(f"CNNL_SessionStart failed (rc={last_rc})")


def _cnnl_close_session(lib, handle, lock_fd=None) -> None:
    try:
        lib.CNNL_SessionEnd(handle, 1, 1500)
    except Exception:
        pass
    try:
        lib.CNNL_Close(handle)
    except Exception:
        pass
    try:
        lib.CNNL_Terminate(ctypes.byref(handle))
    except Exception:
        pass
    if lock_fd is not None:
        try:
            fcntl.flock(lock_fd.fileno(), fcntl.LOCK_UN)
            lock_fd.close()
        except Exception:
            pass
    signal.alarm(0)


def _cnnl_write_all(lib, handle, data: bytes) -> None:
    offset = 0
    chunk_size = 32768
    while offset < len(data):
        chunk = data[offset : offset + chunk_size]
        written = ctypes.c_ulong(0)
        rc = lib.CNNL_DataWrite(handle, chunk, len(chunk), ctypes.byref(written), 2, 3000)
        if rc != 0 or written.value == 0:
            raise RuntimeError(f"CNNL_DataWrite failed at offset {offset} (rc={rc}, written={written.value})")
        offset += written.value


def _cnnl_read_xml(lib, handle) -> str:
    chunks: list[bytes] = []
    for _ in range(8):
        rbuf = ctypes.create_string_buffer(65536)
        rlen = ctypes.c_ulong(0)
        rc_r = lib.CNNL_DataRead(handle, rbuf, ctypes.byref(rlen), 65536, 1, 2000)
        if rlen.value > 0:
            chunks.append(rbuf.raw[: rlen.value])
        if rc_r != 0 or rlen.value == 0:
            break
        if b"</cmd>" in chunks[-1]:
            break
    return b"".join(chunks).decode("utf-8", errors="replace")


def send_ivec(host: str, xml_str: str, timeout_s: int = 10) -> str:
    lib, handle, lock_fd = _cnnl_open_session(host, timeout_s=timeout_s)
    try:
        _cnnl_write_all(lib, handle, xml_str.encode("utf-8"))
        return _cnnl_read_xml(lib, handle)
    finally:
        _cnnl_close_session(lib, handle, lock_fd)


def send_direct_jpeg(
    host: str,
    jpeg_path: Path,
    paper_size: str = "4x6",
    paper_type: str = "glossy",
    borderless: bool = True,
    timeout_s: int = 30,
) -> dict[str, str]:
    jpeg_bytes = jpeg_path.read_bytes()
    if not jpeg_bytes.startswith(b"\xff\xd8"):
        raise ValueError(f"{jpeg_path} does not look like a valid JPEG file")

    lib, handle, lock_fd = _cnnl_open_session(host, job_name=jpeg_path.name, timeout_s=timeout_s)
    try:
        _cnnl_write_all(lib, handle, build_start_job_xml("00000001", jpeg_path.name).encode("utf-8"))
        start_resp = _cnnl_read_xml(lib, handle)
        job_id = extract_tag(start_resp, "jobID") or "00000001"

        _cnnl_write_all(lib, handle, build_set_config_xml(job_id, paper_size, paper_type, borderless).encode("utf-8"))
        cfg_resp = _cnnl_read_xml(lib, handle)

        _cnnl_write_all(lib, handle, build_send_jpeg_header_xml(len(jpeg_bytes), job_id).encode("utf-8"))
        _cnnl_write_all(lib, handle, jpeg_bytes)
        data_resp = _cnnl_read_xml(lib, handle)

        _cnnl_write_all(lib, handle, build_end_job_xml(job_id).encode("utf-8"))
        end_resp = _cnnl_read_xml(lib, handle)
        return {
            "job_id": job_id,
            "start": extract_tag(start_resp, "response"),
            "config": extract_tag(cfg_resp, "response"),
            "send": extract_tag(data_resp, "response"),
            "end": extract_tag(end_resp, "response"),
        }
    finally:
        _cnnl_close_session(lib, handle, lock_fd)


def fetch_http_status(host: str, timeout_s: float = 2.0) -> dict[str, Any]:
    """Stateless HTTP status check via model.js (0% CPU, never locks BJNP)."""
    req = urllib.request.Request(
        f"http://{host}/JS_MDL/model.js",
        headers={"Cache-Control": "no-cache"},
    )
    with urllib.request.urlopen(req, timeout=timeout_s) as resp:
        text = resp.read().decode("utf-8", errors="replace")
    vars_map = dict(re.findall(r"var\s+(g_\w+)\s*=\s*['\"]([^'\"]*)['\"]", text))
    bst = vars_map.get("g_bst_st", "0")
    state_map = {"0": "idle", "1": "busy", "2": "printing", "3": "error", "4": "warning", "5": "cleaning", "6": "test_print"}
    return {
        "host": host,
        "response": "OK",
        "status": state_map.get(bst, "unknown"),
        "support_code": "",
        "job_id": "",
        "job_progress": "",
        "bscce": {},
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Native IVEC XML helper for Canon PIXMA G3000.")
    parser.add_argument("--host", default=DEFAULT_HOST, help="Printer IP address")
    parser.add_argument("--json", action="store_true", help="Output structured JSON")
    parser.add_argument("--timeout", type=int, default=8, help="Timeout in seconds")
    parser.add_argument("--ivec", action="store_true", help="Force libcnnet2 IVEC transport for --status")
    parser.add_argument("--paper-size", default="4x6", help="JPEG print paper size (e.g. 4x6, A4, 5x7)")
    parser.add_argument("--paper-type", default="glossy", help="JPEG print paper type (e.g. glossy, plain, matte)")
    parser.add_argument("--bordered", action="store_true", help="Disable borderless for JPEG print")

    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--status", action="store_true", help="Query native IVEC + parsed BSCCe status")
    group.add_argument("--power-off", action="store_true", help="Send Canon PowerOff command")
    group.add_argument("--cancel-job", nargs="?", const="00000001", metavar="JOB_ID", help="Cancel active firmware job")
    group.add_argument("--set-time", action="store_true", help="Sync printer clock to PC local time")
    group.add_argument("--jpeg", metavar="FILE", help="Print a JPEG directly via SendData JPEG")
    group.add_argument("--discover", action="store_true", help="Discover Canon G3000 IP via mDNS/Avahi")
    group.add_argument("--raw", help="Send a raw IVEC XML command string")
    args = parser.parse_args()

    try:
        if args.discover:
            ip = discover_printer_ip()
            if args.json:
                print(json.dumps({"ip": ip}))
            elif ip:
                print(ip)
            else:
                print("Printer not found via mDNS.", file=sys.stderr)
                return 1
            return 0 if ip else 1

        if args.status:
            if not args.ivec:
                # Default to stateless HTTP status so polling never triggers libcnnet2's C spin loop.
                result = fetch_http_status(args.host, timeout_s=min(2.5, float(args.timeout)))
                if args.json:
                    print(json.dumps(result, indent=2))
                else:
                    print(f"Response: {result['response']}")
                    print(f"Status:   {result['status']}")
                return 0
            xml = send_ivec(args.host, CMD_GET_STATUS_DEVICE, timeout_s=args.timeout)
            resp = extract_tag(xml, "response")
            status = extract_tag(xml, "status")
            bscce_raw = extract_tag(xml, "ReadData")
            support = extract_tag(xml, "current_support_code")
            job_id = extract_tag(xml, "jobID")
            job_progress = extract_tag(xml, "jobprogress")
            bscce = parse_bscce(bscce_raw) if bscce_raw else {}
            result = {
                "host": args.host,
                "response": resp,
                "status": status,
                "support_code": support or bscce.get("support_code", ""),
                "job_id": job_id,
                "job_progress": job_progress,
                "bscce": bscce,
            }
            if args.json:
                print(json.dumps(result, indent=2))
            else:
                print(f"Response: {resp}")
                print(f"Status:   {status}")
                if result["support_code"]:
                    print(f"Support:  {result['support_code']}")
                if job_progress:
                    print(f"Progress: {job_progress}")
                if bscce.get("printheads"):
                    print(f"Heads:    {', '.join(bscce['printheads'])}")
                if bscce.get("cartridges"):
                    ctk = ", ".join(f"{k}={v}" for k, v in bscce["cartridges"].items())
                    print(f"Tanks:    {ctk}")
                if bscce:
                    print(f"AutoOn:   {'ON' if bscce.get('auto_power_on') else 'OFF'}")
            return 0 if resp == "OK" else 1

        if args.power_off:
            xml = send_ivec(args.host, CMD_POWER_OFF, timeout_s=args.timeout)
            resp = extract_tag(xml, "response")
            detail = extract_tag(xml, "response_detail")
            if args.json:
                print(json.dumps({"command": "PowerOff", "response": resp, "detail": detail}))
            else:
                print(f"PowerOff sent (response: {resp or 'none'}" + (f", {detail}" if detail else "") + ")")
            return 0

        if args.cancel_job is not None:
            xml = send_ivec(args.host, build_cancel_job_xml(args.cancel_job), timeout_s=args.timeout)
            resp = extract_tag(xml, "response")
            detail = extract_tag(xml, "response_detail")
            if args.json:
                print(json.dumps({"command": "CancelJob", "job_id": args.cancel_job, "response": resp, "detail": detail}))
            else:
                print(f"CancelJob({args.cancel_job}): {resp or 'none'}" + (f" ({detail})" if detail else ""))
            return 0 if resp == "OK" else 1

        if args.set_time:
            xml = send_ivec(args.host, build_set_time_xml(), timeout_s=args.timeout)
            resp = extract_tag(xml, "response")
            detail = extract_tag(xml, "response_detail")
            if args.json:
                print(json.dumps({"command": "SetTime", "response": resp, "detail": detail}))
            else:
                print(f"SetTime: {resp or 'none'}" + (f" ({detail})" if detail else ""))
            return 0 if resp == "OK" else 1

        if args.jpeg:
            res = send_direct_jpeg(
                args.host,
                Path(args.jpeg),
                paper_size=args.paper_size,
                paper_type=args.paper_type,
                borderless=not args.bordered,
                timeout_s=max(args.timeout, 30),
            )
            print(json.dumps(res, indent=2) if args.json else f"Direct JPEG print: {res}")
            return 0

        xml = send_ivec(args.host, args.raw, timeout_s=args.timeout)
        print(xml)
        return 0
    except Exception as exc:
        if args.json:
            print(json.dumps({"error": str(exc)}))
        else:
            print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
