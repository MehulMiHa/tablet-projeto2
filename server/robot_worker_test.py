"""Exercise map serialization without importing or contacting a real device."""

import importlib.util
from pathlib import Path
import struct
import sys
import types
import unittest
from unittest.mock import patch


def load_worker():
    cli = types.ModuleType("roborock.cli")
    cli.RoborockContext = object
    with patch.dict(sys.modules, {"roborock": types.ModuleType("roborock"), "roborock.cli": cli}):
        spec = importlib.util.spec_from_file_location("robot_worker_test_module", Path(__file__).with_name("robot-worker.py"))
        worker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(worker)
    return worker


class MapMetadataTests(unittest.IsolatedAsyncioTestCase):
    async def serialized_map(self, room_marker):
        worker = load_worker()
        data = types.SimpleNamespace(calibration=lambda: [], vacuum_position=None, charger=None)
        if room_marker != "missing":
            data.vacuum_room = room_marker
        trait = types.SimpleNamespace(
            image_content=b"\x89PNG\r\n\x1a\n" + b"\0" * 8 + struct.pack(">II", 100, 100),
            map_data=data,
        )
        adapter = worker.RobotAdapter.__new__(worker.RobotAdapter)

        async def refreshed(name):
            self.assertEqual(name, "map_content")
            return trait

        adapter.refreshed = refreshed
        return await adapter.map()

    async def test_returns_the_actual_parsed_room_segment(self):
        result = await self.serialized_map(2)
        self.assertEqual(result["currentRoomId"], 2)
        self.assertEqual(result["currentRoomSource"], "map.vacuum_room")
        self.assertIsNone(result["robotPosition"])

    async def test_unavailable_or_invalid_segments_stay_unknown(self):
        for value in ("missing", None, -1, 0, 2.5, "2", True):
            with self.subTest(value=value):
                result = await self.serialized_map(value)
                self.assertIsNone(result["currentRoomId"])
                self.assertIsNone(result["currentRoomSource"])


class CommandFailureTests(unittest.TestCase):
    def test_error_keeps_known_rpc_identity_but_not_private_exception_content(self):
        worker = load_worker()
        error = ValueError("Bad authentication token: do-not-expose")
        response = worker.error_response({"id": 4, "method": "command", "command": "set_mop_mode"}, error)
        self.assertEqual(response["command"], "set_mop_mode")
        self.assertEqual(response["errorType"], "ValueError")
        self.assertNotIn("do-not-expose", response["error"])
        response = worker.error_response({"id": 5, "method": "command", "command": "arbitrary-private-value"}, ValueError("Unknown"))
        self.assertNotIn("command", response)
        response = worker.error_response({"id": 6, "method": "command", "command": ["invalid"]}, ValueError("Unknown"))
        self.assertNotIn("command", response)


class MotorCommandTests(unittest.IsolatedAsyncioTestCase):
    async def test_atomic_motor_payload_is_forwarded_once_and_acknowledgement_is_checked(self):
        worker = load_worker()
        calls = []

        async def send(name, params):
            calls.append((name, params))
            return ["ok"]

        async def connect():
            return types.SimpleNamespace(command=types.SimpleNamespace(send=send))

        adapter = worker.RobotAdapter.__new__(worker.RobotAdapter)
        adapter.connect = connect
        params = [{"fan_power": 105, "mop_mode": 300, "water_box_mode": 235}]
        result = await adapter.command({"command": "set_clean_motor_mode", "params": params})
        self.assertTrue(result["accepted"])
        self.assertEqual(calls, [("set_clean_motor_mode", params)])
        with self.assertRaises(ValueError):
            await adapter.command({"command": "set_custom_clean_mode", "params": [0]})
        self.assertEqual(len(calls), 1, "The nonexistent method must not reach the robot")

    async def test_sequence_reset_is_forwarded_as_a_bare_object_without_repeating_a_wet_sequence(self):
        worker = load_worker()
        calls = []

        async def send(name, params):
            calls.append((name, params))
            return ["ok"]

        async def connect():
            return types.SimpleNamespace(command=types.SimpleNamespace(send=send))

        adapter = worker.RobotAdapter.__new__(worker.RobotAdapter)
        adapter.connect = connect
        params = {"type": 0, "fan_power": 103, "mop_mode": 300, "water_box_mode": 200}
        result = await adapter.command({"command": "app_set_clean_sequence_type", "params": params})
        self.assertTrue(result["accepted"])
        self.assertEqual(calls, [("app_set_clean_sequence_type", params)])


class CleaningCapabilitiesTests(unittest.IsolatedAsyncioTestCase):
    async def test_refreshes_only_device_features_and_never_confuses_support_with_enabled_setting(self):
        worker = load_worker()
        adapter = worker.RobotAdapter.__new__(worker.RobotAdapter)
        reads = []

        async def refreshed(name):
            reads.append(name)
            return types.SimpleNamespace(is_clean_then_mop_mode_supported=True, is_auto_tear_down_mop_supported=True, private_token="must-never-leak")

        adapter.refreshed = refreshed
        result = await adapter.dispatch({"method": "cleaning_capabilities"})
        self.assertEqual(reads, ["device_features"])
        self.assertEqual(result, {"cleanThenMop": True, "autoMopDetach": True, "autoMopDetachEnabled": None})

    async def test_missing_feature_fields_remain_unsupported_without_any_actuator(self):
        worker = load_worker()
        adapter = worker.RobotAdapter.__new__(worker.RobotAdapter)

        async def refreshed(name):
            return types.SimpleNamespace()

        adapter.refreshed = refreshed
        self.assertEqual(await adapter.cleaning_capabilities(), {"cleanThenMop": False, "autoMopDetach": False, "autoMopDetachEnabled": None})


if __name__ == "__main__":
    unittest.main()
