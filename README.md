# SkyPilot

用語音或文字操作 Windows 桌面。SkyPilot 可以在畫面上圈出你要找的按鈕，也能接著替你操作。

> 「Excel 的『凍結窗格』在哪裡？幫我圈出來。」
>
> 「找到了，幫我凍結第一列。」

[快速開始](#快速開始) · [AI 工具整合](#ai-工具整合) · [更新](#更新) · [懸浮列預覽](docs/floating-bar.png)

## 快速開始

在 Windows 10 或 11 上安裝 [Node.js 24 以上](https://nodejs.org/)、[Git](https://git-scm.com/downloads) 和 [Cua Driver](https://cua.ai/docs/cua-driver)，再開啟 PowerShell 執行以下指令。

```powershell
$pkg = npm pack github:mkioutcc/skypilot-cua --allow-git=all --loglevel=error |
    Where-Object { $_ -like 'skypilot-cua-*.tgz' }
if ($LASTEXITCODE -eq 0 -and $pkg) {
    npm install -g ".\$pkg"
    if ($LASTEXITCODE -eq 0) { skypilot app }
}
```

1. 按 <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>Space</kbd> 展開懸浮列，開啟「設定 → 模型」。
2. 填入相容於 OpenAI Responses API 的服務網址與 API 金鑰，按「重新載入」。選擇支援圖片輸入的模型，或手動輸入模型 ID，再按「儲存並測試連線」。
3. 輸入指令或點麥克風說話。執行中可以隨時補充指示，連按兩下 <kbd>Esc</kbd> 即可停止。

**模型速度**　「預設」可選擇思考層級。「自動」會沿用環境連線的 `SKYPILOT_EFFORT`，否則由模型服務決定。「最快」固定送出 `reasoning.effort = "low"` 與 `service_tier = "priority"`，費用可能較高。切回「預設」會恢復原先的層級。

**操作方式**　預設「自動」會觀察指定視窗。可辨識的控制項能在背景操作；需要鍵盤焦點或只能看見像素的區域（例如網頁遠端桌面），會直接使用前景。切到前景後，同一視窗的後續輸入沿用前景，任務結束才交還控制。若需要操作整個桌面，送出前可點懸浮列的「自動」切換為「前景」。

**接手與接續**　前景操作中按鍵或切換視窗會暫停任務，按「繼續」後會重新確認畫面。接續對話會沿用上次操作的視窗；你已切到其他視窗時，則從當下的視窗開始。

**中英文輸入**　在 Windows 以實體按鍵輸入英文時，SkyPilot 會先確認目標視窗的本機輸入法。遇到中文等輸入法時，會暫時切到英文鍵盤，沒有英文鍵盤時則嘗試關閉輸入法並確認結果。無法確認就停止，不會盲打。同一視窗沿用這次切換，交還控制時會還原，除非你已自行切換。中文文字仍以 Unicode 輸入。遠端桌面的輸入法是另一回事，模型會依畫面確認遠端的 ENG 指示，必要時點選切換。

**操作 log**　操作不順時，可在「設定 → 一般 → 診斷」開啟「記錄操作 log」。檔案存在 `%USERPROFILE%\.skypilot\logs`，記錄程式名稱、動作與輸入方式、終端讀回狀態、耗時和重問原因，不含輸入文字、視窗標題和截圖。`elapsedMs` 是從任務開始算起的時間，`step`、`look`、`terminal` 和 `turn` 的 `ms` 是該事件的耗時，不能重複加總。

**隱私提醒**　需要模型判斷時，SkyPilot 會將指令、畫面與操作結果傳給你設定的服務。請先關閉含有敏感資訊的視窗。

## AI 工具整合

只用桌面程式可以跳過這一步。在 PowerShell 執行所用工具的安裝指令，即可註冊 MCP 伺服器並安裝 [SkyPilot Skill](skills/skypilot/SKILL.md)。

**更新前**　請先[更新主程式](#更新)。`--update-skill` 會覆寫本機 Skill，如有自訂內容請先備份。Claude Code 使用獨立副本，其餘工具共用一份。

| 工具（Harness） | 初次安裝 | 更新整合 |
| --- | --- | --- |
| Antigravity | `skypilot setup --harness antigravity` | `skypilot setup --harness antigravity --update-skill` |
| Claude Code | `skypilot setup --harness claude` | `skypilot setup --harness claude --update-skill` |
| Codex | `skypilot setup --harness codex` | `skypilot setup --harness codex --update-skill` |
| Cursor | `skypilot setup --harness cursor` | `skypilot setup --harness cursor --update-skill` |
| Droid | `skypilot setup --harness droid` | `skypilot setup --harness droid --update-skill` |
| OpenCode | `skypilot setup --harness opencode` | `skypilot setup --harness opencode --update-skill` |
| Pi | `skypilot setup --harness pi` | `skypilot setup --harness pi --update-skill` |

重新啟動工具後，試著說「用 SkyPilot 讀取目前的 Excel 表格，列出銷售額最高的三項產品。」

## 更新

1. **更新主程式**　執行 `skypilot app --quit`，再用安裝時的 Node.js 版本重新執行[快速開始](#快速開始)中的 PowerShell 指令。
2. **更新工具整合**　執行[上表](#ai-工具整合)對應的更新指令，再重新啟動工具。可用逗號一次指定多個工具，例如 `skypilot setup --harness codex,claude --update-skill`。

---

[MIT 授權](LICENSE) · 語音辨識採用 [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) 與 [Paraformer](https://www.modelscope.cn/models/damo/speech_paraformer_asr_nat-zh-cn-16k-common-vocab8404-online/summary)。
