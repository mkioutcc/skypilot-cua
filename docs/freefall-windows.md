# Freefall 為何反應快，SkyPilot 在 Windows 能移植什麼

後續實作與新一輪數據見 [Windows 與 ego-lite 操作實測](adaptive-windows.md)。下文保留原研究版本的範圍與數字。

研究日期為 2026-12-23。比對 [Freefall 9c4912d](https://github.com/walidboulanouar/freefall/tree/9c4912dd4ae3ff9a6736c58af90fafb826fee931) 與 SkyPilot `16fe006`，另在 Windows 以同一組工作負載驗證 `176d7a2`。以下「實測」限這台電腦，雲端模型與自然語音的端到端速度尚未量測。

**結論**　最值得移植的是讓不依賴彼此的等待重疊，並把能由本機判定結果的任務留在本機。常駐 MCP 下，具名單分頁約 0.47 秒、雙分頁約 0.63 秒、兩個已顯示的空白欄位約 0.57 秒完成。必須問模型兩次的任務，改善主要集中在第一個動作前。不能據此宣稱所有應用程式、人機協作或語音都已追平 Freefall。

**實際使用**　經常派工可讓 MCP 連線保持開啟，並用 `apps` 指定單一目標，必要時加上 `title`。對能讀回的表單，直接列出欄名與值，例如 `在「縣市」欄位輸入「台北」，在「行政區」欄位輸入「北投」`。若每項工作都需重新啟動程式，請看 CLI 數字。

## 先看清楚計時起點

[Freefall 公開測試](https://github.com/walidboulanouar/freefall/blob/9c4912dd4ae3ff9a6736c58af90fafb826fee931/BENCHMARKS.md)把「可顯示狀態」「指到目標」「客戶端回應輸入」「完成」分開。這四個時刻可能相差一秒以上。

- 真模型只測固定環境內的部分任務。兩個表現較佳的規劃器各成功 26/30，完成中位數分別為 3.4 和 3.8 秒。不是任意 Windows 桌面的成功率。
- 按鍵放開、語音轉文字等待為零、模擬模型首字 1,200 ms、安全決策 400 ms 並加抖動時，捲動回條中位數為 6 ms、搜尋 1,194 ms、像素點擊 1,660 ms。捲動略過規劃器。起點取錄音最後有聲區塊，模擬放鍵時間甚至可能早於它，不能把 6 ms 當作一般滑鼠延遲。
- 另一組配對測試裡，點擊預告從 2,435 提早到 2,030 ms，動作回條卻從 2,460 變成 2,467 ms。這解釋了流暢感，也說明為何計時要落在目標程式本身。
- 在本機另跑原版 [bench_speed.py](https://github.com/walidboulanouar/freefall/blob/9c4912dd4ae3ff9a6736c58af90fafb826fee931/scripts/bench_speed.py)，每項 6 次，首字 350 ms、轉錄與安全決策延遲 0、無抖動。模擬搜尋、捲動、點擊各在 404、60、406 ms 收到第一個動作回條。這組測試使用模擬畫面與輸入，以下 WinForms 表格不採用這些數字。

## 哪些技術真的有用

| 機制 | Freefall 實作與限制 | SkyPilot 的取捨 |
|---|---|---|
| 本機直接執行 | [派送流程](https://github.com/walidboulanouar/freefall/blob/9c4912dd4ae3ff9a6736c58af90fafb826fee931/src/freefall/server/session.py#L1116-L1134)會先試[固定語意](https://github.com/walidboulanouar/freefall/blob/9c4912dd4ae3ff9a6736c58af90fafb826fee931/src/freefall/instant.py#L190-L265)，並檢查目標是否為瀏覽器。指定規劃器等情況另走規劃流程。 | 既有精確分頁指令與可驗證導覽記憶已有類似效果。新增直接填寫完整引號指令，限所有欄位一開始就唯一、可見、可讀回且為空。一般按鈕、送出和模糊要求仍照原流程。 |
| 提前準備 | [暖機白名單](https://github.com/walidboulanouar/freefall/blob/9c4912dd4ae3ff9a6736c58af90fafb826fee931/src/freefall/server/session.py#L52-L58)和[啟動點](https://github.com/walidboulanouar/freefall/blob/9c4912dd4ae3ff9a6736c58af90fafb826fee931/src/freefall/server/session.py#L510-L527)針對 ChatGPT/Codex。把模擬 1,500 ms 的 app-server 啟動提前，搜尋首動作由 2,453 降至 917 ms，不能套到每個 HTTP 服務。 | 這裡的成本在啟動另一個 Cua 連線、找視窗與第一張即時畫面。因此並行列舉工具和取得視窗，普通模型任務先給已核對的單張快照，再趁模型讀圖時啟動即時畫面。 |
| 串流與先顯示目標 | [規劃器](https://github.com/walidboulanouar/freefall/blob/9c4912dd4ae3ff9a6736c58af90fafb826fee931/src/freefall/brain/loop.py#L2136-L2258)逐行解析，排隊依序執行。[安全檢查](https://github.com/walidboulanouar/freefall/blob/9c4912dd4ae3ff9a6736c58af90fafb826fee931/src/freefall/server/dispatch.py#L539-L553)進行中可先顯示目標，取消時撤除。[串流保護](https://github.com/walidboulanouar/freefall/blob/9c4912dd4ae3ff9a6736c58af90fafb826fee931/src/freefall/brain/stream_guard.py#L1-L29)依供應商提供的位移及嘗試編號處理重送。 | [model.ts](../src/model.ts)已有完整 JSON 物件就執行，無須等整串結束。保留中斷後不重送的規則。若未來顯示候選位置，要能區分預告和已執行，也不能用字串相同推斷重送。 |
| 定位與失效 | [Windows UIA](https://github.com/walidboulanouar/freefall/blob/9c4912dd4ae3ff9a6736c58af90fafb826fee931/clients/windows/src/uia.rs#L223-L265)核對程序建立時間、角色、名稱與位置。[指示吸附](https://github.com/walidboulanouar/freefall/blob/9c4912dd4ae3ff9a6736c58af90fafb826fee931/src/freefall/brain/loop.py#L1314-L1339)針對指示位置，並非任意點擊都會吸到附近按鈕。 | 保留精確視窗、名稱、角色、中心和局部像素核對。修正不同擷取模式的邊框座標差異。某次點擊有回條仍可能未觸發頁面事件，故仍需讀回選中狀態及畫面變化。 |
| 擷取與動態內容 | macOS [擷取器](https://github.com/walidboulanouar/freefall/blob/9c4912dd4ae3ff9a6736c58af90fafb826fee931/app/Sources/FreefallClient/Capture.swift#L35-L44)預設上限 4 FPS、心跳 1 秒，[亮度取樣](https://github.com/walidboulanouar/freefall/blob/9c4912dd4ae3ff9a6736c58af90fafb826fee931/app/Sources/FreefallClient/FrameGate.swift#L4-L50)為 256×160。Windows [Rust 命令列迴圈](https://github.com/walidboulanouar/freefall/blob/9c4912dd4ae3ff9a6736c58af90fafb826fee931/clients/core/src/runner.rs#L342-L382)另有 1 秒週期擷取，不能把 Mac 的數字直接套用。[重規劃](https://github.com/walidboulanouar/freefall/blob/9c4912dd4ae3ff9a6736c58af90fafb826fee931/src/freefall/brain/loop.py#L2591-L2616)會過濾既有動態區域且元素沒變的畫面。 | 既有前景擷取保留最新一幀，背景有事件喚醒與局部像素差異。Freefall 忙碌畫面測試中點擊每次送圖由 7.7 降至 5.0 張，搜尋完成只快 8 ms。此策略優先針對成本和錯誤中斷，避免忽略新彈窗。 |
| 語音 | [提前轉錄](https://github.com/walidboulanouar/freefall/blob/9c4912dd4ae3ff9a6736c58af90fafb826fee931/src/freefall/audio/early.py#L1-L30)可以在句末停頓先做，恢復說話就捨棄過期結果。自動模式限本機轉錄。另有獨立 [Live 模式](https://github.com/walidboulanouar/freefall/blob/9c4912dd4ae3ff9a6736c58af90fafb826fee931/src/freefall/live/agent.py)。 | [listen.ts](../src/app/listen.ts)本來就在本機串流解碼，常用句末靜音門檻為 0.9 秒。[conductor.ts](../src/app/conductor.ts)在暫時文字達 4 字且停留 420 ms 後可先準備。兩段可能重疊，不應直接相加。替換門檻的結果見下方中文語音測試。 |

## Windows 同機實測

Windows、Node.js 26.15.1、Cua Driver 0.84.1。使用 [測試面板](../test/Panel.cs)和[量測腳本](../test/responsiveness.mjs)。同樣的測試程式在修改前、後各跑兩種入口，每入口 5 項 × 8 次，每次重建 WinForms 視窗。分頁交換位置，按鈕隨機左右配置。腳本從實際控制項清單找 MINT，表單與流程回傳已知計畫。使用本機 Responses 串流端點，每次請求固定等 350 ms，沒有外部服務或真模型。

**驗收以目標程式事件為準。** 完成必須同時符合預期事件、順序、次數、結果為 done，且未借用前景。面板發現從仍開啟的視窗奪走焦點會另記 activated，額外事件也會失敗。四組各 40/40 通過。這是已知計畫的執行正確性，沒有測雲端模型理解中文、看圖選對按鈕的機率。

計時從呼叫端送出任務開始。CLI 包含建立 Node 程序，MCP 已連線且不含啟動伺服器。第一事件是面板標準輸出的首次相符事件，以 2 ms 計時器取樣，包含 IPC 及排程。完成是呼叫端收到整個結果。表中為毫秒，箭頭左為原版、右為修改後，中位數與 p95 經線性插值後四捨五入。每格僅 8 筆，p95 只用來發現離群值。前後分組依序執行，系統負載可能不同。

| 常駐 MCP | 第一事件 p50 | 完成 p50 | 完成 p95 | 完成耗時降幅 | 模型請求 |
|---|---:|---:|---:|---:|---:|
| 指定一個分頁 | 630 → 310 | 870 → 471 | 918 → 533 | 45.9% | 0 → 0 |
| 指定依序切兩頁 | 612 → 307 | 1,122 → 633 | 1,177 → 662 | 43.6% | 0 → 0 |
| 填兩個可見空欄 | 925 → 309 | 1,200 → 567 | 1,263 → 593 | 52.8% | 1 → 0 |
| 模型指定 MINT 按鈕 | 908 → 663 | 1,618 → 1,379 | 1,653 → 1,431 | 14.8% | 2 → 2 |
| 模型規劃兩次選取 | 968 → 733 | 1,838 → 1,620 | 1,902 → 1,636 | 11.9% | 2 → 2 |

| 每次啟動 CLI | 第一事件 p50 | 完成 p50 | 完成 p95 | 完成耗時降幅 |
|---|---:|---:|---:|---:|
| 指定一個分頁 | 902 → 577 | 1,157 → 747 | 1,213 → 768 | 35.4% |
| 指定依序切兩頁 | 895 → 581 | 1,422 → 926 | 1,460 → 938 | 34.9% |
| 填兩個可見空欄 | 1,212 → 587 | 1,516 → 859 | 1,568 → 898 | 43.3% |
| 模型指定 MINT 按鈕 | 1,192 → 950 | 1,862 → 1,676 | 1,957 → 1,702 | 10.0% |
| 模型規劃兩次選取 | 1,276 → 1,007 | 2,179 → 1,886 | 2,192 → 1,972 | 13.4% |

**速度從哪裡來**　修改前的分段追蹤中，工具列舉約 140–150 ms，列視窗約 70 ms，建立即時連線約 45–50 ms，首張即時畫面約 300 ms。單次視窗截圖連同 UIA 可在約 70 ms 取得。只把等待參數設成 0 仍要約 290 ms，縮短睡眠解決不了這段成本。MCP 按鈕任務送出第一次模型請求的中位數從 489 降到 236 ms。計時欄位有重疊，不能把 UIA、觀察和輸入時間逐欄相加。

**額外成本**　MCP 按鈕與模型流程本機擷取中位數分別從 6 到 8 次、8 到 10 次。這些多出的讀取用於預覽交接和重新比對控制項，兩個案例都維持 2 次模型請求。沒有可用預覽時會走原有即時路徑，嘗試讀取的時間可能增加首輪延遲。大型應用程式、不同 DPI、遠端桌面和長期 CPU 耗用不在本表涵蓋範圍。

**慢速 UIA 壓力測試**　在相同大小的獨立 WinForms 視窗放入 300 個核取方塊，超過 250 個控制項的讀取上限。每次只要求查看畫面，交替原版與實驗版的先後順序，每版 6 次。最初的實驗版先等快照失敗，還可能查第三次 UIA，工作階段完成中位數從同輪原版 1,766 退步到 2,062 ms。最後改為首輪快照超過 160 ms 時啟動即時擷取，先等同一個驅動的舊查詢結束再取新控制項。重測原版 1,771 ms、新版 1,637 ms，第一個模型請求從 1,029 提早到 889 ms。兩版都取得相同大小的圖，沒有提供不完整的控制項清單或送出輸入。160 ms 只決定何時啟動另一條讀取途徑，不是操作後的驗證時限。

另跑既有 [navigation](../test/navigation.mjs) 和 [profile](../test/profile.mjs) 測試。這兩支使用工作階段內部的 elapsedMs，不含完整程序啟動成本。未學習導覽 6 次中位數從 2,263 到 1,943 ms。扣除首次學習後，已記住路線的導覽 5 次從 1,725 到 1,101 ms，先進入頁籤再填兩欄的表單 5 次從 1,430 到 697 ms。後者前後都是 0 次模型請求，說明本機操作本身也有改善。導覽記憶仍預設關閉。

## 中文語音需要多少時間

用 Windows 內建 Microsoft Hanhan Desktop 合成「打開小畫家畫一隻貓」，語速設為 −2、−1、0、1、2，各做連讀及中間插入 400、800、1,100 ms 停頓四版。將相同的 20 個 WAV 以單聲道 16 kHz、每包 100 ms 送入專案的 [Listener](../src/app/listen.ts)。五種門檻共 100 次離線重播。只在測試副本改 rule2MinTrailingSilence，其他辨識設定和音檔相同。另用正常語速、連讀版經 Electron 假麥克風跑真實桌面測試，確認說完前已送出準備請求，最後完整文字也正確到達懸浮列。沒有錄取使用者聲音。

| 句末靜音門檻 | 連讀被拆句 | 插入 400 ms 被拆句 | 插入 800 ms 被拆句 | 插入 1,100 ms 被拆句 | 連讀到定稿的尾端等待 p50 |
|---|---:|---:|---:|---:|---:|
| 0.5 秒 | 5/5 | 5/5 | 5/5 | 5/5 | 無完整句 |
| 0.7、0.8、0.9 秒，各自 | 0/5 | 0/5 | 3/5 | 4/5 | 1,040 ms |
| 1.2 秒 | 0/5 | 0/5 | 0/5 | 1/5 | 1,640 ms |

尾端等待是音訊時間軸上最後一個高於 −40 dBFS 的 20 ms 區塊結束，到辨識器送出完整句的差。不是 CPU 耗時，也不包括雲端請求。合成器的韻律與額外停頓可能改變實際無聲時長。連讀的五種語速中，現行設定有 4 句逐字正確，插入 400 ms 只剩 2 句逐字正確。沒有拆句也可能聽錯。只有一個合成聲音與一句話，不能推論自然中文正確率。

一般語速連讀的暫時文字在 1,300 ms 是「打開小畫」，1,900 ms 才變成「打開小畫家畫」，2,500 ms 已有整句，3,100 ms 定稿。0.5 秒版卻在 1,300 ms 就把「打開小畫」當作完成。**本次保留 0.9 秒。** 後續較值得測的是在暫時文字期間準備連線、查找候選視窗，等完整內容確認後才送出會改變資料的輸入。

## 與原版 Freefall Windows 直接比到哪裡

從固定版本以 Cargo release、鎖定依賴編譯 [Windows 用戶端](https://github.com/walidboulanouar/freefall/tree/9c4912dd4ae3ff9a6736c58af90fafb826fee931/clients/windows)，搭配原版 Python 服務、local 決策器與僅連本機的 OpenAI 相容測試端點。服務已啟動，每次開新用戶端，限 Private 模式下的 SkyPilotFixture，使用背景輸入。依每次收到的元素表選取目標，規劃回覆固定等 350 ms。測試設定及同意紀錄放在一次性目錄。未在使用者的 Freefall 設定中保留授權。

| 第一事件／完成，ms | Freefall 試跑各 1 次 | SkyPilot CLI 修改後 p50 | SkyPilot MCP 修改後 p50 |
|---|---:|---:|---:|
| 指定一個分頁 | 1,826／1,904 | 577／747 | 310／471 |
| 依序切兩頁 | 732／1,376 | 581／926 | 307／633 |
| MINT 按鈕 | 742／1,444 | 950／1,676 | 663／1,379 |

三項 Freefall 試跑的目標事件都正確，但都出現額外的 activated。為免干擾使用者，未重複執行這條會切換焦點的路徑。第一項也可能含服務首次請求的初始化。Freefall 每項一輪規劃，最後一行同時宣告完成，SkyPilot 分頁用本機驗證，按鈕再請模型看一次。兩套的常駐程度和完成檢查不同，不能據此計算跨產品加速比或準確率。**在這次按鈕試跑，冷啟動 CLI 仍慢，常駐 MCP 接近。** 也無法用這組測試評估 macOS 語音影片的流暢感。

## 實作邊界和重現方式

- [session.ts](../src/session.ts) 同時準備兩個不同的驅動連線，收齊結果再執行。若首張即時畫面和預覽屬於不同視窗或版面顯著變動，舊計畫失效。[cua.ts](../src/cua.ts) 保留即時模式的單次 view，快照的 capture_id 僅用在剛核對過的分頁點擊。一般模型輸入仍走原有動作路徑。
- 不同擷取模式在本機分別回傳 640×365 與含邊框的 642×367。用兩種座標系互相比對，右側控制項會差一個像素。現在輸入前沿用同一種投影，未放寬中心點判定。大視窗的預覽與即時圖長邊統一上限 1,024 px，放大的細節仍使用原生圖。一般按鈕沒有自動吸附，密碼欄、既有內容、同名目標與額外送出指令均無直接填寫捷徑。
- [conductor.ts](../src/app/conductor.ts) 在單螢幕也會嘗試找到指令唯一點名的背景程式。原版單螢幕最小化測試逾時，修正後從懸浮列完成，並驗證沒有取得焦點。多個符合視窗不因這次修改而任選一個。
- [interaction.test.mjs](../test/interaction.test.mjs) 涵蓋視窗內容突然移動、分頁拒絕選取、中文讀回、同名／密碼／非空欄位與多餘要求。測試視窗使用 UTF-8 回報，避免中文事件被預設字碼頁破壞。

在 Windows 安裝專案依賴與 Cua Driver 後，從專案根目錄依序執行。請避免同時開第二份測試視窗。要比對舊版，請在獨立目錄建置 `16fe006`，沿用同一份新版量測腳本及 Panel.cs。用不同的標籤保留結果。本文的前後版本標籤分別為 before 和 final。

```sh
npm run build
node test/responsiveness.mjs final-mcp 8 350 mcp
node test/responsiveness.mjs final-cli 8 350 cli
node test/navigation.mjs baseline
node test/navigation.mjs adaptive
node test/profile.mjs
```

前兩項原始數據在 `e2e-report/freefall/<標籤>.json`。後三項依序在 `e2e-report/{baseline,adaptive,profile}.json`。若只想重現 Freefall 模擬器，可在固定版本的原專案 Python 環境執行以下指令。

```sh
python scripts/bench_speed.py --runs 6 --stt-ms 0 --ttft-ms 350 --decide-ms 0 --jitter 0 --endpoint release:0 --port 19428 --label win350
```

語音 E2E 可透過 `SKYPILOT_TEST_SPEECH` 指向已下載的 Paraformer 模型資料夾、`SKYPILOT_TEST_WAV` 指向讀出「打開小畫家畫一隻貓」的 WAV，執行 `node --test --test-name-pattern="speech becomes" test/app.test.mjs`。此測試以 Electron 假麥克風讀檔。本文的本機資料在 `e2e-report/freefall/`，包含 metrics.json、dense-final.json、speech.json、ff-350.json 和 sim/speed-result-win350.json，未隨程式碼提交。

## 查核時看到的差異

- SkyPilot 的操作說明和桌面驗收都期待點名程式時優先找該視窗。原版懸浮列在單螢幕、未提供 apps、又沒指稱「目前視窗」時，通常直接取桌面。原版最小化驗收可重現逾時，這次沿用多螢幕的唯一目標判定修正。
- [Freefall 套件](https://github.com/walidboulanouar/freefall/blob/9c4912dd4ae3ff9a6736c58af90fafb826fee931/src/freefall/__init__.py)標 0.3.0，[連線回報](https://github.com/walidboulanouar/freefall/blob/9c4912dd4ae3ff9a6736c58af90fafb826fee931/src/freefall/server/session.py#L500)寫死為 freefall/0.2。本文以 Git 版本定位。其 [Windows 說明](https://github.com/walidboulanouar/freefall/blob/9c4912dd4ae3ff9a6736c58af90fafb826fee931/clients/windows/README.md#L51-L75)描述 Background 的焦點限制，在此 WinForms 試跑仍觀察到視窗被啟用，原因未單獨歸因。
- [GetWindow 文件](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getwindow)對 GW_ENABLEDPOPUP 的說明是沒有啟用中彈窗時會回原視窗。本機對可見且啟用的測試視窗查詢曾得到 0，故沒有依賴該值。快照資格另外確認視窗擁有者、可見、啟用、未最小化和 [GetLastActivePopup](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getlastactivepopup)，任一不符便保留即時觀察路徑。

## 接下來最值得測的三件事

1. **減少模型往返。** 自動模式可執行條件流程，但在 [reply](../src/session.ts) 中只有未啟用原生工具時才附上完整 flow 範例。這次腳本已知協定。下一輪應以同一批真模型請求，比較只在畫面有相關控制項時提供範例，能否減少回合且不增加誤操作。若按鈕能可靠讀回具名結果，可擴充現有讀回器。只憑收到 click 就結束會失去驗證。
2. **量出體感延遲。** 分別記錄收到文字、預告出現、實際事件、結果穩定四個時刻。前景模式可先測可撤回的目標提示，背景視窗遮住時只在浮動列顯示狀態。保留取消、使用者接手與交易審核。
3. **補齊真實工作負載。** 使用同一模型、同一網路、同一組可丟棄資料，分開跑冷啟動與常駐，涵蓋中文停頓、說到一半改口、動畫、擋住按鈕的視窗、瀏覽器與遠端程式。建議每組至少 30 次並交替版本。一起看首事件、完成 p50/p95、正確完成率、誤點、重送及搶焦點次數。需要由使用者授權的外部服務和真實桌面操作，留到獨立測試環境驗證。
