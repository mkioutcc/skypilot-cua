# SkyPilot 與 BUADive 的 Windows 實測

2026-12-29 在同一台 Windows 電腦比較 npm 正式版 [skypilot-cua 0.8.4](https://www.npmjs.com/package/skypilot-cua/v/0.8.4)、分支 `perf/buadive-alignment` 及 [BUADive 4.0.0 的 847a215](https://github.com/AliSharjeell/BUADive/tree/847a215aac6062a0d11d2409a95413e40677c4d8)。SkyPilot 使用 Cua Driver 0.87.0。基準取自 npm 原始套件，對應專案的 `v0.8.4`。本機另裝的 0.8.3 保持原狀。

**三項真實模型任務中，分支的完成時間中位數都比正式版短 33% 至 56%，也都低於本次 BUADive 的中位數。** 三者每項各跑三次，27 次都通過。樣本小、服務延遲有波動，未證明任意桌面任務都更快或更準。第一個動作也未必更快。

## 同一模型的操作結果

使用既有設定的 `gpt-6.3-astra`、`low`，每次獨立建立工作階段，輪換三個版本的執行順序。表中每格是完成時間中位數和模型請求次數，包含最後的驗證。

| 任務與實際輸入次數 | 正式版 0.8.4 | 本分支 | BUADive |
| --- | ---: | ---: | ---: |
| 依序按 Coral、Amber、Blue，讀回 CAB，3 次 | 15.479 秒／4 | 6.803 秒／2 | 8.611 秒／2 |
| 點 MINT 一次，等 1.3 秒後讀取隨機六位數，1 次 | 9.706 秒／3 | 6.508 秒／1 | 8.795 秒／2 |
| 在 BUADive 沙盒勾選 Turbo、增加一次計數並讀回 `1 ON`，2 次 | 11.368 秒／3 | 7.663 秒／2 | 8.282 秒／2 |

- 測試程式記錄真實點擊、順序和次數。讀碼要比對當輪隨機值，沙盒要檢查獨立狀態檔中的計數、勾選狀態及未提交文字。兩個 SkyPilot 版本全程沒有借用前景。
- 分支三項耗時範圍依序為 6.244–7.761、5.629–6.845、7.316–7.765 秒。BUADive 分別為 8.501–8.737、7.953–14.784、7.795–9.088 秒。
- 正式版和分支的首次操作中位數依序為 4.296 → 3.863、3.857 → 4.765、3.548 → 3.803 秒。讀碼與沙盒的首步較慢，後面少等一到兩次模型回覆，整體才縮短。
- 同一對話連做三個指令時，從建立工作階段到送出首個請求，正式版為 748、656、701 毫秒，分支為 692、99、90 毫秒。這是一次連續測試，不包括服務回覆時間。

### 比較範圍

SkyPilot 從建立 Session 開始計時，涵蓋尋找視窗、觀察、推理、輸入、讀回與關閉。BUADive 以原始 Rust [AgentHarness](https://github.com/AliSharjeell/BUADive/blob/847a215aac6062a0d11d2409a95413e40677c4d8/crates/buadive-agent/src/harness.rs) 的 `run_task` 計時，預先指定唯一測試視窗，啟用獨立指標模式、關閉游標動畫。兩者均不包含 CLI、待測程式啟動或語音辨識。

BUADive 透過 [BYOK](https://github.com/AliSharjeell/BUADive/blob/847a215aac6062a0d11d2409a95413e40677c4d8/crates/buadive-providers/src/byok.rs) 連本機轉接程式，再串流至相同的模型服務。轉接程式只接受測試控制項，濾除其他視窗清單，以指定視窗截圖取代整桌面截圖。讀取該圖的時間計入 BUADive。外部模型只收到隔離的測試資料。兩者的提示、圖像尺寸、視窗啟用方式和協定仍有差異，這是核心流程對照，不能代表兩套完整桌面介面的逐幀體驗。

[上游 README 的示範](https://github.com/AliSharjeell/BUADive/blob/847a215aac6062a0d11d2409a95413e40677c4d8/README.md#L15-L19) 使用 Gemini Pro Helium Low，片段經過剪接。[開發時的零模型回合數據](https://github.com/AliSharjeell/BUADive/blob/847a215aac6062a0d11d2409a95413e40677c4d8/README.md#L248-L262) 計至 Windows 接受命令，目前預設本機命令另有[模型就緒檢查](https://github.com/AliSharjeell/BUADive/blob/847a215aac6062a0d11d2409a95413e40677c4d8/README.md#L59-L66)，部分模式可略過。以上計時口徑不同。

## 固定模型等待時間

本機測試服務知道預期操作，每次請求固定等 350 毫秒，WinForms 連續步驟間隔 25 毫秒。兩套核心各自使用原生動作格式。這組測試排除大部分模型波動，主要衡量執行與等待成本。

| 測試 | 每版輪數 | 正式版 0.8.4 | 本分支 | BUADive |
| --- | ---: | ---: | ---: | ---: |
| 三個按鈕 | 5 | 2,459 ms／4 | 1,217 ms／2 | 1,176 ms／2 |
| 等候讀碼，固定規劃器使用條件等待再讀畫面 | 5 | 2,377 ms／3 | 2,290 ms／2 | 2,319 ms／2 |
| 勾選 Preview | 5 | 189 ms／0 | 177 ms／0 | 1,051 ms／2 |
| 上游沙盒的 Turbo 與計數器 | 3 | 1,676 ms／3 | 1,044 ms／2 | 1,045 ms／2 |
| 六條分開的直線 | 3 | 5,086 ms／4 | 1,386 ms／2 | 未測此項 |

三鍵操作分支仍慢 41 毫秒。簡單開關原本就能走本機驗證。六條直線需在每次放開滑鼠後，多出一條達指定長度的實際筆跡。嚴格背景模式曾收到按下和放開事件但未留下墨跡，實測繪圖採自動模式借用前景。若焦點改變或回執遺失，不重送輸入。

## 小畫家與語音

從一次真實模型畫貓的紀錄取出 25 條路徑，在每次全新的 820 × 520 空白文件中原樣重畫。正式版使用 `drag`，本分支使用 `stroke`。兩邊規劃和驗收各固定等 350 毫秒。三輪中位數如下。

| 指標 | 正式版 0.8.4 | 本分支 | BUADive |
| --- | ---: | ---: | ---: |
| 從工作階段開始到確認完成 | 19.954 秒 | 3.100 秒 | 未測完整流程 |
| 送筆函式耗時 | 11.237 秒 | 0.925 秒 | 0.776 秒 |
| 模型請求次數 | 2 | 2 | 未使用模型 |
| 擷取次數，含輸入前檢查 | 54 | 7 | 未比較 |
| 各筆指定頂點附近有墨跡 | 25／25 | 25／25 | 25／25 |

BUADive 直接呼叫 [Windows 的 draw_paced](https://github.com/AliSharjeell/BUADive/blob/847a215aac6062a0d11d2409a95413e40677c4d8/crates/buadive-cursor/src/input/windows.rs#L728-L798)，開始前已確認測試畫布位於前景，另檢查視窗和路徑。SkyPilot 送筆時間為各次 `Hand.drag` 相加，含逐點遮擋及接管檢查。分支仍多 149 毫秒。將第一張成功的 BUADive 畫布當參考，分支三輪的 432 × 272 畫布區域灰階值均一致。這是同路徑重播，只檢查筆跡，不評分模型的構圖或畫技。

另以 Windows Graphics Capture 鎖定各自的小畫家測試文件，裁切畫布、同步第一筆、原速播放並在完成後停格。這段實錄中，第一筆至最後一筆出現的時間分別為 17.4、1.2、0.7 秒。錄影包含畫面更新和測試程式核對視窗的時間，與上表未錄影的函式計時分開計算。影片存於 `e2e-report/buadive/paint-comparison.mp4`。

另一次由真實模型從空白畫布自行規劃，19 筆畫出虎斑貓，兩次請求共 20.749 秒，其中輸入耗時 1.093 秒。這個結果不含啟動小畫家的時間。網路、模型開始回覆及後續生成仍會影響等待。

語音測試使用同一段 16 kHz 中文音檔「打開小畫家畫一隻貓」，由 Electron 的模擬麥克風送入本機 Paraformer。測試服務對暫定文字回覆等待，最終句回覆確認。各三輪都辨識正確，從開麥到回覆的中位數為 8.110 → 6.881 秒，請求 5 → 2 次，首個暫定請求 4.783 → 4.514 秒。這項沒有真的繪圖。降幅主要來自移除螢幕總覽被其他程式重繪時，對純對話造成的多餘請求。

## 實作與取捨

- **減少往返。** 參考 [BUADive 的規劃與工具執行](https://github.com/AliSharjeell/BUADive/blob/847a215aac6062a0d11d2409a95413e40677c4d8/crates/buadive-agent/src/executor.rs)，同一穩定視窗可依序操作最多六個獨立控制項。點擊前重新確認位置、唯一性、分頁和可用動作，拒絕失效目標。對話框、提交動作和需觀察的新頁面應分開處理。
- **更早開始。** 視窗靜態提示從 8,372 縮至 6,079 個字元，不含工具清單與個人指示。除逐行 JSON 外，串流的 `steps` 或 `actions` 陣列也可逐項執行。每 220 毫秒一段的三步測試各跑五輪，首步可用時間為 701 → 234 毫秒，末步為 701 → 702 毫秒。內層 Cua `run_steps` 仍是一個工具呼叫。
- **等結果。** 針對支援完整 Windows UI Automation 的視窗，模型可等待文字出現、消失或欄位狀態改變。預設 3 秒，最多 10 秒，允許中止及插話。條件達成後回傳新畫面。指定數字還要比對無障礙資料、OCR 和穩定畫面。數字未出現時，額外等待最多約 2 秒。
- **連續輸入。** 畫筆和普通拖放分開。連續畫筆共用同一張規劃畫面，每一筆都檢查視窗、焦點、遮擋、使用者接管和中止。使用 [Windows 的 MOUSEEVENTF_MOVE_NOCOALESCE](https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-mouseinput) 保留線段，畫完一批再看整體成果。保留刻意放慢的操作速度設定。
- **連線和語音。** 同一手動對話、服務、模型和金鑰才重用已完成的 Responses WebSocket，閒置上限 60 秒。停止或重設即清除。參考[上游的語音處理](https://github.com/AliSharjeell/BUADive/blob/847a215aac6062a0d11d2409a95413e40677c4d8/crates/buadive-voice/src/steerer.rs)，未說完的開場先等待，明確說出目的地才提早準備，修正和最終句即時傳遞。超過六秒的模型等待會在懸浮列顯示秒數。
- **自訂模型。** 預設沿用 Responses。服務只支援 [Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) 時，需提供完整的 `/chat/completions` 網址，採 HTTP 串流。模型須支援圖片和 JSON 輸出。更換端點要重新提供金鑰。
- **控制權。** 原本依畫面沒變就中斷或依單筆像素判定成敗的機制已改為回報觀察，由模型決定下一步。無人值守時，可在 CLI 指定 `--max-turns` 和 `--timeout`。保留輸入保護，不做特定應用程式的自動重按或自動重試。

### 已驗證的失敗情境

移動或重複命名控制項、等待逾時、臨時插話、停止、遺失點擊或文字輸入回執、串流中斷、完成後晚到的多餘動作、金鑰與對話切換都做了回歸測試。繪圖曾嘗試完全移除放開滑鼠後的等待，遇到對話框時下一筆可能已進入 Windows 佇列，因此已撤回。保留短暫等待後連續三輪測試，對話框取得焦點後都沒有第二次按下，滑鼠也已放開。

## 在 Windows 重測

在已安裝開發相依套件與 Cua Driver 的專案目錄執行。每個原生版本需要獨立的 Node 程序。用新的報告名稱可保留前次數據。

```powershell
npm run build
New-Item -ItemType Directory -Path e2e-report/buadive/baseline -Force
npm pack skypilot-cua@0.8.4 --ignore-scripts --pack-destination=e2e-report/buadive
tar -xzf e2e-report/buadive/skypilot-cua-0.8.4.tgz -C e2e-report/buadive/baseline --strip-components=1
node test/alignment.mjs --versions=baseline --runs=5 --label=base
node test/alignment.mjs --versions=working --runs=5 --label=branch
```

以下前兩項需要暫用滑鼠，請在桌面閒置、沒有開啟小畫家時執行。最後一項會將一次性面板送到已設定的模型服務，可能產生費用。

```powershell
node test/alignment.mjs --tasks=stroke --pointer --runs=3 --label=ink
.\node_modules\.bin\electron.cmd test/paint.mjs --shapes
.\node_modules\.bin\electron.cmd test/alignment.mjs --live --tasks=order,delayed --runs=3 --label=live
```

原始數據和測試索引在本機 `e2e-report/buadive/`，小畫家與中斷測試的截圖在 `e2e-report/window-reuse/`。兩個目錄都不會進入 Git 或 npm 套件。同一程序只能載入一份 SkyPilot 的 Windows 原生型別。錄影工具曾因混載兩個版本而重複註冊 `SkyPoint`，已改用各測試程序自己的視窗檢查函式，三個入口均已重新驗證。
