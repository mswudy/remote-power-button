#!/usr/bin/env python3
"""Self-hosted backend for the one-button control page.

The browser only talks same-origin HTTP to this service. MQTT credentials stay
on the server and never reach the browser. A TLS reverse proxy terminates
HTTPS; when
``device_tokens`` is present in config.json this service also enforces
per-device enrollment links and cookies.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import secrets
import signal
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import paho.mqtt.client as mqtt


TOPIC_SUFFIXES = ("state", "config", "event")
ACTION_TOPIC_SUFFIX = "cmd"
ACCEPT_TIMEOUT_MS = 10_000
DONE_TIMEOUT_MS = 20_000
MAINTENANCE_INTERVAL_S = 0.25
MAX_BODY_BYTES = 1024
DEVICE_COOKIE_NAME = "rpb_device"
DEVICE_COOKIE_MAX_AGE = 365 * 24 * 60 * 60
DEVICE_UNLOCK_PREFIX = "/unlock/"


def now_ms() -> int:
    return int(time.time() * 1000)


def log(message: str) -> None:
    print(message, flush=True)


def load_device_tokens(config: dict) -> list[str] | None:
    """Return active device tokens, or None when device token auth is off.

    A present but empty list is meaningful: it enables token auth and denies
    everyone. A missing key keeps the legacy deployment mode compatible with
    an outer Caddy Basic Auth gate.
    """
    if "device_tokens" not in config:
        return None
    raw = config["device_tokens"]
    if not isinstance(raw, list):
        raise ValueError("device_tokens must be a list")
    tokens: list[str] = []
    names: set[str] = set()
    for index, item in enumerate(raw):
        if not isinstance(item, dict):
            raise ValueError(f"device_tokens[{index}] must be an object")
        name = item.get("name")
        token = item.get("token")
        if not isinstance(name, str) or not name.strip() or len(name) > 64:
            raise ValueError(f"device_tokens[{index}].name is invalid")
        if not isinstance(token, str) or len(token) < 32 or any(ch.isspace() for ch in token):
            raise ValueError(f"device_tokens[{index}].token is invalid")
        if name in names or token in tokens:
            raise ValueError(f"device_tokens[{index}] is a duplicate")
        names.add(name)
        tokens.append(token)
    return tokens


def parse_angle_tenths(value) -> int | None:
    """Validate an angle in degrees against the firmware's 0.5-degree grid."""
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return None
    tenths = value * 10.0
    rounded = round(tenths)
    if abs(tenths - rounded) > 1e-6:
        return None
    if rounded < 0 or rounded > 1800 or rounded % 5 != 0:
        return None
    return int(rounded)


def parse_tap_hold_ms(value) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return None
    if isinstance(value, float):
        if not value.is_integer():
            return None
        value = int(value)
    if value < 50 or value > 2000:
        return None
    return int(value)


def validate_config_update(data: dict) -> tuple[dict | None, str]:
    if not isinstance(data, dict):
        return None, "invalid_request"
    rest = parse_angle_tenths(data.get("rest_deg"))
    if rest is None:
        return None, "invalid_rest_deg"
    press = parse_angle_tenths(data.get("press_deg"))
    if press is None:
        return None, "invalid_press_deg"
    hold = parse_tap_hold_ms(data.get("tap_hold_ms"))
    if hold is None:
        return None, "invalid_tap_hold_ms"
    if abs(rest - press) < 10:
        return None, "angle_separation"
    return {
        "rest_deg": rest / 10.0,
        "press_deg": press / 10.0,
        "tap_hold_ms": hold,
    }, ""


def parse_device_config(data: dict) -> dict | None:
    """Return a validated, display-safe subset of a device /config message."""
    if not isinstance(data, dict) or data.get("v") != 1:
        return None
    rev = data.get("rev")
    if isinstance(rev, bool) or not isinstance(rev, int) or rev < 0:
        return None
    rest = parse_angle_tenths(data.get("rest_deg"))
    press = parse_angle_tenths(data.get("press_deg"))
    hold = parse_tap_hold_ms(data.get("tap_hold_ms"))
    if rest is None or press is None or hold is None or abs(rest - press) < 10:
        return None
    parsed = {
        "rev": rev,
        "rest_deg": rest / 10.0,
        "press_deg": press / 10.0,
        "tap_hold_ms": hold,
    }
    if "long_hold_ms" in data:
        long_hold = data.get("long_hold_ms")
        if isinstance(long_hold, bool) or not isinstance(long_hold, int) or not 4000 <= long_hold <= 10000:
            return None
        parsed["long_hold_ms"] = long_hold
    return parsed


class QuickController:
    def __init__(self, config: dict):
        self.config = config
        self.device_id = str(config["device_id"])
        self.prefix = f"rpb/v1/{self.device_id}"
        self.lock = threading.RLock()
        self.mqtt_connected = False
        self.subscribed = False
        self._sub_mids: set[int] = set()
        self.device = self._initial_device()
        self.config_data: dict | None = None
        self.last_event: dict | None = None
        self.pending: dict | None = None
        self.last_result: dict | None = None
        self.pending_path = Path(config.get("pending_file", "/var/lib/rpb-quick/pending.json"))
        self._load_pending()

        self.client = mqtt.Client(
            client_id=str(config.get("client_id", "rpb-quick")),
            clean_session=True,
            protocol=mqtt.MQTTv311,
        )
        self.client.username_pw_set(str(config["username"]), str(config["password"]))
        self.client.tls_set(ca_certs=str(config["ca_cert"]))
        self.client.tls_insecure_set(False)
        self.client.reconnect_delay_set(min_delay=1, max_delay=30)
        self.client.on_connect = self._on_connect
        self.client.on_disconnect = self._on_disconnect
        self.client.on_subscribe = self._on_subscribe
        self.client.on_message = self._on_message

        self._stop = threading.Event()
        self._maintenance = threading.Thread(
            target=self._maintenance_loop, name="rpb-quick-maintenance", daemon=True
        )

    @staticmethod
    def _initial_device() -> dict:
        return {
            "state_seen": False,
            "online": False,
            "ready": False,
            "calibrated": False,
            "force_off_enabled": False,
            "fw": None,
        }

    def _topic(self, suffix: str) -> str:
        return f"{self.prefix}/{suffix}"

    # -------------------- persistence --------------------
    def _load_pending(self) -> None:
        try:
            if not self.pending_path.exists():
                return
            data = json.loads(self.pending_path.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                raise ValueError("pending file is not an object")
            stage = data.get("stage")
            if stage not in ("awaiting_accept", "accepted", "unresolved"):
                raise ValueError("pending file has an unexpected stage")
            if data.get("kind") not in (None, "tap", "config"):
                raise ValueError("pending file has an unexpected kind")
            data.setdefault("kind", "tap")
            # On restart we cannot know whether the device acted: fail closed.
            data["stage"] = "unresolved"
            data["reason"] = "service_restart"
            data["deadline_ms"] = None
            self.pending = data
            self._persist_pending()
            log("[quick] recovered an unfinished action; it is now unresolved")
        except Exception as exc:
            log(f"[quick] pending state unreadable ({exc}); refusing actions until acknowledged")
            self.pending = {
                "id": "",
                "stage": "unresolved",
                "reason": "pending_file_corrupt",
                "started_ms": now_ms(),
                "deadline_ms": None,
            }
            try:
                self._persist_pending()
            except Exception:
                pass

    def _persist_pending(self) -> bool:
        try:
            self.pending_path.parent.mkdir(parents=True, exist_ok=True)
            if self.pending is None:
                self.pending_path.unlink(missing_ok=True)
                return True
            tmp = self.pending_path.with_suffix(".tmp")
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(self.pending, fh, separators=(",", ":"))
                fh.flush()
                os.fsync(fh.fileno())
            os.chmod(tmp, 0o600)
            os.replace(tmp, self.pending_path)
            return True
        except Exception as exc:
            log(f"[quick] failed to persist pending state: {exc}")
            return False

    # -------------------- MQTT callbacks --------------------
    def _on_connect(self, client, userdata, flags, rc):
        with self.lock:
            self.mqtt_connected = rc == 0
            self.subscribed = False
            self._sub_mids.clear()
            # Do not trust stale state while a new subscription is being set up.
            self.device = self._initial_device()
            self.config_data = None
        if rc != 0:
            log(f"[quick] MQTT connect refused: rc={rc}")
            return
        mids: set[int] = set()
        for suffix in TOPIC_SUFFIXES:
            try:
                result, mid = client.subscribe(self._topic(suffix), qos=1)
                if result == mqtt.MQTT_ERR_SUCCESS:
                    mids.add(mid)
                else:
                    log(f"[quick] subscribe request failed for {suffix}: rc={result}")
            except Exception as exc:
                log(f"[quick] subscribe failed for {suffix}: {exc}")
        with self.lock:
            self._sub_mids = mids
        if not mids:
            log("[quick] no subscriptions accepted; waiting for reconnect")

    def _on_subscribe(self, client, userdata, mid, granted_qos):
        with self.lock:
            if mid not in self._sub_mids:
                return
            if any(qos == 128 for qos in granted_qos):
                log(f"[quick] subscription mid={mid} rejected by broker")
                self._sub_mids.discard(mid)
                self.subscribed = False
                return
            self._sub_mids.discard(mid)
            if not self._sub_mids:
                self.subscribed = True
                log("[quick] subscribed to state/config/event")

    def _on_disconnect(self, client, userdata, rc):
        with self.lock:
            self.mqtt_connected = False
            self.subscribed = False
            self._sub_mids.clear()
            self.device = self._initial_device()
            self.config_data = None
            if self.pending and self.pending.get("stage") != "unresolved":
                self._mark_unresolved_locked("broker_disconnected")
        log(f"[quick] MQTT disconnected (rc={rc})")

    def _on_message(self, client, userdata, msg):
        try:
            data = json.loads(msg.payload.decode("utf-8"))
        except Exception:
            return
        if not isinstance(data, dict) or data.get("v") != 1:
            return
        topic = msg.topic
        with self.lock:
            if topic == self._topic("state"):
                fw = data.get("fw")
                self.device = {
                    "state_seen": True,
                    "online": data.get("online") is True,
                    "ready": data.get("ready") is True,
                    "calibrated": data.get("calibrated") is True,
                    "force_off_enabled": data.get("force_off_enabled") is True,
                    "fw": fw if isinstance(fw, str) else None,
                }
            elif topic == self._topic("config"):
                parsed = parse_device_config(data)
                if parsed is not None:
                    self.config_data = parsed
                else:
                    log("[quick] ignored invalid device config message")
            elif topic == self._topic("event"):
                self._handle_event_locked(data)

    # -------------------- action state machine --------------------
    def _mark_unresolved_locked(self, reason: str) -> None:
        if not self.pending:
            return
        if self.pending.get("stage") == "unresolved":
            return
        self.pending["stage"] = "unresolved"
        self.pending["reason"] = str(reason)[:64]
        self.pending["deadline_ms"] = None
        self._persist_pending()
        log(f"[quick] action {self.pending.get('id', '?')} became unresolved: {self.pending['reason']}")

    def _handle_event_locked(self, data: dict) -> None:
        stage = data.get("stage")
        reason = data.get("reason")
        self.last_event = {
            "stage": str(stage) if isinstance(stage, str) else "",
            "reason": str(reason)[:64] if isinstance(reason, str) else "",
            "at_ms": now_ms(),
        }
        if not self.pending:
            log("[quick] ignored event without a pending action")
            return
        event_id = data.get("id")
        if event_id != self.pending.get("id"):
            log(f"[quick] ignored event with non-matching id: {event_id!r}")
            return
        if self.pending.get("stage") == "unresolved":
            log(f"[quick] ignored late event for unresolved action: {data.get('stage')!r}")
            return
        kind = self.pending.get("kind", "tap")
        if stage == "accepted":
            self.pending["stage"] = "accepted"
            self.pending["deadline_ms"] = now_ms() + DONE_TIMEOUT_MS
            self._persist_pending()
            log(f"[quick] action {self.pending.get('id')} accepted")
        elif stage == "done":
            action_id = self.pending.get("id")
            self.pending = None
            self.last_result = {"kind": kind, "status": "done", "at_ms": now_ms()}
            self._persist_pending()
            log(f"[quick] action {action_id} done")
        elif stage == "rejected":
            action_id = self.pending.get("id")
            self.pending = None
            self.last_result = {
                "kind": kind,
                "status": "rejected",
                "reason": str(reason)[:64] if isinstance(reason, str) else "",
                "at_ms": now_ms(),
            }
            self._persist_pending()
            log(f"[quick] action {action_id} rejected: {self.last_result['reason']}")
        elif stage == "unknown":
            self._mark_unresolved_locked(str(reason) if isinstance(reason, str) and reason else "device_unknown")

    def _expire_pending_locked(self, current_ms: int) -> None:
        if not self.pending:
            return
        stage = self.pending.get("stage")
        deadline = self.pending.get("deadline_ms")
        if stage in ("awaiting_accept", "accepted") and isinstance(deadline, int) and current_ms >= deadline:
            self._mark_unresolved_locked(f"timeout_{stage}")

    def _maintenance_loop(self) -> None:
        while not self._stop.wait(MAINTENANCE_INTERVAL_S):
            try:
                with self.lock:
                    self._expire_pending_locked(now_ms())
            except Exception as exc:
                log(f"[quick] maintenance error: {exc}")

    def _can_tap_locked(self) -> tuple[bool, str]:
        if not self.mqtt_connected or not self.subscribed:
            return False, "mqtt_disconnected"
        if self.pending:
            if self.pending.get("stage") == "unresolved":
                return False, "unresolved"
            return False, "action_in_progress"
        if not self.device.get("state_seen") or not self.device.get("online"):
            return False, "device_offline"
        if not self.device.get("calibrated"):
            return False, "not_calibrated"
        if not self.device.get("ready"):
            return False, "device_not_ready"
        return True, ""

    def _can_config_locked(self) -> tuple[bool, str]:
        if not self.mqtt_connected or not self.subscribed:
            return False, "mqtt_disconnected"
        if self.pending:
            if self.pending.get("stage") == "unresolved":
                return False, "unresolved"
            return False, "action_in_progress"
        if not self.device.get("state_seen") or not self.device.get("online"):
            return False, "device_offline"
        if self.config_data is None:
            return False, "config_unavailable"
        return True, ""

    def _snapshot_locked(self) -> dict:
        can_tap, block_reason = self._can_tap_locked()
        can_config, config_block_reason = self._can_config_locked()
        current_ms = now_ms()
        pending = None
        if self.pending:
            pending = {
                "kind": self.pending.get("kind", "tap"),
                "stage": self.pending.get("stage"),
                "reason": self.pending.get("reason", ""),
                "age_ms": max(0, current_ms - int(self.pending.get("started_ms") or current_ms)),
            }
            deadline = self.pending.get("deadline_ms")
            if isinstance(deadline, int):
                pending["remaining_ms"] = max(0, deadline - current_ms)
        return {
            "service": {
                "mqtt_connected": bool(self.mqtt_connected),
                "subscribed": bool(self.subscribed),
            },
            "device": dict(self.device),
            "config": dict(self.config_data) if self.config_data else None,
            "pending": pending,
            "can_tap": can_tap,
            "block_reason": block_reason,
            "can_config": can_config,
            "config_block_reason": config_block_reason,
            "last_event": dict(self.last_event) if self.last_event else None,
            "last_result": dict(self.last_result) if self.last_result else None,
        }

    def snapshot(self) -> dict:
        with self.lock:
            return self._snapshot_locked()

    def request_tap(self) -> tuple[int, dict]:
        with self.lock:
            can_tap, block_reason = self._can_tap_locked()
            if not can_tap:
                return 409, {
                    "ok": False,
                    "error": block_reason,
                    "snapshot": self._snapshot_locked(),
                }
            action_id = str(uuid.uuid4())
            exp = int(time.time()) + 30
            now = now_ms()
            self.pending = {
                "id": action_id,
                "kind": "tap",
                "stage": "awaiting_accept",
                "started_ms": now,
                "deadline_ms": now + ACCEPT_TIMEOUT_MS,
            }
            self.last_result = None
            if not self._persist_pending():
                self.pending = None
                return 503, {
                    "ok": False,
                    "error": "state_persist_failed",
                    "snapshot": self._snapshot_locked(),
                }
            client = self.client
        payload = json.dumps(
            {"v": 1, "id": action_id, "action": "tap", "exp": exp},
            separators=(",", ":"),
        )
        try:
            info = client.publish(self._topic(ACTION_TOPIC_SUFFIX), payload, qos=1, retain=False)
            published_rc = info.rc
        except Exception as exc:
            log(f"[quick] publish exception: {exc}")
            published_rc = mqtt.MQTT_ERR_NO_CONN
        if published_rc != mqtt.MQTT_ERR_SUCCESS:
            with self.lock:
                if self.pending and self.pending.get("id") == action_id:
                    self._mark_unresolved_locked("publish_failed")
                return 502, {
                    "ok": False,
                    "error": "publish_failed",
                    "snapshot": self._snapshot_locked(),
                }
        log(f"[quick] tap queued id={action_id}")
        with self.lock:
            return 202, {"ok": True, "snapshot": self._snapshot_locked()}

    def request_config(self, update: dict) -> tuple[int, dict]:
        clean, error = validate_config_update(update)
        if error:
            with self.lock:
                return 400, {
                    "ok": False,
                    "error": error,
                    "snapshot": self._snapshot_locked(),
                }
        with self.lock:
            can_config, block_reason = self._can_config_locked()
            if not can_config or self.config_data is None:
                return 409, {
                    "ok": False,
                    "error": block_reason or "config_unavailable",
                    "snapshot": self._snapshot_locked(),
                }
            action_id = str(uuid.uuid4())
            exp = int(time.time()) + 30
            now = now_ms()
            base_rev = self.config_data["rev"]
            self.pending = {
                "id": action_id,
                "kind": "config",
                "stage": "awaiting_accept",
                "started_ms": now,
                "deadline_ms": now + ACCEPT_TIMEOUT_MS,
            }
            self.last_result = None
            if not self._persist_pending():
                self.pending = None
                return 503, {
                    "ok": False,
                    "error": "state_persist_failed",
                    "snapshot": self._snapshot_locked(),
                }
            client = self.client
        payload = json.dumps(
            {
                "v": 1,
                "id": action_id,
                "exp": exp,
                "base_rev": base_rev,
                "rest_deg": clean["rest_deg"],
                "press_deg": clean["press_deg"],
                "tap_hold_ms": clean["tap_hold_ms"],
            },
            separators=(",", ":"),
        )
        try:
            info = client.publish(self._topic("config/set"), payload, qos=1, retain=False)
            published_rc = info.rc
        except Exception as exc:
            log(f"[quick] config publish exception: {exc}")
            published_rc = mqtt.MQTT_ERR_NO_CONN
        if published_rc != mqtt.MQTT_ERR_SUCCESS:
            with self.lock:
                if self.pending and self.pending.get("id") == action_id:
                    self._mark_unresolved_locked("publish_failed")
                return 502, {
                    "ok": False,
                    "error": "publish_failed",
                    "snapshot": self._snapshot_locked(),
                }
        log(f"[quick] config save queued id={action_id} base_rev={base_rev}")
        with self.lock:
            return 202, {"ok": True, "snapshot": self._snapshot_locked()}

    def acknowledge(self) -> tuple[int, dict]:
        with self.lock:
            if not self.pending or self.pending.get("stage") != "unresolved":
                return 409, {
                    "ok": False,
                    "error": "no_unresolved_action",
                    "snapshot": self._snapshot_locked(),
                }
            action_id = self.pending.get("id")
            kind = self.pending.get("kind", "tap")
            self.pending = None
            self.last_result = {"kind": kind, "status": "acknowledged", "at_ms": now_ms()}
            self._persist_pending()
            log(f"[quick] unresolved action {action_id} acknowledged by user")
            return 200, {"ok": True, "snapshot": self._snapshot_locked()}

    # -------------------- lifecycle --------------------
    def start(self) -> None:
        self.client.connect_async(
            str(self.config["broker_host"]), int(self.config["broker_port"]), keepalive=30
        )
        self.client.loop_start()
        self._maintenance.start()
        log(
            f"[quick] backend started; broker={self.config['broker_host']}:"
            f"{self.config['broker_port']} device={self.device_id}"
        )

    def stop(self) -> None:
        self._stop.set()
        try:
            self.client.disconnect()
        except Exception:
            pass
        try:
            self.client.loop_stop()
        except Exception:
            pass


# -------------------- HTTP layer --------------------
CSP = (
    "default-src 'self'; script-src 'self'; style-src 'self'; "
    "img-src 'self' data:; connect-src 'self'; base-uri 'none'; "
    "form-action 'none'; object-src 'none'; frame-ancestors 'none'"
)

STATIC_FILES = {
    "/app.js": ("app.js", "application/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/favicon.svg": ("favicon.svg", "image/svg+xml"),
}

STATIC_DIR = Path(__file__).resolve().parent / "static"


class QuickHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "RPBQuick/1.0"
    sys_version = ""

    def log_message(self, fmt, *args):  # polling every second must not spam logs
        return

    @property
    def controller(self) -> QuickController:
        return self.server.controller  # type: ignore[attr-defined]

    def _send(self, status: int, body: bytes, content_type: str, csp: str | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()")
        self.send_header("Content-Security-Policy", csp or CSP)
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(body)
            except BrokenPipeError:
                pass

    def _send_json(self, status: int, payload: dict) -> None:
        self._send(status, json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"), "application/json; charset=utf-8")

    def _device_tokens(self) -> list[str] | None:
        return getattr(self.server, "device_tokens", None)

    def _device_authorized(self) -> bool:
        tokens = self._device_tokens()
        if tokens is None:
            # Backward-compatible mode: an outer reverse proxy/Basic Auth gate
            # is responsible for access control.
            return True
        if not tokens:
            return False
        cookie = self.headers.get("Cookie", "")
        candidate = ""
        for part in cookie.split(";"):
            name, sep, value = part.strip().partition("=")
            if sep and name == DEVICE_COOKIE_NAME:
                candidate = value
                break
        if not candidate:
            return False
        matched = False
        for token in tokens:
            if secrets.compare_digest(candidate, token):
                matched = True
        return matched

    def _send_unlock_redirect(self, token: str) -> None:
        self.send_response(303)
        self.send_header("Location", "/")
        self.send_header(
            "Set-Cookie",
            f"{DEVICE_COOKIE_NAME}={token}; Path=/; Max-Age={DEVICE_COOKIE_MAX_AGE}; "
            "Secure; HttpOnly; SameSite=Lax",
        )
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _serve_static(self, entry: tuple[str, str]) -> None:
        name, content_type = entry
        try:
            body = (STATIC_DIR / name).read_bytes()
        except OSError:
            self._send(404, b"not found", "text/plain; charset=utf-8")
            return
        self._send(200, body, content_type)

    def _serve_quick_page(self) -> None:
        """Serve one self-contained HTML response.

        On high-latency links each extra request adds a round trip. Inline the
        small CSS/JS and the current status snapshot so first paint needs only
        the authenticated HTML response.
        """
        try:
            html = (STATIC_DIR / "index.html").read_text(encoding="utf-8")
            css = (STATIC_DIR / "style.css").read_text(encoding="utf-8")
            js = (STATIC_DIR / "app.js").read_text(encoding="utf-8")
        except OSError:
            self._send(500, b"static assets missing", "text/plain; charset=utf-8")
            return
        nonce = secrets.token_urlsafe(18)
        snapshot = self.controller.snapshot()
        snapshot_json = json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
        style_tag = f'<style nonce="{nonce}">\n{css}\n</style>'
        initial_tag = (
            f'<script type="application/json" id="initial-status" nonce="{nonce}">'
            f"{snapshot_json}</script>\n"
        )
        script_tag = f'<script nonce="{nonce}">\n{js}\n</script>'
        html, styles_replaced = re.subn(
            r'<link[^>]*href="/style\.css[^"]*"[^>]*>', lambda _m: style_tag, html, count=1
        )
        html, scripts_replaced = re.subn(
            r'<script[^>]*src="/app\.js[^"]*"[^>]*>\s*</script>',
            lambda _m: initial_tag + script_tag,
            html,
            count=1,
        )
        if not styles_replaced or not scripts_replaced:
            log("[quick] HTML template did not contain expected style/script tags; serving as-is")
        csp = (
            f"default-src 'self'; script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'; "
            "img-src 'self' data:; connect-src 'self'; base-uri 'none'; "
            "form-action 'none'; object-src 'none'; frame-ancestors 'none'"
        )
        self._send(200, html.encode("utf-8"), "text/html; charset=utf-8", csp=csp)

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path.startswith(DEVICE_UNLOCK_PREFIX):
            tokens = self._device_tokens()
            candidate = path[len(DEVICE_UNLOCK_PREFIX) :]
            if tokens is None:
                self._send(404, b"not found", "text/plain; charset=utf-8")
                return
            if candidate and any(secrets.compare_digest(candidate, token) for token in tokens):
                self._send_unlock_redirect(candidate)
            else:
                self._send(403, b"device link invalid or revoked\n", "text/plain; charset=utf-8")
            return
        if not self._device_authorized():
            self._send(403, b"device access link required\n", "text/plain; charset=utf-8")
            return
        if path == "/api/status":
            self._send_json(200, self.controller.snapshot())
            return
        if path in ("/", "/index.html"):
            self._serve_quick_page()
            return
        if path == "/favicon.ico":
            self._send(204, b"", "image/x-icon")
            return
        entry = STATIC_FILES.get(path)
        if entry is not None:
            self._serve_static(entry)
            return
        self._send(404, b"not found", "text/plain; charset=utf-8")

    def do_HEAD(self):
        self.do_GET()

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if not self._device_authorized():
            self._send_json(403, {"ok": False, "error": "forbidden"})
            return
        if path not in ("/api/tap", "/api/ack", "/api/config"):
            self._send(404, b"not found", "text/plain; charset=utf-8")
            return
        # A custom header forces a CORS preflight for cross-origin requests,
        # and this server never grants CORS. This complements the device
        # cookie and blocks simple cross-site form/fetch requests.
        if self.headers.get("X-RPB-Action") != "1":
            self._send_json(403, {"ok": False, "error": "forbidden"})
            return
        content_type = self.headers.get("Content-Type", "")
        if not content_type.lower().startswith("application/json"):
            self._send_json(415, {"ok": False, "error": "unsupported_media_type"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = -1
        if length < 0 or length > MAX_BODY_BYTES:
            self._send_json(413, {"ok": False, "error": "payload_too_large"})
            return
        body = self.rfile.read(length) if length else b""
        if path == "/api/tap":
            status, payload = self.controller.request_tap()
            self._send_json(status, payload)
        elif path == "/api/ack":
            status, payload = self.controller.acknowledge()
            self._send_json(status, payload)
        else:
            try:
                data = json.loads(body.decode("utf-8")) if body else None
            except Exception:
                data = None
            if not isinstance(data, dict):
                self._send_json(400, {"ok": False, "error": "invalid_json"})
                return
            status, payload = self.controller.request_config(data)
            self._send_json(status, payload)

    def do_OPTIONS(self):
        self._send_json(405, {"ok": False, "error": "method_not_allowed"})


class QuickServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def load_config(path: str) -> dict:
    with open(path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    required = (
        "broker_host", "broker_port", "ca_cert", "username", "password", "device_id",
    )
    for key in required:
        if not data.get(key):
            raise ValueError(f"missing config key: {key}")
    return data


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", default="/etc/rpb-quick/config.json")
    args = parser.parse_args()
    config = load_config(args.config)
    controller = QuickController(config)
    device_tokens = load_device_tokens(config)
    server = QuickServer((str(config.get("listen_host", "127.0.0.1")), int(config.get("listen_port", 8090))), QuickHandler)
    server.controller = controller  # type: ignore[attr-defined]
    server.device_tokens = device_tokens  # type: ignore[attr-defined]
    controller.start()

    def stop_handler(signum, frame):
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop_handler)
    signal.signal(signal.SIGINT, stop_handler)
    try:
        server.serve_forever(poll_interval=0.5)
    finally:
        controller.stop()
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
