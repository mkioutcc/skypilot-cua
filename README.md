<p align="center">
  <img src="https://raw.githubusercontent.com/mkioutcc/skypilot-cua/main/app/icon.png" alt="SkyPilot" width="72">
</p>

<h1 align="center">SkyPilot</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/skypilot-cua"><img src="https://img.shields.io/npm/v/skypilot-cua" alt="npm version"></a>
  <a href="https://github.com/mkioutcc/skypilot-cua/actions/workflows/publish.yml"><img src="https://github.com/mkioutcc/skypilot-cua/actions/workflows/publish.yml/badge.svg" alt="Publish workflow"></a>
  <a href="https://github.com/mkioutcc/skypilot-cua/blob/main/LICENSE"><img src="https://img.shields.io/github/license/mkioutcc/skypilot-cua" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/Windows-10%20%2F%2011-0078D4" alt="Windows 10 and 11">
  <img src="https://img.shields.io/badge/Node.js-24%2B-339933" alt="Node.js 24+">
</p>

<p align="center"><b>開源 Windows 桌面語音與視覺代理。說出需求，它看畫面、圈給你看，也能直接替你操作。</b></p>

<p align="center">
  <a href="#快速開始">快速開始</a> ·
  <a href="#能做什麼">能做什麼</a> ·
  <a href="#運作方式">運作方式</a> ·
  <a href="#ai-工具整合">AI 工具整合</a> ·
  <a href="#命令列">命令列</a> ·
  <a href="#更新">更新</a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/mkioutcc/skypilot-cua/main/docs/floating-bar.png" alt="SkyPilot 懸浮列預覽：顯示背景操作、前景操作、展開任務與執行完畢四種狀態" width="760">
</p>

> 「Excel 的『凍結窗格』在哪裡？幫我圈出來。」
>
> 「找到了，幫我凍結第一列。」
>
> 「從 Excel 讀取合計，填入記事本空白文件，不要存檔。」

SkyPilot 透過系統懸浮列、離線語音辨識與 Cua Driver 操作 Windows 桌面。你可以直接開口或打字派工，也可以把它接進 Claude Code、Codex、Cursor 等 AI 開發工具當作視覺操作手。

## 快速開始

### 系統需求

- Windows 10 或 11
- [Node.js 24 以上](https://nodejs.org/)
- [Cua Driver](https://cua.ai/docs/cua-driver)

### 安裝與啟動

開啟 PowerShell 執行：

```powershell
npm install -g skypilot-cua
skypilot app
```

首次執行 `skypilot app` 時，程式會自動下載桌面執行環境（約 140 MB）。第一次按下麥克風按鈕時，會自動下載並驗證本機語音模型（約 237 MB）。

### 設定模型

1. 按 <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>Space</kbd> 展開懸浮列，開啟 **設定 → 模型**。
2. 填入相容 OpenAI Responses API 的服務網址與 API 金鑰，按 **重新載入**。
3. 選擇支援圖片輸入的模型（或手動輸入模型 ID），按 **儲存並測試連線**。

### 試試這幾句

連上模型後，可以直接打字或點麥克風試試：

- 「深色模式要在哪裡開？幫我圈出來，不要點。」
- 「打開記事本，輸入今天的待辦清單。」
- 「看看這個視窗裡有哪些設定，整理成重點給我。」

執行中隨時可以打字補充或修正指示。需要立即停下時，連按兩下 <kbd>Esc</kbd>。

## 能做什麼

- **背景優先，必要時才借用前景。** 預設「自動」模式會觀察指定視窗，可辨識的控制項直接在背景操作，把滑鼠和鍵盤留給你。遇到需要鍵盤焦點或純像素的區域（例如網頁遠端桌面、小畫家），才切到前景並在任務結束後交還控制。若要操作整個桌面，送出前可在懸浮列把 **自動** 切換為 **前景**。
- **只指不點，或直接操作。** 請它先在畫面上圈出目標按鈕並附上說明，確認沒問題再讓它執行。標記會留在畫面上，直到你清除或進入下一個操作。
- **本機離線中英雙語語音。** 語音辨識使用 `sherpa-onnx` 與 `Paraformer` 串流模型，下載時會做 SHA-256 校驗。錄音與轉文字全部在本機完成，不會把語音送往雲端。
- **不綁定模型服務，速度可調。** 支援任何相容 OpenAI Responses API 的端點（雲端服務、中轉站或本機模型）。可在設定選擇思考層級，或切換 **最快** 模式以降低回應延遲。
- **隨時接手與接續對話。** 前景操作中只要你按鍵或切換視窗，SkyPilot 就會自動暫停；按 **繼續** 後會重新確認畫面再往下做。接續對話會沿用上次操作的視窗，若你已切到其他視窗，則從當下的視窗開始。
- **為 Windows 輸入法與遠端桌面設計。** 以實體按鍵輸入英文前，SkyPilot 會先確認目標視窗的本機輸入法，遇中文輸入法時暫切英文鍵盤並在結束後還原；無法確認狀態時會主動停止，不會盲打。中文文字仍以 Unicode 輸入。遠端桌面則會依畫面確認遠端的 `ENG` 狀態。
- **接上你的 AI 開發工具。** 內建 MCP 伺服器與 Skill，一行指令就能讓現有的 Coding Agent 取得視覺操作能力，幫你檢查畫面、操作桌面軟體或讀寫跨視窗資料。

## 運作方式

```mermaid
flowchart LR
    U["語音、文字或 MCP 派工"] --> B["SkyPilot 懸浮列與工作階段"]
    B <--> M["視覺模型服務<br/>OpenAI Responses API"]
    B --> D["Cua Driver"]
    D --> W["Windows 桌面<br/>背景控制項、前景輸入與螢幕標記"]
    W -->|"最新畫面與控制項狀態"| B
    H["你：連按兩下 Esc 或操作滑鼠鍵盤"] -.->|"停止或暫停"| B
```

## AI 工具整合

只用桌面程式可以跳過這一步。在 PowerShell 執行所用工具的指令，即可註冊 `skypilot` MCP 伺服器並安裝 [SkyPilot Skill](https://github.com/mkioutcc/skypilot-cua/blob/main/skills/skypilot/SKILL.md)。

更新整合前，請先[更新主程式](#更新)。`--update-skill` 會覆寫本機 Skill，如有自訂內容請先備份。Claude Code 使用獨立副本，其餘工具共用 `~/.agents/skills/skypilot`。

| 工具（Harness） | 初次安裝 | 更新整合 |
| --- | --- | --- |
| Antigravity | `skypilot setup --harness antigravity` | `skypilot setup --harness antigravity --update-skill` |
| Claude Code | `skypilot setup --harness claude` | `skypilot setup --harness claude --update-skill` |
| Codex | `skypilot setup --harness codex` | `skypilot setup --harness codex --update-skill` |
| Cursor | `skypilot setup --harness cursor` | `skypilot setup --harness cursor --update-skill` |
| Droid | `skypilot setup --harness droid` | `skypilot setup --harness droid --update-skill` |
| OpenCode | `skypilot setup --harness opencode` | `skypilot setup --harness opencode --update-skill` |
| Pi | `skypilot setup --harness pi` | `skypilot setup --harness pi --update-skill` |

可用逗號一次指定多個工具，例如 `skypilot setup --harness codex,claude`。想先預覽會改動哪些設定檔，加上 `--dry-run`。移除單一工具整合請用 `skypilot uninstall --harness <工具>`。

重新啟動工具後，試著說：「用 SkyPilot 讀取目前的 Excel 表格，列出銷售額最高的三項產品。」

## 命令列

除了桌面懸浮列，也可以直接從終端機操作或檢查狀態：

| 指令 | 說明 |
| --- | --- |
| `skypilot app` | 開啟 Windows 桌面懸浮列（`--background` 常駐系統匣，`--quit` 關閉） |
| `skypilot run "<任務>"` | 直接執行單次桌面任務（可用 `--app`、`--title`、`--plan`、`--background`、`--foreground`） |
| `skypilot doctor` | 檢查 Cua Driver、模型設定與桌面程式狀態。Windows 預設優先檢查已儲存的桌面模型，`modelSource` 顯示 `desktop` 或 `cli`。不擷取畫面、不呼叫模型，也不解密或輸出金鑰。 |
| `skypilot status` / `skypilot stop` | 查看目前任務狀態，或立即停止執行中的任務 |
| `skypilot memory <動作>` | 管理本機操作記憶（預設關閉；支援 `on`、`off`、`list`、`forget ID`、`clear`） |
| `skypilot mcp` | 以 stdio 模式啟動 MCP 伺服器 |

執行 `skypilot --help` 可查看所有參數與環境變數說明。

## 更新

1. 關閉常駐程式並安裝最新版：
   ```powershell
   skypilot app --quit
   npm install -g skypilot-cua@latest
   ```
2. 若有整合 AI 工具，執行對應的 `--update-skill` 指令並重新啟動該工具。

## 隱私提醒與進階設定

> [!NOTE]
> 需要模型判斷時，SkyPilot 會將指令、螢幕畫面與操作結果傳送給你設定的模型服務。操作前請先關閉含有敏感資訊的視窗。語音辨識在下載模型後完全於本機離線執行。
>
> Windows 懸浮列會在本機記憶體保留最近 5 個前景視窗的識別碼與切換時間。手動任務的首輪請求可附上 30 秒內切換過的程式名稱和視窗識別碼。從螢幕總覽開始時，最多列出 5 個候選視窗，並在可取得時提供原視窗標題、前景文件名稱和網址摘要。近期視窗提示不會自動切換焦點。

<details>
<summary>模型速度參數與操作 log 說明</summary>

- **模型速度。** **預設** 可選擇思考層級；**自動** 會沿用環境變數 `SKYPILOT_EFFORT`，否則由模型服務決定；**最快** 固定送出 `reasoning.effort = "low"` 與 `service_tier = "priority"`，費用可能較高。切回 **預設** 會恢復原先的層級。
- **操作 log。** 操作不順時，可在 **設定 → 一般 → 診斷** 開啟 **記錄操作 log**。檔案存在 `%USERPROFILE%\.skypilot\logs`，記錄程式名稱、起始視窗選擇原因、動作與輸入方式、終端讀回狀態、耗時和重問原因，不含輸入文字、視窗標題、網址與截圖。手動任務可查看 `context` 的 `reason` 和 `overview`，確認是否因需要螢幕座標、找不到原視窗或連線失敗而使用總覽。`elapsedMs` 是從任務開始算起的時間，`step`、`look`、`terminal` 和 `turn` 的 `ms` 是該事件的耗時，不能重複加總。

</details>

<details>
<summary>從原始碼安裝與本機開發</summary>

```powershell
git clone https://github.com/mkioutcc/skypilot-cua.git
cd skypilot-cua
npm install
npm run build
npm test
```

</details>

---

[MIT 授權](https://github.com/mkioutcc/skypilot-cua/blob/main/LICENSE) · 語音辨識採用 [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) 與 [Paraformer](https://www.modelscope.cn/models/damo/speech_paraformer_asr_nat-zh-cn-16k-common-vocab8404-online/summary)。
