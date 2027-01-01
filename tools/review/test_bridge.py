"""Protocol and resource guards. Standard library only; no container or credentials."""

import json
import os
import struct
import subprocess
import sys
import tempfile
import unittest
import zlib
from pathlib import Path
from unittest.mock import patch

from . import bridge


def packet(iou=0.8, distance=2.0):
    payload = bridge.METRICS.pack(b"ACR1", *([iou, distance] * len(bridge.VIEWS)))
    return payload.ljust(bridge.TOTAL, b"\x1c")


class Gate(unittest.TestCase):
    def test_only_fixed_names_and_pixels(self):
        files = bridge.decode(packet())
        self.assertEqual(set(files), {"fit.json", "contour.png", "contours.png"})
        report = json.loads(files["fit.json"])
        self.assertEqual(len(report["scores"]), 14)
        self.assertAlmostEqual(report["mean_orbit_iou"], 0.8)
        self.assertAlmostEqual(report["drawing_loss"], 0.2)
        for name, (width, height) in bridge.IMAGES.items():
            raw = files[name]
            self.assertEqual(raw[:8], b"\x89PNG\r\n\x1a\n")
            self.assertEqual(struct.unpack_from(">II", raw, 16), (width, height))
            self.assertEqual(raw[37:41], b"IDAT")
            size = struct.unpack_from(">I", raw, 33)[0]
            self.assertEqual(
                zlib.decompress(raw[41 : 41 + size]),
                (b"\0" + b"\x1c" * (width * 3)) * height,
            )

    def test_bad_results_fail_closed(self):
        data = packet()
        for bad in (
            data[:-1],
            data + b"x",
            b"evil" + data[4:],
            packet(float("nan")),
            packet(1.1),
            packet(distance=float("inf")),
            packet(distance=-1),
        ):
            with self.assertRaises(ValueError):
                bridge.decode(bad)

    @unittest.skipUnless(hasattr(os, "O_NOFOLLOW"), "Unix input guard")
    def test_descriptors(self):
        with tempfile.TemporaryDirectory() as folder:
            original = Path(folder) / "in"
            link = Path(folder) / "link"
            original.write_bytes(b"data")
            link.symlink_to(original)
            self.assertEqual(bridge.read_file(original, 4), b"data")
            with self.assertRaises(ValueError):
                bridge.read_file(original, 3)
            with self.assertRaises(OSError):
                bridge.read_file(link, 4)
            pipe = Path(folder) / "pipe"
            os.mkfifo(pipe)
            with self.assertRaises(ValueError):
                bridge.read_file(pipe, 12)

    @unittest.skipIf(os.name == "nt", "Unix pipe multiplexing")
    def test_duplex_copy_and_excess_output(self):
        program = "import sys;sys.stdout.buffer.write(sys.stdin.buffer.read())"
        for size in (131071, bridge.TOTAL + 1):
            with subprocess.Popen(
                [sys.executable, "-ISc", program],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                bufsize=0,
            ) as child:
                data = (b"a" * size, b"xyz")
                if size > bridge.TOTAL:
                    with self.assertRaises(ValueError):
                        bridge.exchange(child, data, 10)
                else:
                    self.assertEqual(bridge.exchange(child, data, 10), b"".join(data))

    @unittest.skipIf(os.name == "nt", "Linux Docker invocation")
    def test_no_secret_inheritance_or_host_mounts(self):
        with (
            patch.dict(
                os.environ,
                {
                    "DOCKER_HOST": "remote",
                    "NETWRCK_API_KEY": "dummy",
                    "SIMPLEXGEN_API_KEY": "dummy",
                    "MANIFOLDGEN_API_KEY": "dummy",
                },
            ),
            patch.object(Path, "is_socket", return_value=True),
            patch.object(subprocess, "Popen") as launch,
            patch.object(bridge, "exchange", return_value=b"") as exchange,
        ):
            launch.return_value.__enter__.return_value.poll.return_value = 0
            bridge.container([b"a", b"b"])
            args = launch.call_args.args[0]
            self.assertIn("--network=none", args)
            self.assertIn("--read-only", args)
            self.assertIn("--cap-drop=ALL", args)
            self.assertIn("--user=65532:65532", args)
            self.assertFalse(
                set(args) & {"-v", "--mount", "--volume", "--privileged", "--env", "-e"}
            )
            self.assertTrue(
                set(launch.call_args.kwargs["env"])
                <= {"HOME", "PATH", "XDG_RUNTIME_DIR"}
            )
            self.assertEqual(
                exchange.call_args.args[1],
                (bridge.INPUT.pack(b"AC01", 1, 1), b"a", b"b"),
            )

    @unittest.skipIf(os.name == "nt", "Linux Docker invocation")
    def test_timeout_removes_only_the_launched_worker(self):
        with (
            patch.object(Path, "is_socket", return_value=True),
            patch.object(subprocess, "Popen") as launch,
            patch.object(bridge, "exchange", side_effect=TimeoutError),
            patch.object(subprocess, "run") as clean,
            self.assertRaises(TimeoutError),
        ):
            launch.return_value.__enter__.return_value.poll.return_value = None
            bridge.container([b"a", b"b"])
        cmd = launch.call_args.args[0]
        name = cmd[cmd.index("--name") + 1]
        self.assertTrue(name.startswith("chaos-review-"))
        self.assertEqual(clean.call_args.args[0][-3:], ["rm", "-f", name])
