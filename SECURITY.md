# Security

For a vulnerability in this fork, [open a private advisory](https://github.com/lee101/anime-chaos/security/advisories/new). Include the commit, platform, expected behavior and a minimal reproduction with dummy data. Do not put live tokens, signed URLs, private art, job receipts or personal information in issues, screenshots or logs. Report provider account or billing issues directly to that provider.

## Three separate trust boundaries

1. **Game.** Serve only the checked `dist/` release. Players need no API credentials. Never host the checkout, `aireport/`, a development server or an art worker. Vite is configured for loopback, without automatic dotenv loading or client environment substitution. Do not add a key using a `VITE_` variable.
2. **Art submission.** Run the [small client](tools/art/) at a reviewed revision, in a private checkout. Supply only the selected provider's key to that invocation. Prefer a short-lived scoped credential, an isolated provider account and a provider-enforced spend ceiling. Never give it to the browser, a PR build, a coding agent, Blender or an asset parser. Do not keep keys in dotenv files, shell history, CLI arguments, logs, container layers or systemd unit text. Use a secret manager; on systemd use encrypted credentials with a trusted launcher. Rotate a suspected leak immediately and review billing and account activity.
3. **Review.** Treat generated models, textures, paths, embedded metadata and text as untrusted. A file signature check is not a safety guarantee. Use the [offline worker](tools/review/) for silhouette scoring. Do not open untrusted `.blend` files on a developer workstation, enable auto-run scripts or let an agent follow instructions embedded in artifacts. The game loads only reviewed assets with a specific rig contract.

The client uses fixed HTTPS API origins. It rejects redirects and downloads media without authorization on approved hosts only. The provider can still keep uploaded inputs and results or serve them at publicly accessible URLs. A run name is a local duplicate guard, not provider idempotency. After a timeout, inspect the provider account before deciding what to do. Only the asynchronous stages have read-only resume. An estimate limit is **not** an enforceable billing cap.

## Agent and CI design

- Run untrusted code only in disposable, unprivileged workers on separate infrastructure. Do not bind the home directory, repository credentials, SSH agent, Docker socket, production services, secret stores or host network. Keep egress off; use resource and wall-clock limits. Prefer an isolated VM for hostile workloads: containers share a kernel.
- An agent may propose a patch and a prompt. A human reviews both. The credentialed process must use a separate trusted checkout, a fixed operation and one approved input. Never execute an agent-supplied shell command, arbitrary URL, plugin, Python module or model-produced script there. Pass files and hashes, not credentials, between stages.
- Build the offline image only from reviewed code. Do not give a coding agent control of the Docker daemon. Keep writable outputs in an empty disposable directory and treat them as untrusted. Review changes and regenerate the rig and checks before merging. No generated file is auto-promoted.
- Checks run with read-only repository permission, no provider secrets, no paid jobs and no self-hosted production runners. Keep action revisions pinned and avoid privileged pull-request workflows. Pages publishing is separate and manual. Protect the default branch and deployment environment before opening write access to others.

Further reading: [GitHub Actions secure use](https://docs.github.com/en/actions/reference/security/secure-use), [Docker network isolation](https://docs.docker.com/engine/network/drivers/none/) and [OWASP secrets management](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html).
