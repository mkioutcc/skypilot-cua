---
name: cua-driver-sync
description: Audit SkyPilot compatibility, optimization opportunities, and Windows performance against an updated cua-driver release. Use when cua-driver updates to a new version, when checking whether SkyPilot already benefits or needs adjustments for a new driver release, or when benchmarking installed vs cached cua-driver versions.
---

# Cua Driver Sync Audit

Verify SkyPilot (`skypilot-cua`) against the installed `cua-driver` release, identify compatibility gaps and high-leverage improvements, and measure real before/after Windows performance against cached prior releases.

Follow [AGENTS.md](../../../AGENTS.md): keep SkyPilot's tool layer generic across applications with zero per-app special cases, preserve focus/takeover/non-replay safeguards, and prove every speed or accuracy claim on real runs.

## 1. Detect Versions and Read Upstream Changes

1. Run `npm run build` and then the surface audit script:
   ```sh
   node .agents/skills/cua-driver-sync/scripts/audit-surface.mjs
   ```
   Pass a specific cached version as argv[2] when comparing against a baseline other than the immediate prior release (for example the version documented in `docs/adaptive-windows.md` or `docs/freefall-windows.md`).
2. Run `cua-driver doctor` and `node dist/cli.js doctor` to confirm daemon/host health and active binary resolution.
3. Fetch the exact GitHub release notes from `trycua/cua` (`https://api.github.com/repos/trycua/cua/releases/tags/cua-driver-rs-v<version>`) for every release between SkyPilot's documented baseline and the installed version.
4. For every Windows-relevant feature, fix, or performance PR listed in the release notes, read the PR body (`https://api.github.com/repos/trycua/cua/pulls/<num>`) to verify exact scope, tradeoffs, and which toolkits/paths actually changed.

**Done when**: installed version, cached baselines, local skill-pack drift, and every Windows-relevant upstream PR are recorded from primary sources.

## 2. Audit SkyPilot Integration Surface

Cross-check the `audit-surface.mjs` JSON output and upstream PRs against SkyPilot's driver boundary files:

- [src/input.ts](../../../src/input.ts): confirm every `delivery_mode` tool (`routingGaps` must be empty) has accurate `nativeInput()` and `access()` channel classification for both window and desktop scopes and inside `run_steps`.
- [src/computer.ts](../../../src/computer.ts): check `direct` foreground escalation rules, capability-gated optional args (such as `screenshot_format`), receipt/uncertain-input checks, and `get_window_state` / `get_desktop_state` handling.
- [src/cua.ts](../../../src/cua.ts): check `LiveWindow` packed `computer` contract (`image_only`, `cua://live/preview`, `_meta['ai.cua/live']`), `interruptedWalk` handling of new degraded reasons, `snapshot` / `sharp` PNG requirements, and `launch_app` / `clickElement` / `set_value` receipts.
- [src/controls.ts](../../../src/controls.ts) & [src/page.ts](../../../src/page.ts): check `get_window_state` / `get_browser_state` response schemas, `degraded_reason` handling, and tab/document matching.
- [src/prompt.ts](../../../src/prompt.ts): check `coreTools` signatures against the advertised tool set so `@cua` models call current signatures without extra `describe` round-trips.
- [src/png.ts](../../../src/png.ts), [src/view.ts](../../../src/view.ts), [src/som.ts](../../../src/som.ts): check `desktopPngEncoding.filters` and payload sizes for decoder regressions whenever upstream changes PNG encoding or downscaling.
- [src/targets.ts](../../../src/targets.ts), [src/desktop.ts](../../../src/desktop.ts), [src/app/focus.ts](../../../src/app/focus.ts): check `list_windows`, `launch_app`, `bring_to_front`, `set_window_frame`, and startup document reads.

Classify every upstream change into one of four buckets:
1. **Compatibility fix required** (broken schema, missing tool routing, false foreground escalation, broken receipt).
2. **Automatic win** (already active in SkyPilot with no code change — note exact conditions/toolkits where it fires).
3. **Adoptable optimization or accuracy gain** (capability-gated on advertised schema so older `cua-driver` versions still work).
4. **Side-effect regression** (for example larger payload or slower decode in SkyPilot caused by an upstream tradeoff).

**Done when**: every added/removed/changed tool, argument, response field, and encoding shift has a verified disposition tied to file and line numbers.

## 3. Verify Compatibility on Live Code

1. Run the compiled test suite with single-worker concurrency (required by `test/som.test.mjs`):
   ```sh
   node --test --test-concurrency=1 test/*.test.mjs
   ```
   When running on an interactive desktop with SkyPilot or user windows active, run all non-Electron test files first and note `test/app.test.mjs` explicitly if deferred to avoid foreground focus disruption.
2. Probe every newly added or modified driver tool/parameter directly against a disposable `test/Panel.cs` fixture (for example JPEG `get_window_state` followed by `click`, new `action` enums, new tool receipts).

**Done when**: exact pass/fail/skip counts, exit codes, and live probe receipts are verified.

## 4. Run Paired Interleaved Benchmarks

When cached prior releases exist in `~/.cua-driver/packages/releases/`, or before/after editing SkyPilot, measure on the same host with identical workloads:

1. **Isolation**: set `SKYPILOT_DRIVER=<versioned-exe>`, `SKYPILOT_HEADLESS=1`, and isolated `SKYPILOT_HOME` + `SKYPILOT_CHANNEL` so tests run directly against each versioned `cua-driver.exe` and never hit the system daemon or a running SkyPilot desktop app.
2. **Prove version binding**: verify `driver.version()` (or `skypilot doctor`) matches each target version before timing, and confirm child processes execute the versioned binary.
3. **Interleave rounds**: alternate version order (`A, B, C` then `C, B, A`) for at least `n = 5` rounds per scenario (`n = 6` for E2E, `n = 10` for micro reads) so warmup, caches, and host load drift favor neither side.
4. **Measure both layers**:
   - **Direct driver primitives**: `get_window_state` (UIA-only, PNG 1024px + `pngGrid` decode ms + byte size, JPEG if supported), `get_desktop_state` (1024px & native, PNG vs JPEG), `LiveWindow` connect + first frame + steady frame, and `launch_app`.
   - **SkyPilot E2E (100% background, `foregroundLoans === 0`)**: persistent MCP responsiveness (`test/responsiveness.mjs` 5 WinForms cases with 350 ms local router) and self-spawned native Windows apps (`charmap`, `main.cpl` fresh per run, `cmd`).
5. **Save artifacts**: write raw trial JSON and aggregated summary (count, ok/error count, p50, p95, min–max range) to `e2e-report/cua-<version>/`.

**Done when**: every reported delta includes run count, median, min–max range, error count, and the measured limiter explaining why the number moved or stayed flat.

## 5. Report and Next Actions

Present findings concisely in the user's language with clickable `file://` links:

1. **Compatibility verdict**: pass/fail/skipped tests, live probe results, and any routing/schema gaps found.
2. **Automatic wins vs. untouched paths**: which upstream improvements already help SkyPilot vs. which only affect specific toolkits or paths SkyPilot bypasses.
3. **Actionable SkyPilot updates**: ranked changes (compat fixes, decode/payload optimizations, new diagnostics) that stay generic and backward-compatible.
4. **Benchmark comparison tables**: installed vs. prior cached release(s) and/or before vs. after SkyPilot edits, naming the measured limiter for each group.
5. **Drift notes**: any outdated baseline docs (`docs/*.md`) or stale local `cua-driver` skill packs.
