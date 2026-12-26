## Workflow for Small Fixes

For small fixes with clear scope and acceptance criteria, make the change directly and verify it. Do not create design documents, specs, implementation plans, or extra approval checkpoints. Use a full design and planning workflow only when the change affects architecture or public APIs, spans multiple subsystems, or has materially ambiguous requirements.

## Checks

```bash
bun test [word…]          # unit and sync tests; a word picks files: bun test migrate names
bun run eval              # offline invariant evals (3-impl API parity, budget, upstream-sync, naming, leaks)
bunx tsc --noEmit
bash test/e2e.sh          # offline: a fake agent CLI and the Worker's code over local SQLite
bash test/skills-e2e.sh   # two machines and a whole Worker on a local port
nsh check                 # the client's types, from the repository root
nsh test [--filter text]  # the client's tests, headless; also takes a file: nsh test app/demo.test.tsx
```

- In a fresh clone or git worktree, run `bun install --frozen-lockfile` before `bunx tsc --noEmit` (otherwise `tsc` fails with `TS2688: Cannot find type definition file for 'bun'`).
- Use the NSH release CI uses: the repository variable `NSH_VERSION`, else the version written in `.github/workflows/ci.yml`. Another NSH can pass here and fail there.
- `nsh` fails with "mismatched types" in `nsh-app-…-describe` on a machine new to this repository: run `bash scripts/pin-nsh-core.sh` once. CI does it in every job that uses `nsh`.
- Try things by hand in a scratch `NOOB_HOME` and `HUB_DATA`, never in a live data folder or against a deployed Worker.

## Main is live

Every machine follows `origin/main` and updates itself when idle; the deploying machine then redeploys the Worker if `cloud/` or `app/` changed. The web client and the installed apps change only with a `v*` tag. So merging, deploying the Worker and tagging each need the owner's word.

## Cloudflare Free Plan Budget (hard rule)

Noob must run on the owner's Cloudflare Workers Free plan. The free plan allows, per account per day, 100k requests, 5M SQLite rows read and 100k rows written, and 5 GB of storage in total. Past a limit every operation of that kind fails until 00:00 UTC, and the account is shared with other projects. Noob's own steady state must stay under `TARGET` in `cloud/src/budget.ts`, a fifth of the free plan.

- `test/budget.test.ts` simulates a fleet day and fails when it goes over `TARGET`. Never raise `TARGET` or loosen the simulation to make a change pass. Redesign the change instead.
- `[cloud] plan = "paid"` tells the Worker (`HUB_PLAN`, at its next deploy) that the account is on the paid plan. That moves the levels at which the Worker reacts (`PLANS` in `cloud/src/budget.ts`), never `TARGET`.
- Anything that talks to the Worker on a timer, or once per event, needs a budget argument before it lands: requests per day for three machines, rows written per request, and what it costs while nobody is looking.
- No polling where a push exists. Owner clients take `$status` frames over `/api/stream?v=2`, and the primary takes inbox nudges over the hibernating `/api/host/stream`. Fall back to slow polling only while the socket is down.
- Journals, logs and heartbeats (`latestOnly`) keep no history and are pushed lazily. Pulls are debounced. Do not add `{ force: true }` pushes outside shutdown and owner-visible update steps.
- No `OFFSET` pagination and no full-table scans on request paths. Rows read are billed per row, so walk by key and keep an index for every `WHERE`.
- The Worker meters itself (`/api/usage`; `noob status` prints today's numbers) and sheds fleet chatter past `SHED`. After deploying a change that affects traffic, check `/api/usage` or the Cloudflare analytics a few hours later.

## Skills, memory, policy

One general agent does every task. A skill holds method, `memory/` and `knowledge/` hold facts and history, policy (`policies/`, `[gates]`, approvals) holds the hard limits. Put a new rule where it belongs, never in two of them.

- The Worker's store (`cloud/src/skills.ts`) is the only source of skills. Machines download versions and may only propose; publish, reject, archive, lock and the learning mode take an owner session. With learning on `auto`, a proposal that `assess` finds harmless goes live at once.
- `src/gates.ts`, the judge and the approvals never read a skill: what a skill says cannot grant anything.
- `src/guard.ts` undoes what a run changes in `config.toml`, `settings.json`, `policies/` or the rules in `config.local.toml`, unless an answered card names the file. Code that writes one of these for the owner calls `acceptRule(<file>)` right after.
- The API the app uses has three implementations: `cloud/src/index.ts`, `src/server.ts` and `handle()` in `app/demo.ts`. Change them together.
- An app or a machine is often newer than the Worker it talks to. It must work there: a 404 or a missing field means "not there yet".
- `skills/` ships to every install. Private skills, memory and what an owner prepared for `noob migrate` never enter this repository.

## Names

The product is **Noob**, the command `noob`. Use that name in everything people read. Older spellings keep working: the commands `noop` and `hub`, `NOOP_*` variables (`src/env.ts`) and their services (tested in `test/names.test.ts`), and the homes `~/.noop` and `~/.agent-hub` (`HOME_DIR` in `src/core.ts`).

These identifiers keep the old name until the owner decides; `docs/cutover.md` says what each change costs: the bundle IDs `dev.noop.app` and `com.lvtomatoj.noop`, `"name": "Noop"` in `nsh.json` and the desktop package files named after it (the iPhone app is `Noob`: `scripts/prepare-client-release.py`), the Worker name `noop`, `noop.toml`, the release assets `noop-*` and the header `x-noop-host`.

The owner's address is `noob.lvtomatoj.stream` since 2026-12-25. `noop.lvtomatoj.stream` is the same Worker and must stay: installed clients update from it.

The repository was `LVtomatoJ/noop` until 2026-12-25. GitHub forwards the old address, which existing installs and links use, as long as nobody creates a repository with that name again.

## The app

- The demo runs entirely on the device (`app/demo.ts`): "Try the demo" on the sign-in screen, `demo@example.com` as the email, or `demo` as the server address with code `DEMO2026` and 2FA `000000`. Use it for screenshots and reviewers, never a real server. Keep it working when the API changes; `app/demo.test.tsx` covers it.
- An agent may have a few things drawn under its words (`app/blocks.ts`): it picks a kind and fills in the data; the look, the links and what a press does are the app's. Keep to a few general kinds. The words are complete without them (chat apps, notifications, the judge and older apps get only those), nothing in a block approves anything, and blocks keep plain colours, because they are the agent's claims and not something the system measured.
- An iPhone build must be linked against an SDK with Liquid Glass. Run `scripts/check-ios-sdk.sh` on the packaged executable: NSH may use a prebuilt runtime, so the installed Xcode proves nothing. The script wants SDK 27 unless `IOS_SDK_MIN` says otherwise.

## Client releases

- Installed apps read `https://noop.lvtomatoj.stream/api/updates/direct/latest.json`; the Worker redirects it to this repository's latest GitHub release. Both the URL and the keys are built into the installed app: changing either means reinstalling every client by hand.
- Tag a commit of `origin/main` as `vX.Y.Z`, higher than the last tag (so far `Z` is the upstream patch × 100 + n: `v1.2.1601` was the first release on top of upstream 1.2.16). The workflow builds macOS, Linux, Windows and web, with build number `BUILD_BASE` + run number. The update window shows the text of a draft GitHub release written before the tag, else GitHub's generated notes. The workflow leaves such a draft a draft: publish it afterwards (`gh release edit vX.Y.Z --draft=false -R LVtomatoJ/noob`), or no client sees it.
- Machines and the Worker serve the web client of the latest release (`src/webclient.ts`). The Worker takes a new one at its next deploy.
- A release that changes only TypeScript reaches installed apps as a signed package. GitHub rarely has an Apple silicon runner for this repository, so macOS is built on `macos-15-intel`; the macOS job of `ci` is often cancelled unstarted.
- The secrets `NSH_PACKAGE_KEY` and `NSH_PACKAGE_CERT` hold the release key and its certificate. The root key is kept by the owner, outside every repository. The certificate ends on 2027-12-23: certify the release key again before then (`nsh certify --root root.secret --key release.pub --apps dev.noop.app -o release.cert`) and replace the secret.
- The iPhone app is the owner's own, through TestFlight, and is never submitted to the App Store: `com.lvtomatoj.noop`. The same tag builds it: `ios` compiles without secrets and `testflight` signs and uploads (`scripts/release-ios-testflight.sh`). A failure there does not hold back the desktop release. Rerun the failed job only if Apple has not taken the upload yet: it takes a build number once, so after that, tag the next version. It has no `updater`: every change reaches the phone as a new TestFlight build, and a build expires after 90 days.
- GitHub's Intel runner has iOS SDK 26, so these jobs set `IOS_SDK_MIN=26`.
- Pushes to the iPhone (`cloud/src/apns.ts`, `docs/ios-push.md`) are switched on for that build alone by `scripts/prepare-client-release.py`: nsh-extra's `push` and the crate `native/push-answers`. In `nsh.json` either would change every desktop build and stop the update packages.
- The `testflight` environment gives its secrets only to `v*` tags: the distribution certificate and profile, which end on 2027-12-23, and an App Store Connect key with the Developer role. The owner keeps the originals. `IOS_APP_ID` there is a variable, the app's numeric Apple ID.
- `scripts/release-ios-app-store.sh`, `scripts/release-mac-app-store.sh`, the `store` channel and the store IDs in `nsh.json` belong to upstream's accounts. Nothing here can publish with them.

## What a merge of upstream must keep

The product started as a fork of huacnlee/noop. It takes single fixes from there and no longer merges it as a whole: upstream moved the server to `backend/` (#689) and keeps the fixed roles this repository dropped. `skills/upstream-sync/SKILL.md` says how to pick. Fetch upstream with `--no-tags` and never push an upstream tag here: a `v*` tag starts a client release. Never rebase or force-push. A picked commit can bring back what was taken out, so check that all of these survive:

- One agent, no roles: `git ls-files templates/agents presets/agents` prints nothing, and `bun test skills guard migrate` passes.
- The name: `git grep -n Noop -- app src cloud/src ':!*.test.*'` finds only what keeps old installs working.
- The logo, a cap with a propeller: `app/logo/`, `app/tray.svg` and the icon files `scripts/make-icons.sh` makes from them. Upstream's is an infinity ribbon.
- No usage statistics, which upstream sends to its author: `git grep -i nsmetry -- ':!AGENTS.md'` finds nothing.
- Antigravity (`agy`): upstream removed it in #672 (`a5f267a`). Keep the CLI, its accounts, hard gates and output parser, `ask()`/`quickAsk()` support, the CLI choices the server offers (`src/server.ts`), and in the client its rows and labels in Settings › AI accounts and the runner order (`RunnerPick` in `app/parts.tsx`, for Automations, Projects and Machines). `bun test agy` and the accounts page test in the app must pass.
- Approvals held for the owner (`owner_approval_required`, #6), which upstream reverted in #669.
- The update chain: `updater` in `nsh.json`, the direct URL in `scripts/prepare-client-release.py`, the redirect in the Worker's `/api/updates/direct/`, `routes` in `cloud/wrangler.toml`, `LATEST` in `src/webclient.ts`, the base URL in `install-client.sh` and `install-client.ps1`, and `release.yml` (targets, `BUILD_BASE`, the Intel macOS runner, no Store steps). `git grep -F allsum.io -- ':!AGENTS.md'` must find nothing.
- The iPhone app: the `ios` and `testflight` jobs and `noop-*` in `publish` (`release.yml`), `--channel testflight` in `scripts/prepare-client-release.py`, `IOS_SDK_MIN` in `scripts/check-ios-sdk.sh`, and "Updated by TestFlight" in Settings › Version.
