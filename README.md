# SkyPilot

告訴電腦你想做什麼，然後看著它做。打字或直接說都可以。

- **教你**：「深色模式要在哪裡開？」SkyPilot 會在螢幕上圈出位置並說明，不會替你按。
- **替你做**：「幫我打開。」它會接著操作，也記得剛才說的是哪個開關。
- **隨時改口**：做到一半說「圖例改放右邊」，它會立刻調整。
- **不搶滑鼠**：說出程式名稱，它會在背景操作，你可以繼續做別的事。需要用到滑鼠時，你一動它就停下來，等你停手再繼續。
- **隨時都在**：收起後會變成一條小列，留在所有程式上方，切換視窗也能直接打字或說話。

SkyPilot 是開源的桌面代理，架在 [Cua Driver](https://github.com/trycua/cua) 上，使用你自己選的視覺模型。Pi、Claude Code、Codex 等工具也能透過 MCP 把任務交給它。

## 安裝

需要 Windows 10 或 11、[Node.js 24 以上](https://nodejs.org/)、[Git](https://git-scm.com/downloads) 和 [Cua Driver](https://cua.ai/docs/cua-driver)（已驗證 0.83.0）。在 PowerShell 執行：

```powershell
$package = npm pack github:mkioutcc/skypilot-cua --silent
npm install -g ".\$package"
skypilot app
```

第一次執行會下載約 140 MB 的執行環境。之後可以從開始功能表開啟 SkyPilot。

## 設定模型

點選輸入列下方的「設定」，填入：

| 欄位 | 內容 |
| --- | --- |
| 模型名稱 | 支援圖片輸入的模型 |
| API 網址 | OpenAI Responses 相容服務，例如 `https://api.openai.com/v1` |
| API 金鑰 | 以 Windows 帳戶加密，只存在這台電腦 |

按「測試連線」，看到回應時間就完成了。

也可以改用 Windows 使用者環境變數 `SKYPILOT_MODEL`、`SKYPILOT_BASE_URL` 和 `SKYPILOT_API_KEY`。命令列和 MCP 單獨執行時讀取的是這三個變數。

## 使用

| 你想要 | 做法 |
| --- | --- |
| 開啟對話 | 按 `Alt+Shift+Space`，或點小列上的箭頭 |
| 收起對話 | 再按一次 `Alt+Shift+Space`，或點「收起」。工作會繼續進行 |
| 說話 | 點麥克風，或在輸入列按 `Ctrl+D`。再按一次關閉 |
| 修正進行中的工作 | 直接說，或輸入後按 Enter |
| 停止 | 按停止鈕、連按兩下 `Esc`，或說「停止」 |
| 移除螢幕上的標記 | 下一個任務開始操作時會自動清除。想提早清除，可以說「清除標記」，或把滑鼠移到標記上按 × |
| 移動輸入列 | 拖曳圓球、空白輸入框或列邊，放到左上、正上方或右上。也可以用 Tab 選到圓球後按左右方向鍵 |
| 完全隱藏 | 在通知區域的圖示按右鍵，選「從畫面移除」。按快捷鍵會再出現 |

### 背景操作

說出程式名稱時，例如「在記事本輸入今天的日期」，點擊、打字和捲動都在背景進行，不佔用你的滑鼠。以下情況會改用滑鼠：

- 在螢幕上圈點、繪圖或拖曳。
- 沒有說出程式名稱，例如「把這個關掉」。
- 程式不接受背景操作。

想一律使用滑鼠，可在「設定」關閉「指定程式時在背景操作」。

### 確認與偏好

傳送訊息、付款、發布或永久刪除之前，SkyPilot 會先說明並倒數 4 秒。你可以取消，也可以立即執行。

在「設定」裡可以調整動作速度、模型速度、快捷鍵、麥克風、註記顏色，以及「寄信一律用 Outlook」這類固定偏好。也可以直接說「把註記改成黃底黑字」。

第一次使用語音會下載約 237 MB 的辨識模型。支援中文與英文，辨識在你的電腦上進行，聲音不會上傳。

## 交給其他 AI 工具使用

```powershell
skypilot setup
```

這會在已安裝的工具中加入 SkyPilot 的 MCP 與 [Skill](skills/skypilot/SKILL.md)，不會寫入金鑰。Pi 輸入 `/reload` 即可使用，其他工具請重新啟動。接著可以說：

> 用 SkyPilot 打開小畫家，畫一隻坐著的貓，不要存檔。

任務會在 SkyPilot 桌面程式中執行，你看得到過程，也能隨時停止。指定了程式名稱的任務會先在背景操作，不佔用你的滑鼠。需要繪圖、拖曳，或背景操作沒有效果時，才改用看得見的滑鼠操作。

用 AI 工具委派排查任務時，請說明要回報的內容。例如：

> 在已連線的遠端終端查明服務為什麼啟動失敗。只讀取紀錄，不要重啟。回報原因、錯誤時間、關鍵訊息和還沒確認的地方。

同一項任務會保留原始目標和中途修正，但不會保存每張舊畫面。桌面程式每項任務最多跑 120 輪或 30 分鐘，先到就停止。一輪可以有多個操作。

SkyPilot 會把結果和證據，或無法繼續的原因，交給派工的 AI。長任務會先回覆執行中，派工的 AI 要在同一個 MCP 連線查詢結果。重新派工會開始新的對話，請把目標和已確認的進度一起交代。

| 需求 | 指令 |
| --- | --- |
| 先看會修改哪些檔案 | `skypilot setup --dry-run` |
| 只設定特定工具 | `skypilot setup --harness pi,claude` |
| 升級後更新 Skill | `skypilot setup --update-skill` |

支援 `pi`、`claude`、`codex`、`droid`、`cursor`、`opencode`、`antigravity`。其他 MCP 客戶端請將命令設為 `skypilot`，參數設為 `mcp`。

不開聊天工具也能執行：

```powershell
skypilot run '讀出 Excel 的合計，填進記事本，不要存檔'
skypilot status
skypilot stop
```

## 隱私

- 執行任務時，SkyPilot 會把螢幕畫面和你的文字傳到你設定的模型服務。閒置時不擷取畫面。
- 畫面與聲音不會存檔。SkyPilot 自己的視窗也不會出現在傳出去的畫面中。
- 執行前請先關閉不想讓模型看到的內容。

## 限制

- 反應速度取決於你的模型服務。Skydive 使用專屬的即時影音串流模型，SkyPilot 則是每一步傳送一張最新畫面，因此反應較慢。
- 桌面程式目前只支援 Windows。macOS 與 Linux 可以使用命令列與 MCP，操作 Cua Driver 支援的視窗。
- Windows 不允許一般程式操作以系統管理員身分執行的視窗，也不允許操作鎖定畫面。這種視窗在最前面時，請先把它最小化，再請 SkyPilot 繼續。

## 疑難排解

**SkyPilot 沒有反應或顯示錯誤。** 執行 `skypilot doctor`，它會檢查 Cua Driver、模型設定與桌面程式，不會擷取畫面。

**想要更快。** 在「設定」將動作速度改成「快速」。其餘時間大多在等模型回覆，可以更換模型名稱，再按「測試連線」比較回應時間。

**快捷鍵沒有作用。** 可能被其他程式佔用。到「設定」換一組。

**找不到 skypilot 指令。** 重新開啟 PowerShell。使用 NVM 時，請切換到安裝時的 Node.js 版本。

**升級。** 先執行 `skypilot app --quit`，再重複安裝步驟。

**移除。** 執行 `skypilot app --quit` 和 `npm uninstall -g skypilot-cua`，然後刪除 `%USERPROFILE%\.skypilot`，以及開始功能表中的 SkyPilot。

## 授權

[MIT](LICENSE) · Copyright © 2026 mkioutcc

語音辨識使用 [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) 與 [Paraformer](https://www.modelscope.cn/models/damo/speech_paraformer_asr_nat-zh-cn-16k-common-vocab8404-online/summary)。SkyPilot 是獨立專案，與 OpenAI 無關。
