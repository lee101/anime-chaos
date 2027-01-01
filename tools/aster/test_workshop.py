"""Offline regression tests for the pose fitter, export keys and review boundaries."""

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image, PngImagePlugin

from . import critic, marks
from .contacts import PAIRS
from .flexion import axial_barrier
from .keys import simplify
from .provenance import take, verified
from .report import LIMITS, REGIONS, check


class Curves(unittest.TestCase):
    def test_protected_keys_and_error_bounds(self):
        rng = np.random.default_rng(421)
        t = np.arange(503)
        matrix = np.column_stack(
            [t, np.sin(t / 65), rng.normal(size=len(t)), np.zeros_like(t)]
        )
        budget = np.array([0.0, 1e-3, 0.1, 1e-6])
        fixed = {0, 11, 223, 224, 307, 502}
        mask = simplify(matrix, budget, fixed)
        self.assertTrue(mask[list(fixed)].all())
        self.assertEqual(int(mask[:, 0].sum()), len(fixed))
        self.assertLess(int(mask[:, 1].sum()), 160)
        for i, series in enumerate(matrix.T):
            ids = np.flatnonzero(mask[:, i])
            err = np.max(abs(np.interp(t, ids, series[ids]) - series))
            self.assertLessEqual(err, budget[i] + 1e-12)

    def test_bad_tracks_fail_before_export(self):
        for values, limit in (
            ([], 1),
            ([[np.nan]], 1),
            ([[0]], -1),
            ([[0]], float("inf")),
        ):
            with self.assertRaises(ValueError):
                simplify(values, limit)
        self.assertTrue(simplify([[1.0]], 0)[0, 0])

    def test_stretch_gradient(self):
        rng = np.random.default_rng(421)
        # Columns have both a compressed and a stretched singular direction.
        x = rng.normal(size=(4, 2, 6, 3)) * 0.12
        x[:, 0, :, 0] += 1.71
        x[:, 1, :, 1] += 0.34

        def loss(a):
            return axial_barrier(a[:, 0], a[:, 1])

        actual, grad = loss(x)
        self.assertGreater(actual, 0)
        self.assertEqual(grad.shape, x.shape)
        for _ in range(8):
            direction = rng.normal(size=x.shape)
            h = 1e-6
            numeric = (loss(x + direction * h)[0] - loss(x - direction * h)[0]) / (
                2 * h
            )
            analytic = (grad * direction).sum() / 24
            np.testing.assert_allclose(analytic, numeric, rtol=2e-6, atol=1e-6)


class Review(unittest.TestCase):
    def test_studio_extreme_can_tie_across_clips(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            frames = [{"tick": 0, "name": clip} for clip in ["left", "smash", "turn"]]
            (folder / "motion.json").write_text(
                json.dumps({"frames": frames, "bones": []})
            )
            values = [0.349802, 0.349801, 0.46]
            np.savez(folder / "measurements.npz", compression=values)
            rows = {
                f["name"]: {"compression": {**f, "sample": i, "value": values[i]}}
                for i, f in enumerate(frames)
            }
            audit = {"clips": rows, "extrema": {"compression": {"clip": "smash"}}}
            table = marks.index(folder, audit, "model")
            marks.check(folder, table, {**table, "peaks": {"compression": "left"}})
            with self.assertRaisesRegex(ValueError, "global Studio mark"):
                marks.check(folder, table, {**table, "peaks": {"compression": "turn"}})

    def test_studio_index_ties_and_stale_marks(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            frames = [{"tick": i, "name": "turn"} for i in range(4)]
            (folder / "motion.json").write_text(
                json.dumps({"frames": frames, "bones": ["hips"]})
            )
            np.savez(
                folder / "measurements.npz",
                amplitude=[1, 1, 0, 0],
                compression=[0.8, 0.7, 0.6, 0.9],
            )
            rows = {
                "amplitude": {
                    "clip": "turn",
                    "tick": 0,
                    "sample": 0,
                    "part": "hips",
                    "value": 1,
                },
                "compression": {
                    "clip": "turn",
                    "tick": 2,
                    "sample": 2,
                    "part": "private",
                    "value": 0.6,
                },
            }
            table = marks.index(
                folder, {"clips": {"turn": rows}, "extrema": rows}, "model"
            )
            marks.write(folder, table)
            public = json.loads((folder / "peaks.json").read_text())
            self.assertEqual(public, table)
            self.assertNotIn("private", json.dumps(public))
            row = public["clips"]["turn"]["amplitude"]
            self.assertEqual(row["trace"], "zz00")
            row["tick"] = 1  # a genuine tie
            marks.check(folder, table, public)
            for field, bad in (
                ("tick", 2),
                ("tick", -1),
                ("value", 0.9),
                ("trace", "z000"),
            ):
                with patch.dict(row, {field: bad}), self.assertRaises(ValueError):
                    marks.check(folder, table, public)

    def test_rejects_cross_run_results(self):
        with tempfile.TemporaryDirectory() as tmp:
            run = Path(tmp)
            for name in ("aster.glb", "skin.f32", "motion.f32", "motion.json"):
                (run / name).write_bytes(b"input")
            (run / "audit.json").write_text(json.dumps({"take": take(run)}))
            verified(run)
            (run / "aster.glb").write_bytes(b"different")
            with self.assertRaises(ValueError):
                verified(run)

    def test_coverage_and_regression_fail_closed(self):
        audit = {
            "samples": 3060,
            "fps": 60,
            "clips": dict.fromkeys(range(23)),
            "extrema": {
                key: {"sample": 1, "value": (a + b) / 2}
                for key, (a, b) in LIMITS.items()
            },
        }
        hits = {
            "frames": list(range(3060)),
            "intersections": {pair: [] for pair in PAIRS},
        }
        surface = {
            "frames": list(range(3060)),
            "regions": {
                k: {
                    kind: {"value": 1.0}
                    for kind in ("min", "max", "area_min", "alignment")
                }
                for k in REGIONS
            },
        }

        def validate():
            check(audit, hits, surface)

        validate()
        for obj, field, bad in [
            (hits, "frames", [0, 1]),
            (hits["intersections"], PAIRS[-1], [{"sample": 1}]),
            (audit["extrema"]["heel-drift-mm"], "value", 1.0),
            (audit["extrema"]["seam-mm"], "value", float("nan")),
            (surface["regions"]["elbow"]["alignment"], "value", -0.1),
        ]:
            with patch.dict(obj, {field: bad}), self.assertRaises(ValueError):
                validate()

    def test_judge_handoff_is_stills_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            run = root / "aireport" / "shot"
            run.mkdir(parents=True)
            png = PngImagePlugin.PngInfo()
            png.add_text("Comment", "should be removed")
            Image.new("RGB", (8, 8)).save(run / "test.png", pnginfo=png)
            (run / "receipt.json").write_text("{}")
            (run / "link.png").symlink_to("test.png")
            with self.assertRaises(ValueError):
                critic.packet(run, ["link.png"], root)

            def spy(args, **kw):
                self.assertIn("--sandbox", args)
                self.assertNotIn("NETWRCK_API_KEY", kw["env"])
                self.assertNotIn("SSH_AUTH_SOCK", kw["env"])
                files = list(Path(kw["cwd"]).iterdir())
                self.assertEqual([p.name for p in files], ["test.png"])
                with Image.open(files[0]) as im:
                    self.assertNotIn("Comment", im.info)
                return subprocess.CompletedProcess(args, 0, "Human review needed.")

            with (
                patch.object(critic, "ROOT", root),
                patch.object(critic.subprocess, "run", side_effect=spy),
                patch.dict(
                    os.environ,
                    {"NETWRCK_API_KEY": "not-a-real-key", "SSH_AUTH_SOCK": "ignore"},
                ),
            ):
                critic.judge(run, ("test.png",), "Review")
                with self.assertRaises(FileExistsError):
                    critic.judge(run, ("test.png",), "Review")


if __name__ == "__main__":
    unittest.main()
