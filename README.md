# HHC LINE Harness

獨立的新群組 LINE Bot，目前依計畫進行本機實作。已有持久化事件收錄、群組預覽／確認／單次 Reply 公告、附件保存與 staged publication、即時來源檢查、LINE 群員下載，以及撤回與到期清理。網站接續、Presenter 相容、搜尋及單 Agent 已完成本機實作；稽核、保留與還原已有本機驗證；**尚不可接管真實 webhook**。

API 與 worker 分開啟動。PostgreSQL 保存唯一工作真相；Azure Queue 僅攜帶 opaque job ID，用於喚醒 worker。原件 bytes 由 Asset 管理；source deadline 固定為 LINE 發布後 90 天。附件不掃描、不轉檔，不標成 clean；API 只支援 Reply，沒有 Push。

## 本機檢查

Node.js 26.15.1 LTS、pnpm 11.25.0。使用本任務獨立的 PostgreSQL 測試資料庫，名稱以 `_test` 結尾；測試使用各自 schema，禁止連接正式或舊 Bot DB。

```sh
pnpm install --frozen-lockfile
# 明確匯出 TEST_DATABASE_URL；整合檢查不得默默略過 DB：
REQUIRE_POSTGRES_TESTS=true pnpm test
pnpm typecheck
pnpm format:check
pnpm build
pnpm audit --prod
```

`pnpm migrate` 使用明確的 `DATABASE_URL`，交易式執行 migrations 並檢查既有 checksum。它不會開啟 runtime；API 也不會自動遷移或讀 `.env`。

## CI 與正式發布

PR CI 完整測試、建置及掃描映像後，保留該次不可變映像封存七天。
正式發布核對已合併 main 的原始碼樹、完整 CI 成功紀錄及 GitHub 簽署的映像證明（精確來源 ref 與 commit），再晉升同一映像，
原有應用程式、Migration、Worker 與群組 admission 驗收順序不變。部署收據另保存 main 與 CI 來源、run、artifact ID 和實際映像摘要，供後續回復查核。
若合併來源未經完整 CI 或封存過期，先獨立在 main 執行 CI，再發布相同提交。

## 程序與設定

`pnpm start` 預設僅啟動關閉收錄的 API：需要 `DATABASE_URL`、`LINE_CHANNEL_SECRET`，監聽 `127.0.0.1:3000`。可明確設定 `HOST=0.0.0.0` 供容器使用。`GET /healthz` 是 liveness；`GET /readyz` 是 DB／runtime readiness。合法空 webhook 回 200，未配置 runtime 的非空 webhook 回 503。

`HARNESS_ENABLED=true` 才組裝完整 runtime；還需要 [.env.example](.env.example) 列出的獨立服務設定與 Asset version-2 policy。資料庫仍預設 `closed`，必須通過外部部署與還原 gates 才能另行開啟。本次工作沒有設定正式 credential、開啟 DB 或切換 webhook。

`pnpm worker` 使用獨立 `LINE_DOWNLOAD_ACCESS_TOKEN`、Asset workload credential 與 queue managed identity，不需要 Account、Reply encryption 或 API Reply credential。收到有效喚醒後，若佇列訊息尚未送達，會繼續領取已就緒的工作，優先保存有下載期限的附件，再接續發布。每次執行最多 100 輪、最長 10 分鐘，PG lease 決定實際工作。API 常駐負責來源 callback、互動、wake dispatcher 與到期掃描。Queue/scaler、最小副本與權限設定需另行部署驗收。

`pnpm check:asset` 只查指定 `ASSET_API_ORIGIN`／`ASSET_WORKLOAD_AUDIENCE`／`AZURE_CLIENT_ID` 的新 pair policy；`source_ready` 僅證明該契約相容，不表示整體 production readiness。此檢查需在綁定該 managed identity 的環境執行。API／worker 各以自己的指定身分取得目前有效的 Asset token，由 SDK 快取並更新；正式設定不使用固定 token，也不回退到開發者登入。所有外部 client 使用明確目的地；測試以替身取代 LINE、Asset 與 queue。

## 實作與交付邊界

- [順序實作計畫](docs/implementation-20261112.md)
- [持久入口與群組註冊](docs/durable-entry.md)
- [來源 worker 與存取契約](docs/source-worker.md)
- [首批歷史紀錄](docs/batch-01.md)
- [保留的五份原始計畫](docs/plans/)

原始計畫維持 byte-identical。獨立 public repository（依 2026-11-13 決定）、[應用 PR #1](https://github.com/HallelujahHomeChurch/hhc-line-harness/pull/1) 與 PR CI 已建立；跨 repository 的修正與獨立顧問審查見 [審查紀錄](docs/review-rounds-20261113.md)。PR／CI 不代表 merge、release 或真實 LINE／Azure Queue／手機／付費模型驗收。合併與發布由後續協調 session 依依賴順序執行；舊 Bot 封存須等切換驗收、責任移交及 rollback 窗口結束。

搜尋、擷取、群組領取、LIFF 與對話重設契約見 [搜尋與對話](docs/search-conversations.md)。`LINE_LIFF_ID` 預設未設定；真實 LINE Console 與部署設定仍需外部驗收授權。手機頁本機驗證使用 `pnpm test:web`，測試會攔截所有外部連線。

Agent、預算、Admin 私聊及文字向量版本的設定與本機驗證邊界見 [Agent runtime](docs/agent-runtime.md)。所有模型功能預設關閉；付費模型與實際部署仍待外部驗收。

Audit delivery, status, retry/dead-letter handling and existing Monitor alert adoption: [operations](docs/operations.md). Saved group drafts are audited separately from final activation; export never counts as confirmed alert delivery.

保留、備份還原與相容交付契約見 [Recovery and release](docs/recovery-release.md)。

舊來源 manifest、單一寫入者交接及退役阻擋條件見 [Cutover and retirement](docs/cutover-retirement.md)。所有證據仍須由實際 owner 驗收，本機工具不執行 webhook 切換或外部刪除。

## 福音車與場地預約帳號

`booking-vehicle` 與 `booking-venue` 各有專屬官方帳號、群組、回覆權杖及資源範圍。預設關閉，可分別啟用。成員在指定群組 @預約助手 查空檔或發起預約。Operations 明確標為可公開的資源可在群內顯示名稱與空檔，其中免審且無須驗信的資源可在群內預覽、確認送件並收到一般收件回覆。受限或未標示可公開的資源，由本人主動私訊同一官方帳號接續原問題、確認送件與查看收據。本人紀錄、取消、改期、需審申請及驗信也在本人私訊辦理。群內顯示三十分鐘有效的專屬指令。確認按鈕有效十分鐘。管理員在 Admin Console 審核，Operations 負責寄送審核通知信。

在指定車輛群組提及預約助手並輸入「我要還車」或「我要還福音車」，助手會回覆「我的申請」網址。借用人登入個人頁面或完成訪客身分驗證後，即可選擇借單、填寫車況與附上照片。

成員也可詢問某段時間有哪些車可借。群組提供本人私訊接續指令，福音車助手以原群組允許且本人有資格的車輛查詢整段時間。部分資料暫時無法取得時會提示重查。查詢不建立預約；本人選定車輛、用途並確認後才送件。

1. 管理員先在 Operations 設定資源類別、審核、資格及各 profile 的資源允許清單。
2. 在 production 環境的 `LINE_RUNTIME_IDENTITIES_B64` 機密內，使用單行 Base64 編碼完整身分設定 JSON。請勿使用公開的 Actions 變數。身分設定分別包含 `BOOKING_VEHICLE_CONFIG` 或 `BOOKING_VENUE_CONFIG` 的 JSON 字串。每個物件包含 `channelId`（Messaging Channel 數字 ID）、`botId`（destination user ID）、`loginChannelId`、選填 `liffId`，以及 `groups`。群組以 LINE group ID 為鍵，值為 Operations 資源 key 陣列。同一群組應只邀請一個官方帳號。設定重複群組或和已註冊的其他帳號撞群時啟動會拒絕。服務只收指定群組明確呼叫、預約按鈕、必要的群組生命週期與本人私訊指令。
3. 為每個啟用 profile 在 `RUNTIME_SECRET_URIS` 綁定版本化 `booking-vehicle-channel-secret` 與 `booking-vehicle-access-token` 或對應 `booking-venue-*`。Relay 的 signing secret 必須指向同一 Key Vault 版本；回覆權杖只提供給該 Harness profile。Operations 共用的 `operations-booking-token` 必須固定到服務端的 `operations-harness-private-token` 版本。核對所屬 Provider，Messaging、Login 與既有教會帳號 LINE 綁定必須在同一 Provider。啟用各帳號前，逐一以管理介面核對 Provider 資料，並確認測試會員在對應 Messaging 與 Login channel 的識別碼一致。
4. 先啟用 Operations 契約與 Account 綁定、Gateway 及預約前端，再配置各自的 webhook。可選 LIFF endpoint 為 `https://booking.alive.org.tw/liff/vehicle` 或 `https://booking.alive.org.tw/liff/venue`，測試帳號對應同一路徑的 `booking-test.alive.org.tw`。前端以該 Login channel 的 ID token 與本人群組 context 呼叫同源 `POST /api/line/booking/{profile}/liff/{action}`。驗證、查詢、送件與異動全都在後端重新檢查群組與綁定。通知信箱及驗證碼只在本人入口處理。沒有 LIFF 的人可在本帳號私訊貼上指令，透過既有綁定、逐筆驗信、預覽及二次確認完成申請。

LLM 只取得本次請求與獲准的資源名稱和 key。預約群組不典藏附件、建立一般搜尋工作或推播審核結果。移除群組或單一 profile 前停用相應 relay，保留舊群組的僅預約標記。回復時先核對目前綁定及群組成員，在相應測試群組重驗簽章、收件、時段、送件、結果與取消，再由管理員決定啟用。

預約管道以各環境的固定 Account、Operations 私有端點及對應的公開 Account 綁定頁與 LIFF 網域運作。正式與測試服務的來源必須成對配置。群員可在本人私訊按「下一頁預約」查看更早的紀錄，並使用完整預約編號取消或改期。LIFF 的 `status` 接受上一頁回覆的 `nextCursor` 作為 `cursor`，或以單一 `reservationId` 查本人的指定紀錄。

### Vehicle standby group check

On the single private API replica only, a container operator may use
`node dist/src/tools/vehicle-proof.js start` to arm one five-minute check.
Use a private console. Enable delivery briefly only after authorization and send
the approved group text `腓利連線驗證 <code>（無需回覆）` once. Verify delivery
is disabled again. Pipe the operator command with `read` in place of `start`
directly to the protected verifier. Never include its output in logs or tickets.
Check the official group summary, membership and existing registrations before
considering a separately reviewed single-group scope. Use `clear` even if the
check fails. A restart or expiry discards the result. The private socket accepts
no network traffic. The check never grants access, processes other messages,
writes bookings, or sends replies.

For a closed vehicle pilot while LINE Login is in development, set
`privateOnly: true` on the reviewed single-group profile. Keep the existing
`liffId` for identity checks. The channel suppresses LIFF actions and routes,
and keeps private chat continuation. Omit this flag on standby and venue
profiles. Changes to this flag require a new exact scope digest.

In the vehicle-only private pilot the group reply opens the verified official
account chat with a prefilled continuation. Send it to resume within 30 minutes.
This does not confirm a booking. Without the button, privately send
「繼續預約」 or 「我要預約 車名 日期 時段 用途」. With multiple requests, add the
R- reference after the command. References select only the sender's eligible
context. The normal membership, binding, source and confirmation checks still
apply. If bot identity cannot be verified, no link is offered.

### 小哈租車專群

經核准移交的單一群組中，已綁定且有借用資格的成員可傳「小哈 預約大白 12 月 22 日 10:00 到 11:00」。預覽顯示台灣時間，省略用途時顯示預設用途「教會用車」。自填用途不會由機器人重述，但原訊息對群友可見，請避免敏感資訊。發起人須在十分鐘內點「確認送出」。查詢空檔不會建立借單。帳號連結請私訊小哈「綁定」，個人紀錄與歸還請至「我的申請」。

The application-only transfer requires the prior private pilot digest and a second
`helper_vehicle_sha256` matching the Operations scope. Hash the UTF-8 string
formed by joining `helper-vehicle-v1`, helper channel, group and resource key with
a colon. Never log the source values. Confirm the Operations release first.
The new API gets only the scoped helper configuration, without the former
vehicle credentials. Retain the previous app secret slots while the old revision drains.
Verify the signed join before testing a preview. Check the active booking-only
group and zero general sources. A rollback after membership changes requires
restoring a working LINE identity and a new join. Retiring the former account
permanently removes that option. Keep Login and LIFF separate.

### 小哈的 LINE 預約頁

在已核准的租車群輸入「小哈 預約行事曆」或「小哈 我的預約」，由本人開啟 30 分鐘內有效的入口。連結不保留時段。直接指定車名、日期和時間仍使用群內確認，還車與照片在登入後的個人頁面處理。

Configure a separate booking LIFF under the existing helper Login channel with
the openid scope and the booking site's vehicle endpoint. Keep LINE_LIFF_ID
for private search. Publish the booking frontend first. During application-only
release supply helper_vehicle_liff_id together with both existing vehicle scope
digests. Only the helper API receives this public ID. There is no additional
webhook. The server verifies the Login audience, LINE actor, active membership,
group revision, resource scope and current Account binding. A blank booking ID
on the pre-launch baseline keeps the entry closed. Retain the reviewed
configuration for baseline verification on later releases.

### 小哈的用車對話

在已核准的單車群組，輸入「小哈，幫我預約週六上午11點到下午2點」即可查詢和預覽。也可先說「小哈，幫我預約週六」，收到追問後，發起人直接回「上午11點到下午2點」即可。新需求和預覽結束後的查詢請再叫「小哈」或標註小哈。簡短日期、時段用台灣時間解析，其他語句由預約專用模型擷取資訊。模型不接收歷史聊天或本人借單。日期或時間不清楚時請補充，系統不代替確認。

一般群與租車群共用追問歸屬、引用與結束對話的判斷。租車群另限制為當次缺少的日期或時間，不會將一般群聊或附件交給模型、搜尋或典藏。其他人的回答、引用其他訊息、過期或已撤回的追問都不會自動接話。本人可以引用小哈最新的追問，LINE 未回傳可核對的訊息編號時請直接回答。「不用了」會結束本人的追問，不會取消借單。若本人同時在跟群友談時間，請引用群友的訊息，避免剛好符合追問的時段被當成回答。只有本人按下確認按鈕才會送出。

每次追問有效五分鐘，最多三次。只接續本人在原群組最近一則已送達的追問，檢查群籍、群組版本、綁定版本與撤回狀態。以加密欄位短暫保留已知時間、動作與明示的用途，不建立一般群組對話或搜尋來源。新問題會取代未完成的追問，已發出的確認卡仍有自己的期限。

「小哈，我之前有預約嗎」可查看本人紀錄。「小哈，我想改期到下週六上午9點到中午12點」會引導本人選擇原借單，核對新時段及確認。群組只收到通用入口，時段重疊時不透露借用者。本人開啟後由 status 取得已授權的借單和選用的 vehicleWindow 提示，overlap 標出相符紀錄，reschedule 預填新時間。仍以 Operations 最後送件時的版本、資格與衝突檢查為準。

### 私有 AI 服務（選用）

只在通過獨立驗收後才提供 `HHC_AI_URL`（無尾斜線的私有 HTTPS origin）及 `HHC_AI_LINE_TOKEN`（LINE 專屬服務憑證）。啟用時，群組 Agent 及預約解讀均透過 POST /priv/v1/line/responses，保留現有 AGENT_ENABLED、模型、Azure 部署名稱與費率快照。向量查詢和索引工作使用獨立的 HHC_AI_EMBEDDING_TOKEN，呼叫 POST /priv/v1/embedding/embeddings。不得保留供應商金鑰、代理或 Azure 推論端點。私有設定不完整時拒絕啟動。

切換前暫停向量工作並排空。對話沿用 application-only 的單一健康版本切換及舊版本排空檢查，保留舊版回復所需的憑證。僅在核准的切換作業將 RUNTIME_SECRET_URIS 的 openai-key、openai-proxy 換為 ai-line-token、ai-embedding-token 固定版本參照。先驗證新舊模型的向量空間與費率相符。新版本 shared-text-embedding-3-small-v1 須完成回填、評估及明確啟用，禁止覆寫舊索引。新版本尚未啟用時保持文字搜尋。首次切換或反向回復前，AI_BASE_BINDINGS 必須固定原映像 image 及原本兩筆版本參照 slots。僅限 application-only 流程已核准的基準摘要，候選版與部分完成的重試仍按新設定驗證。切換期間 API 保留舊版兩筆參照與讀取身分，核准 AI_BASE_BINDINGS 代表同意於發版前預演並僅將已釘選的舊向量排程改為 Manual（並行及完成數各一、移除排程設定），停止手動觸發並排空舊工作。切換、清理與反向回復都要驗證此狀態，候選版才恢復排程。先確認舊版完全排空且不再依賴舊祕密，再以已完成切換的映像作為核准基準，保留原 slots 並設 cleanup 為 true，另次審查移除過渡參照。驗收後清空 AI_BASE_BINDINGS。清理前反向回復時，核准基準的 slots 填現行組，retained 填仍保留且與回復目標完全相符的另一組。若舊索引已退役，先退回文字搜尋，以新版本重建、評估和啟用，禁止重新使用退役版本。原生身分仍供資產等操作使用，切換驗收後另案撤銷舊模型和金鑰權限。

私有模式由 hhc-ai-api 共用額度並判斷是否轉 Azure。LINE 不因一般限流、網路或 5xx 另行重試。LINE 仍核對每次工具權限與本地預算，按私有服務的實際供應商結算。未知結果保留預留額，與共用帳本對帳時不可合計兩邊費用。

LINE 只接受已確認 OpenAI 額度耗盡且未計費的續行通知。送 Azure 前重新確認授權、工作期限及每回合最多四次呼叫，將同一筆預留轉入 Azure。續行須於十秒內沿用相同請求識別與內容，僅能成功一次。補值後下一次新請求再從 OpenAI 開始。

索引工作在首次送出和 Azure 續行前重新查驗來源。送出前先將該批次 available_at 標為 infinity。若回應遺失或程序中斷，同一批次不會因租約到期而自動重送。核帳時檢查非 ready 且 available_at 非有限值的工作。確認對帳結果、原始來源仍有效、無執行中工作後，才可在另行核准的維護操作中依來源、版本、fence 與批次進度精確解除暫停。不得批次清除未知用量。

### 035 維護入場與應用程式發布

現行基準為 Release Harness 52677522752（c148e67）。只允許 serving、application_only、file_writes_live 同時啟用，booking_expand_034 關閉，沿用原有兩份車輛範圍摘要及小哈 LIFF。每階段獨立核准，只用已合併 main 的 Release Harness。三次必須是同一提交、CI artifact 與不可變映像。開始前確認備份、低流量時段、相容的 recovery 收據、035 ledger 與回復責任，禁止同時修改資源或操作維護 session。

1. promote-preview 不填 previous_run。會寫入 ACR 並檢查 Gateway 檔案路由的未登入拒絕結果。對 migrate、API、worker、embedding 逐一執行 What-If，僅接受既有資源的映像變更。無部署、Job 啟動或資料庫操作。保存四份預覽、晉升收據及成功 run ID。
2. expand-035 指定上一步的成功 run ID。只更新 Manual migrate Job 至新映像，常駐命令仍為 verify-applied。只對單次執行覆寫 maintenance-expand-035，核對執行內容，正式 ledger 應已套用 035，核對 checksum 後跳過既有 SQL，再跑 verify-applied。若基準不符、鎖衝突或結果不明，停止並核對執行記錄與 ledger。
3. application 指定 expand-035 成功 run ID。先核對 035，才依序更換 API、worker、embedding，確認健康、流量、舊副本和 dispatcher 排空。此階段影響服務流量。上述步驟均不改 Webhook 或啟動維護。

回復預覽的 rollback 欄是預定映像。保留 035 與新 verifier，三個服務端資源才以 52677522752 為相容回復目標。CI 以該版原始碼測試跨版事件去重、稽核和 recovery。未實際執行反向部署。已有維護 session 時先由相容工具完成或依 recovery 手冊處理。

工作流程將現有 AI_BASE_BINDINGS 讀為 RETAINED_AI_CATALOG。原直接供應商映像僅用來辨識參照來源，不得作為執行基準。保留 API 目錄內的兩筆舊參照，容器只綁定共用服務，向量排程照常。此版不執行前節的切換、反向切換或清理，這些操作須另案審查。

失敗時先核對實際流量、所有副本及執行中的 Job。若候選 API 啟動失敗，須由健康基準承接全部流量，確認失敗版本已終止，僅重跑同一次發布的失敗步驟，沿用已發布的摘要。若已接流量或狀態不符，停止重試，依實際混合版本及最後健康的相容映像另提回復 PR，重新預演並核准。不得降級資料庫、改 admission、切換 webhook 或直接恢復舊供應商。

## 共用投影機 MCP

主 LINE Harness 可選擇接上已驗證的 HHC-Drive projector MCP。`HHC_PROJECTOR_CONFIG` 未配置時停用。設定由既有保管庫版本化的 `projector-config` 秘密注入，內容為固定 HTTPS `/mcp` endpoint、read/control 專用權杖及 TLS CA；禁止把正式值提交到 Git。其他 LINE 頻道、預約與 AI 推論繼續使用原有設定。

全域管理員在既有 LINE 群組管理的「投影機操作權限」設定個別群組。群組開放後，未授權同工直接向小哈提出投影機要求會進入待授權名單，再由全域 Admin 授予或撤回該群組、該 LINE 身分的操作權。LINE 同工不需要 AI Chat 帳號。查詢可直接回覆，開關機、訊源或影音 mute 須由原發起人按確認；只讀當次狀態、不補送未知結果。例：「小哈，查詢兩台投影機狀態」、「小哈，請幫我關掉中投影機」、「小哈，將左投影機切換到 HDMI2」、「小哈，解除中投影機的 mute」。

先以既有 `release-closed` 流程完成 036 additive 遷移及 application-only 上版，**首次映像上版保持 projector-config 不存在、PROJECTOR_CONFIG_ACTIVE 不開啟**。主線與投影機 MCP 驗收後才將專用設定引用加入既有 `RUNTIME_SECRET_URIS`，使用 `projector-config.yml` 的 exact application receipt 做 config-only 預覽，核准摘要後才 apply。回復只移除 env binding，排空舊 revision 後保留 app-wide secret，避免中途切斷舊副本認證。驗收成功後將受保護 `PROJECTOR_CONFIG_ACTIVE` 更新為實際啟停狀態，再進行未來 image-only 發布。沒有新增 Azure 計算資源或資料庫服務。
