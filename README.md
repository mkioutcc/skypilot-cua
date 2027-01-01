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

SkyPilot 透過系統懸浮列、語音辨識與 Cua Driver 操作 Windows 桌面。你可以直接開口或打字派工，也可以把它接進 Claude Code、Codex、Cursor 等 AI 開發工具當作視覺操作手。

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

首次執行 `skypilot app` 時，程式會自動下載桌面執行環境（約 140 MB）。首次使用語音時，預設下載並驗證輕量本機模型（約 229 MB）。在「設定 → 一般 → 語音」可改選高精準本機模型（約 942 MB），或自行啟用雲端 API，免下載語音模型。

### 設定模型

1. 按 <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>Space</kbd> 叫出懸浮列，按左側標誌開啟選單，再選 **設定 → 模型**。
2. 填入服務網址與 API 金鑰，按 **重新載入**。預設使用 Responses，例如 `https://api.openai.com/v1`。若服務只支援 Chat Completions，請填入完整網址，例如 `http://127.0.0.1:1234/v1/chat/completions`。
3. 選擇支援圖片輸入的模型（或手動輸入模型 ID），按 **儲存並測試連線**。

### 試試這幾句

連上模型後，可以直接打字或點麥克風試試：

- 「深色模式要在哪裡開？幫我圈出來，不要點。」
- 「打開記事本，輸入今天的待辦清單。」
- 「看看這個視窗裡有哪些設定，整理成重點給我。」

執行中隨時可以打字補充或修正指示。需要立即停下時，連按兩下 <kbd>Esc</kbd>。

## 能做什麼

- **背景優先，必要時才借用前景。** 預設「自動」模式會觀察指定視窗，可辨識的控制項直接在背景操作，把滑鼠和鍵盤留給你。遇到需要鍵盤焦點或純像素的區域（例如網頁遠端桌面、小畫家），才切到前景並在任務結束後交還控制。若要操作整個桌面，送出前可按懸浮列上的圖層圖示，從 **自動** 切換為 **前景**。
- **只指不點，或直接操作。** 請它先在畫面上圈出目標按鈕並附上說明，確認沒問題再讓它執行。回覆和標記會直接放在畫面上的相關位置，文字可以選取或一鍵複製，並保留到你關閉、清除或送出下一個要求。
- **輕量本機（預設）。** SenseVoice-Small int8 搭配 Silero VAD，適用於 8 GB 記憶體的 Windows 電腦。支援中英混合與即時預覽。開放麥克風時可先準備工作，按住說話則等放開按鍵才送出。
- **高精準本機。** Qwen3-ASR 0.6B int8 搭配 Silero VAD，以最近使用的程式名稱作為熱詞，適合中英夾雜的指令。建議使用 16 GB 以上記憶體，放開按鍵或說完一段話後才辨識。兩種本機引擎都會驗證下載檔案大小與 SHA-256，錄音不離開本機。
- **雲端 API（選用）。** 在語音設定輸入服務支援的模型名稱，按「測試語音連線」驗證，再按「儲存」啟用。預設沿用「模型連線」，也能另設網址與金鑰。模型名稱含 `realtime`（如 `gpt-realtime-whisper`）時使用 WebSocket `/realtime`，其他模型使用 HTTP `POST /audio/transcriptions`。
- **連用多個控制項。** 模型可在一輪內操作同一個視窗上最多 6 個互相獨立的按鈕或核取方塊。每次點擊前會重新定位。若目標移動或出現同名按鈕，會先讓模型看新畫面。也可以請它等指定文字出現、消失或欄位改變。
- **連續繪圖。** 支援曲線、圓弧、橢圓及矩形，一批筆畫完成後再看整體結果。原生視窗建議用自動模式，讓 SkyPilot 在需要時借用前景。只允許背景輸入時，部分程式即使收到滑鼠事件也不會留下筆跡。
- **自訂視覺模型。** 支援相容 OpenAI Responses 或 Chat Completions 的雲端服務、中轉站和本機模型。模型須能讀圖並依照指示回傳 JSON。等待模型超過六秒時，懸浮列會顯示等待秒數。
- **隨時接手與接續對話。** 前景操作中只要你按鍵或切換視窗，SkyPilot 就會自動暫停；按 **繼續** 後會重新確認畫面再往下做。接續對話會沿用上次操作的視窗，若你已切到其他視窗，則從當下的視窗開始。
- **為 Windows 輸入法與遠端桌面設計。** 以實體按鍵輸入英文前，SkyPilot 會先確認目標視窗的本機輸入法，遇中文輸入法時暫切英文鍵盤並在結束後還原；無法確認狀態時會主動停止，不會盲打。中文文字仍以 Unicode 輸入。遠端桌面則會依畫面確認遠端的 `ENG` 狀態。
- **接上你的 AI 開發工具。** 內建 MCP 伺服器與 Skill，一行指令就能讓現有的 Coding Agent 取得視覺操作能力，幫你檢查畫面、操作桌面軟體或讀寫跨視窗資料。

## 運作方式

```mermaid
flowchart LR
    U["語音、文字或 MCP 派工"] --> B["SkyPilot 懸浮列與工作階段"]
    B <--> M["視覺模型服務<br/>Responses 或 Chat Completions"]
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
> 需要模型判斷時，SkyPilot 會將指令、螢幕畫面與操作結果傳送給你設定的模型服務。操作前請先關閉含有敏感資訊的視窗。預設的語音辨識在下載模型後離線執行。只有啟用雲端語音時，錄音和最近使用的程式名稱才會送往語音 API；開放麥克風時先在本機過濾靜音。
>
> Windows 懸浮列會在本機記憶體保留最近 5 個前景視窗的識別碼與切換時間。手動任務的首輪請求可附上 30 秒內切換過的程式名稱和視窗識別碼。從螢幕總覽開始時，最多列出 5 個候選視窗，並在可取得時提供原視窗標題、前景文件名稱和網址摘要。近期視窗提示不會自動切換焦點。
>
> 單次原生唯讀查詢的文字結果可與原視窗的新畫面一起送給模型。需要跨視窗對照時，模型可指定另一個已連接的背景視窗，讓下一次請求同時帶兩張圖。副圖只供參考，不會切換焦點，操作仍限定於主視窗。單一分頁模式沒有這項能力。使用 `--target` 只指定 PID 時，尚未綁定的副視窗須能唯一辨識。

<details>
<summary>模型速度參數與操作 log 說明</summary>

- **模型連線。** CLI 和 MCP 的 `SKYPILOT_BASE_URL` 也可填完整的 `/chat/completions` 網址。這個協定使用 HTTP 串流。Responses 在支援 WebSocket 時，同一段桌面對話可保留已完成回覆的連線 60 秒。新對話、停止或更換連線設定會清除閒置連線。更換網址時須重新提供金鑰。
- **模型速度。** 模型速度與思考層級可獨立調整。**最快** 只會額外送出 `service_tier = "priority"`，費用可能較高。選擇 **自動** 時，透過環境變數設定的服務可沿用 `SKYPILOT_EFFORT`，其餘交給模型服務決定。Responses 傳送 `reasoning.effort`，Chat Completions 傳送 `reasoning_effort`。服務不支援這些參數時，請選 **預設** 和 **自動**，並清除繼承的層級。
- **動態調整。** 在 **設定 → 模型 → 思考層級** 選擇 **動態調整**，或在指定模型的 CLI 指令加上 `--effort adaptive`。規劃從 `high` 開始。模型可以在操作同一行附上下一步的目標、核對條件與思考層級，不會另外發出規劃請求。提示只用於下一次判斷，使用者更正或輸入回執不明時回到 `high`。請先確認服務支援 `low`、`medium` 和 `high`。維持原設定也能使用唯讀對照、批次操作與條件等待。
- **操作 log。** 操作不順時，可在 **設定 → 一般 → 診斷** 開啟 **記錄操作 log**。檔案存在 `%USERPROFILE%\.skypilot\logs`，記錄程式名稱、起始視窗選擇原因、動作與輸入方式、終端讀回狀態、耗時和重問原因，不含輸入文字、視窗標題、網址與截圖。手動任務可查看 `context` 的 `reason` 和 `overview`，確認是否因需要螢幕座標、找不到原視窗或連線失敗而使用總覽。`elapsedMs` 是從任務開始算起的時間，`step`、`look`、`terminal` 和 `turn` 的 `ms` 是該事件的耗時，不能重複加總。
- **排查中斷。** 按 `task` 和 `turn` 對照事件。`look first` 表示需要重新觀察。WebSocket 的 `draining` → `drained` 表示舊回覆已在背景收完，剩餘動作不會執行，但服務仍可能計費。每個連線管理器最多保留兩筆收尾中的回覆，連續 10 秒沒有資料即中止，原請求時限仍有效。`peer closed` 表示連線在回覆完成前斷開。`invalid` 記錄步驟錯誤類別與可辨識的動作名稱，`stop` 記錄桌面停止來源。
- **請求用量。** `usage` 以 `task` 和 `request` 對應同一次實際請求，同一請求只取最後一筆累計值。背景收尾的用量可能晚於 `end`。結束時的 `usageReports` 是已收到用量的請求數，`cacheReports` 是其中包含快取用量的請求數。沒有 `cachedTokens` 的紀錄無法判定快取是否命中。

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

`npm test` 不會開啟視窗。操作桌面的測試會移動滑鼠並按鍵，由 GitHub Actions 在每個 PR 上執行。若要在備用的 Windows 電腦上執行，先設定 `SKYPILOT_TEST_DESKTOP=1`。

</details>

---

[MIT 授權](https://github.com/mkioutcc/skypilot-cua/blob/main/LICENSE) · 本機語音辨識採用 [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)、[SenseVoice](https://github.com/FunAudioLLM/SenseVoice)、[Qwen3-ASR](https://github.com/QwenLM/Qwen3-ASR) 與 [Silero VAD](https://github.com/snakers4/silero-vad)。
