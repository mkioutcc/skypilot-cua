# SkyPilot

Windows-first desktop voice and visual agent (`skypilot-cua` on npm) with CLI and MCP server interfaces.

## Agent 與工具的分工

- 效能優先。使用目前正式發布的版本作為比較基準，記錄版本與實測數據。修改前後用相同工作負載比較端到端耗時、模型請求次數和實際完成的操作。
- 由 agent 自行選擇與呼叫 Cua 工具，決定下一步、何時重新觀察、何時詢問使用者，以及何時完成。SkyPilot 負責輔助執行，提供畫面、工具回執與必要的診斷資訊。
- 優先沿用 Cua 的能力，保持工具層簡單且跨應用程式通用。不要根據畫面變動、繪圖幾何、像素或驗收推測，自行攔截工具呼叫、拆散正常批次、強制重試或停止 agent。不要為單一應用程式加入特例。
- 保留既有的焦點、遮擋、使用者接管與停止操作保護。輸入可能已送達時不要自動重送。把實際發生的狀況回報給 agent，不要把一次輸入中斷當成整個任務失敗。

## Build and test

- Edit sources under `src/` and compile to `dist/` with `npm run build`. `dist/` is gitignored and regenerated on `npm test`, `prepare`, and `prepublishOnly`.
- Never run desktop tests on the maintainer's computer: they open windows, move the pointer and press keys while they work. `npm test` skips them unless `CI` or `SKYPILOT_TEST_DESKTOP` is set. Verify Windows changes by pushing a branch and reading the `Test` workflow (`.github/workflows/test.yml`), which runs them on `windows-2025` for every pull request and on `workflow_dispatch`.
- Run `npm test` with its built-in `--test-concurrency=1` setting. `test/som.test.mjs` enforces a warm median latency under 25 ms and flakes when competing with parallel builds or heavy CPU load.
- Desktop tests skip on non-Windows hosts. The publish workflow runs on `ubuntu-latest` and covers only the cross-platform suite, so wait for the `Test` workflow on `main` before tagging a release.

## Packaging and release

- Pushing commits to `main` does not release a new version. Only pushing a `v*` tag triggers `.github/workflows/publish.yml` to build, test, and publish `skypilot-cua` to npm via OIDC Trusted Publishing (`--provenance`).
- Release a new version with `npm version patch|minor|major` followed by `git push --follow-tags`. The tag `vX.Y.Z` must match `package.json` `version`. Prerelease versions (such as `0.8.0-beta.1`) publish under their prerelease dist-tag instead of `latest`.
- Keep `"os"` unset in `package.json`: `skypilot app` is Windows-only, while `skypilot run` and `skypilot mcp` run on other platforms and the publish workflow runs on `ubuntu-latest`.
- Keep `README.md` image and repository links as full GitHub URLs (`raw.githubusercontent.com` / `github.com`) so they render on npmjs.com, where `docs/` is excluded from the tarball.

## Context pointers

- `skills/skypilot/SKILL.md`: shipped in the npm package (`files` in `package.json`); update it whenever MCP tools, arguments, or delegation rules change.
- `docs/adaptive-windows.md` and `docs/freefall-windows.md`: read before changing Windows focus leasing, background-vs-foreground routing, or action latency behavior.
