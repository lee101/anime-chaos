"""Opt-in reference art for Anime Chaos. Run with python3 -IS tools/art/chaos_art.py."""

import argparse
import getpass
import hashlib
import http.client
import json
import os
import re
import secrets
import ssl
import stat
import struct
import sys
import time
import warnings
from pathlib import Path
from urllib.parse import urlsplit


class ArtError(Exception):
    """Display only messages we construct, never an HTTP body, URL or token."""


NET = "netwrck.com"
SIMPLEX = "simplexgen.com"
MANIFOLD = "manifoldgen.com"
KEY = {
    NET: "NETWRCK_API_KEY",
    SIMPLEX: "SIMPLEXGEN_API_KEY",
    MANIFOLD: "MANIFOLDGEN_API_KEY",
}
STATIC = {
    NET: "netwrckstatic.netwrck.com",
    SIMPLEX: "simplexstatic.simplexgen.com",
    MANIFOLD: "manifoldgenstatic.manifoldgen.com",
}
ROUTE = {
    "concept": (NET, "/api/ra2"),
    "mesh": (SIMPLEX, "/api/v1/tools/pixal3d-image-to-3d"),
    "trellis": (SIMPLEX, "/api/v1/tools/trellis2-image-to-3d"),
    "rig": (NET, "/api/v1/vrm"),
    "spin": (MANIFOLD, "/api/service"),
}
ROOT = Path("aireport/art")
MIB = 1024 * 1024
LIMIT = {"image": 12 * MIB, "model": 100 * MIB, "video": 128 * MIB}
# Netwrck lists the default mesh price without this optional rigging fee.
RIG_ESTIMATE = 39


def require(ok, message):
    if not ok:
        raise ArtError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def token(provider):
    key = os.environ.get(KEY[provider], "")
    require(
        re.fullmatch(r"[!-~]{1,1024}", key),
        f"Set {KEY[provider]} in this process only.",
    )
    return key


def authorize(provider, prompt):
    if prompt:
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            try:
                os.environ[KEY[provider]] = getpass.getpass(f"{KEY[provider]}: ")
            except (getpass.GetPassWarning, EOFError):
                raise ArtError("No secure terminal for key entry.") from None
    token(provider)


def check_secrets(data):
    for env in KEY.values():
        value = os.environ.get(env)
        if value:
            require(value.encode() not in data, "Refusing data containing credentials.")


def parse(data):
    try:
        return json.loads(data)
    except (ValueError, UnicodeError, RecursionError):
        raise ArtError(
            "Malformed JSON; inspect the job in the provider dashboard."
        ) from None


def obj(data):
    require(isinstance(data, dict), "Expected a JSON object.")
    return data


def file_bytes(path, limit):
    require(path.is_file() and not path.is_symlink(), "Expected a local, regular file.")
    with path.open("rb") as stream:
        require(stat.S_ISREG(os.fstat(stream.fileno()).st_mode), "Not a regular file.")
        data = stream.read(limit + 1)
    require(0 < len(data) <= limit, "File is empty or too large.")
    check_secrets(data)
    return data


def write(path, data):
    if not isinstance(data, bytes):
        data = (json.dumps(data, indent=2) + "\n").encode()
    check_secrets(data)
    with path.open("xb") as stream:
        stream.write(data)


def directory(name, *, create=False):
    require(
        name and re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,47}", name),
        "Use a run name of 1–48 lowercase letters, numbers, hyphens or underscores.",
    )
    check_secrets(name.encode())
    folder = ROOT / name
    for p in (ROOT.parent, ROOT, folder):
        require(not p.is_symlink(), "Symlinks are not allowed in the output path.")
    if create:
        try:
            folder.mkdir(mode=0o700, parents=True)
        except FileExistsError:
            raise ArtError(
                "Run already exists. Check its status; never retry a paid POST blindly."
            ) from None
    else:
        require(folder.is_dir(), "Run not found.")
    return folder


def request(
    host, path, *, body=None, content="application/json", auth=False, limit=2 * MIB
):
    # http.client neither follows redirects nor takes a proxy from the environment.
    headers = {"Accept-Encoding": "identity", "User-Agent": "AnimeChaos-art/1"}
    if auth:
        require(host in KEY, "Unexpected API origin.")
        headers["Authorization"] = "Bearer " + token(host)
    if body is not None:
        require(auth, "Unsigned upload not permitted.")
        check_secrets(body)
        headers["Content-Type"] = content
    conn = http.client.HTTPSConnection(
        host,
        timeout=900 if body and host == NET else 60,
        context=ssl.create_default_context(),
    )
    try:
        conn.request("GET" if body is None else "POST", path, body, headers)
        res = conn.getresponse()
        if res.status not in (200, 201, 202):
            note = {
                401: "check key",
                402: "check balance or subscription",
                403: "check scopes",
                429: "rate limited",
            }.get(res.status, "check provider dashboard")
            raise ArtError(f"HTTP {res.status}: {note}. No automatic retry.")
        require(
            res.getheader("Content-Encoding", "identity") == "identity",
            "Unexpected response encoding.",
        )
        length = res.getheader("Content-Length")
        if length is not None:
            require(
                length.isdigit() and len(length) <= 12 and 0 < int(length) <= limit,
                "Invalid or oversized response.",
            )
        data = res.read(limit + 1)
        require(
            0 < len(data) <= limit and (length is None or len(data) == int(length)),
            "Incomplete or oversized response.",
        )
        return data, res.headers.get_content_type()
    finally:
        conn.close()


def api(provider, path, payload=None, *, public=False, content="application/json"):
    if isinstance(payload, dict):
        payload = json.dumps(payload).encode()
    data, mime = request(provider, path, body=payload, content=content, auth=not public)
    require(mime == "application/json", "Expected a JSON API response.")
    return parse(data)


def media_url(provider, url, *, share=False):
    require(
        isinstance(url, str)
        and re.fullmatch(r"[!-~]{1,4096}", url)
        and "\\" not in url
        and "#" not in url,
        "Invalid media URL.",
    )
    check_secrets(url.encode())
    try:
        u = urlsplit(url)
    except ValueError:
        raise ArtError("Invalid media URL.") from None
    host = u.netloc
    allowed = host in (STATIC[provider], provider)
    if not share and provider in (NET, SIMPLEX):
        allowed |= bool(re.fullmatch(r"(?:[a-z0-9-]+\.)?fal\.media", host))
    require(
        u.scheme == "https"
        and allowed
        and u.path.startswith("/")
        and not u.path.startswith("//")
        and ".." not in u.path,
        "Unrecognized media origin or path. Check provider dashboard.",
    )
    if share:
        require(
            not u.query and re.fullmatch(r"/[a-zA-Z0-9_./-]+", u.path),
            "Refusing to share an expiring or non-public URL.",
        )
    return host, u.path + ("?" + u.query if u.query else "")


def identify(data, kind):
    if kind == "image":
        if data.startswith(b"\x89PNG\r\n\x1a\n") and data[12:16] == b"IHDR":
            return "png", "image/png"
        if data.startswith(b"\xff\xd8\xff") and data.endswith(b"\xff\xd9"):
            return "jpg", "image/jpeg"
        if (
            data.startswith(b"RIFF")
            and data[8:12] == b"WEBP"
            and data[12:16] in (b"VP8 ", b"VP8L", b"VP8X")
        ):
            return "webp", "image/webp"
    if kind == "video" and data[4:8] == b"ftyp":
        return "mp4", "video/mp4"
    if kind == "model" and len(data) >= 20 and data[:8] == b"glTF\x02\0\0\0":
        size, n, tag = struct.unpack_from("<II4s", data, 8)
        require(
            size == len(data)
            and tag == b"JSON"
            and 0 < n <= 16 * MIB
            and n + 20 <= size,
            "Bad GLB header.",
        )
        doc = obj(parse(data[20 : 20 + n]))
        require(obj(doc.get("asset")).get("version") == "2.0", "Expected glTF 2.")
        for group in ("images", "buffers"):
            for entry in doc.get(group, []):
                require(
                    "uri" not in obj(entry),
                    "Expected a self-contained GLB; external resources refused.",
                )
        ext = obj(doc.get("extensions", {}))
        if "VRMC_vrm" in ext or "VRM" in ext:
            return "vrm", "model/gltf-binary"
        return "glb", "model/gltf-binary"
    raise ArtError("File signature does not match the expected artifact.")


def download(provider, url, kind):
    host, path = media_url(provider, url)
    data, mime = request(host, path, limit=LIMIT[kind])
    check_secrets(data)
    ext, expected = identify(data, kind)
    allowed = {"application/octet-stream", expected}
    if ext == "vrm":
        allowed.add("model/vrm")
    require(mime in allowed, "Unexpected media type.")
    return data, ext


def price(stage):
    provider, endpoint = ROUTE[stage]
    if provider == NET:
        items = obj(api(NET, "/api/v1/pricing", public=True))["tools"]
        field, path, cost = "rest_path", endpoint, "credits_default"
    elif provider == SIMPLEX:
        catalog = api(SIMPLEX, "/api/tools/catalog", public=True)
        items = catalog if isinstance(catalog, list) else obj(catalog)["tools"]
        field, path, cost = "api_path", endpoint, "credit_cost"
    else:
        items = obj(api(MANIFOLD, "/api/pricing", public=True))["pricing"]
        field, path, cost = "service", "toon-shader", "price_cute"
    rows = [row for row in items if obj(row).get(field) == path]
    require(len(rows) == 1, "Provider catalog has changed; no unique price.")
    base = rows[0].get(cost)
    require(type(base) is int and base > 0, "Missing or invalid credit estimate.")
    return base + (RIG_ESTIMATE if stage == "rig" else 0)


def upload_image(data):
    ext, mime = identify(data, "image")
    boundary = secrets.token_hex(24)
    body = (
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
        f'filename="reference.{ext}"\r\nContent-Type: {mime}\r\n\r\n'
    ).encode()
    body += data + f"\r\n--{boundary}--\r\n".encode()
    result = obj(
        api(
            SIMPLEX,
            "/api/v1/upload",
            body,
            content="multipart/form-data; boundary=" + boundary,
        )
    )
    media_url(SIMPLEX, result.get("url"), share=True)
    return result["url"]


def source(args):
    """Only explicit local inputs or a completed, named run can enter a job."""
    stage = args.stage
    if stage == "concept":
        require(not args.previous, "Use a prompt text file for concept.")
        path = args.input or Path(__file__).with_name("aster.txt")
        require(path.suffix == ".txt", "Use a .txt prompt file.")
        data = file_bytes(path, 4096)
        require(data.decode("utf-8").strip(), "Empty prompt.")
        return data, None
    if stage in ("mesh", "trellis") and not args.previous:
        data = file_bytes(args.input or Path("docs/aster/design.webp"), LIMIT["image"])
        identify(data, "image")
        return data, None
    require(
        not args.input and args.previous, "Use --from with an approved earlier run."
    )
    folder = directory(args.previous)
    receipt = obj(parse(file_bytes(folder / "receipt.json", 16384)))
    expect = ("mesh", "trellis") if stage == "spin" else ("concept",)
    require(receipt.get("stage") in expect, "Incompatible source stage.")
    kind = "model" if stage == "spin" else "image"
    filename = receipt["file"]
    require(
        filename in ("model.glb", "image.png", "image.jpg", "image.webp"),
        "Bad receipt path.",
    )
    data = file_bytes(folder / filename, LIMIT[kind])
    ext, _ = identify(data, kind)
    require(
        filename == f"{kind}.{ext}" and digest(data) == receipt["sha256"],
        "Source bytes differ from the approved receipt.",
    )
    if stage in ("mesh", "trellis"):
        return data, None
    url = receipt.get("public_url")
    require(url, "No shareable URL. Use the provider dashboard instead.")
    provider = ROUTE[receipt["stage"]][0]
    media_url(provider, url, share=True)
    if args.submit:
        require(download(provider, url, kind)[0] == data, "Hosted source has changed.")
    return data, url


def submit(stage, data, url):
    if stage == "concept":
        payload = {
            "prompt": data.decode().strip(),
            "size": "1024x1024",
            "num_images": 1,
            "seed": 421,
        }
    elif stage == "rig":
        payload = {
            "image_url": url,
            "engine": "meshy-v6",
            "auto_rig": True,
            "height_meters": 1.74,
            "visibility": "PRIVATE",
        }
    elif stage == "spin":
        payload = {
            "service": "toon-shader",
            "model_url": url,
            "params": {"style": "anime", "turntable": True, "quality": "standard"},
        }
    else:
        payload = {
            "image_url": upload_image(data),
            "resolution": 512 if stage == "trellis" else 1024,
            "texture_size": 1024,
            "seed": 421,
            "decimation_target": 100000,
            "async": True,
        }
        if stage == "trellis":
            payload.update(publish_to_r2=True, add_to_gallery=False)
    return obj(api(*ROUTE[stage], payload))


def job_id(value):
    require(
        isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,160}", value),
        "Invalid job ID.",
    )
    check_secrets(value.encode())
    return value


def poll(stage, ident, wait):
    provider = ROUTE[stage][0]
    path = "/api/video-jobs/" if provider == MANIFOLD else "/api/v1/tools/jobs?id="
    end = time.monotonic() + wait
    while True:
        result = obj(api(provider, path + job_id(ident)))
        job = obj(result.get("job", result))
        status = job.get("status")
        if status in ("completed", "succeeded", "success", "done"):
            return job
        require(
            status in ("queued", "pending", "running", "processing", "in_progress"),
            "Job failed or returned an unknown state. Check the dashboard; do not resubmit.",
        )
        if time.monotonic() + 4 > end:
            raise ArtError(
                "Job pending. Use resume with this name to poll without another submission."
            )
        time.sleep(4)


def artifact(stage, response):
    require(
        response.get("success") is not False,
        "Provider returned an error; check dashboard.",
    )
    data = obj(response.get("data", response))
    if stage == "concept":
        return "image", data.get("image_url") or data["images"][0]
    if stage == "rig":
        require(
            data.get("rig_status") == "completed" or data.get("model_vrm"),
            "Rig not completed. A mesh may have been billed. Inspect Netwrck before retrying.",
        )
        return "model", data.get("model_vrm") or data["model_glb"]
    result = obj(data.get("result", data))
    if stage == "spin":
        return "video", result["video_url"]
    output = result.get("output", result)
    if isinstance(output, str):
        return "model", output
    for field in ("model_url", "model_glb", "model_mesh", "glb_url", "url"):
        entry = obj(output).get(field)
        if entry:
            return "model", entry if isinstance(entry, str) else obj(entry)["url"]
    raise ArtError("Missing model in response. Check the provider dashboard.")


def finish(folder, stage, result):
    kind, url = artifact(stage, result)
    provider = ROUTE[stage][0]
    data, ext = download(provider, url, kind)
    filename = f"{kind}.{ext}"
    receipt = {"stage": stage, "file": filename, "sha256": digest(data)}
    charged = obj(result.get("data", result)).get("credits_charged")
    if type(charged) is int:
        receipt["credits_charged"] = charged
    if stage in ("concept", "mesh", "trellis"):
        try:
            media_url(provider, url, share=True)
        except ArtError:
            pass  # Signed URLs are for this download only.
        else:
            receipt["public_url"] = url
    path = folder / filename
    if path.exists():
        require(
            file_bytes(path, LIMIT[kind]) == data,
            "Refusing to replace an existing artifact.",
        )
    else:
        write(path, data)
    write(folder / "receipt.json", receipt)
    return {"state": "review", "path": str(path), "sha256": receipt["sha256"]}


def run(args):
    stage = args.stage
    require(0 <= args.wait <= 3600, "Wait must be between 0 and 3600 seconds.")
    if stage == "resume":
        require(
            not (args.submit or args.quote or args.input or args.previous),
            "Resume only polls.",
        )
        folder = directory(args.name)
        require(not (folder / "receipt.json").exists(), "Run already completed.")
        job = obj(parse(file_bytes(folder / "job.json", 2048)))
        stage = job["stage"]
        require(stage in ("mesh", "trellis", "spin"), "Not a resumable job.")
        authorize(ROUTE[stage][0], args.ask_key)
        return finish(folder, stage, poll(stage, job["id"], args.wait))

    provider, endpoint = ROUTE[stage]
    plan = {
        "state": "preview",
        "stage": stage,
        "provider": provider,
        "path": endpoint,
        "key_env": KEY[provider],
    }
    if args.quote:
        return {**plan, "state": "quote", "estimated_credits": price(stage)}
    if args.submit:
        require(
            args.name
            and args.accept_public
            and args.max_estimate
            and args.max_estimate > 0,
            "Paid jobs need --name, --accept-public and --max-estimate in provider credits.",
        )
        authorize(provider, args.ask_key)
    data, url = source(args)
    plan["input_sha256"] = digest(data)
    if args.expect_sha256:
        require(
            plan["input_sha256"] == args.expect_sha256,
            "Input differs from the approved preview.",
        )
    if not args.submit:
        return plan

    estimate = price(stage)
    require(
        estimate <= args.max_estimate,
        f"Estimate is {estimate} credits; over limit. No submission.",
    )
    folder = directory(args.name, create=True)
    write(
        folder / "request.json",
        {**plan, "state": "reserved", "estimated_credits": estimate},
    )
    result = submit(stage, data, url)
    if provider != NET:
        info = obj(result.get("result", result)) if provider == MANIFOLD else result
        if info.get("job_id") is not None:
            ident = job_id(info["job_id"])
            write(folder / "job.json", {"stage": stage, "id": ident})
            result = poll(stage, ident, args.wait)
    return finish(folder, stage, result)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("stage", choices=[*ROUTE, "resume"])
    action = parser.add_mutually_exclusive_group()
    action.add_argument(
        "--submit", action="store_true", help="Authorize one billable job"
    )
    action.add_argument("--quote", action="store_true", help="Read public pricing only")
    inputs = parser.add_mutually_exclusive_group()
    inputs.add_argument(
        "--input", type=Path, help="Approved prompt .txt or reference image"
    )
    inputs.add_argument("--from", dest="previous", help="Reviewed run name")
    parser.add_argument("--name", help="Unique run name, or existing name for resume")
    parser.add_argument(
        "--ask-key",
        action="store_true",
        help="Read one key at a hidden terminal prompt instead of inheriting it",
    )
    parser.add_argument(
        "--expect-sha256", help="Require the exact input digest shown by preview"
    )
    parser.add_argument(
        "--accept-public",
        action="store_true",
        help="Allow remote processing and public URLs",
    )
    parser.add_argument(
        "--max-estimate",
        type=int,
        help="Reject higher estimates; not a provider billing cap",
    )
    parser.add_argument(
        "--wait", type=int, default=600, help="Polling window in seconds; 0 checks once"
    )
    args = parser.parse_args(argv)
    try:
        print(json.dumps(run(args)))
        return 0
    except ArtError as exc:
        print(f"art: {exc}", file=sys.stderr)
    except (
        http.client.HTTPException,
        OSError,
        UnicodeError,
        ValueError,
        KeyError,
        TypeError,
        IndexError,
    ):
        print(
            "art: input, network or provider format error. Check the job before resubmitting.",
            file=sys.stderr,
        )
    return 1


if __name__ == "__main__":
    os.umask(0o077)
    os.environ.pop("SSLKEYLOGFILE", None)
    sys.exit(main())
