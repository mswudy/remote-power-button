#!/usr/bin/env python3
"""Tests for the quick backend that never contact a real broker or device."""

from __future__ import annotations

import http.client
import importlib.util
import json
import sys
import tempfile
import threading
import time
import types
import unittest
import uuid
from pathlib import Path


# QuickController configures paho-mqtt TLS in its constructor. Replace paho
# with a small in-process stub so these tests need no CA file, broker, or
# network, and can never publish a real command.
paho = types.ModuleType("paho")
paho.__path__ = []
paho_mqtt = types.ModuleType("paho.mqtt")
paho_mqtt.__path__ = []
paho_client = types.ModuleType("paho.mqtt.client")


class StubMqttClient:
    def __init__(self, *args, **kwargs):
        self.published = []
        self.rc = 0

    def username_pw_set(self, *args, **kwargs):
        return None

    def tls_set(self, *args, **kwargs):
        return None

    def tls_insecure_set(self, *args, **kwargs):
        return None

    def reconnect_delay_set(self, *args, **kwargs):
        return None

    def connect(self, *args, **kwargs):
        return 0

    def loop_start(self):
        return None

    def loop_stop(self):
        return None

    def disconnect(self):
        return None

    def subscribe(self, *args, **kwargs):
        return (0, 0)

    def publish(self, topic, payload, qos=0, retain=False):
        self.published.append((topic, payload, qos, retain))
        return types.SimpleNamespace(rc=self.rc)


paho_client.Client = StubMqttClient
paho_client.MQTTv311 = 4
paho_client.MQTT_ERR_SUCCESS = 0
paho_client.MQTT_ERR_NO_CONN = 4
paho_mqtt.client = paho_client
paho.mqtt = paho_mqtt
sys.modules["paho"] = paho
sys.modules["paho.mqtt"] = paho_mqtt
sys.modules["paho.mqtt.client"] = paho_client


QUICK_DIR = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("rpb_quick_server", QUICK_DIR / "server.py")
assert SPEC is not None and SPEC.loader is not None
quick = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(quick)


class FakeClient:
    def __init__(self):
        self.published = []
        self.rc = 0

    def publish(self, topic, payload, qos=0, retain=False):
        self.published.append((topic, payload, qos, retain))
        return types.SimpleNamespace(rc=self.rc)


class ControllerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="rpb-quick-test-")
        self.addCleanup(self.tmp.cleanup)
        self.pending_file = Path(self.tmp.name) / "pending.json"
        self.cfg = {
            "broker_host": "127.0.0.1",
            "broker_port": 8883,
            "ca_cert": "/nonexistent/ca.crt",
            "username": "dummy",
            "password": "dummy",
            "device_id": "desk-power-01",
            "client_id": "rpb-quick-unit-test",
            "pending_file": str(self.pending_file),
        }
        self.controllers = []

    def tearDown(self):
        for controller in self.controllers:
            controller._stop.set()

    def new_controller(self):
        controller = quick.QuickController(self.cfg)
        self.controllers.append(controller)
        return controller

    def make_controller(self):
        controller = self.new_controller()
        controller.mqtt_connected = True
        controller.subscribed = True
        controller.device = {
            "state_seen": True,
            "online": True,
            "ready": True,
            "calibrated": True,
            "force_off_enabled": False,
            "fw": "0.1.1",
        }
        controller.config_data = {
            "rev": 10,
            "rest_deg": 60.0,
            "press_deg": 120.0,
            "tap_hold_ms": 200,
        }
        fake = FakeClient()
        controller.client = fake
        return controller, fake

    @staticmethod
    def event(controller, action_id, stage, reason=None):
        data = {"v": 1, "id": action_id, "stage": stage}
        if reason is not None:
            data["reason"] = reason
        controller._handle_event_locked(data)

    def test_tap_flow(self):
        controller, fake = self.make_controller()
        status, payload = controller.request_tap()
        self.assertEqual(status, 202)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["snapshot"]["pending"]["stage"], "awaiting_accept")
        self.assertEqual(len(fake.published), 1)

        topic, body, qos, retain = fake.published[-1]
        self.assertEqual(topic, "rpb/v1/desk-power-01/cmd")
        self.assertEqual(qos, 1)
        self.assertFalse(retain)

        command = json.loads(body)
        self.assertEqual(command["v"], 1)
        self.assertEqual(command["action"], "tap")
        self.assertEqual(uuid.UUID(command["id"]).version, 4)
        self.assertLess(abs(command["exp"] - (time.time() + 30)), 3)

        self.event(controller, command["id"], "accepted")
        self.assertEqual(controller.pending["stage"], "accepted")
        self.event(controller, command["id"], "done")
        self.assertIsNone(controller.pending)
        self.assertEqual(controller.last_result["kind"], "tap")
        self.assertEqual(controller.last_result["status"], "done")
        self.assertFalse(self.pending_file.exists())

        status, payload = controller.request_tap()
        self.assertEqual(status, 202)
        command2 = json.loads(fake.published[-1][1])
        self.assertNotEqual(command2["id"], command["id"])

        self.event(controller, "wrong-id", "done")
        self.assertIsNotNone(controller.pending)
        self.event(controller, command2["id"], "rejected", "busy")
        self.assertIsNone(controller.pending)
        self.assertEqual(controller.last_result["status"], "rejected")
        self.assertEqual(controller.last_result["reason"], "busy")
        self.assertFalse(self.pending_file.exists())

    def test_preconditions_timeouts_and_restart(self):
        controller, fake = self.make_controller()

        controller.device["online"] = False
        status, payload = controller.request_tap()
        self.assertEqual((status, payload["error"]), (409, "device_offline"))

        controller.device.update({"online": True, "ready": False})
        status, payload = controller.request_tap()
        self.assertEqual((status, payload["error"]), (409, "device_not_ready"))

        controller.device.update({"ready": True, "calibrated": False})
        status, payload = controller.request_tap()
        self.assertEqual((status, payload["error"]), (409, "not_calibrated"))

        controller.device["calibrated"] = True
        controller.mqtt_connected = False
        status, payload = controller.request_tap()
        self.assertEqual((status, payload["error"]), (409, "mqtt_disconnected"))

        controller.mqtt_connected = True
        controller.subscribed = False
        status, payload = controller.request_tap()
        self.assertEqual((status, payload["error"]), (409, "mqtt_disconnected"))
        controller.subscribed = True

        status, _ = controller.request_tap()
        self.assertEqual(status, 202)
        controller.pending["deadline_ms"] = quick.now_ms() - 1
        controller._expire_pending_locked(quick.now_ms())
        self.assertEqual(controller.pending["stage"], "unresolved")
        self.assertEqual(controller.pending["reason"], "timeout_awaiting_accept")
        status, payload = controller.request_tap()
        self.assertEqual((status, payload["error"]), (409, "unresolved"))
        status, _ = controller.acknowledge()
        self.assertEqual(status, 200)
        self.assertIsNone(controller.pending)
        self.assertEqual(controller.last_result["status"], "acknowledged")

        status, _ = controller.request_tap()
        self.assertEqual(status, 202)
        action_id = json.loads(fake.published[-1][1])["id"]
        self.event(controller, action_id, "accepted")
        controller.pending["deadline_ms"] = quick.now_ms() - 1
        controller._expire_pending_locked(quick.now_ms())
        self.assertEqual(controller.pending["stage"], "unresolved")
        self.assertEqual(controller.pending["reason"], "timeout_accepted")
        # A late done must not unlock an already unresolved action.
        self.event(controller, action_id, "done")
        self.assertEqual(controller.pending["stage"], "unresolved")
        status, _ = controller.acknowledge()
        self.assertEqual(status, 200)
        self.assertIsNone(controller.pending)

        status, _ = controller.request_tap()
        self.assertEqual(status, 202)
        controller._on_disconnect(None, None, 1)
        self.assertEqual(controller.pending["stage"], "unresolved")
        self.assertEqual(controller.pending["reason"], "broker_disconnected")
        self.assertTrue(self.pending_file.exists())

        restarted = self.new_controller()
        self.assertIsNotNone(restarted.pending)
        self.assertEqual(restarted.pending["stage"], "unresolved")
        self.assertEqual(restarted.pending["reason"], "service_restart")
        status, _ = restarted.acknowledge()
        self.assertEqual(status, 200)
        self.assertFalse(self.pending_file.exists())

        failing, failing_fake = self.make_controller()
        failing_fake.rc = 4
        status, payload = failing.request_tap()
        self.assertEqual((status, payload["error"]), (502, "publish_failed"))
        self.assertEqual(failing.pending["stage"], "unresolved")
        self.assertEqual(len(failing_fake.published), 1)
        self.assertTrue(self.pending_file.exists())
        status, _ = failing.acknowledge()
        self.assertEqual(status, 200)
        self.assertFalse(self.pending_file.exists())

    def test_config_flow(self):
        controller, fake = self.make_controller()
        invalid = [
            (
                {"rest_deg": 60, "press_deg": 120.1, "tap_hold_ms": 200},
                "invalid_press_deg",
            ),
            (
                {"rest_deg": 60, "press_deg": 120, "tap_hold_ms": 49},
                "invalid_tap_hold_ms",
            ),
            (
                {"rest_deg": 60, "press_deg": 60.5, "tap_hold_ms": 200},
                "angle_separation",
            ),
            (
                {"rest_deg": 181, "press_deg": 120, "tap_hold_ms": 200},
                "invalid_rest_deg",
            ),
        ]
        for bad, expected in invalid:
            with self.subTest(expected=expected):
                status, payload = controller.request_config(bad)
                self.assertEqual((status, payload["error"]), (400, expected))
        self.assertEqual(len(fake.published), 0)

        controller.device["online"] = False
        status, payload = controller.request_config(
            {"rest_deg": 65, "press_deg": 130, "tap_hold_ms": 300}
        )
        self.assertEqual((status, payload["error"]), (409, "device_offline"))
        controller.device["online"] = True

        controller.config_data = None
        status, payload = controller.request_config(
            {"rest_deg": 65, "press_deg": 130, "tap_hold_ms": 300}
        )
        self.assertEqual((status, payload["error"]), (409, "config_unavailable"))
        controller.config_data = {
            "rev": 10,
            "rest_deg": 60.0,
            "press_deg": 120.0,
            "tap_hold_ms": 200,
        }

        status, payload = controller.request_config(
            {"rest_deg": 65, "press_deg": 130, "tap_hold_ms": 300}
        )
        self.assertEqual(status, 202)
        self.assertTrue(payload["ok"])
        topic, body, qos, retain = fake.published[-1]
        self.assertEqual(topic, "rpb/v1/desk-power-01/config/set")
        self.assertEqual(qos, 1)
        self.assertFalse(retain)
        command = json.loads(body)
        self.assertEqual(command["v"], 1)
        self.assertEqual(command["base_rev"], 10)
        self.assertEqual(
            (command["rest_deg"], command["press_deg"], command["tap_hold_ms"]),
            (65, 130, 300),
        )
        self.assertNotIn("action", command)

        self.event(controller, command["id"], "accepted")
        config_msg = types.SimpleNamespace(
            topic="rpb/v1/desk-power-01/config",
            payload=json.dumps(
                {
                    "v": 1,
                    "rev": 11,
                    "rest_deg": 65,
                    "press_deg": 130,
                    "tap_hold_ms": 300,
                }
            ).encode(),
        )
        controller._on_message(None, None, config_msg)
        self.event(controller, command["id"], "done")
        self.assertIsNone(controller.pending)
        self.assertEqual(controller.last_result["kind"], "config")
        self.assertEqual(controller.last_result["status"], "done")
        self.assertEqual(controller.config_data["rev"], 11)
        self.assertEqual(controller.config_data["rest_deg"], 65.0)

        bad_config_msg = types.SimpleNamespace(
            topic="rpb/v1/desk-power-01/config",
            payload=json.dumps(
                {
                    "v": 1,
                    "rev": 12,
                    "rest_deg": 999,
                    "press_deg": 130,
                    "tap_hold_ms": 300,
                }
            ).encode(),
        )
        controller._on_message(None, None, bad_config_msg)
        self.assertEqual(controller.config_data["rev"], 11)

        status, _ = controller.request_config(
            {"rest_deg": 60, "press_deg": 120, "tap_hold_ms": 200}
        )
        self.assertEqual(status, 202)
        command = json.loads(fake.published[-1][1])
        self.event(controller, command["id"], "rejected", "busy")
        self.assertIsNone(controller.pending)
        self.assertEqual(controller.last_result["status"], "rejected")
        self.assertEqual(controller.last_result["kind"], "config")
        self.assertEqual(controller.config_data["rev"], 11)


class FakeHttpController:
    def __init__(self):
        self.tap_calls = 0

    def snapshot(self):
        return {
            "ok": True,
            "service": {"mqtt_connected": True, "subscribed": True},
            "device": {"online": True},
            "pending": None,
            "can_tap": True,
        }

    def request_tap(self):
        self.tap_calls += 1
        return 202, {"ok": True}


class AuthenticationTests(unittest.TestCase):
    TOKEN = "t" * 43

    def start_server(self, tokens):
        http_server = quick.QuickServer(("127.0.0.1", 0), quick.QuickHandler)
        controller = FakeHttpController()
        http_server.controller = controller
        http_server.device_tokens = tokens
        thread = threading.Thread(
            target=http_server.serve_forever,
            kwargs={"poll_interval": 0.05},
            daemon=True,
        )
        thread.start()
        self.addCleanup(self.stop_server, http_server, thread)
        return http_server, controller

    @staticmethod
    def stop_server(http_server, thread):
        http_server.shutdown()
        http_server.server_close()
        thread.join(timeout=2)

    def request(self, port, method, path, headers=None, body=None):
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            response = conn.getresponse()
            data = response.read()
            headers_out = {key.lower(): value for key, value in response.getheaders()}
            return response.status, headers_out, data
        finally:
            conn.close()

    def test_token_config_validation(self):
        self.assertIsNone(quick.load_device_tokens({}))
        self.assertEqual(quick.load_device_tokens({"device_tokens": []}), [])
        self.assertEqual(
            quick.load_device_tokens(
                {"device_tokens": [{"name": "phone", "token": self.TOKEN}]}
            ),
            [self.TOKEN],
        )
        invalid = [
            {"device_tokens": "not-list"},
            {"device_tokens": [{"name": "x", "token": "short"}]},
            {"device_tokens": [{"name": "", "token": self.TOKEN}]},
            {
                "device_tokens": [
                    {"name": "x", "token": "x" * 32},
                    {"name": "x", "token": "y" * 32},
                ]
            },
            {
                "device_tokens": [
                    {"name": "x", "token": "x" * 32},
                    {"name": "y", "token": "x" * 32},
                ]
            },
        ]
        for config in invalid:
            with self.subTest(config=config):
                with self.assertRaises(ValueError):
                    quick.load_device_tokens(config)

    def test_enrollment_cookie_and_csrf_checks(self):
        http_server, controller = self.start_server([self.TOKEN])
        port = http_server.server_address[1]

        status, headers, _ = self.request(port, "GET", "/")
        self.assertEqual(status, 403)
        self.assertNotIn("www-authenticate", headers)

        status, headers, _ = self.request(port, "GET", "/api/status")
        self.assertEqual(status, 403)
        self.assertNotIn("www-authenticate", headers)

        status, _, _ = self.request(port, "GET", "/unlock/" + "z" * 43)
        self.assertEqual(status, 403)

        status, headers, _ = self.request(port, "GET", "/unlock/" + self.TOKEN)
        self.assertEqual(status, 303)
        self.assertEqual(headers["location"], "/")
        cookie_header = headers["set-cookie"]
        self.assertIn("rpb_device=" + self.TOKEN, cookie_header)
        for attribute in ("Path=/", "Max-Age=31536000", "Secure", "HttpOnly", "SameSite=Lax"):
            self.assertIn(attribute, cookie_header)

        cookie = "rpb_device=" + self.TOKEN
        status, headers, body = self.request(port, "GET", "/", headers={"Cookie": cookie})
        self.assertEqual(status, 200)
        self.assertIn("text/html", headers["content-type"])
        self.assertIn(b"<html", body.lower())

        status, _, body = self.request(
            port, "GET", "/api/status", headers={"Cookie": cookie}
        )
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(body)["ok"])

        post_headers = {
            "Cookie": cookie,
            "X-RPB-Action": "1",
            "Content-Type": "application/json",
        }
        status, _, _ = self.request(
            port,
            "POST",
            "/api/tap",
            headers={"X-RPB-Action": "1", "Content-Type": "application/json"},
            body=b"{}",
        )
        self.assertEqual(status, 403)
        self.assertEqual(controller.tap_calls, 0)

        status, _, _ = self.request(
            port,
            "POST",
            "/api/tap",
            headers={"Cookie": cookie, "Content-Type": "application/json"},
            body=b"{}",
        )
        self.assertEqual(status, 403)
        self.assertEqual(controller.tap_calls, 0)

        status, _, _ = self.request(
            port,
            "POST",
            "/api/tap",
            headers={"Cookie": cookie, "X-RPB-Action": "1", "Content-Type": "text/plain"},
            body=b"{}",
        )
        self.assertEqual(status, 415)
        self.assertEqual(controller.tap_calls, 0)

        status, _, body = self.request(
            port, "POST", "/api/tap", headers=post_headers, body=b"{}"
        )
        self.assertEqual(status, 202)
        self.assertTrue(json.loads(body)["ok"])
        self.assertEqual(controller.tap_calls, 1)

        status, _, _ = self.request(port, "OPTIONS", "/api/tap")
        self.assertEqual(status, 405)

    def test_empty_tokens_deny_everyone(self):
        http_server, controller = self.start_server([])
        port = http_server.server_address[1]
        status, headers, _ = self.request(port, "GET", "/")
        self.assertEqual(status, 403)
        self.assertNotIn("www-authenticate", headers)
        status, _, _ = self.request(port, "GET", "/unlock/" + self.TOKEN)
        self.assertEqual(status, 403)
        self.assertEqual(controller.tap_calls, 0)

    def test_legacy_mode_without_tokens(self):
        http_server, _ = self.start_server(None)
        port = http_server.server_address[1]
        status, _, _ = self.request(port, "GET", "/")
        self.assertEqual(status, 200)
        status, _, _ = self.request(port, "GET", "/unlock/" + self.TOKEN)
        self.assertEqual(status, 404)


if __name__ == "__main__":
    unittest.main(verbosity=2)
