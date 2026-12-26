# Torquetum API

繁體中文 · [English](README.en.md)

Torquetum 的本機 HTTP API 提供專案配對、狀態查詢和 Asterism 幾何交換。本儲存庫包含 V0.0 的 OpenAPI 契約、Geometry Collection 的 JSON Schema，以及 Torquetum 用來提供 API 的 Rust 與 TypeScript 實作。外部程式透過 HTTP 連線至執行中的 Torquetum 專案。 [OpenAPI 契約](contracts/openapi.yaml) · [Geometry Collection Schema](contracts/geometry-collection.schema.json) · [Grasshopper 外掛 Nuncius](https://github.com/Avery320/nuncius)

外部程式將來源幾何轉成 Geometry Collection，再用配對取得的授權送到專案中的交換 ID。Torquetum 驗證後暫存資料，由接收端按 **Read** 取用。 [幾何格式](#幾何格式)

## API 一覽

| 方法 | 路徑 | 用途 |
| --- | --- | --- |
| `POST` | `/v0.0/pair` | 用一次性邀請或已記住的憑證取得專案的 `accessToken`。 |
| `GET` | `/v0.0/project` | 查詢專案身分、讀寫權限、交換就緒狀態與傳輸上限。 |
| `PUT` | `/v0.0/asterism/inputs/{id}` | 將整棵幾何資料樹送到指定 Input，等待 Asterism 按 Read。受理後回傳回執位置。 |
| `GET` | `/v0.0/requests/{requestId}` | 使用原寫入授權，查詢回執為 `pending`、`committed` 或 `rejected`。 |
| `GET` | `/v0.0/asterism/outputs/{id}` | 取得待收的 Collection 與其 ETag。 |
| `DELETE` | `/v0.0/asterism/outputs/{id}` | 接管 Collection 後，用 `If-Match` 確認並清除該版。 |

## 快速開始

在與用戶端相同的電腦上，啟動支援 V0.0 的 Torquetum Desktop 或本機 Web（由 `torquetum-server` 提供），並在 Studio 開啟專案。送入與讀取共用同一組配對授權，可依需要各自使用。

- **送入**時，先選定 ID，之後在 Asterism 用同 ID 的 **Geometry Input** 接收。 [送入幾何](#送入幾何)
- **只讀取**時，在 **Exchange** 新增 **Geometry Output** 並接上要提供的幾何。 [讀取幾何](#讀取幾何)

Input 和 Output 的 ID 可各自設定，支援英文字母、數字、連字號和底線，區分大小寫並在各自方向中保持唯一。

下列命令使用 `curl`、Python 3 和儲存庫內的樣本。請在同一個終端機中執行。

```sh
git clone https://github.com/Avery320/torquetum-api.git
cd torquetum-api
```

### 配對

在專案的 **Project Settings → External Connections** 點選 **Pairing code** 旁的 **Copy**。將 `TORAPI.` 後面的內容以無填充 base64url 解碼為 UTF-8 JSON，取出 `endpoint` 和 `invite`。所有請求都使用該 `endpoint`，格式為 `http://127.0.0.1:<port>`。配對碼限用一次，到期或授權失效時可複製新碼。 [配對碼解碼實作](examples/python/asterism-exchange-smoke.py)

用解出的實際值取代下列網址和 `<invite>`，再從成功回應取得 `accessToken`。 [配對請求與回應樣本](fixtures/connection.json)

```sh
tor_endpoint='http://127.0.0.1:44555'
curl --noproxy '*' -sS "$tor_endpoint/v0.0/pair" \
  -H 'Content-Type: application/json' \
  --data '{"credential":"<invite>","clientName":"Geometry example"}'
```

將 `tor_token` 填成實際的 `accessToken`。後續送入或讀取皆可使用這組授權。用 `GET /v0.0/project` 可查詢 `canRead`、`canWrite`、`availabilityReason`、支援類型 `kinds` 和傳輸上限 `limits`。若狀態為 `PROJECT_NOT_RUNNING`，請先在 Studio 開啟該專案。

```sh
tor_token='<accessToken>'
curl --noproxy '*' -sS "$tor_endpoint/v0.0/project" \
  -H "Authorization: Bearer $tor_token"
```

原生客戶端需直接連線，並關閉重新導向、代理伺服器和 Cookie。宿主會檢查連線來源與 `Host`，並拒絕帶有瀏覽器 `Origin` 的原生 API 請求。草稿專案即可配對，需在 Studio 開啟同一個專案才可交換幾何。獨立專案可讀寫，LAN 共享專案在同步完成後可讀取。 [完整 HTTP 規格](contracts/openapi.yaml)

### 記住客戶端

配對碼可使用一次，並在 5 分鐘後過期。`accessToken` 有 64 個字元，有效期為 8 小時。關閉專案會結束當前的存取工作階段。

客戶端若需要重開後恢復連線，可在首次配對時額外傳入 `remember`。它是由客戶端產生的 32 位元組隨機密鑰的 SHA-256 小寫十六進位雜湊。客戶端把密鑰、`projectId` 和回應的 `locator` 存在同一使用者的本機儲存空間。

重開同一個 Studio 與 Project 後，到 `~/.torquetum/connections/projects/<locator>/` 讀取目前實例的 JSON 位址檔。檔案包含 `port`、`instanceId` 和 `processId`。使用仍在執行的實例。把 `instanceId` 的 16 個 UUID 位元組依標準順序接上原始 32 位元組密鑰，以無填充 base64url 編成 `credential`，再呼叫同一個 `/v0.0/pair`。確認回應的 `projectId` 和 `locator` 與原本相符。

已記住的授權屬於原本的 Studio 來源與專案。在 **External Connections** 按 **Revoke** 可撤銷個別授權及其重連權限。

## 送入幾何

在獨立專案中，把 Collection 送到 `source`。可以之後才在 Asterism 建立 **Geometry Input**、填入相同 ID 並按 **Read**。

1. **送出混合幾何。** 每筆新寫入使用新的 UUID。 [基本 Collection 樣本](fixtures/geometry-collection-basic.json)

   ```sh
   tor_request_id=$(python3 -c 'from uuid import uuid4; print(uuid4())')
   curl --noproxy '*' -sS -i -X PUT "$tor_endpoint/v0.0/asterism/inputs/source" \
     -H "Authorization: Bearer $tor_token" \
     -H 'Content-Type: application/json' \
     -H "X-Tor-Request-Id: $tor_request_id" \
     --data-binary @fixtures/geometry-collection-basic.json
   ```

2. **確認寫入。** `202 Accepted` 表示已受理。將 `tor_receipt` 設為回應標頭 `Location` 的相對路徑，使用原授權查回執。`pending` 時依 `Retry-After` 再查。`committed` 表示整份 Collection 已暫存，`result.id` 是目的地。`rejected` 時查看 `result.error`。

   ```sh
   tor_receipt='/v0.0/requests/<requestId>'
   curl --noproxy '*' -sS -i "$tor_endpoint$tor_receipt" \
     -H "Authorization: Bearer $tor_token"
   ```

結果未明時，以原授權和 UUID 查回執。查無回執時，用同一 UUID 和原本文重送。處理逾時會反映在回執的 `rejected` 結果中。

同一方向與 ID 只暫存最近一次成功送出的一份資料。按 **Read** 後，Asterism 接管這份資料並清除暫存，圖面可繼續使用結果。關閉專案會清除未接收的資料。用 **Bake** 或 **Bake Geometry Tree** 將結果存成 Station 物件。

## 讀取幾何

把 Asterism 中的幾何接到 **Geometry Output** 並將 **ID** 設為 `result`。按 **Send** 發布一份快照，再用 Output ID 讀取。

```sh
curl --noproxy '*' -sS -i "$tor_endpoint/v0.0/asterism/outputs/result" \
  -H "Authorization: Bearer $tor_token"
```

取得有效的 Collection 並交給接收端使用後，以回應標頭 `ETag` 確認收件。保留雙引號。成功回傳 `204`。如果已有新版，確認舊版會回傳 `412 STALE_REVISION`，新版仍可讀取。

```sh
tor_etag='"received-version"'
curl --noproxy '*' -sS -i -X DELETE "$tor_endpoint/v0.0/asterism/outputs/result" \
  -H "Authorization: Bearer $tor_token" \
  -H "If-Match: $tor_etag"
```

`409 OUTPUT_UNAVAILABLE` 表示這個 ID 目前沒有待收資料。再按 **Send** 可用同一 ID 發送新版。

## 往返驗收

在獨立測試專案，把 ID 為 `source` 的 **Geometry Input** 接到 ID 為 `result` 的 **Geometry Output**，並關閉這兩個連接埠的 Tree 修飾。執行下列 Python 範例並貼上新配對碼。每次寫入完成後，依提示在 Asterism 按 **Read → Send**，再回終端機按 Enter。範例驗證同 ID 更新、寫入重送和接收後清除。 [Python 範例](examples/python/asterism-exchange-smoke.py)

```sh
python3 examples/python/asterism-exchange-smoke.py source result
```

## 幾何格式

寫入 Input 與讀取 Output 使用相同的 Geometry Collection 格式。外層必填 `schemaVersion: "0.0"`、`units: "m"`、`space: "project"` 和 `branches`。座標使用右手系、Z 軸朝上的專案世界座標，座標與長度以公尺表示，數值須有限。

每個分支包含 `path` 和 `items`。`path` 由一個以上 0 至 2,147,483,647 的整數組成，例如 `[0, 4]`，同一份 Collection 中不可重複。`items` 可混合多種幾何。讀回時各分支依 `path` 排序，保留分支內的項目順序、`null` 槽和空分支。每次寫入至少需包含一件幾何。

Asterism 的 Input／Output 連接埠可設定 Flatten、Graft、Simplify。Geometry Input 的 Output 修飾在 Read 後套用，Geometry Output 的 Input 修飾在 Send 前套用。API 傳輸的是求值後的幾何樹，路徑依上述設定而變化。

| 幾何 | JSON `kind` | 欄位與限制 |
| --- | --- | --- |
| 點（Point） | `point` | `position` 是 XYZ 座標 `[x, y, z]`。 |
| 直線（Curve） | `line` | `start` 和 `end` 是相異的 XYZ 座標。選填嚴格遞增的參數範圍 `domain: [t0, t1]`，預設為 `[0, 1]`。 |
| 折線（Curve） | `polyline` | `points` 為依序排列的 XYZ 座標，`closed` 為布林值。相鄰點須相異，開放折線至少兩點，閉合折線至少三個相異點且省略重複的閉合端點。選填嚴格遞增的 `domain: [t0, t1]`，預設從 0 到線段數。各線段平分參數範圍，並在各自的區間內線性插值。 |
| 平面（Plane） | `plane` | `origin` 為 XYZ 座標，`normal` 為法向量，`direction` 為 X 軸的參考方向。兩向量須非零且不平行。 |
| 方體（Box） | `box` | `plane` 包含 `origin`、`normal`、`direction`。在該平面所定的座標系下，以 `x`、`y`、`z` 各自填入嚴格遞增的 `[min, max]` 尺寸範圍。 |
| 網格（Mesh） | `triangle-mesh` | `positions` 至少有三個 XYZ 頂點，`triangles` 至少有一個三角面。每個面用三個從 0 起算的有效頂點索引，面積必須大於零。 |
| 幾何群組（Geometry Group） | `group` | `members` 包含一個以上的幾何，依序保留成員與巢狀群組。群組在分支中佔一個項目，成員使用相同的專案座標。 |
| 曲面與 BRep | `brep-step` | `shapeType` 填單一面 `face`、殼 `shell` 或實體 `solid`。`step` 提供一個連通形狀的完整 STEP Part 21 文字。 |

外部軟體的轉接程式負責將來源幾何轉成上表的表示。精確曲線轉換需保留形狀、閉合狀態和參數。獨立的圓、圓弧、橢圓和一般 NURBS 曲線，以及 SubD、圖塊實例和點雲，沒有專用的 `kind`。若使用者接受近似，可先在來源端指定容差，把曲線轉成折線或把曲面轉成三角網格。

- 網格來源有四邊面或多邊面時，先三角化。法向量、UV、頂點顏色及多邊面分組不在交換資料中。
- 多個不連通的 BRep 可各自放入同一份 Collection。接收端核對 `shapeType` 並使用 STEP 宣告的單位。Torquetum 以 CAD 形狀進行運算，並另產生顯示網格。兩個核心匯入後的面和邊索引可能不同。

群組成員也計入整份 Collection 的項目、頂點及三角面上限。可從 `GET /v0.0/project` 的 `limits.maxGroupDepth` 查詢群組巢狀上限。分支中的 `null` 仍用於保留空槽，群組成員須為幾何。

可沿用下列樣本建立自己的 Collection。Grasshopper 操作與 Rhino 幾何轉換請參照 Nuncius 使用說明。 [基本 Collection](fixtures/geometry-collection-basic.json) · [混合 BRep Collection](fixtures/geometry-collection.json) · [巢狀 Group Collection](fixtures/geometry-collection-group.json) · [Geometry Collection Schema](contracts/geometry-collection.schema.json) · [Nuncius 使用說明](https://github.com/Avery320/nuncius#readme)

## 專案結構

```text
contracts/      OpenAPI 與 Geometry Collection JSON Schema
fixtures/       配對和幾何資料樣本
examples/       Python 完整收發範例
rust/           Rust HTTP 宿主、內部橋接與測試
src/            TypeScript 橋接、配對與回執處理
tests/          TypeScript 工作階段測試和共用橋接樣本
```

## 開發與驗收

使用 Node.js 20.19 以上、pnpm 10，以及 Rust 1.91.1 以上。從儲存庫根目錄執行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
cargo test --manifest-path rust/Cargo.toml --locked
```

單元測試使用樣本驗證 HTTP 宿主與工作階段。用實際執行的 Torquetum 專案可驗證完整收發。此 API 最初從 Torquetum 提交 `942ddd33307966e8b6cbe1b2ad8ed5856c454feb` 匯出。 [往返驗收](#往返驗收)

若有 Torquetum 主儲存庫的存取權，可依主專案說明初始化 submodule 與安裝依賴，再執行 `pnpm --filter @torquetum/studio build` 和 `cargo run -p torquetum-server` 啟動本機 Web。 [Torquetum 開發環境](https://github.com/Avery320/torquetum#開發環境)

## 授權

本專案以 MIT 授權發布。 [MIT 授權全文](LICENSE)
