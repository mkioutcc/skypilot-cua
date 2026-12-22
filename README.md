# SkyPilot CUA

用一句話讓 AI 看著畫面操作已開啟的程式。例如：「用 SkyPilot 讀取 Excel 的合計，再把數字填進記事本，不要儲存。」

SkyPilot 會自動找到視窗。你不用查 PID、挑視窗或在每次重開程式後更新設定。它使用你指定的視覺模型，與聊天工具本身的模型分開。**預設會實際點擊和輸入**，視窗圖片及任務內容會傳送到你的模型服務。

## 1. 安裝

以下以 Windows 的 PowerShell 為例。先安裝 [Node.js 24 以上](https://nodejs.org/)、[Git](https://git-scm.com/downloads) 和 [Cua Driver](https://cua.ai/docs/cua-driver)。SkyPilot 不會代裝 Cua Driver。已驗證的驅動版本為 0.83.0。

在 PowerShell 開啟任意可寫入的資料夾，執行：

```powershell
cua-driver --version
$package = npm pack github:mkioutcc/skypilot-cua --silent
npm install -g ".\$package"
skypilot --version
```

套件來源是 GitHub，尚未發布到 npm 官網。已經安裝 0.2.1 以上且能執行 `skypilot --version`，可以直接進行下一步。

## 2. 設定模型

已設定環境變數的使用者可以直接執行 `skypilot doctor`。第一次使用時，請在 Windows 搜尋「編輯您帳戶的環境變數」，在「使用者變數」中新增：

| 變數 | 要填入的內容 |
| --- | --- |
| `SKYPILOT_BASE_URL` | 你的 OpenAI Responses 相容服務網址，例如 `https://api.openai.com/v1`。使用自訂路由時，請填該路由的網址。 |
| `SKYPILOT_MODEL` | 該服務提供、支援圖片輸入的實際模型 ID。 |
| `SKYPILOT_API_KEY` | 該服務的 API 金鑰。不要貼到聊天視窗或 MCP 設定檔。 |

完全關閉再開啟 PowerShell，執行：

```powershell
skypilot doctor
```

看到 `"preview":"subscribed"`、`"credentials":"present"` 和你指定的模型，就可以繼續。`"inference":"not called"` 是正常的：這一步不截圖、不呼叫模型，也不會驗證 API 額度。

## 3. 一次接入 MCP 和 Skill

```powershell
skypilot setup
```

這個指令會自動偵測已安裝的工具，加入 `skypilot` MCP 伺服器，並安裝 [SkyPilot Skill](skills/skypilot/SKILL.md)。MCP 負責執行任務，Skill 讓聊天工具知道何時委派、如何中止和回報。它不會把金鑰寫進設定檔。

Pi 使用者可以輸入 `/reload`，再用 `/mcp` 確認 `skypilot` 已連線並有 4 個工具。如果 Pi 在設定環境變數之前已啟動，SkyPilot 在 Windows 會從帳戶設定讀取完整的模型、端點與金鑰組合。其他工具請重新啟動以載入 MCP 和 Skill。

從舊版升級時，若已安裝的 Skill 不同，請先確認沒有要保留的自訂內容，再執行 `skypilot setup --harness pi --update-skill`。

要限制安裝範圍才需要這些選項：

| 需求 | 指令 |
| --- | --- |
| 先看會修改哪些檔案 | `skypilot setup --dry-run` |
| 只設定 Pi | `skypilot setup --harness pi` |
| 只設定 Claude Code 和 Codex | `skypilot setup --harness claude,codex` |
| 只安裝 MCP 或 Skill | `skypilot setup --mcp-only` 或 `skypilot setup --skill-only` |

支援的名稱：Pi `pi`、Claude Code `claude`、Codex `codex`、Factory Droid `droid`、Cursor `cursor`、OpenCode `opencode`、Antigravity `antigravity`。其他支援 stdio MCP 的客戶端，可手動將命令設為 `skypilot`，參數設為 `mcp`。

## 4. 試一次實際操作

開啟一個空白記事本，保持視窗未最小化。在聊天工具中輸入：

> 用 SkyPilot 在記事本輸入「你好，SkyPilot」，再讀回你看到的文字。不要儲存。

記事本應出現這段文字。你也可以直接在 PowerShell 執行同樣的任務，不必開啟聊天工具：

```powershell
skypilot run --app Notepad '輸入「你好，SkyPilot」，再讀回文字，不要儲存。'
```

操作會使用模型額度。想先看預計動作而不點擊或輸入，可加上 `--plan`。這仍會將畫面送給模型。

### 用小畫家畫圖

Windows 版小畫家有時不接受背景拖曳。要操作畫布，可以在 Pi 中直接說：

> 用 SkyPilot 前景操作，打開一個新的小畫家，畫一個黑色三角形，確認畫布有出現三條邊，不要儲存。

這次任務可能移動實體滑鼠、切換焦點，畫面也可能包含遮住小畫家的視窗。操作期間請保持畫布可見、暫時不要移動滑鼠。只說「打開小畫家」會優先使用現有可見視窗。其他程式仍需先開啟。

命令列也可以指定這次使用前景模式：

```powershell
skypilot run --foreground --app mspaint '打開一個新的小畫家，畫一個三角形，不要儲存。'
```

## 操作中與停止

- 在另一個 PowerShell 視窗輸入 `skypilot status` 查看進度，或 `skypilot stop` 中止。已經送出的動作無法撤銷。
- 從命令列執行任務時，可直接輸入新的指示按 Enter，或按 Ctrl+C 停止。
- 同一台電腦的同一帳號一次執行一個 SkyPilot 任務。一個任務最多可操作四個已開啟的視窗。預設使用背景輸入，不會自行切換到前景模式。

## 常見問題

**PowerShell 找不到 skypilot。** 關閉並重新開啟終端機。使用 NVM for Windows 時，確認使用的是安裝 SkyPilot 時的 Node.js 版本。可在 PowerShell 執行 `& "$(npm prefix -g)\skypilot.cmd" --help` 檢查全域安裝。

**有多個同名視窗。** 在任務中附上文件名稱，例如「用 SkyPilot 讀取 Excel 的月報.xlsx」。命令列也可以使用 `skypilot run --app Excel --title 月報.xlsx '讀取合計'`。

**MCP 未連線。** 先在新的 PowerShell 執行 `skypilot doctor`。若正常，確認用戶端也能讀到那三個環境變數，並重新啟動用戶端。`skypilot setup` 可重複執行，不會重複註冊或覆蓋不同的同名設定。

**看到 planned 而不是 done。** `planned` 只回傳操作計畫。一般任務請使用 `skypilot setup` 建立的動態連線，或在命令列移除 `--plan`。舊版綁定 PID 的設定仍沿用原本的權限。

## 授權

[MIT](LICENSE) · Copyright © 2026 mkioutcc
