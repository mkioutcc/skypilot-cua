# SkyPilot

Windows-first desktop voice and visual agent (`skypilot-cua` on npm) with CLI and MCP server interfaces.

## Build and test

- Edit sources under `src/` and compile to `dist/` with `npm run build`. `dist/` is gitignored and regenerated on `npm test`, `prepare`, and `prepublishOnly`.
- Run `npm test` with its built-in `--test-concurrency=1` setting. `test/som.test.mjs` enforces a warm median latency under 25 ms and flakes when competing with parallel builds or heavy CPU load.
- Windows GUI and Cua Driver tests skip automatically on non-Windows hosts; `ubuntu-latest` CI runs only the cross-platform suite.

## Packaging and release

- Pushing commits to `main` does not release a new version. Only pushing a `v*` tag triggers `.github/workflows/publish.yml` to build, test, and publish `skypilot-cua` to npm via OIDC Trusted Publishing (`--provenance`).
- Release a new version with `npm version patch|minor|major` followed by `git push --follow-tags`. The tag `vX.Y.Z` must match `package.json` `version`. Prerelease versions (such as `0.8.0-beta.1`) publish under their prerelease dist-tag instead of `latest`.
- Keep `"os"` unset in `package.json`: `skypilot app` is Windows-only, while `skypilot run` and `skypilot mcp` run on other platforms and the publish workflow runs on `ubuntu-latest`.
- Keep `README.md` image and repository links as full GitHub URLs (`raw.githubusercontent.com` / `github.com`) so they render on npmjs.com, where `docs/` is excluded from the tarball.

## Context pointers

- `skills/skypilot/SKILL.md`: shipped in the npm package (`files` in `package.json`); update it whenever MCP tools, arguments, or delegation rules change.
- `docs/adaptive-windows.md` and `docs/freefall-windows.md`: read before changing Windows focus leasing, background-vs-foreground routing, or action latency behavior.
