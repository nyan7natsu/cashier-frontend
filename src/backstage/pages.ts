import { h, toast } from "../dom.ts";
import { DENOMS, yen, type CashCount } from "../money.ts";
import { denomName } from "../money-view.ts";
import { api, describe, discountOf, type Mismatch, type Product, type SaleEntry } from "./api.ts";
import qrcode from "qrcode-generator";
import { countForm } from "./count.ts";
import { download, salesCsv, stamp } from "./csv.ts";
import type { BackStage } from "./main.ts";

export const time = (iso: string) =>
  new Date(iso).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Tokyo" });

/** replaceChildren に渡すため、null などを取り除く */
export const nodes = (...xs: (Node | string | null | false | undefined)[]): (Node | string)[] =>
  xs.filter((x): x is Node | string => x !== null && x !== false && x !== undefined);

export const signed = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : "±"}${yen(Math.abs(n))}`;

// ---------- ホーム ----------

export function renderHome(app: BackStage): HTMLElement {
  const body = h("div", { class: "page" });

  const draw = () => {
    const st = app.status;
    body.replaceChildren(
      ...nodes(
      h("h1", { class: "page__title" }, "ホーム"),
      h(
        "div",
        { class: "stats" },
        h(
          "div",
          { class: "stat" },
          h("span", { class: "stat__label" }, "レジ"),
          h("span", null, st ? (st.is_open ? "開局中" : "閉局中") : "—"),
        ),
        h("div", { class: "stat" }, h("span", { class: "stat__label" }, "理論在高"), h("span", { class: "num" }, st ? yen(st.expected_cash) : "—")),
        h("div", { class: "stat" }, h("span", { class: "stat__label" }, "台帳の最新"), h("span", { class: "num" }, st ? `#${st.last_event_id}` : "—")),
      ),
      st
        ? null
        : h("p", { class: "notice" }, "レジの状態を取れませんでした。サーバーが backstage のログインで /api/register/status を返せるようになると表示されます。"),
      h(
        "div",
        { class: "actions" },
        !st || !st.is_open
          ? h("a", { class: "tile", href: "#/open" }, h("b", null, "開局"), h("span", { class: "muted" }, "釣り銭準備金を数えて、レジを開けます"))
          : null,
        !st || st.is_open
          ? h("a", { class: "tile", href: "#/x" }, h("b", null, "点検 (X)"), h("span", { class: "muted" }, "今レジにあるお金を数えて、記録しておきます"))
          : null,
        h("a", { class: "tile", href: "#/sales" }, h("b", null, "売上・取消"), h("span", { class: "muted" }, "今日の会計の一覧と集計。打ち間違いの取消（VOID）")),
        h("a", { class: "tile", href: "#/report" }, h("b", null, "集計"), h("span", { class: "muted" }, "区間ごとの精算、時間帯ごとの売上、商品と材料の数")),
        h("a", { class: "tile", href: "#/receipts" }, h("b", null, "レシート"), h("span", { class: "muted" }, "台帳の記録を番号や区間で探して、中身を見ます")),
        h("a", { class: "tile", href: "#/products" }, h("b", null, "商品・割引"), h("span", { class: "muted" }, "レジに出す商品と自動割引を編集します")),
      ),
      st?.cash_count ? drawerCard(st.cash_count) : null,
      h("p", { class: "muted small" }, "閉局と入金・出金は Discord のコマンドで行います。"),
      resetQrCard(),
      ),
    );
  };

  draw();
  app.onStatus = draw;
  // 金種ごとの「少ない・多い」の目安。読めたら描き直す（読めないサーバーでは枚数だけ出す）
  if (!threshold) {
    void api.threshold().then((r) => {
      if (!r.ok) return;
      threshold = r.data;
      if (body.isConnected) draw();
    });
  }
  return body;
}

let threshold: { near_full: CashCount; near_empty: CashCount } | null = null;

/** レジのお金の内訳（台帳から計算した、今あるはずの枚数） */
function drawerCard(c: CashCount): HTMLElement {
  const t = threshold;
  const shown = DENOMS.filter((d) => d !== 2000 || c.yen_2000 !== 0);
  return h(
    "section",
    { class: "card section" },
    h("h2", null, "レジのお金（今あるはずの枚数）"),
    h(
      "div",
      { class: "drawer-grid" },
      ...shown.map((d) => {
        const n = c[`yen_${d}`] ?? 0;
        const low = t && t.near_empty[`yen_${d}`] >= 0 && n <= t.near_empty[`yen_${d}`];
        const high = t && t.near_full[`yen_${d}`] >= 0 && n >= t.near_full[`yen_${d}`];
        return h(
          "div",
          { class: `drawer-cell${low ? " is-low" : high ? " is-high" : ""}` },
          h("span", { class: "drawer-cell__name" }, denomName(d)),
          h("span", { class: "num drawer-cell__count" }, `${n} 枚`),
          h("span", { class: "num muted small" }, yen(d * n)),
          low ? h("span", { class: "tag" }, "▼ 少ない") : high ? h("span", { class: "tag tag--warn" }, "▲ 多い") : null,
        );
      }),
    ),
    h("p", { class: "muted small" }, t ? "目安より少ない・多い金種に印を付けています。" : "金種ごとの目安は、サーバーが BackStage のログインで /api/cash/threshold を返せるようになると出ます。"),
  );
}

/**
 * 端末のリセット用 QR。レジのパスワード入力画面の「QR コードを読み取る」で読むと、
 * 端末に保存したアプリを消して開き直す。Android や PC なら、カメラで読んで開いてもよい
 */
function resetQrCard(): HTMLElement {
  const url = `${location.origin}/backstage/reset.html`;
  const qr = qrcode(0, "M");
  qr.addData(url);
  qr.make();
  const image = h("div", { class: "reset__qr", "aria-label": "リセット用 QR コード" });
  // ライブラリが作る SVG（URL から作るので、外から入る文字は含まない）
  image.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
  return h(
    "details",
    { class: "card reset" },
    h("summary", null, "端末のリセット用 QR"),
    h(
      "div",
      { class: "reset__body" },
      image,
      h(
        "div",
        { class: "reset__text" },
        h("p", null, "レジの画面が古いままのときや、割引などが反映されないときに使います。"),
        h(
          "ol",
          null,
          h("li", null, "レジのメニューの「パスワードを入れ直す」を押す（パスワードは消えません）"),
          h("li", null, "「QR コードを読み取る」で、この QR を読む"),
          h("li", null, "端末に保存したアプリが消えて、最新の版で開き直す"),
        ),
        h("p", { class: "muted small" }, "パスワードや送信待ちの会計は消えません。Android や PC なら、カメラで読んで開いても同じです。"),
        h("p", { class: "muted small" }, url),
      ),
    ),
  );
}

// ---------- 開局・点検 ----------

export function renderCount(app: BackStage, kind: "open" | "x"): HTMLElement {
  const isOpen = kind === "open";
  const body = h("div", { class: "page" });
  const title = isOpen ? "開局" : "点検 (X)";
  const blocked = h("p", { class: "notice" });
  const result = h("div", { class: "result" });

  const form = countForm({
    draftKey: kind,
    expected: () => app.status?.expected_cash ?? null,
    submitLabel: isOpen ? "開局する" : "点検を記録",
    onSubmit: () => void submit(false),
  });

  let sending = false;
  async function submit(ignoreMismatch: boolean): Promise<void> {
    if (sending) return;
    const st = app.status;
    if (st && isOpen && st.is_open) return toast("レジはもう開いています");
    if (st && !isOpen && !st.is_open) return toast("レジが閉じています。先に開局してください");
    sending = true;
    const payload = { idempotency_key: form.idempotencyKey(), cash_count: form.cashCount(), ignore_mismatch: ignoreMismatch };
    const r = isOpen ? await api.open(payload) : await api.xReport(payload);
    sending = false;

    if (r.ok) {
      const expected = app.status?.expected_cash ?? null;
      const reported = form.total();
      form.clear();
      await app.refreshStatus();
      showResult(r.data.event_id, reported, expected);
      toast(isOpen ? "開局しました" : "点検を記録しました");
      return;
    }
    if (r.kind === "http" && r.status === 401) return app.expired();
    if (r.kind === "http" && r.status === 422 && r.body?.error === "cash_count_mismatch") {
      return confirmMismatch(r.body as Mismatch, ignoreMismatch);
    }
    toast(describe(r));
    await app.refreshStatus();
  }

  /** 合わなかったとき: 数え直すか、このまま記録するかを選んでもらう */
  function confirmMismatch(m: Mismatch, alreadyForced: boolean): void {
    const expected = m.expected ?? app.status?.expected_cash ?? null;
    const reported = m.reported ?? form.total();
    const diff = m.diff ?? (expected === null ? null : reported - expected);
    if (alreadyForced) {
      // 「このまま記録」を送っても合わないと言われた（サーバーがまだ対応していない）
      return void modal(
        "記録できませんでした",
        h("p", null, "サーバーが、合わないままの記録をまだ受け付けていません。数え直してください。"),
        [{ label: "閉じる" }],
      );
    }
    void modal(
      "数えたお金が合いません",
      h(
        "div",
        { class: "detail" },
        h(
        "div",
        { class: "stats stats--compact" },
        h("div", { class: "stat" }, h("span", { class: "stat__label" }, "実在高"), h("span", { class: "num" }, yen(reported))),
        h("div", { class: "stat" }, h("span", { class: "stat__label" }, "理論在高"), h("span", { class: "num" }, expected === null ? "—" : yen(expected))),
        h("div", { class: "stat is-ng" }, h("span", { class: "stat__label" }, "過不足"), h("span", { class: "num" }, diff === null ? "—" : signed(diff))),
        ),
        h(
          "p",
          { class: "muted small" },
          isOpen
            ? "前回の閉局のときの金額と合いません。数え直すか、このまま開局してください。"
            : "差を残して点検しても、理論在高は変わりません。差は閉局のときにまとめて精算します。",
        ),
      ),
      [
        { label: "数え直す" },
        {
          label: isOpen ? "このまま開局する" : "差を残して点検する",
          danger: true,
          run: () => void submit(true),
        },
      ],
    );
  }

  function showResult(eventId: number, reported: number, expected: number | null): void {
    const diff = expected === null ? null : reported - expected;
    result.replaceChildren(
      h(
        "div",
        { class: "card result__card" },
        h("h2", null, `${isOpen ? "開局しました" : "点検を記録しました"}（台帳 #${eventId}）`),
        h(
          "div",
          { class: "stats stats--compact" },
          h("div", { class: "stat" }, h("span", { class: "stat__label" }, "実在高"), h("span", { class: "num" }, yen(reported))),
          h("div", { class: "stat" }, h("span", { class: "stat__label" }, "理論在高"), h("span", { class: "num" }, expected === null ? "—" : yen(expected))),
          h(
            "div",
            { class: `stat${diff ? " is-ng" : " is-ok"}` },
            h("span", { class: "stat__label" }, "過不足"),
            h("span", { class: "num" }, diff === null ? "—" : signed(diff)),
          ),
        ),
        !isOpen && diff ? h("p", { class: "muted small" }, "この差は記録として残るだけで、理論在高は変わりません。閉局のときにまとめて精算します。") : null,
        isOpen ? null : salesSummary(),
      ),
    );
    result.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  const draw = () => {
    const st = app.status;
    const wrong = st && (isOpen ? st.is_open : !st.is_open);
    blocked.hidden = !wrong;
    blocked.textContent = isOpen ? "レジはもう開いています。" : "レジが閉じています。点検は開局中にだけできます。";
    form.el.hidden = !!wrong;
    form.refresh();
  };

  body.append(
    h(
      "div",
      { class: "page__head" },
      h("h1", { class: "page__title" }, title),
      h(
        "p",
        { class: "muted" },
        isOpen
          ? "釣り銭準備金を金種ごとに数えて入れてください。前回の閉局のときと合わないと、確認が出ます。"
          : "今レジにあるお金を金種ごとに数えて記録します。差があっても理論在高は変わらず、閉局のときにまとめて精算します。",
      ),
    ),
    blocked,
    result,
    form.el,
  );
  draw();
  app.onStatus = draw;
  queueMicrotask(() => form.focusFirst());
  return body;
}

/** 点検の結果に添える「売上の部」 */
function salesSummary(): HTMLElement {
  const box = h("div", { class: "summary" }, h("p", { class: "muted" }, "売上を集計しています…"));
  void loadSales().then((data) => {
    if (!data) {
      box.replaceChildren(h("p", { class: "muted" }, "売上の一覧を取れませんでした。"));
      return;
    }
    box.replaceChildren(summaryView(data.sales, data.products));
  });
  return box;
}

// ---------- 売上・取消 ----------

export function renderSales(app: BackStage): HTMLElement {
  const body = h("div", { class: "page" });
  const list = h("div", { class: "card sales" }, h("p", { class: "muted pad" }, "読み込んでいます…"));
  const summary = h("div", { class: "summary" });
  let current: { sales: SaleEntry[]; products: Map<number, Product> } | null = null;

  async function load(): Promise<void> {
    const data = await loadSales(app);
    current = data;
    if (!data) {
      list.replaceChildren(h("p", { class: "muted pad" }, "売上の一覧を取れませんでした。"));
      return;
    }
    const { sales, products } = data;
    summary.replaceChildren(summaryView(sales, products));
    if (sales.length === 0) {
      list.replaceChildren(h("p", { class: "muted pad" }, "まだ会計はありません。"));
      return;
    }
    list.replaceChildren(
      h(
        "div",
        { class: "sales__row sales__head", "aria-hidden": "true" },
        h("span", null, "時刻"),
        h("span", null, "番号"),
        h("span", null, "品目"),
        h("span", null, "金額"),
      ),
      ...[...sales]
        .sort((a, b) => b.id - a.id)
        .map((s) => {
          const voided = isVoided(s);
          return h(
            "button",
            { class: `sales__row${voided ? " is-void" : ""}`, type: "button", onclick: () => openSale(s, products) },
            h("span", { class: "num" }, time(s.event.occurred_at)),
            h("span", { class: "num" }, `#${s.id}`),
            h("span", { class: "sales__items" }, itemsText(s, products)),
            h("span", { class: "num sales__amount" }, voided ? h("span", { class: "tag" }, "取消済み") : null, yen(saleTotal(s))),
          );
        }),
    );
  }

  function openSale(s: SaleEntry, products: Map<number, Product>): void {
    const voided = isVoided(s);
    const reason = h("input", { class: "field", type: "text", placeholder: "打ち間違い", "aria-label": "取消の理由" });
    const error = h("p", { class: "error" });
    const detail = h(
      "div",
      { class: "detail" },
      h("p", { class: "muted" }, `${time(s.event.occurred_at)}・台帳 #${s.id}`),
      h(
        "div",
        { class: "detail__lines" },
        ...s.event.items.map((it) =>
          h(
            "div",
            { class: "line" },
            h("span", null, `${products.get(it.product_id)?.name ?? `商品 ${it.product_id}`} × ${it.quantity}`),
            h("span", { class: "num" }, yen(it.unit_price * it.quantity)),
          ),
        ),
        discountOf(s.event) ? h("div", { class: "line" }, h("span", null, "値引き"), h("span", { class: "num" }, `−${yen(discountOf(s.event))}`)) : null,
        h("div", { class: "line line--total" }, h("span", null, "合計"), h("span", { class: "num" }, yen(saleTotal(s)))),
      ),
      voided
        ? h("p", { class: "notice" }, "この会計は取り消し済みです。")
        : h("label", { class: "label" }, "取消の理由", reason, error),
    );
    void modal(
      `会計 #${s.id}`,
      detail,
      voided
        ? [{ label: "閉じる" }]
        : [
            { label: "閉じる" },
            {
              label: "取消（VOID）する",
              danger: true,
              keepOpen: true,
              run: async (close) => {
                const text = reason.value.trim();
                if (!text) {
                  error.textContent = "理由を入れてください";
                  reason.focus();
                  return;
                }
                const r = await api.void({ idempotency_key: crypto.randomUUID(), target_key: s.event.idempotency_key, reason: text });
                if (r.ok) {
                  close();
                  toast("取り消しました");
                  await app.refreshStatus();
                  await load();
                  return;
                }
                if (r.kind === "http" && r.status === 401) {
                  close();
                  return app.expired();
                }
                error.textContent =
                  r.kind === "http" && typeof r.body?.error === "string" && r.status === 409 ? `取り消せません: ${r.body.error}` : describe(r);
              },
            },
          ],
    );
  }

  body.append(
    h(
      "div",
      { class: "page__head" },
      h("h1", { class: "page__title" }, "売上・取消"),
      h(
        "span",
        { class: "page__tools" },
        h("button", { class: "btn", type: "button", onclick: () => void load() }, "読み直す"),
        h(
          "button",
          {
            class: "btn",
            type: "button",
            onclick: async () => {
              // 押した時点の最新で出す
              await load();
              if (!current) return toast("売上の一覧を取れなかったので、書き出せませんでした");
              if (current.sales.length === 0) return toast("まだ会計がありません");
              download(`sales_${stamp()}.csv`, salesCsv(current.sales, current.products));
            },
          },
          "CSV で出す",
        ),
      ),
      h("p", { class: "muted" }, "前回の閉局から今までの会計です。CSV は 1 行が 1 品目で、取消した会計も「取消」列に印を付けて入っています。"),
    ),
    summary,
    list,
  );
  void load();
  return body;
}

// ---------- 売上の読み込みと集計 ----------

async function loadSales(app?: BackStage): Promise<{ sales: SaleEntry[]; products: Map<number, Product> } | null> {
  const [s, p] = await Promise.all([api.sales(), api.products()]);
  if (!s.ok) {
    if (app && s.kind === "http" && s.status === 401) app.expired();
    return null;
  }
  const products = new Map<number, Product>(p.ok ? p.data.products.map((x) => [x.id, x]) : []);
  return { sales: s.data.sales ?? [], products };
}

function isVoided(s: SaleEntry): boolean {
  return Boolean(s.voided ?? s.event.voided);
}

function saleTotal(s: SaleEntry): number {
  return s.event.items.reduce((sum, it) => sum + it.unit_price * it.quantity, 0) - discountOf(s.event);
}

function itemsText(s: SaleEntry, products: Map<number, Product>): string {
  return s.event.items.map((it) => `${products.get(it.product_id)?.name ?? `商品 ${it.product_id}`} ×${it.quantity}`).join("、");
}

/** 売上の部: 件数・売上・取消・商品別 */
function summaryView(sales: SaleEntry[], products: Map<number, Product>): HTMLElement {
  const live = sales.filter((s) => !isVoided(s));
  const voided = sales.filter(isVoided);
  const net = live.reduce((sum, s) => sum + saleTotal(s), 0);
  const discount = live.reduce((sum, s) => sum + discountOf(s.event), 0);
  const byProduct = new Map<number, { qty: number; amount: number }>();
  for (const s of live) {
    for (const it of s.event.items) {
      const cur = byProduct.get(it.product_id) ?? { qty: 0, amount: 0 };
      cur.qty += it.quantity;
      cur.amount += it.quantity * it.unit_price;
      byProduct.set(it.product_id, cur);
    }
  }
  const rows = [...byProduct.entries()].sort((a, b) => b[1].amount - a[1].amount);

  return h(
    "div",
    { class: "summary__inner" },
    h(
      "div",
      { class: "stats" },
      h("div", { class: "stat" }, h("span", { class: "stat__label" }, "会計"), h("span", { class: "num" }, `${live.length} 件`)),
      h("div", { class: "stat" }, h("span", { class: "stat__label" }, "売上"), h("span", { class: "num" }, yen(net))),
      h(
        "div",
        { class: "stat" },
        h("span", { class: "stat__label" }, "取消"),
        h("span", { class: "num" }, `${voided.length} 件・${yen(voided.reduce((sum, s) => sum + saleTotal(s), 0))}`),
      ),
    ),
    discount ? h("p", { class: "muted small" }, `値引き ${yen(discount)} を引いた額です。`) : null,
    rows.length
      ? h(
          "details",
          { class: "card byproduct" },
          h("summary", null, "商品別"),
          ...rows.map(([id, v]) =>
            h(
              "div",
              { class: "line" },
              h("span", null, products.get(id)?.name ?? `商品 ${id}`),
              h("span", { class: "num muted" }, `${v.qty} 個`),
              h("span", { class: "num" }, yen(v.amount)),
            ),
          ),
        )
      : null,
  );
}

// ---------- ダイアログ ----------

export type Action = { label: string; danger?: boolean; primary?: boolean; keepOpen?: boolean; run?: (close: () => void) => void | Promise<void> };

export function modal(title: string, content: HTMLElement, actions: Action[]): Promise<void> {
  return new Promise((resolve) => {
    const dialog = h("dialog", { class: "modal", "aria-label": title });
    const close = () => dialog.close();
    dialog.append(
      h("h2", null, title),
      content,
      h(
        "div",
        { class: "modal__actions" },
        ...actions.map((a) =>
          h(
            "button",
            {
              class: `btn${a.danger ? " btn--danger" : a.primary ? " btn--primary" : ""}`,
              type: "button",
              onclick: async () => {
                if (!a.keepOpen) close();
                await a.run?.(close);
              },
            },
            a.label,
          ),
        ),
      ),
    );
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve();
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}
