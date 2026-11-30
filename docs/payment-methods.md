# 支払い方法（現金以外）の仕様

レジで、現金のほかに PayPay や交通系 IC などで払ってもらえるようにする。

## 考え方

- 決済そのものは CCT（決済端末）やお客さんのスマホの画面で確かめる。レジのボタンを押すのは「払ってもらった」と確かめたあと。
- ボタンを押すと、その場で会計が確定する。金額を打つ画面や、確かめるための画面は挟まない。
- 1 回の会計で使う支払い方法は 1 つだけ。「一部を現金、残りを PayPay」は扱わない。
- **現金以外では、レジのお金は動かない。** `cash_delta = 0`、`cash_count` は全部 0。
  - そのため、理論在高・点検・閉局の過不足は、何も変えなくても正しく出る。
  - その代わり「売上」は `cash_delta` からは出せない。**明細の合計 − 値引き**で数える。

## サーバーの設定（conf か env）

products.yaml のように BackStage から書き換えはしない。起動時に読むだけでよい。

```yaml
payment_methods:
  - id: paypay        # 台帳に残す名前。英小文字と _ だけ。"cash" は使わない
    name: PayPay      # レジのボタンと、BackStage の表示に使う
  - id: transit_ic
    name: 交通系IC
    enabled: false    # 省略したら true。false ならレジに出さない
```

将来、ボタンを押したら外の決済 API を呼ぶ方法を足すときは、項目に `kind: "api"` のような種類を足し、その種類ごとの処理を Python（cog など）で書く。今の手で確かめる方法は `kind: "manual"`（省略したら manual）とする。

## API

### `GET /api/register/payment_methods`（新しく作る）

レジのパスワードでも、BackStage のログインでも読めるようにする（`/api/register/products` と同じ）。

```json
{ "payment_methods": [ { "id": "paypay", "name": "PayPay", "enabled": true } ] }
```

- 現金は入れない（レジはいつも現金を出す）。
- 1 つも無ければ空の配列を返す。レジは、このエンドポイントが 404 のサーバーでは現金だけにする。

### `POST /api/register/sale`（項目を 1 つ足す）

```json
{ "...": "今までと同じ", "payment_method": "paypay" }
```

`SaleData` に `payment_method: str = "cash"` を足す。省略されたら現金として扱うので、今までのレジもそのまま使える。

確かめること（だめなら 422）:

| 条件 | エラーの例 |
|---|---|
| `"cash"` か、設定にあって `enabled` の id | `unknown payment method` |
| 現金以外なら、`cash_count` が全部 0 | `cash_count must be zero for non-cash payment` |

台帳に書くとき:

- `SaleEvent` に `payment_method: str = "cash"` を足す。省略されたら現金として扱うので、今までの台帳の行もそのまま読める。
- `cash_delta` は、現金なら今までどおり合計、それ以外なら **0**。

### VOID

- 取り消す会計の `cash_count` を打ち消す、今の作り方のままでよい。現金以外の会計なら 0 を打ち消すだけになる。
- Discord の通知に「PayPay の管理画面で返金してください」のように、支払い方法を出す。

### 返金（Discord の `/refund`）

支払い方法を選べるようにし、`RefundEvent` にも `payment_method` を残す。現金以外なら `cash_delta = 0`、`cash_count` は全部 0。

## 集計の直し

`cash_delta` を売上として足しているところを、明細から数えるように直し、支払い方法ごとにも出す。

- Discord の売上の通知（`sale_log`）: 支払い方法を出す
- 日ごとの売上・閉局のレポート: 売上を明細から数え、支払い方法ごとの合計を出す。閉局のとき、決済会社の管理画面の売上と見比べるため
- jishaku のスニペットの「会計からの売上」: 同じく明細から数える。「お金の差」は現金の分だけになる

## フロントでの対応（済み）

- レジ: キーパッドの上に支払い方法のボタンを並べる。押すと `payment_method` を付け、`cash_count` を 0 にして確定する。確定後の画面はおつりの代わりに「PayPay で決済しました」と出す。
- 支払い方法の一覧は、商品と同じく端末に覚えておくので、オフラインでも出せる。
- BackStage: レシート・集計・CSV に支払い方法を出す。集計の売上は明細から数え、支払い方法ごとの合計も出す。
