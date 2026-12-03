#!/usr/bin/env python3
"""
Local HTTP control daemon inside the chrome-cdp container for lossless
PulseAudio sink_N.monitor -> PCM WAV capture onto /shared_recordings.

Avoids PulseAudio-over-TCP jitter and Chromium getDisplayMedia TabCapture bugs.
"""

from __future__ import annotations

import atexit
import json
import os
import signal
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Dict, List, Optional


SHARED_DIR = os.path.realpath(os.environ.get("SHARED_RECORDINGS_DIR", "/shared_recordings"))
PORT = int(os.environ.get("AUDIO_DAEMON_PORT", "4714"))
FRAGMENT_SIZE = os.environ.get("AUDIO_FRAGMENT_SIZE", "32768")
THREAD_QUEUE_SIZE = os.environ.get("AUDIO_THREAD_QUEUE_SIZE", "4096")


class Session:
    def __init__(self, session_id: str, pulse_sink: str, rel_base_path: str, base_abs_path: str) -> None:
        self.session_id = session_id
        self.pulse_sink = pulse_sink
        self.rel_base_path = rel_base_path
        self.base_abs_path = base_abs_path
        self.part_index = 0
        self.parts: List[str] = []
        self.proc: Optional[subprocess.Popen] = None
        self.is_paused = False
        self.stderr_tail: List[str] = []


_lock = threading.Lock()
_sessions: Dict[str, Session] = {}


def _log(msg: str) -> None:
    sys.stderr.write(f"[chrome-audio-daemon] {msg}\n")
    sys.stderr.flush()


def _resolve_under_shared(rel_path: str) -> str:
    clean = rel_path.lstrip("/").replace("\\", "/")
    target = os.path.realpath(os.path.join(SHARED_DIR, clean))
    if target != SHARED_DIR and not target.startswith(SHARED_DIR + os.sep):
        raise ValueError(f"Path escapes shared directory: {rel_path}")
    return target


def _drain_stderr(proc: subprocess.Popen, tail_buf: List[str]) -> None:
    if proc.stderr is None:
        return
    try:
        for raw_line in iter(proc.stderr.readline, b""):
            line = raw_line.decode("utf-8", errors="replace").rstrip()
            if line:
                tail_buf.append(line)
                if len(tail_buf) > 30:
                    del tail_buf[0]
                _log(f"ffmpeg: {line}")
    except Exception:
        pass


def _start_part(session: Session) -> None:
    parent = os.path.dirname(session.base_abs_path)
    os.makedirs(parent, exist_ok=True)
    part_path = f"{session.base_abs_path}.part{session.part_index}.wav"
    session.parts.append(part_path)

    cmd = [
        "ffmpeg",
        "-y",
        "-loglevel", "warning",
        "-f", "pulse",
        "-thread_queue_size", THREAD_QUEUE_SIZE,
        "-fragment_size", FRAGMENT_SIZE,
        "-i", f"{session.pulse_sink}.monitor",
        "-c:a", "pcm_s16le",
        part_path,
    ]
    _log(f"Starting session={session.session_id} sink={session.pulse_sink} part={session.part_index} -> {part_path}")
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )
    session.proc = proc
    threading.Thread(target=_drain_stderr, args=(proc, session.stderr_tail), daemon=True).start()

    # Wait briefly to verify ffmpeg opened the PulseAudio monitor source cleanly
    time.sleep(0.35)
    rc = proc.poll()
    if rc is not None:
        err_msg = "; ".join(session.stderr_tail[-5:]) or f"exit code {rc}"
        raise RuntimeError(f"ffmpeg exited early ({rc}): {err_msg}")


def _stop_proc(proc: Optional[subprocess.Popen]) -> None:
    if proc is None or proc.poll() is not None:
        return
    try:
        if proc.stdin and not proc.stdin.closed:
            proc.stdin.write(b"q\n")
            proc.stdin.flush()
            proc.stdin.close()
    except Exception:
        pass

    try:
        proc.wait(timeout=3.0)
        return
    except subprocess.TimeoutExpired:
        pass

    try:
        proc.send_signal(signal.SIGINT)
        proc.wait(timeout=2.0)
        return
    except Exception:
        pass

    try:
        proc.kill()
        proc.wait(timeout=2.0)
    except Exception:
        pass


def _cleanup_all() -> None:
    with _lock:
        for session in list(_sessions.values()):
            _stop_proc(session.proc)
            session.proc = None
        _sessions.clear()


atexit.register(_cleanup_all)


def _finalize_parts(session: Session, discard: bool) -> dict:
    valid_parts = [p for p in session.parts if os.path.exists(p) and os.path.getsize(p) > 44]
    final_abs = f"{session.base_abs_path}.wav"
    final_rel = f"{session.rel_base_path}.wav"

    if discard:
        for p in session.parts:
            try:
                if os.path.exists(p):
                    os.unlink(p)
            except Exception:
                pass
        if os.path.exists(final_abs):
            try:
                os.unlink(final_abs)
            except Exception:
                pass
        return {"ok": True, "discarded": True}

    if not valid_parts:
        return {"ok": True, "relativePath": None, "bytes": 0}

    if len(valid_parts) == 1:
        os.replace(valid_parts[0], final_abs)
    else:
        concat_txt = f"{session.base_abs_path}.parts.txt"
        with open(concat_txt, "w", encoding="utf-8") as fh:
            for p in valid_parts:
                escaped = p.replace("'", "'\\''")
                fh.write(f"file '{escaped}'\n")
        try:
            subprocess.run(
                [
                    "ffmpeg",
                    "-y",
                    "-loglevel", "warning",
                    "-f", "concat",
                    "-safe", "0",
                    "-i", concat_txt,
                    "-c", "copy",
                    final_abs,
                ],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
        finally:
            for p in valid_parts:
                try:
                    if os.path.exists(p):
                        os.unlink(p)
                except Exception:
                    pass
            try:
                if os.path.exists(concat_txt):
                    os.unlink(concat_txt)
            except Exception:
                pass

    size = os.path.getsize(final_abs) if os.path.exists(final_abs) else 0
    return {"ok": True, "relativePath": final_rel, "bytes": size}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args) -> None:
        return

    def _send_json(self, code: int, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", "0") or "0")
        raw = self.rfile.read(length) if length > 0 else b"{}"
        return json.loads(raw.decode("utf-8")) if raw else {}

    def do_GET(self) -> None:
        if self.path == "/health":
            with _lock:
                active = [
                    {"sessionId": s.session_id, "pulseSink": s.pulse_sink, "isPaused": s.is_paused}
                    for s in _sessions.values()
                ]
            self._send_json(200, {"ok": True, "activeSessions": active})
            return
        self._send_json(404, {"ok": False, "error": "not found"})

    def do_POST(self) -> None:
        try:
            data = self._read_json()
        except Exception as exc:
            self._send_json(400, {"ok": False, "error": f"invalid json: {exc}"})
            return

        session_id = str(data.get("sessionId") or "").strip()
        if not session_id:
            self._send_json(400, {"ok": False, "error": "sessionId required"})
            return

        if self.path == "/start":
            pulse_sink = str(data.get("pulseSink") or "").strip()
            rel_base_path = str(data.get("relBasePath") or "").strip()
            if not pulse_sink or not rel_base_path:
                self._send_json(400, {"ok": False, "error": "pulseSink and relBasePath required"})
                return
            try:
                base_abs_path = _resolve_under_shared(rel_base_path)
            except Exception as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
                return

            with _lock:
                # Reap any stale session on the same session_id or pulse_sink
                for sid, existing in list(_sessions.items()):
                    if sid == session_id or existing.pulse_sink == pulse_sink:
                        _log(f"Reaping stale session={sid} on sink={existing.pulse_sink}")
                        _stop_proc(existing.proc)
                        existing.proc = None
                        _finalize_parts(existing, discard=True)
                        _sessions.pop(sid, None)

                session = Session(session_id, pulse_sink, rel_base_path.lstrip("/").replace("\\", "/"), base_abs_path)
                try:
                    _start_part(session)
                except Exception as exc:
                    _stop_proc(session.proc)
                    _finalize_parts(session, discard=True)
                    self._send_json(500, {"ok": False, "error": str(exc)})
                    return
                _sessions[session_id] = session

            self._send_json(200, {"ok": True, "sessionId": session_id, "pulseSink": pulse_sink})
            return

        if self.path == "/pause":
            with _lock:
                session = _sessions.get(session_id)
                if not session:
                    self._send_json(404, {"ok": False, "error": "session not found"})
                    return
                if not session.is_paused:
                    _stop_proc(session.proc)
                    session.proc = None
                    session.is_paused = True
                    session.part_index += 1
            self._send_json(200, {"ok": True, "paused": True})
            return

        if self.path == "/resume":
            with _lock:
                session = _sessions.get(session_id)
                if not session:
                    self._send_json(404, {"ok": False, "error": "session not found"})
                    return
                if session.is_paused:
                    session.is_paused = False
                    try:
                        _start_part(session)
                    except Exception as exc:
                        self._send_json(500, {"ok": False, "error": str(exc)})
                        return
            self._send_json(200, {"ok": True, "paused": False})
            return

        if self.path == "/stop":
            discard = bool(data.get("discard", False))
            with _lock:
                session = _sessions.pop(session_id, None)
                if not session:
                    self._send_json(200, {"ok": True, "relativePath": None, "bytes": 0, "alreadyStopped": True})
                    return
                _stop_proc(session.proc)
                session.proc = None
                try:
                    res = _finalize_parts(session, discard=discard)
                except Exception as exc:
                    self._send_json(500, {"ok": False, "error": str(exc)})
                    return
            self._send_json(200, res)
            return

        self._send_json(404, {"ok": False, "error": "not found"})


def main() -> None:
    os.makedirs(SHARED_DIR, exist_ok=True)
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    _log(f"Listening on 0.0.0.0:{PORT}, shared_dir={SHARED_DIR}")

    def handle_sig(signum, frame):
        _cleanup_all()
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, handle_sig)
    signal.signal(signal.SIGINT, handle_sig)
    server.serve_forever()


if __name__ == "__main__":
    main()
