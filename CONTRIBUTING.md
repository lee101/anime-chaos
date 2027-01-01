# Contributing to Anime Chaos

1. Branch from `main` and keep changes focused. Preserve the original game attribution and [asset terms](LICENSES.md). Submit only original contributions or material that you are authorized to contribute.
2. Install Node 24+ and run `npm ci`. No provider keys are needed. Run `npm run check`, `npm run test:rig`, `npm run test:art`, `npm run test:review` (Python 3.11+) and `npm run build && npm run check:dist`.
3. For gameplay changes, launch `npm run dev` and run `npm test` from another terminal with Chrome installed. Check Aster, Mio and each power, keyboard, touch and replay as appropriate. Stop the server when finished.
4. For character changes, edit the [generator](tools/aster/) rather than only the binary. Produce a candidate under `aireport/`, inspect the labeled peak poses and run the collision sweep. Share the relevant metrics, a short description of visual changes, platform and known limitations. Never upload the private report tree.
5. For API changes use redacted offline fixtures only. No .env files, provider responses, billing data, job IDs, remote credentials or signed URLs in an issue, PR or test. Use the [private security channel](SECURITY.md) for vulnerabilities.

Keep API submission outside the game. Do not add remote script execution, ad hoc URL fetching or automatic generation to the build, CI or development server. A model produced by a service or a code-writing agent is a candidate for review, never a release by itself.
