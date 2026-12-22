# SkyPilot CUA

[MIT 授權](LICENSE) · Copyright © 2026 mkioutcc

SkyPilot 是獨立的桌面視覺代理。CLI 與 stdio MCP 使用同一個執行核心，不需要 Pi、瀏覽器擴充或特定模型供應商。服務只把目前視窗的圖片、任務、修正與有限的操作摘要送到你指定的 OpenAI Responses 相容端點。模型看不到 DOM、CDP、可存取性樹、其他視窗清單或 Cua 控制代碼。

這版以 Windows 和背景操作為主。它持續接收 Cua 的畫面更新通知，模型則逐回合看圖。這不是雙向影音模型，也沒有麥克風、全域熱鍵或全桌面接管。

## 安裝

先安裝 Node.js 24 以上、Git 和 [Cua Driver](https://cua.ai/docs/cua-driver)。SkyPilot 不會代裝驅動。請使用支援 Live Computer 的版本，開發環境驗證的是 0.83.0。若驅動不在 PATH，可用 `SKYPILOT_DRIVER` 指定執行檔的絕對路徑。

### 從 GitHub 全域安裝

目前未發布至 npm registry。使用 npm 從 GitHub 下載原始碼並打包，再安裝產生的檔案。這樣能避免 Windows 上直接全域安裝 Git 相依套件時找不到 `tsc` 的問題。

```powershell
cua-driver --version
npm pack github:mkioutcc/skypilot-cua
npm install -g ./skypilot-cua-0.1.0.tgz
skypilot --help
```

版本更新時，請使用 `npm pack` 印出的實際檔名。全域安裝後，下方範例的 `node dist/cli.js` 可改成 `skypilot`。

### 只在現有專案內安裝

在含有 `package.json` 的專案目錄執行：

```powershell
npm install github:mkioutcc/skypilot-cua
npx --no-install skypilot --help
```

這種安裝方式不會加入全域指令。下方範例的 `node dist/cli.js` 可改成 `npx --no-install skypilot`。

### 本機開發與測試

```powershell
git clone https://github.com/mkioutcc/skypilot-cua.git
cd skypilot-cua
npm ci
node dist/cli.js --help
```

`npm ci` 會透過 `prepare` 編譯。後續修改原始碼時，以 `npm run build` 重新編譯。

## 設定視覺模型

在啟動程式的環境中設定 `SKYPILOT_API_KEY`，不要把密鑰寫進 Git 或 CLI 參數。另設定下列變數：

```powershell
$env:SKYPILOT_BASE_URL = 'https://api.openai.com/v1'
$env:SKYPILOT_MODEL = '<可接收圖片的模型 ID>'
node dist/cli.js doctor
```

`doctor` 只檢查驅動、預覽訂閱與本機設定，不會截圖或呼叫模型。要確認端點、讀圖及點擊真的有效，可在 Windows 執行：

```powershell
npm run test:live -- --via cli
npm run test:live -- --via mcp
```

這兩個測試都會產生 API 費用。程式會開啟一次性視窗，隨機調換按鈕位置，讓模型點選 MINT。測試檢查視窗是否被啟用，並比對視窗實際收到的點擊次數、按鈕名稱，以及模型從新畫面讀出的六位數代碼。測試結束會關閉該視窗。`npm test` 不需金鑰，只用本機測試端點，Windows 上也會啟動測試視窗。

## 指定視窗與任務

從工作管理員「詳細資料」選取已獲授權的測試程式 PID，以下用 1234 示範。使用沒有敏感內容的專用視窗。**即使不加 `--execute`，程式仍會把畫面送到模型。**

```powershell
node dist/cli.js run --pid 1234 '讀出畫面左上角的標題'
node dist/cli.js run --pid 1234 '點選藍色按鈕'
node dist/cli.js run --pid 1234 --execute '點選藍色按鈕並讀出結果'
```

預設只讀取畫面，若需要輸入就回傳 `planned` 和第一批建議動作。加上 `--execute` 才會在目標程式中執行。`done` 包含模型從畫面讀出的 `answer` 和 `evidence`，不是應用程式已保存或伺服器已提交的保證。

要切換程式，請在啟動時明列最多四個授權目標。第一個是起始程式，切換後會重新觀察，不會把舊座標帶到新視窗。

```powershell
node dist/cli.js run --target source=1234 --target notes=5678 --execute '把 source 顯示的合計數字輸入 notes 的空白欄位，不送出'
```

在互動式 CLI 輸入修正並按 Enter。按 Ctrl+C 或輸入 `/stop` 可停止。也可從另一個終端機執行以下指令，不需載入模型：

```powershell
node dist/cli.js status
node dist/cli.js stop
```

## 接入 MCP

在支援 stdio 的客戶端加入下列項目，將路徑與 PID 換成本機值。讓客戶端透過環境變數提供模型設定，或使用下方的設定檔。若允許輸入，請在 `args` 末尾加上 `"--execute"`。程式重開後請重新確認 PID 並重啟 MCP 連線。

```json
{
  "mcpServers": {
    "skypilot": {
      "command": "node",
      "args": ["C:/path/to/skypilot/dist/cli.js", "mcp", "--pid", "1234"]
    }
  }
}
```

| 工具 | 參數 | 行為 |
| --- | --- | --- |
| `desktop_run` | `{"goal":"讀取摘要"}` | 一次委派整個任務，回傳結果與統計 |
| `desktop_status` | `{}` | 查詢這條連線上的進度 |
| `desktop_steer` | `{"correction":"只看第二列"}` | 捨棄尚未派送的推論，已送出的批次可能繼續完成 |
| `desktop_stop` | `{}` | 取消目前任務，已派送的輸入無法撤銷 |

模型端點、目標清單及執行權限不能透過工具參數修改。有些客戶端不能在等待工具時發出另一個請求，此時可使用本機 `stop`。將工具逾時設定得比任務期限長。

## 使用既有的供應商設定

`--config FILE` 支援下列格式。`apiKeyEnv` 是存放金鑰的環境變數名稱，不是金鑰本身。只載入你信任的設定檔，該檔案決定要把哪一個憑證與視窗圖片交給哪個端點。

```json
{
  "baseUrl": "https://your-router.example/v1",
  "apiKeyEnv": "MY_VISION_KEY",
  "model": "your-vision-model"
}
```

除了預設的 `SKYPILOT_API_KEY`，其餘金鑰變數都要由啟動端以 `--key-env` 或 `SKYPILOT_KEY_ENV` 明確授權。這個選項接受變數名稱，不是密鑰。請先核對設定檔中的目的主機。

```powershell
node dist/cli.js doctor --config ./provider.local.json --key-env MY_VISION_KEY
```

若檔案是 `{"providers":[{"id":"example","baseUrl":"...","apiKeyEnv":"..."}]}`，請加上 `--provider example`。`--model` 可以覆寫預設模型。也支援 `SKYPILOT_CONFIG` 和 `SKYPILOT_PROVIDER`。模型必須支援 Responses 圖片輸入及文字輸出。僅當端點支援時才設定 `--effort low`。

## 安全邊界與限制

- 只在可撤回的測試工作中開啟 `--execute`。這是對整次任務的背景輸入授權，不是逐次點擊審批。模型收到禁止敏感操作的指示，但無法僅靠像素硬性識別所有敏感按鈕或提示注入。不要選擇含憑證、金流、私人通訊或管理權限的程式。
- Cua 以 PID 限制輸入，並可能選擇同一程式的其他視窗或對話框。PID 不是沙箱。背景操作不可用時不自動接管前景。Cua 內部可能使用平台輔助功能投遞輸入，模型只看圖片。
- 每批最多 6 個動作，每次使用新的單次 view。預覽只用於偵測過期畫面。代理在按鍵、插入文字及確認完成前重新取圖，座標操作另由 Cua 在派送前比對。畫面持續變動的程式可能耗盡回合。動作結果不明時請先查看實際畫面，不要直接重跑。
- 預設最多 12 回合、120 秒，可調整 `--max-turns 2..60` 和 `--timeout 5..600`。最後一回合保留給驗證。每個本機帳號同時只允許一個 SkyPilot 任務，其他自動化工具不受此限制。
- 每一回合均使用 `store: false`，不把圖片寫入正式執行紀錄。模型服務商仍可能有自己的記錄政策。回覆、工作指示和 CLI 歷史可能含有敏感資訊。

## 本機封裝

執行 `npm pack` 產生安裝用的 tgz，交給其他開發者後可執行 `npm install -g ./skypilot-cua-0.1.0.tgz`。安裝後以 `skypilot` 取代 `node dist/cli.js`。Cua Driver 與模型金鑰由各使用者自行提供。
