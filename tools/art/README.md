# Art client

A small [MIT-licensed](../LICENSE) command-line client for building **references**, not an avatar importer. Python 3.11+ and its standard library only. There is no HTTP server. Nothing in the game, build or tests submits a job. Use a trusted, private checkout and only inputs you are allowed to upload.

## 1. Preview for free

Run at the repository root. `-IS` avoids loading the working directory, user site packages and Python startup hooks into the process that will hold a key.

```sh
art() { python3 -IS tools/art/chaos_art.py "$@"; }
art concept                         # hash the supplied art brief; zero network
art mesh --input docs/aster/design.webp
art concept --quote                 # public pricing only; no login
art trellis --quote
```

| Stage | Credential and contract | Input → output |
| --- | --- | --- |
| `concept` | [Netwrck](https://netwrck.com/developers), `NETWRCK_API_KEY` | UTF-8 `.txt` prompt → one image via `/api/ra2` (1024², seed 421). Default: [aster.txt](aster.txt). |
| `mesh` | [SimplexGen](https://simplexgen.com/api-docs), `SIMPLEXGEN_API_KEY` | Approved image → public multipart upload and Pixal3D GLB, 1024 texture. |
| `trellis` | Same SimplexGen key | Alternative reconstruction, TRELLIS.2 at 512 geometry / 1024 texture. Not a second automatic job. |
| `rig` | [Netwrck VRM API](https://netwrck.com/openapi.json), `NETWRCK_API_KEY` | Reviewed concept URL → Meshy v6 with auto-rig requested. A rigged GLB is **not** necessarily VRM. The extension is detected from the bytes. |
| `spin` | [ManifoldGen](https://manifoldgen.com/api), `MANIFOLDGEN_API_KEY` | Approved public GLB → anime material turntable MP4 via hosted Blender `toon-shader`. No script upload, remote code runner or new service deployment. |

## 2. Supply one key, authorize one job

Create the needed credential in [Netwrck Account](https://netwrck.com/account), [SimplexGen Account](https://simplexgen.com/account) or [ManifoldGen Account](https://manifoldgen.com/account). Use image scope on Netwrck and tools generation plus job read on ManifoldGen where supported. SimplexGen requires a paid plan. Do not put any key in a file, command argument, CI, chat, public browser, `VITE_*` variable or editor task. No dotenv file is read.

The examples below use `--ask-key`: the terminal requests only the selected provider's key with echo disabled. Alternatively inject **one** of the environment variables above with a secret manager and omit `--ask-key`. Never run this client from a collaborator's unreviewed branch or let an agent hold keys.

**Every command with `--submit` can spend credits and expose inputs or outputs at public URLs.** Read the current quote first. The numbers below are example upper bounds on an *estimate*, not spending caps. The client checks the provider's current catalog immediately before submission. The Netwrck rig estimate includes a local 39-credit auto-rig allowance on top of the default mesh listing. Pricing, exchange rates, account limits and refunds are decided by the provider. Verify them, especially for rigging. Stop if the charge is uncertain.

```sh
# Choose just one stage at a time. Look at the result before the next.
art concept --name concept01 --submit --ask-key --accept-public --max-estimate 4
```

Inspect `aireport/art/concept01/image.*`. Adjust the prompt in your own approved text file and preview it using `art concept --input brief.txt` if needed. All previews include an input SHA-256. Use `--expect-sha256 DIGEST` to require those exact bytes.

```sh
art mesh --from concept01             # local preview; reads the reviewed image
art mesh --quote
# This separately uploads a copy to SimplexGen.
art mesh --from concept01 --name mesh01 --submit --ask-key --accept-public --max-estimate 1
```

You can skip Netwrck and use `art trellis --input docs/aster/design.webp` or `art mesh --input path/to/approved.png` instead. These stages accept PNG, JPEG and WebP up to 12 MiB. For a useful comparison, use a single upright front view on white with a small margin around the silhouette and a pose matching the design. Remove metadata and sensitive content **before** submission; the client sends the original file.

```sh
# Optional alternatives after inspection. The rig is separate from the SimplexGen mesh.
art rig --quote
art rig --from concept01 --name rig01 --submit --ask-key --accept-public --max-estimate 155
art spin --quote
art spin --from mesh01 --name orbit01 --submit --ask-key --accept-public --max-estimate 30
```

`rig` and `spin` require an unsigned, first-party public result URL. They compare the hosted bytes with the local reviewed receipt before sending that URL. A signed or third-party URL is never saved for reuse. If a provider only supplies such a link, use the downloaded file for local review. A generated orbit is a view of the same reconstruction, not independent evidence of the back or side.

## 3. Recover and review

- Each named run reserves its own ignored `aireport/art/NAME/`. The client refuses to overwrite a run. `request.json` contains the stage, origin, input hash and estimate, not the prompt or key. Treat the entire folder as private: a receipt may include a public asset link.
- Async jobs persist a validated ID in `job.json`. To poll without another submission: `art resume --name mesh01 --ask-key`. Set `--wait 0` for a single status request. A timeout is not cancellation. Do **not** rerun a POST with a fresh name until you have checked the provider account. Synchronous Netwrck stages have no automatic retry.
- `401/403`: verify the selected key and scope. `402`: stop and check subscription or balance. `429`: check rate limits; do not duplicate work. Unexpected hosts, redirects, changed inputs, oversized, incomplete or unrecognized files fail closed. There is no URL or shell override.
- Run the [isolated silhouette review](../review/) on a reviewed image and reconstruction. Compare `fit.json` and `contours.png`, then author and test a candidate with the [character workshop](../aster/). Aster's bone names, morph targets, cloth, weights, shading and replay bindings are specific to her rig. Never copy an arbitrary model into `public/`.

Offline HTTP fixtures: `python3 -m unittest tools.art.test_chaos_art`. They substitute the transport, not just the outer CLI, and include billing guards, error paths, no-auth downloads, format detection and resumable polling. They are not evidence of a paid render. See [security practices](../../SECURITY.md).
