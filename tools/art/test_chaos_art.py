"""Black-box, offline HTTP fixtures. No .env, tokens, GPU or paid requests."""

import contextlib
import http.client
import io
import json
import os
import struct
import tempfile
import unittest
from email.message import Message
from pathlib import Path
from unittest.mock import patch

from tools.art import chaos_art as art


def model(vrm=False):
    doc = {"asset": {"version": "2.0"}, "buffers": [{"byteLength": 0}]}
    if vrm:
        doc["extensions"] = {"VRMC_vrm": {"specVersion": "1.0"}}
    data = json.dumps(doc).encode()
    data += b" " * (-len(data) % 4)
    return (
        struct.pack("<4sIII4s", b"glTF", 2, len(data) + 20, len(data), b"JSON") + data
    )


WEBP = b"RIFF\x10\0\0\0WEBPVP8L" + b"fixture"
MP4 = b"\0\0\0\x18ftypisom" + b"fixture"
PICTURE = "https://netwrckstatic.netwrck.com/static/uploads/ra2-test.webp"
UPLOAD = "https://simplexstatic.simplexgen.com/agent/10/input.webp"
GLB = "https://simplexstatic.simplexgen.com/agent/10/draft.glb"
VIDEO = "https://manifoldgenstatic.manifoldgen.com/clip.mp4"
NET_PRICES = {
    "tools": [
        {"rest_path": "/api/ra2", "credits_default": 4},
        {"rest_path": "/api/v1/vrm", "credits_default": 116},
    ]
}
SIMPLEX_PRICES = {
    "tools": [
        {"api_path": art.ROUTE[name][1], "credit_cost": cost}
        for name, cost in [("mesh", 1), ("trellis", 8)]
    ]
}


class Reply:
    def __init__(self, data, mime="application/json", status=200):
        self.data = data if isinstance(data, bytes) else json.dumps(data).encode()
        self.status = status
        self.headers = Message()
        self.headers["Content-Type"] = mime

    def getheader(self, name, default=None):
        return self.headers.get(name, default)

    def read(self, n):
        return self.data[:n]


class TestArt(unittest.TestCase):
    def setUp(self):
        self.keys = {name: f"fake-{name}-fixture" for name in art.KEY.values()}
        self.enterContext(patch.dict(os.environ, self.keys, clear=True))
        work = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(contextlib.chdir(work))
        self.replies = []
        self.calls = []
        self.enterContext(patch.object(http.client, "HTTPSConnection", self.connect))

    def connect(self, host, *, timeout, context):
        test = self

        class FakeConnection:
            def request(self, method, path, body, headers):
                test.calls.append(
                    (host, method, path, body, headers.get("Authorization"))
                )
                if headers.get("Authorization"):
                    test.assertIn(host, art.KEY)
                    test.assertEqual(
                        headers["Authorization"], "Bearer " + test.keys[art.KEY[host]]
                    )
                if not test.replies:
                    test.fail(f"unexpected network call {host} {method} {path}")

            def getresponse(self):
                reply = test.replies.pop(0)
                if isinstance(reply, Exception):
                    raise reply
                return reply

            def close(self):
                pass

        return FakeConnection()

    def invoke(self, *args, ok=True):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            result = art.main(list(args))
        self.assertEqual(result, 0 if ok else 1, out.getvalue())
        for secret in self.keys.values():
            self.assertNotIn(secret, out.getvalue())
            for path in art.ROOT.rglob("*"):
                if path.is_file():
                    self.assertNotIn(secret.encode(), path.read_bytes())
        return json.loads(out.getvalue()) if ok else out.getvalue()

    def paid(self, stage, name, *args, ok=True, cap=200):
        return self.invoke(
            stage,
            "--name",
            name,
            "--submit",
            "--accept-public",
            "--max-estimate",
            str(cap),
            "--wait",
            "0",
            *args,
            ok=ok,
        )

    def concept(self, url=PICTURE):
        self.replies += [
            Reply(NET_PRICES),
            Reply({"success": True, "images": [url], "credits_charged": 4}),
            Reply(WEBP, "image/webp"),
        ]
        result = self.paid("concept", "sketch")
        self.assertEqual(Path(result["path"]).read_bytes(), WEBP)
        self.assertEqual(self.calls[0][4], None)
        self.assertEqual(self.calls[1][:3], (art.NET, "POST", "/api/ra2"))
        self.assertEqual(json.loads(self.calls[1][3])["num_images"], 1)
        self.assertIsNone(self.calls[2][4])

    def test_preview_and_missing_approval_do_not_call_any_api(self):
        self.assertEqual(self.invoke("concept")["state"], "preview")
        self.invoke("concept", "--name", "a", "--submit", ok=False)
        self.invoke("concept", "--submit", "--max-estimate", "5", ok=False)
        with patch.dict(os.environ, {}, clear=True):
            self.paid("concept", "a", ok=False)
        self.assertFalse(self.calls)
        self.assertFalse(art.ROOT.exists())

    def test_concept_trellis_and_turntable_are_separate_jobs(self):
        self.concept()
        self.replies += [
            Reply(SIMPLEX_PRICES),
            Reply({"url": UPLOAD}),
            Reply(
                {"job_id": "abc-123", "poll_url": "https://wrong.example"}, status=202
            ),
            Reply({"status": "completed", "output": {"model_glb": {"url": GLB}}}),
            Reply(model(), "model/gltf-binary"),
        ]
        result = self.paid("trellis", "shape", "--from", "sketch", cap=8)
        self.assertEqual(Path(result["path"]).read_bytes(), model())
        self.assertIn(b'name="file"', self.calls[4][3])
        payload = json.loads(self.calls[5][3])
        self.assertEqual(payload["image_url"], UPLOAD)
        self.assertEqual(payload["resolution"], 512)
        self.assertFalse(payload["add_to_gallery"])
        self.assertEqual(
            self.calls[6][:3], (art.SIMPLEX, "GET", "/api/v1/tools/jobs?id=abc-123")
        )
        self.assertIsNone(self.calls[7][4])
        self.replies += [
            Reply(model(), "model/gltf-binary"),
            Reply({"pricing": [{"service": "toon-shader", "price_cute": 30}]}),
            Reply({"result": {"job_id": "video_fixture"}}, status=202),
            Reply({"job": {"status": "completed", "result": {"video_url": VIDEO}}}),
            Reply(MP4, "video/mp4"),
        ]
        video = self.paid("spin", "review", "--from", "shape", cap=30)
        self.assertEqual(Path(video["path"]).read_bytes(), MP4)
        self.assertIsNone(self.calls[8][4])
        self.assertIsNone(self.calls[9][4])
        self.assertEqual(json.loads(self.calls[10][3])["model_url"], GLB)
        self.assertEqual(self.calls[11][2], "/api/video-jobs/video_fixture")
        self.assertIsNone(self.calls[12][4])
        self.assertFalse(self.replies)

    def test_rig_detects_actual_format_not_filename(self):
        self.concept()
        for vrm in (True, False):
            with self.subTest(vrm=vrm):
                self.replies += [
                    Reply(WEBP, "image/webp"),
                    Reply(NET_PRICES),
                    Reply(
                        {
                            "success": True,
                            "data": {
                                "rig_status": "completed",
                                "model_glb": "https://v3b.fal.media/media/x.glb?temporary=hidden",
                                "credits_charged": 155,
                            },
                        }
                    ),
                    Reply(model(vrm), "application/octet-stream"),
                ]
                result = self.paid("rig", f"rig{int(vrm)}", "--from", "sketch")
                self.assertTrue(result["path"].endswith(".vrm" if vrm else ".glb"))
                receipt = Path(result["path"]).with_name("receipt.json").read_text()
                self.assertNotIn("temporary", receipt)
                self.assertIsNone(self.calls[-1][4])
                request = json.loads(self.calls[-2][3])
                self.assertTrue(request["auto_rig"])
                self.assertNotIn("name", request)

    def test_resume_never_reposts(self):
        Path("review.webp").write_bytes(WEBP)
        self.replies += [
            Reply(SIMPLEX_PRICES),
            Reply({"url": UPLOAD}),
            Reply({"job_id": "q1"}, status=202),
            Reply({"status": "running"}),
        ]
        error = self.paid("mesh", "test", "--input", "review.webp", ok=False)
        self.assertIn("resume", error)
        self.replies += [
            Reply({"status": "completed", "output": {"model_mesh": {"url": GLB}}}),
            Reply(model(), "model/gltf-binary"),
        ]
        self.invoke("resume", "--name", "test")
        self.invoke("resume", "--name", "test", ok=False)
        self.assertEqual(
            [method for _, method, *_ in self.calls],
            ["GET", "POST", "POST", "GET", "GET", "GET"],
        )

    def test_cost_guard_duplicate_and_timeout(self):
        self.replies += [Reply(NET_PRICES)]
        self.paid("concept", "abort", cap=3, ok=False)
        self.assertFalse(art.ROOT.exists())
        self.replies += [Reply(NET_PRICES), TimeoutError("private"), Reply(NET_PRICES)]
        self.paid("concept", "once", ok=False)
        self.paid("concept", "once", ok=False)
        self.assertEqual(sum(c[1] == "POST" for c in self.calls), 1)

    def test_prompt_is_hidden_and_input_pin_is_checked_before_submit(self):
        with patch.object(
            art.getpass, "getpass", return_value=self.keys["NETWRCK_API_KEY"]
        ) as ask:
            self.paid(
                "concept", "wrong", "--ask-key", "--expect-sha256", "0" * 64, ok=False
            )
            ask.assert_called_once_with("NETWRCK_API_KEY: ")
        with patch.object(
            art.getpass, "getpass", side_effect=art.getpass.GetPassWarning
        ):
            self.paid("concept", "terminal", "--ask-key", ok=False)
        self.assertFalse(self.calls)

    def test_never_forwards_key_on_redirect_or_retries_on_failure(self):
        for status in [302, 307, 401, 402, 403, 429, 502]:
            reply = Reply({"error": "do not echo"}, status=status)
            reply.headers["Location"] = "https://other.example/"
            self.replies += [Reply(NET_PRICES), reply]
            err = self.paid("concept", f"r{status}", ok=False)
            self.assertIn(str(status), err)
            self.assertNotIn("do not echo", err)
        self.assertEqual(len(self.calls), 14)

    def test_url_and_id_validation(self):
        for url in (
            "http://netwrck.com/x",
            "https://localhost/x",
            "https://netwrck.com.evil/x",
            "https://127.0.0.1/x",
            "https://netwrck.com@evil.example/x",
            "https://netwrck.com:123/x",
            "https://netwrck.com\\@evil/x",
            "https://netwrck.com/../x",
            "https://simplexgen.com/x",
            PICTURE + "#token",
        ):
            with self.assertRaises(art.ArtError):
                art.download(art.NET, url, "image")
        for ident in ("x/..", "?stage", "x#y", "a\n", "%2F", ""):
            with self.assertRaises(art.ArtError):
                art.poll("spin", ident, 0)
        self.assertFalse(self.calls)

    def test_no_signed_url_persisted_or_passed_on(self):
        self.concept(PICTURE + "?signature=secret")
        self.assertNotIn(
            "signature", (art.ROOT / "sketch" / "receipt.json").read_text()
        )
        self.paid("rig", "no-link", "--from", "sketch", ok=False)
        self.assertEqual(len(self.calls), 3)

    def test_hosted_or_local_changes_require_review(self):
        self.concept()
        self.replies += [Reply(WEBP + b"changed", "image/webp")]
        self.paid("rig", "changed", "--from", "sketch", ok=False)
        (art.ROOT / "sketch" / "image.webp").write_bytes(WEBP + b"new")
        self.paid("mesh", "local", "--from", "sketch", ok=False)
        self.assertEqual(len(self.calls), 4)

    def test_refuses_symlinks_path_traversal_and_secret_in_input(self):
        with self.assertRaises(art.ArtError):
            art.directory("../public", create=True)
        Path("public").mkdir()
        art.ROOT.parent.symlink_to("public", target_is_directory=True)
        with self.assertRaises(art.ArtError):
            art.directory("escape", create=True)
        self.assertFalse(list(Path("public").iterdir()))
        with self.assertRaises(art.ArtError):
            art.check_secrets(b"fake-NETWRCK_API_KEY-fixture")

    def test_malformed_or_oversized_media_never_saves(self):
        bad = Reply(WEBP, "image/webp")
        bad.headers["Content-Length"] = str(art.LIMIT["image"] + 1)
        for reply in [bad, Reply(WEBP, "text/html"), Reply(b"<script>", "image/webp")]:
            self.replies += [reply]
            with self.assertRaises(art.ArtError):
                art.download(art.NET, PICTURE, "image")
        with self.assertRaises(art.ArtError):
            art.identify(model()[:-1], "model")


if __name__ == "__main__":
    unittest.main()
