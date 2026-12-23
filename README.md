# SkyPilot

告訴電腦你想做什麼，然後看著它做。打字或直接說都可以。

- **教你**：「深色模式要在哪裡開？」SkyPilot 會在螢幕上圈出位置並說明，不會替你按。
- **替你做**：「幫我打開。」它會接著操作，也記得剛才說的是哪個開關。
- **隨時改口**：做到一半說「圖例改放右邊」，它會立刻調整。
- **自動切換**：優先在背景操作。需要滑鼠或鍵盤時，暫時切到目標視窗，完成該步再回到背景。
- **隨叫隨到**：AI 派工時懸浮列會出現，閒置 10 秒後自動隱藏。也可以釘選，讓它一直留在最上層。

SkyPilot 是開源的桌面代理，架在 [Cua Driver](https://github.com/trycua/cua) 上，使用你自己選的視覺模型。Pi、Claude Code、Codex 等工具也能透過 MCP 把任務交給它。

![SkyPilot 懸浮列示例：背景、前景、展開任務與完成通知](docs/floating-bar.png)

## 安裝

需要 Windows 10 或 11、[Node.js 24 以上](https://nodejs.org/)、[Git](https://git-scm.com/downloads) 和 [Cua Driver](https://cua.ai/docs/cua-driver)（本機導覽記憶已驗證 0.84.0）。在 PowerShell 執行：

```powershell
$package = npm pack github:mkioutcc/skypilot-cua --allow-git=all --loglevel=error
if ($LASTEXITCODE -eq 0 -and $package) {
    npm install -g ".\$package"
    if ($LASTEXITCODE -eq 0) { skypilot app }
}
```

npm 12 預設不允許從 Git 下載套件。`--allow-git=all` 只對這次打包生效，不會修改全域設定。

第一次執行會下載約 140 MB 的執行環境。之後可以從開始功能表開啟 SkyPilot。

## 設定模型

展開懸浮列，點右上角齒輪，進入「設定 → 模型」，填入：

| 欄位 | 內容 |
| --- | --- |
| 模型名稱 | 支援圖片輸入的模型 |
| API 網址 | OpenAI Responses 相容服務，例如 `https://api.openai.com/v1` |
| API 金鑰 | 以 Windows 帳戶加密，只存在這台電腦 |

按「儲存並測試連線」，看到回應時間就完成了。若只想儲存而不送出測試請求，請按「儲存」。

也可以改用 Windows 使用者環境變數 `SKYPILOT_MODEL`、`SKYPILOT_BASE_URL` 和 `SKYPILOT_API_KEY`。命令列和 MCP 單獨執行時讀取的是這三個變數。

## 使用

| 你想要 | 做法 |
| --- | --- |
| 開啟對話 | 按 `Alt+Shift+Space`、點通知區域的 SkyPilot 圖示，或點懸浮列的向下箭頭 |
| 讓懸浮列常駐 | 展開後點右上方的圖釘。再點一次就會恢復自動隱藏 |
| 收起對話 | 再按一次 `Alt+Shift+Space`，或點向上箭頭。工作會繼續進行 |
| 查看動作 | 展開對話，點「動作紀錄」查看本次任務最近 50 筆工具與操作名稱、狀態及耗時。只在記憶體保留到下一項任務，不含工具參數或輸出。「已回傳」不代表畫面已達成目標。 |
| 說話 | 點麥克風，或在輸入列按 `Ctrl+D`。再按一次關閉 |
| 修正進行中的工作 | 直接說，或輸入後按 Enter |
| 停止 | 按停止鈕、連按兩下 `Esc`，或說「停止」 |
| 移除螢幕上的標記 | 自動隱藏或下一個任務開始操作時會清除。想提早清除，可以說「清除標記」，或把滑鼠移到標記上按 × |
| 移動輸入列 | 拖曳圓球、空白輸入框或列邊，放到左上、正上方或右上。也可以用 Tab 選到圓球後按左右方向鍵 |
| 完全隱藏 | 在通知區域的圖示按右鍵，選「從畫面移除」。按快捷鍵會再出現 |

### 背景待機

隨 Windows 登入啟動時，SkyPilot 會在通知區域待機。收到 AI 派工時，懸浮列會出現，但不會取得鍵盤焦點。工作結束後，懸浮列閒置 10 秒就會隱藏，程式仍在通知區域待機。執行任務、開著麥克風或有未送出的文字時，懸浮列會保持顯示。

### 背景與前景操作

- **自動**（預設）：指定程式，例如「在記事本輸入今天的日期」，SkyPilot 會優先透過 Cua Driver 操作該視窗。懸浮列顯示當下的「背景」或「前景」。只看螢幕、圈出位置不必接管滑鼠。
- **前景**（琥珀色）：點懸浮列的「自動」切換，下一項手動任務就能使用真實滑鼠和鍵盤。結束後回到「設定」的預設模式。

SkyPilot 在另一個指定視窗做背景操作時，你可以繼續打字、移動滑鼠。看到「前景輸入中」時，只要焦點不變，移動滑鼠也不會打斷打字。看到「前景操作中」時，請讓它用滑鼠；如果你在拖曳途中接手，SkyPilot 會放開按鈕，不會把游標拉回去。

「等你操作完再繼續」表示還沒送出操作。借用前景前，滑鼠移動後約等半秒，按鍵或點擊後約等三秒。單次最多等八秒，時間到了也不會強行接管。若你操作了同一個目標，或在輸入途中切走，懸浮列會顯示「已讓出控制」，SkyPilot 會重新確認畫面。要停止整項任務，連按兩次 Esc。

在 Windows 上，背景不支援某個快捷鍵、組合點擊，或驅動明確回報未嘗試輸入時，SkyPilot 會暫時啟用同一個視窗，不用確認切換。操作後會重新觀察畫面；如果你沒有接手、原視窗仍可用，就嘗試恢復焦點。切換本身不會重送結果不明的操作。不會繞過鎖定畫面、系統管理員權限或交易審核。

對能讀回狀態的開關或核取方塊，SkyPilot 優先在背景操作元件，再檢查選取狀態。若狀態持續不變，下一次決策可改用背景座標。只有自動模式能借用前景。預設只在同一視窗內調整，開啟「操作記憶」後才會跨任務參考已驗證的效果。畫布點擊附近沒有變化也不代表操作失敗。只有重新看過畫面、確認可逆的編輯未出現後，模型才能為該區域另選一次前景操作。

在浮動列說「這個頁面」或「目前的遠端連線」時，SkyPilot 會先核對叫出浮動列前的視窗。指定其他程式、主機或螢幕時，以明確指定的目標為準。原視窗只是起點，操作遠端終端前仍需從畫面確認連線。主代理委派的任務不會把主代理所在的視窗當成你的目標。

### 多螢幕

使用 Windows 桌面版時，可以說「打開小畫家在副螢幕畫貓咪」。明確指定開啟單一程式和目標螢幕時，會優先使用該螢幕上的視窗。只有一個符合的視窗但在別處時，會嘗試移到指定螢幕，並核對位置。同一個目標的重複開啟要求不會一直建立新視窗。只要求查看螢幕不會觸發這項移動。

在雙螢幕上，可以直接說「查看 Excel 的月報」或「看副螢幕」。自動模式找到唯一符合的已開啟視窗時，優先讀取該視窗，不必先截兩張桌面。懸浮列會顯示目標所在的螢幕和程式名稱，例如「螢幕 2 · EXCEL」。滑鼠移到另一台螢幕不會改變目標。把視窗拖過去時，SkyPilot 會更新位置，不會把原螢幕上的座標直接用在新位置。

Windows 版 Cua Driver 的 `get_desktop_state` 只擷取主螢幕。查詢視窗清單或工具說明時，沒有附圖不代表視窗已關閉。若模型回報看不到視窗，SkyPilot 會在可用時核對原本的程序與視窗，再讀取一次畫面與控制項，不會重送點擊或文字。只有明確要求查看螢幕、沒有綁定視窗的情況，才會自動補看另一個螢幕。若兩個文件同名，請指定視窗標題。

### 重用視窗與確認結果

說「打開」時，SkyPilot 會先找現有視窗。你可以在任務中指明文件標題，或明確要求另開新視窗。同一項任務再次開啟時會核對程序、視窗識別碼及所屬程式。切換至另一個同程式視窗後，接續操作會跟著選取的視窗。啟動結果不明時，SkyPilot 會先等候或查找，不會接連啟動。

模型使用的 `open` 動作可帶 `new: true` 要求新視窗。`existing: true`、`title` 和 `elevated` 都只查現有視窗，不能和 `new: true` 合用。查詢提升權限的視窗不會取得管理員權限。這些是模型的操作參數，MCP 的 `apps` 清單仍使用程式名稱及選填的標題。

自動模式在 Windows 上會用真實滑鼠完成整條拖曳，每筆只按下及放開一次。每筆結束後先檢查路徑和端點附近的變化，再決定能否繼續同批操作。只限背景時，驅動支援兩點直線，無法連續按住走過多點。這時不會拆成多筆或擅自切到前景。

回條不明、操作沒有局部效果或畫面反覆切換時，SkyPilot 會重新讀圖，讓模型檢查結果並選擇下一步。畫面變動只能證明有變化。終端的提示字元與指令回顯核對是選用功能，指令是否成功仍要看輸出。輔助功能無法確認時，模型可以改用一般滑鼠及鍵盤。

### 在 ego-lite 操作

直接說「在 ego-lite 查看目前網頁」，或指定 `--app ego-lite`。Windows 會辨識 `ego.exe` 和 ego-lite 的名稱變體，沿用一般視窗、控制項和鍵鼠操作。若有多個視窗，請指定視窗標題。一般視窗不會自動接管其他工作區。

若已透過 ego-browser 建立專用工作區，可以直接在懸浮列輸入 `在 ego-lite 工作區「研究」的 p1，往下捲動`。命令列與 MCP 的 `apps` 也能將標題指定為 `space:研究/p1`。

```sh
skypilot run --app ego-lite --title "space:研究/p1" "勾選「顯示預覽」"
skypilot run --app ego-lite --title "space:研究/p1" "在「城市」欄位輸入「台北」"
skypilot run --app ego-lite --title "space:研究/p1" "重新整理頁面"
```

這個模式需要 PATH 上支援 `nodejs --session` 的 ego-browser，且該 HTTP(S) 分頁須由代理開啟、仍在代理控制下並為工作區的作用中分頁。每次操作會重查分頁、文件、版面與目標。控制權移交、工作區被替換或分頁不符時停止。它不會接管或結束別人的工作區，也不會改用系統前景。使用者自行開啟的分頁、瀏覽器工具列和跨應用程式任務請用一般視窗模式。

捲動與重新載入會核對捲動位置或新文件。能辨識的具名控制項直接使用頁面的結構和實際位置。複雜頁面仍可由模型看圖操作。內嵌框架、畫布、自訂控制項和超過 250 個候選元素的頁面不保證能使用具名捷徑。需要畫面時，ego-browser 會短暫寫入該次觀察專用的暫存目錄，讀完即清理。

### 確認與偏好

SkyPilot 會要求模型在傳送訊息、付款、發布或永久刪除前先提出預告。桌面程式收到預告後會倒數 4 秒，你可以取消，也可以立即執行。這項提醒依靠模型判斷，並非 Driver 的權限檢查。

在「設定」裡可以調整動作速度、模型速度、快捷鍵、麥克風、註記顏色，以及「寄信一律用 Outlook」這類固定偏好。也可以直接說「把註記改成黃底黑字」。

第一次使用語音會下載約 237 MB 的辨識模型。支援中文與英文，辨識在你的電腦上進行，聲音不會上傳。

## 交給其他 AI 工具使用

只想用桌面程式可以跳過這一步。要讓 AI 工具使用 SkyPilot，**只執行你要用的那一列**。安裝與解除安裝都必須指定 `--harness`，省略時不會修改任何設定。

- **MCP**：只在指定工具註冊 SkyPilot，不會寫入金鑰。
- **[Skill](skills/skypilot/SKILL.md)**：Pi、Codex、Droid、Cursor、OpenCode 和 Antigravity 共用一份 `~/.agents/skills/skypilot/SKILL.md`。Claude Code 另用 `~/.claude/skills/skypilot/SKILL.md`（可用 `CLAUDE_CONFIG_DIR` 更改根目錄）。

其他支援共用目錄的工具即使沒有註冊 MCP，也可能看見 Skill。若不想新增共用 Skill，請只安裝 MCP，例如 `skypilot setup --harness pi --mcp-only`。

| 工具 | 安裝 | 解除安裝 |
| --- | --- | --- |
| Pi | `skypilot setup --harness pi` | `skypilot uninstall --harness pi` |
| Claude Code | `skypilot setup --harness claude` | `skypilot uninstall --harness claude` |
| Codex | `skypilot setup --harness codex` | `skypilot uninstall --harness codex` |
| Droid | `skypilot setup --harness droid` | `skypilot uninstall --harness droid` |
| Cursor | `skypilot setup --harness cursor` | `skypilot uninstall --harness cursor` |
| OpenCode | `skypilot setup --harness opencode` | `skypilot uninstall --harness opencode` |
| Antigravity | `skypilot setup --harness antigravity` | `skypilot uninstall --harness antigravity` |

解除安裝會移除指定工具的 MCP，保留桌面程式和 CLI。共用 Skill 會保留到最後一個透過 `setup` 安裝它的工具解除安裝為止。例如 Pi 和 Codex 都裝了 SkyPilot，移除 Pi 時會保留共用 Skill，之後移除 Codex 才會刪除。Claude Code 的 Skill 獨立管理。遇到自訂的同名 MCP 或 Skill 時，指令不會直接刪除。

變更後，在 Pi 輸入 `/reload`，其他工具請重新啟動。安裝後可以說：

> 用 SkyPilot 在前景操作小畫家，畫一隻坐著的貓，不要存檔。

AI 委派和命令列任務預設自動切換，不受手動任務設定影響。MCP 省略 `foreground` 代表自動，`false` 限制只用背景，`true` 直接用前景。命令列可加 `--background` 或 `--foreground`。固定 PID、規劃模式及非 Windows 平台不自動借用前景。

用 AI 工具委派排查任務時，請說明要回報的內容。例如：

> 幫我找出專案裡處理上傳的程式碼，再看一下上傳資料夾最新的檔案。

桌面、CLI 與 MCP 預設不限制任務的總輪數或總時間。長任務可能持續消耗模型額度，可手動停止。CLI 與 MCP 啟動時可另外指定 `--max-turns N` 或 `--timeout 秒數`。單次請求逾時、重複操作無進展的保護仍有效。MCP 回覆「執行中」不會取消任務。

同一項任務會保留原始目標、中途修正和重要回報，不保存每張舊畫面。懸浮列打字或語音會沿用近期對話，收起視窗、停止任務不會清空歷史。每次 CLI 或 MCP 派工則使用獨立的對話。

SkyPilot 會把結果和證據，或無法繼續的原因，交給派工的 AI。長任務會先回覆執行中，派工的 AI 要在同一個 MCP 連線查詢結果。重新派工會開始新的對話，請把目標和已確認的進度一起交代。

| 需求 | 指令 |
| --- | --- |
| 預覽 Pi 的安裝變更 | `skypilot setup --harness pi --dry-run` |
| 預覽 Pi 的移除變更 | `skypilot uninstall --harness pi --dry-run` |
| 透過 Pi 更新共用 Skill（會覆寫共用內容） | `skypilot setup --harness pi --skill-only --update-skill` |
| 只移除 Pi 的 MCP，保留 Skill | `skypilot uninstall --harness pi --mcp-only` |
| 同時安裝到 Pi 和 Claude Code | `skypilot setup --harness pi,claude` |

安裝和解除安裝都能加上 `--mcp-only` 或 `--skill-only`。其他 MCP 客戶端請將命令設為 `skypilot`，參數設為 `mcp`。

**從舊版升級：** 逐一對要保留的工具重新執行上表的安裝指令。SkyPilot 會將指定工具未修改的舊版 Skill 改為共用，不會清理其他工具的目錄。可先加上 `--dry-run` 預覽。

不開聊天工具也能執行：

```powershell
skypilot run '讀出 Excel 的合計，填進記事本，不要存檔'
skypilot status
skypilot stop
```

## 讓 SkyPilot 自己操作

主 Agent 只需呼叫一次 `desktop_run`，交代目標與使用者原本的限制。例如：

```json
{"goal":"我已經在 EgoLite 打開 https://agentarium.geosense.tw/tools，幫我查看裡面有哪些工具。","apps":[{"app":"EgoLite"}]}
```

網址是起點。SkyPilot 能切換既有分頁、核對文件網址，再依目標繼續操作。若瀏覽器不支援原生綁定，模型可改看視窗的無障礙資訊或截圖。找不到頁面時，模型會收到原因，能再換方法。遠端任務請提供連線方式和主機名稱，避免誤用本機終端。

一般執行模式下，SkyPilot 的內部模型可以查詢並使用當前 Cua Driver 公告的所有工具。每項任務使用獨立連線，模型可沿用工作階段與元素參照。截圖與工具回條會交給設定的模型，請留意畫面、剪貼簿和應用程式中的敏感資料。規劃、固定 PID、純背景模式只提供受限視窗操作，不開放任意 Driver 呼叫。

原生工具會依目前驅動的規格檢查必填參數。只有唯讀的 `get_window_state` 和 `verify_state` 能沿用已確認且不衝突的視窗識別碼。若輸入結果不明，SkyPilot 會中止後續步驟，能確認原視窗時會先重新讀取，不會自動重送文字或按鍵。

模型每輸出一個完整的 JSON 動作，SkyPilot 就能執行，不必等整段串流結束。已知的連續動作可交給 Driver 一次執行；需要判讀結果時，回條和最新畫面會送回模型。主 Agent 可以用 `desktop_status` 查進度、`desktop_steer` 修正方向、`desktop_stop` 停止。已送出的輸入無法撤回。

## 減少來回與誤點

Windows 具名背景視窗會先嘗試一次取得畫面和 UI Automation（UIA）控制項。需要模型判斷時，可在模型讀圖的同時啟動即時預覽。快照不適用時，沿用即時畫面與控制項並行查詢。單螢幕的懸浮列也能直接找到唯一符合的具名程式。不必先開啟學習，也不需要本機 LLM 或獨立顯示卡。模型服務仍須支援 Responses API 圖片輸入。

單一目標的新任務若沒有自訂指示，且能從畫面與狀態完整判定結果，下列繁中要求可在本機完成。規劃模式不會送出輸入。無法確認唯一目標或完整結果時，會停下或交給一般模型處理。實測和限制見[跨應用程式對照](docs/adaptive-windows.md)。

| 可以這樣說 | 完成依據 |
|---|---|
| `在小算盤啟用「反函數」`、`取消勾選「預覽」`、`「預覽」是否已勾選？` | 同一視窗中唯一且可讀回的開關。已符合時不點擊，操作後要重新確認狀態。 |
| `切換到下一個分頁`、`切到上一個頁籤` | 同一排中只有一個選取項目，能確認相鄰目標，且選取狀態和畫面均改變。到邊界不會自行循環。 |
| `在記事本確認目前文件包含「會議紀錄」` | 同一份可讀的文字文件連續兩次找到指定內容。沒有讀到時不推論全文都沒有。 |
| `在訊息框輸入「明天再談」，不要送出`、`在搜尋框輸入「車票」，不要按 Enter` | 依可見欄位的用途辨識唯一空欄，驗證文字和畫面。內容不同的既有草稿會保留，截斷時不會重打或送出。 |
| `確認目前是否回到提示字元` | 在已綁定的本機終端機讀取單一可見輸入區末行兩次。不試打指令，看到提示字元也不代表上一個指令成功。 |
| `往下捲動`、`重新整理頁面` | 指定 ego-lite 工作區時，可直接核對同一分頁的捲動位置和文件識別。 |

- **控制項定位**：模型可以指定這一張畫面的元素編號，或用名稱核對點擊位置。輸入前重新檢查視窗、標題、控制項位置與狀態。目標移動、同名不明確或跟指令衝突時，不會猜測最接近的按鈕。沒有 UIA 資訊時使用一般截圖。
- **大視窗局部放大**：桌面程式首輪在大視窗找到單一具名目標時，嘗試把縮圖和原生解析度細節拼成一張圖。兩個區域都可定位。畫面不符、沒有省下傳輸量或無法裁切就傳原圖。純前景繪圖不套用。
- **直接切換分頁**：在單一具名背景視窗、沒有自訂指示的新任務中，可直接輸入 `切換到「詳細資料」分頁`。也可輸入 `依序切換到「一般」、「詳細資料」分頁。`。只有完整指令、所有目標唯一可選，且每次選取與最後一次重讀都符合預期，才可完全在本機完成。詢問操作方式、語音、規劃模式與其他複合要求不走這條捷徑。
- **直接填寫空欄位**　同樣條件下，可輸入 `在「縣市」欄位輸入「台北」，在「行政區」欄位輸入「北投」`。所有欄位都必須已顯示、名稱唯一、為空且可核對。每次輸入前會重讀目標，輸入後核對值與畫面，最後再讀一次全部欄位。這條捷徑不覆寫、不送出，也不會猜測尚未顯示的欄位在哪裡。
- **條件流程**：模型可一次要求依序切換最多 6 個分頁或樹狀項目，結尾可以包含具名空白欄位，例如 `在「縣市」欄位輸入「台北」，在「行政區」欄位輸入「北投」。`。最多 4 欄，連同導覽合計最多 6 步。逐欄使用最新 UIA 欄位識別碼，核對回條、值與畫面，拒絕密碼欄、覆寫和送出。每步用新畫面及目前的控制項確認；不符合就中止剩餘步驟，不會把它當成鍵盤巨集照放。在同一段模型輸出中已收到的游標移動或選取文字可共用一次前景操作，最多 6 組按鍵。送出、剪貼簿和視窗切換不適用。
- **數字讀回**：如果只想讀取點擊後某個標籤旁的整數，請在要求中指明標籤。模型可以要求 SkyPilot 比對更新前後的 UIA 靜態文字、Windows 內建 OCR 與再次觀察的畫面。結果唯一且一致才能直接回答。OCR 透過 Windows PowerShell 在記憶體中讀取目標視窗畫面，不執行模型提供的指令。不支援、辨識不一致或逾時會回到視覺判斷，不會重按。
- **傳輸**：預設繼續使用 HTTP + SSE。支援 [Responses WebSocket](https://developers.openai.com/api/docs/guides/websocket-mode) 的服務可在啟動桌面程式或 MCP 前設定 `$env:SKYPILOT_TRANSPORT = 'websocket'`，每項任務獨立連線。握手失敗會改回 HTTP。仍使用 `store:false` 和單張最新畫面，不依賴伺服器保存歷史。移除變數後重新啟動即可還原。

## 本機操作記憶（選用）

在「設定 → 操作記憶」開啟「記住導覽路徑與操作方式」，或執行 `skypilot memory on`。預設關閉。舊版已開啟導覽記憶的使用者會沿用同一個開關。使用 Node.js 內建 SQLite，仍需設定支援圖片的模型服務。

「各程式的操作方式」只比較當下允許的方法。開關可直接操作元件或定位點選，Windows 分頁可用快照或即時畫面定位。系統按程式和控制項區分，對共用視窗宿主加入標題指紋，在可辨識的網頁加入來源指紋。只參考最近 30 天的結果。狀態持續未變會降低該方法的優先順序，回條遺失、目標消失或身分不明則不拿來學習。記憶不會授權前景操作。

「導覽路徑」另有以下限制。

- 適用於 Windows 的單一具名背景視窗。第一次依照模型指示操作，只有可唯一辨識、只提供選取動作的 UIA 分頁或樹狀項目，才會在選取狀態、畫面變化與最終結果都確認後記住。每條路徑最多 6 步。
- 再次提出相同要求時，比對程式、視窗標題、自訂指示與起始狀態。每一步都重新定位、檢查畫面、驗證選取結果，最後仍由模型看新畫面回答。失敗的路徑停用，之後可重新學習。一般按鈕、輸入、快捷鍵、送出、付款和刪除不會錄成巨集。
- 明確引用欄名與文字的表單，完整驗證後只記住如何到達該頁。下次欄名和順序一致、程式與起始狀態相符時，可重用導覽，逐一輸入新要求的值並重讀；不儲存欄位值。終端排查不學習或重播指令。
- 換了說法不會直接重播。模型可以要求前往這次指令明確提到的目的地，從同一程式、視窗及自訂指示下的已驗證步驟尋找最短路徑。遇到矛盾的狀態轉換不採用；忘記路徑也會移除它提供的關聯。
- 沒有完整 UIA 資訊、跨視窗、前景、語音、接續對話、修正指令或資料庫不可用時，回到一般視覺流程。舊版 Cua Driver 讀不到結構化資料時可更新至 0.84.0 或更新版。
- 設定頁可分別查看及忘記個別路徑和操作方式。`skypilot memory list` 列出兩份清單。`skypilot memory forget 3` 移除路徑 3，`skypilot memory forget-method 3` 移除方式 3。`skypilot memory off` 停用但保留資料，`skypilot memory clear` 清空兩者而不改變開關。
- `%USERPROFILE%\.skypilot\navigation.sqlite` 記錄程式名稱、加鹽指紋、步驟關聯、操作方式、次數與時間，各保留最多 256 筆。不保存畫面、座標、原始網址、視窗標題原文、控制項標籤、輸入內容或模型回答。請保護你的使用者資料夾。

### 在 Windows 比較導覽效能

[Freefall 與 SkyPilot 的 Windows 實測](docs/freefall-windows.md) 分開量測常駐 MCP 與每次啟動 CLI 的第一個實際動作和完成時間，附測試方式、樣本數及限制。

從原始碼目錄依序執行以下指令。每組測試開啟 6 次獨立視窗，交替交換分頁位置，從事件確認選取順序。測試使用獨立資料夾、真實 Cua Driver，以及每次固定延遲 350 ms 的本機模擬模型端點，不會上傳畫面或使用 API 金鑰。

```powershell
npm run build
node test/navigation.mjs baseline
node test/navigation.mjs adaptive
```

比較 `e2e-report/baseline.json` 和 `e2e-report/adaptive.json` 的 `requests`、`imageBytes`、`modelMs` 及 `elapsedMs`。後者第 1 次學習、第 2–6 次重用。測試視窗的截圖同樣存在 `e2e-report/`，不會加入 Git。

每次任務的 `metrics.samples` 保留最近 32 個請求的時間點：`startMs` 從任務開始起算，其餘為發出該請求後的毫秒數，包括 HTTP 回應標頭 `headersMs`、首段文字 `firstTextMs`、第一個可解析步驟 `validStepMs` 與第一次準備輸入 `firstInputMs`。UIA 與截圖時間有重疊，不能將所有欄位相加。`imageBytes` 是編碼成 Base64 前的圖片大小，不是模型帳單。

**串流及分頁驗收**：`node --test test/native-tools.test.mjs` 驗證 HTTP 及 WebSocket 的執行時機。Windows 桌面閒置時，用 `node test/existing-page.mjs` 在隔離 Chrome 設定檔核對兩個本機分頁。加 `--live` 會使用設定的模型並產生 API 用量；加 `--live --native` 另要求模型透過 Cua 無障礙資訊讀取隨機編號。

**額外驗收**：`node test/native.mjs` 僅切換 Windows 滑鼠與音效內容的分頁；`node test/profile.mjs` 重開六次隔離表單、更換值並核對結果。`node test/terminal.mjs` 會借用鍵盤，在獨立 cmd 視窗執行 ver，並在不連網的 Chromium 畫布模擬輸入延遲、掉字、忙碌、重複與錯誤指令。請在電腦閒置時依序執行。結果寫入 `e2e-report/`。`terminalSubmissions`、`terminalReady`、`terminalReadback` 與 `terminalWaitMs` 分別記錄按 Enter 的嘗試次數、確認提示字元回來的次數、最後的核對方式與等待時間。不記錄命令內容。

**實際雲端測試（會產生 API 費用）**：`.\node_modules\electron\dist\electron.exe test\terminal-cloud.mjs --live` 只把離線模擬終端交給現有模型，核對一次 uptime 及回報天數；加上 `--direct` 可測試已知提示字元的捷徑。一般按鈕測試：確認桌面模型設定後，從已完成建置且已下載 Electron 的目錄執行 `.\node_modules\electron\dist\electron.exe test\cloud.mjs --live`。測試只傳送隔離按鈕視窗，每次只允許一次背景點擊，從實際視窗事件核對隨機數字。加上 `--tabs` 可改測分頁切換（本機驗證成功時不發出模型請求），`--pixels-only` 用於停用語意定位及自動讀回的傳輸對照，`--low` 可測試低推理強度。預設 4 次結果與耗時會寫入 `e2e-report/cloud.json`，不記錄金鑰、任務畫面及模型回答。

### 桌面操作驗收

在 Windows 的測試桌面閒置時，先執行 `npm run build`，再逐一執行以下測試。過程會開啟獨立視窗並短暫使用滑鼠與鍵盤。測試專用截圖及報告位於 `e2e-report/window-reuse/`。

| 指令 | 驗收內容 |
| --- | --- |
| `node test/window-engine.mjs` | 重用與切換同程式多個視窗、最小化還原、反覆切換選項、連續拖曳、回條遺失 |
| `node test/shell-workflows.mjs --cmd` | CMD 篩選、重新導向、迴圈與條件 |
| `node test/shell-workflows.mjs --ps` 或 `--wt` | PowerShell 或 Windows Terminal 中的 CSV、JSON、中文路徑、互動問答與多行輸入 |
| `node test/project-shell.mjs --fallback` | 在暫存資料夾以普通滑鼠及鍵盤接續失敗的終端輔助，結果寫到 `e2e-report/terminal-fallback.json` |
| `.\node_modules\electron\dist\electron.exe test\paint.mjs --strokes` | 以新建白底圖片核對三筆落筆。換成 `--miss` 測試空白畫布，`--recover` 測試重新定位。已有小畫家視窗時會停止 |

真實模型驗收需要現有的 Responses 模型設定，會產生 API 用量。用 Electron 執行 `test/paint.mjs --live` 或 `test/shell-workflows.mjs --live`，只傳送專用測試視窗的畫面。其餘上述測試使用本機模擬回覆。

## 隱私

- 完全在本機核對完成的指令不需要模型推論。需要模型判斷時，設定的模型服務會收到指示、畫面及操作結果。視覺捷徑只提供篩選過的控制項提示。模型直接呼叫 Cua 工具時，結果可能包含視窗標題、網址、無障礙樹、欄位值或剪貼簿內容。閒置時不擷取畫面。
- SkyPilot 不會把一般任務的截圖與語音保留在操作記憶。指定 ego-lite 工作區的視覺操作會使用暫存 PNG，讀取後清理，強制中斷程式有可能留下暫存檔。使用者要求的錄製、匯出等操作則依 Driver 的行為處理。
- 執行前請先關閉不想讓模型看到的內容。

## 限制

- 反應速度取決於你的模型服務。Skydive 使用專屬的即時影音串流模型，SkyPilot 則在需要模型判斷時傳送最新觀察（文字或附圖），一次串流回覆可執行多步。已驗證的本機導覽步驟能減少模型請求。
- 桌面程式目前只支援 Windows。macOS 與 Linux 可以使用命令列與 MCP，操作 Cua Driver 支援的視窗。
- Windows 不允許一般程式操作以系統管理員身分執行的視窗，也不允許操作鎖定畫面。這種視窗在最前面時，請先把它最小化，再請 SkyPilot 繼續。

## 疑難排解

**SkyPilot 沒有反應或顯示錯誤。** 執行 `skypilot doctor`，它會檢查 Cua Driver、模型設定與桌面程式，不會擷取畫面。

**想要更快。** 在「設定 → 操作」將動作速度改成「快速」。其餘時間大多在等模型回覆，可以更換模型名稱，再按「儲存並測試連線」比較回應時間。

**快捷鍵沒有作用。** 可能被其他程式佔用。到「設定」換一組。

**找不到 skypilot 指令。** 重新開啟 PowerShell。使用 NVM 時，請切換到安裝時的 Node.js 版本。

**升級。** 先執行 `skypilot app --quit`，再重複安裝步驟。

**移除整個 SkyPilot。** 先按上表逐一解除已安裝的 AI 工具整合，再執行 `skypilot app --quit` 和 `npm uninstall -g skypilot-cua`，然後刪除 `%USERPROFILE%\.skypilot`，以及開始功能表中的 SkyPilot。

## 授權

[MIT](LICENSE) · Copyright © 2026 mkioutcc

語音辨識使用 [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) 與 [Paraformer](https://www.modelscope.cn/models/damo/speech_paraformer_asr_nat-zh-cn-16k-common-vocab8404-online/summary)。SkyPilot 是獨立專案，與 OpenAI 無關。
