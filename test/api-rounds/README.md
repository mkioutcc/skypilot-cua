# 既有模型 API 的配對實測

這是明確啟動才執行的付費實驗。一般 `npm test` 不會啟動它。每次呼叫完整的 SkyPilot Session，連到桌面版已設定的 HTTPS Responses 服務。執行端只接受專用的兩個本機測試頁，使用瀏覽器分頁內的點擊和文字輸入。請不要在一般個人工作區執行。

2027-01-01 的主對照對應 `c243d1f`，後續的 `6629748` 加強了動態模式的提示。新版重新測量時，動態層級的比例可能不同。詳見[配對結果與限制](../../docs/api-round-trips.md)。

## 重現環境

- 在 Windows 使用已安裝依賴的 worktree。先執行 `npm run build`。正式版與新版使用同一版本的 Node、Electron、ego-browser 及相依套件。
- 測試時的桌面設定為 gpt-6.3-astra、high、一般服務層級。工具會檢查這些條件。動態調整與固定層級只覆寫該次在記憶體內的設定。Electron 只在主程序取得測試服務設定，不建立桌面視窗。
- 在專案根目錄取得 npm 正式包。請先核對 npm 公布的完整性與下載結果一致。

```sh
mkdir -p e2e-report/api-speed/baseline
npm view skypilot-cua@0.9.3 dist.integrity
npm pack skypilot-cua@0.9.3 --ignore-scripts --pack-destination e2e-report/api-speed/baseline --json
tar -xzf e2e-report/api-speed/baseline/skypilot-cua-0.9.3.tgz -C e2e-report/api-speed/baseline
node test/api-rounds/lab.mjs
```

在另一個終端機用 ego-browser 建立這次實驗專用的工作區。以下為一次 `ego-browser nodejs` 的程式內容。使用沒有其他分頁、由執行者控制的新工作區。兩個網址只在本機提供測試頁。

```js
const task = await createTaskSpace('SkyPilot paired lab');
const a = task.page('p1');
await a.goto('http://127.0.0.1:19637/work/batch/0123456789ab');
const b = await task.newPage();
await b.goto('http://127.0.0.1:19637/catalog/batch/0123456789ab');
await b.snapshot();
console.log(await a.snapshot());
```

## 執行與判讀

以下範例會發出真實模型請求，共 72 次任務，每次最多 8 個決策回合。每次請使用新的報告名稱。若工作區被接管就停止，不自動奪回。正式測量期間不要切換分頁、並行編譯或進行其他負載測試。

```sh
node_modules/electron/dist/electron.exe test/api-rounds/measure.mjs --live "SkyPilot paired lab" paired-093 release,high,adaptive 4 batch,route,delay,form,lookup,compare ab-093-jan01-unseen-6jobs
node test/api-rounds/analyze.mjs paired-093
```

- 每組隨機資料由共同種子衍生。每輪輪換題目順序，每兩輪鏡像排列各版本，讓每一對版本先跑的次數相同。計時從 `Session.run` 開始，到它回傳為止。另記錄真實分頁操作的第一次回執。
- 驗收核對每個按鈕與輸入欄位實際收到的事件、順序、值，以及頁面產生的隨機六位數和模型的逐字回答。唯讀查詢用合成文字工具代替系統剪貼簿。跨視窗比較用第二個真實頁面的截圖，模擬另一個有獨立識別碼的背景視窗。為保持主頁作用中，測試環境會在讀取副圖後再拍主圖。正式的背景視窗各有獨立連線，允許同時擷取。
- 正式版與新版都使用相同的隔離層。禁止原生桌面輸入、讀取真實剪貼簿或存取額外的目標。底層 WebSocket 和 HTTP 請求分開計數。用量只取服務回報的數字。報告不寫入 API 金鑰、服務網址、模型原文或私人畫面。
- `e2e-report/api-speed/` 保存題序與程式指紋、逐次 JSONL、CSV、摘要 JSON 和 Markdown 報告。分析器會交叉核對初始圖、資料、操作、請求次數和用量。樣本不完整時只可用 `--partial` 檢查進度。正式報告分開列出共同成功與全部嘗試，並逐對列出退步樣本。
- 結束後在新一輪 `ego-browser nodejs` 使用下方程式結束該工作區，並停止測試頁服務。

```js
const task = await useTaskSpace('SkyPilot paired lab');
await task.finish({keep:[]});
```
