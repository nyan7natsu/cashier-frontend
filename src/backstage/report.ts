import { h, toast } from "../dom.ts";
import { DENOMS, yen } from "../money.ts";
import { denomName } from "../money-view.ts";
import { api, describe, discountOf, type Discount, type EventType, type LedgerEntry, type Product } from "./api.ts";
import {
  amountOf,
  cashTotal,
  hm,
  hourly,
  loadLedger,
  materialTotals,
  methodOf,
  netSales,
  periodLabel,
  periods,
  productTotals,
  settle,
  SLOT_MIN,
  slotLabel,
  voidMap,
  type Period,
  type Settlement,
  type Slots,
} from "./ledger.ts";
import type { BackStage } from "./main.ts";
import { modal, signed } from "./pages.ts";

/** 金額。マイナスは「−¥100」と書く（yen は「¥-100」になるため） */
const money = (n: number) => (n < 0 ? `−${yen(-n)}` : yen(n));

/** 選んでいる区間（開局の台帳番号）。ページを移っても覚えておく */
let chosen: Set<number> | null = null;

type Data = {
  all: LedgerEntry[];
  periods: Period[];
  products: Map<number, Product>;
  productList: Product[];
  discounts: Discount[];
  operators: Map<string, string>;
  methods: Map<string, string>;
};

async function loadData(app: BackStage): Promise<Data | null> {
  const [l, p, d, o, m] = await Promise.all([loadLedger(), api.products(), api.discounts(), api.operators(), api.paymentMethods()]);
  if (!l.ok) {
    if (l.kind === "http" && l.status === 401) app.expired();
    else toast(`台帳を読めませんでした: ${describe(l)}`);
    return null;
  }
  const productList = p.ok ? (p.data.products ?? []) : [];
  const methods = new Map<string, string>([["cash", "現金"]]);
  if (m.ok) for (const x of m.data.payment_methods ?? []) methods.set(x.id, x.name);
  return {
    all: l.data,
    periods: periods(l.data),
    products: new Map(productList.map((x) => [x.id, x])),
    productList,
    discounts: d.ok ? (d.data.discounts ?? []) : [],
    // 担当者の名前は、サーバーが Cookie で返してくれるときだけ出す
    operators: new Map(o.ok ? (o.data.operators ?? []).map((x) => [String(x.id), x.name]) : []),
    methods,
  };
}

const methodName = (data: Data, id: string) => data.methods.get(id) ?? id;
const productName = (data: Data, id: number) => data.products.get(id)?.name ?? `商品 ${id}`;
const operatorName = (data: Data, id: string | number) => data.operators.get(String(id)) ?? (String(id) === "0" ? "不明" : `ID …${String(id).slice(-4)}`);

/** 区間を選ぶ（複数可）。選び直すと onChange */
function periodPicker(data: Data, onChange: () => void): HTMLElement {
  const box = h("div", { class: "card picker" });
  if (!chosen || [...chosen].some((id) => !data.periods.some((p) => p.open.id === id))) {
    const last = data.periods[data.periods.length - 1];
    chosen = new Set(last ? [last.open.id] : []);
  }
  const draw = () => {
    const sel = chosen!;
    box.replaceChildren(
      h(
        "div",
        { class: "picker__head" },
        h("b", null, "区間（開局〜閉局）"),
        h("span", { class: "muted small" }, `${sel.size} / ${data.periods.length} 区間`),
        h("button", { class: "btn btn--small", type: "button", onclick: () => set(data.periods.slice(-1)) }, "最新"),
        h("button", { class: "btn btn--small", type: "button", onclick: () => set(data.periods) }, "全部"),
      ),
      data.periods.length === 0
        ? h("p", { class: "muted pad" }, "まだ開局の記録がありません。")
        : h(
            "div",
            { class: "picker__list" },
            ...[...data.periods].reverse().map((p) =>
              h(
                "label",
                { class: `picker__item${sel.has(p.open.id) ? " is-on" : ""}` },
                h("input", {
                  type: "checkbox",
                  checked: sel.has(p.open.id),
                  onchange: (e: Event) => {
                    if ((e.target as HTMLInputElement).checked) sel.add(p.open.id);
                    else sel.delete(p.open.id);
                    draw();
                    onChange();
                  },
                }),
                h("span", { class: "picker__no num" }, `#${p.no}`),
                h("span", null, periodLabel(p)),
                p.close ? null : h("span", { class: "tag tag--ok" }, "開局中"),
              ),
            ),
          ),
    );
  };
  const set = (ps: Period[]) => {
    chosen = new Set(ps.map((p) => p.open.id));
    draw();
    onChange();
  };
  draw();
  return box;
}

const picked = (data: Data) => data.periods.filter((p) => chosen?.has(p.open.id));

// ---------- 集計 ----------

export function renderReport(app: BackStage): HTMLElement {
  const body = h("div", { class: "page" });
  const holder = h("div", { class: "page" }, h("p", { class: "muted" }, "台帳を読み込んでいます…"));
  let data: Data | null = null;
  let resize: ResizeObserver | null = null;

  async function load(): Promise<void> {
    data = await loadData(app);
    if (!data) return;
    const d = data;
    const out = h("div", { class: "page" });
    const draw = () => out.replaceChildren(...view(d));
    holder.replaceChildren(periodPicker(d, draw), out);
    draw();
  }

  function view(d: Data): Node[] {
    const ps = picked(d);
    if (ps.length === 0) return [h("p", { class: "muted" }, "上で区間を選んでください。")];
    const ss = ps.map((p) => settle(p, d.all));
    return [settlementView(d, ss), chartView(d, hourly(ps, d.all)), productView(d, ps), materialView(d, ps)];
  }

  /** 精算: 区間ごとのお金の差と、その内訳 */
  function settlementView(d: Data, ss: Settlement[]): HTMLElement {
    const sum = (f: (s: Settlement) => number) => ss.reduce((n, s) => n + f(s), 0);
    const closed = ss.filter((s) => s.closeCash !== null);
    const cashDiff = (s: Settlement) => (s.closeCash ?? s.expectedNow) - s.openCash;
    const methods = new Map<string, number>();
    for (const s of ss) for (const [m, v] of s.byMethod) methods.set(m, (methods.get(m) ?? 0) + v);
    const nonCash = [...methods].filter(([m, v]) => m !== "cash" && v !== 0);

    const row = (s: Settlement) => {
      // 台帳の上では「お金の差 = 現金の動きの合計」が必ず成り立つ。合わなければ台帳がおかしい
      const moved = s.cash.sale + s.cash.void + s.cash.refund + s.cash.cashIn + s.cash.cashOut + s.cash.x + s.cash.close;
      const ok = s.closeCash === null || moved === cashDiff(s);
      return h(
        "div",
        { class: "settle__row" },
        h("span", null, h("span", { class: "num muted" }, `#${s.period.no} `), periodLabel(s.period)),
        h("span", { class: "num" }, yen(s.openCash)),
        h("span", { class: "num" }, s.closeCash === null ? h("span", { class: "muted" }, `理論 ${yen(s.expectedNow)}`) : yen(s.closeCash)),
        h("span", { class: "num settle__key" }, signed(cashDiff(s))),
        h("span", { class: "num" }, money(netSales(s))),
        h("span", { class: "num" }, s.voids || s.refunds ? signed(s.voids + s.refunds) : "—"),
        h("span", { class: "num" }, s.cash.cashIn || s.cash.cashOut ? signed(s.cash.cashIn + s.cash.cashOut) : "—"),
        h("span", { class: `num${s.cash.close ? " is-ng" : ""}` }, s.closeCash === null ? "—" : signed(s.cash.close)),
        h("span", { class: "num muted" }, s.openDiff === null ? "—" : signed(s.openDiff)),
        ok ? null : h("span", { class: "tag" }, "台帳の合計が合いません"),
      );
    };

    return h(
      "section",
      { class: "card section" },
      h("h2", null, "精算"),
      h(
        "div",
        { class: "stats stats--four" },
        h(
          "div",
          { class: "stat" },
          h("span", { class: "stat__label" }, ss.length > 1 ? "お金の差（区間ごとの合計）" : "お金の差"),
          h("span", { class: "num" }, signed(sum(cashDiff))),
        ),
        h("div", { class: "stat" }, h("span", { class: "stat__label" }, "会計からの売上"), h("span", { class: "num" }, money(sum(netSales)))),
        h("div", { class: "stat" }, h("span", { class: "stat__label" }, "会計"), h("span", { class: "num" }, `${sum((s) => s.saleCount - s.voidCount)} 件`)),
        h(
          "div",
          { class: "stat" },
          h("span", { class: "stat__label" }, "取消・返金"),
          h("span", { class: "num" }, `${sum((s) => s.voidCount + s.refundCount)} 件・${signed(sum((s) => s.voids + s.refunds))}`),
        ),
      ),
      nonCash.length
        ? h(
            "p",
            { class: "muted small" },
            `支払い方法ごと: ${[...methods].map(([m, v]) => `${methodName(d, m)} ${money(v)}`).join("・")}（お金の差は現金の分だけです）`,
          )
        : null,
      h(
        "div",
        { class: "settle" },
        h(
          "div",
          { class: "settle__row settle__head" },
          h("span", null, "区間"),
          h("span", null, "開局で数えた額"),
          h("span", null, "閉局で数えた額"),
          h("span", null, "お金の差"),
          h("span", null, "売上"),
          h("span", null, "取消・返金"),
          h("span", null, "入金・出金"),
          h("span", null, "閉局の過不足"),
          h("span", null, "開局時の差"),
        ),
        ...ss.map(row),
      ),
      h(
        "p",
        { class: "muted small" },
        "お金の差 = 閉局で数えた額 − 開局で数えた額（開局中は今の理論在高まで）。入金・出金をしていなければ、これが現金の売上の本当の値です。",
        closed.length < ss.length ? " 開局中の区間は、閉局するまで過不足が分かりません。" : "",
        " 開局時の差は、前の閉局とこの開局で数えた額の違いで、どの区間のお金の差にも入りません。",
      ),
    );
  }

  /** 時間帯ごとの売上。区間ごとに 1 つずつ（縦軸は揃える） */
  function chartView(d: Data, all: Slots[]): HTMLElement {
    const section = h("section", { class: "card section" }, h("h2", null, `時間帯ごとの売上（${SLOT_MIN} 分ごと）`));
    // 会計のない区間（朝の合わせ直しなど）は省く
    const series = all.filter((s) => s.slots.size > 0);
    if (series.length < all.length && series.length > 0) {
      section.append(h("p", { class: "muted small" }, `会計のない区間（${all.filter((s) => s.slots.size === 0).map((s) => `#${s.period.no}`).join("・")}）は省いています。`));
    }
    const keys = series.flatMap((s) => [...s.slots.keys()]);
    if (keys.length === 0) {
      section.append(h("p", { class: "muted" }, "この区間にはまだ会計がありません。"));
      return section;
    }
    const from = Math.min(...keys);
    const to = Math.max(...keys);
    const max = Math.max(...series.flatMap((s) => [...s.slots.values()].map((v) => v.amount)), 1);
    const charts = h("div", { class: "charts" });
    const tip = h("div", { class: "chart__tip", role: "status", hidden: true });
    const table = h("details", { class: "chart__table" }, h("summary", null, "表で見る"));

    const draw = () => {
      const width = Math.max(320, charts.clientWidth || 640);
      charts.replaceChildren(...series.map((s) => barChart(s, from, to, max, width, tip)));
    };
    section.append(charts, tip, table);
    table.append(slotTable(series, from, to));
    queueMicrotask(draw);
    resize?.disconnect();
    resize = new ResizeObserver(() => draw());
    resize.observe(charts);
    void d;
    return section;
  }

  function productView(d: Data, ps: Period[]): HTMLElement {
    const totals = productTotals(ps, d.all);
    const listed = d.productList.filter((p) => totals.has(p.id) || p.enabled !== false);
    const extra = [...totals.keys()].filter((id) => !d.products.has(id));
    const rows = [...listed.map((p) => p.id), ...extra];
    const maxQty = Math.max(1, ...[...totals.values()].map((t) => t.qty));
    const sumQty = [...totals.values()].reduce((n, t) => n + t.qty, 0);
    const sumAmount = [...totals.values()].reduce((n, t) => n + t.amount, 0);
    let category: string | undefined;
    return h(
      "section",
      { class: "card section" },
      h("h2", null, "商品ごとの売上"),
      h(
        "div",
        { class: "ptable" },
        h("div", { class: "ptable__row ptable__head" }, h("span", null, "商品"), h("span", null, "個数"), h("span", null), h("span", null, "金額")),
        ...rows.flatMap((id) => {
          const p = d.products.get(id);
          const t = totals.get(id) ?? { id, qty: 0, amount: 0 };
          const head =
            p && (p.category ?? "") !== category
              ? ((category = p.category ?? ""), h("div", { class: "ptable__group" }, category || "（カテゴリーなし）"))
              : null;
          const row = h(
            "div",
            { class: `ptable__row${t.qty === 0 ? " is-zero" : ""}` },
            h("span", null, productName(d, id), p?.enabled === false ? h("span", { class: "muted small" }, "（売り止め）") : null),
            h("span", { class: "num" }, `${t.qty} 個`),
            h("span", { class: "ptable__bar", "aria-hidden": "true" }, h("span", { style: `width:${(Math.max(0, t.qty) / maxQty) * 100}%` })),
            h("span", { class: "num" }, money(t.amount)),
          );
          return head ? [head, row] : [row];
        }),
        h("div", { class: "ptable__row ptable__total" }, h("span", null, "合計（値引きの前）"), h("span", { class: "num" }, `${sumQty} 個`), h("span", null), h("span", { class: "num" }, yen(sumAmount))),
      ),
      h("p", { class: "muted small" }, "取り消した会計は数えず、返金した分は引いています。金額は値引きの前の額です。"),
    );
  }

  function materialView(d: Data, ps: Period[]): HTMLElement {
    const m = materialTotals(productTotals(ps, d.all), d.productList);
    return h(
      "section",
      { class: "card section" },
      h("h2", null, "使った材料"),
      m.size === 0
        ? h("p", { class: "muted" }, "材料が登録された商品がありません。「商品」の編集で材料を入れると出てきます。")
        : h(
            "div",
            { class: "ptable ptable--two" },
            ...[...m].map(([name, qty]) =>
              h("div", { class: `ptable__row${qty === 0 ? " is-zero" : ""}` }, h("span", null, name), h("span", { class: "num" }, qty.toLocaleString("ja-JP"))),
            ),
          ),
      h("p", { class: "muted small" }, "売れた個数に、今の商品の設定の材料の量を掛けて足しています。"),
    );
  }

  body.append(
    h(
      "div",
      { class: "page__head" },
      h("h1", { class: "page__title" }, "集計"),
      h("span", { class: "page__tools" }, h("button", { class: "btn", type: "button", onclick: () => void load() }, "読み直す")),
      h("p", { class: "muted" }, "開局から閉局までの区間を選んで、精算・時間帯ごとの売上・商品と材料の数を見ます。区間は複数選べます。"),
    ),
    holder,
  );
  void load();
  return body;
}

/** 棒グラフ（SVG）。棒は 24px まで、上だけ角を丸める */
function barChart(s: Slots, from: number, to: number, max: number, width: number, tip: HTMLElement): HTMLElement {
  const n = (to - from) / SLOT_MIN + 1;
  const left = 52;
  const right = 8;
  const top = 18;
  const height = 150;
  const bottom = 22;
  const band = (width - left - right) / n;
  const bar = Math.min(24, Math.max(2, band - 2));
  const ticks = niceTicks(max);
  const yMax = ticks[ticks.length - 1];
  const y = (v: number) => top + height - (v / yMax) * height;
  const NS = "http://www.w3.org/2000/svg";
  const el = <K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>, text?: string) => {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
    if (text !== undefined) e.textContent = text;
    return e;
  };

  const svg = el("svg", { width, height: top + height + bottom, viewBox: `0 0 ${width} ${top + height + bottom}`, class: "chart__svg", role: "img" });
  const total = [...s.slots.values()].reduce((a, v) => a + v.amount, 0);
  svg.setAttribute("aria-label", `${periodLabel(s.period)} の時間帯ごとの売上。合計 ${yen(total)}`);
  for (const t of ticks) {
    svg.append(el("line", { x1: left, x2: width - right, y1: y(t), y2: y(t), class: "chart__grid" }));
    svg.append(el("text", { x: left - 6, y: y(t) + 4, class: "chart__axis", "text-anchor": "end" }, compact(t)));
  }
  // 1 時間ごとに時刻を出す（狭ければ 2 時間ごと）
  const every = band * 2 < 34 ? 4 : 2;
  let peak: { x: number; v: number } | null = null;
  for (let i = 0; i < n; i++) {
    const slot = from + i * SLOT_MIN;
    const v = s.slots.get(slot);
    const cx = left + band * i + band / 2;
    if (slot % 60 === 0 && (i % every === 0 || every === 2)) {
      svg.append(el("text", { x: cx, y: top + height + 16, class: "chart__axis", "text-anchor": "middle" }, slotLabel(slot)));
    }
    if (!v || v.amount <= 0) continue;
    const yy = y(v.amount);
    const hgt = top + height - yy;
    const r = Math.min(4, bar / 2, hgt);
    const x0 = cx - bar / 2;
    const path = el("path", {
      d: `M${x0},${top + height} V${yy + r} Q${x0},${yy} ${x0 + r},${yy} H${x0 + bar - r} Q${x0 + bar},${yy} ${x0 + bar},${yy + r} V${top + height} Z`,
      class: "chart__bar",
    });
    // 当たり判定は棒より広く、帯の全体にする
    const hit = el("rect", { x: left + band * i, y: top, width: band, height, class: "chart__hit", tabindex: 0 });
    const label = `${slotLabel(slot)}〜${slotLabel(slot + SLOT_MIN)}　${yen(v.amount)}（${v.count} 件）`;
    hit.setAttribute("aria-label", label);
    const show = () => {
      tip.hidden = false;
      tip.textContent = `${periodLabel(s.period).split(" ")[0]} ${label}`;
      const box = svg.getBoundingClientRect();
      const host = tip.parentElement!.getBoundingClientRect();
      tip.style.left = `${Math.min(box.left - host.left + cx, host.width - 200)}px`;
      tip.style.top = `${box.top - host.top + yy - 34}px`;
      path.classList.add("is-hover");
    };
    const hide = () => {
      tip.hidden = true;
      path.classList.remove("is-hover");
    };
    hit.addEventListener("pointerenter", show);
    hit.addEventListener("pointerleave", hide);
    hit.addEventListener("focus", show);
    hit.addEventListener("blur", hide);
    svg.append(path, hit);
    if (!peak || v.amount > peak.v) peak = { x: cx, v: v.amount };
  }
  // いちばん売れた時間帯だけ、棒の上に額を出す
  if (peak) svg.append(el("text", { x: peak.x, y: y(peak.v) - 5, class: "chart__label", "text-anchor": "middle" }, yen(peak.v)));
  svg.append(el("line", { x1: left, x2: width - right, y1: top + height, y2: top + height, class: "chart__base" }));

  return h(
    "figure",
    { class: "chart" },
    h("figcaption", null, h("b", null, `#${s.period.no} ${periodLabel(s.period)}`), h("span", { class: "muted small" }, `合計 ${yen(total)}`)),
    svg as unknown as HTMLElement,
  );
}

function niceTicks(max: number): number[] {
  const raw = max / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((x) => x >= raw) ?? raw;
  const out: number[] = [];
  for (let v = 0; v <= max + step * 0.001; v += step) out.push(v);
  if (out[out.length - 1] < max) out.push(out[out.length - 1] + step);
  return out;
}

const compact = (v: number) => (v >= 10000 ? `${(v / 10000).toLocaleString("ja-JP", { maximumFractionDigits: 1 })}万` : v.toLocaleString("ja-JP"));

function slotTable(series: Slots[], from: number, to: number): HTMLElement {
  const slots: number[] = [];
  for (let m = from; m <= to; m += SLOT_MIN) slots.push(m);
  return h(
    "div",
    { class: "slot-table", style: `--cols:${series.length}` },
    h("span", { class: "slot-table__head" }, "時間帯"),
    ...series.map((s) => h("span", { class: "slot-table__head" }, `#${s.period.no} ${periodLabel(s.period).split(" ")[0]}`)),
    ...slots.flatMap((m) => [
      h("span", { class: "num" }, `${slotLabel(m)}〜`),
      ...series.map((s) => {
        const v = s.slots.get(m);
        return h("span", { class: "num" }, v ? `${yen(v.amount)}（${v.count}）` : "—");
      }),
    ]),
  );
}

// ---------- レシート ----------

const TYPE_LABEL: Record<EventType, string> = {
  sale: "会計",
  void: "取消",
  refund: "返金",
  cash_in: "入金",
  cash_out: "出金",
  open: "開局",
  close: "閉局",
  x: "点検",
};

const FILTERS: { id: string; label: string; types: EventType[] }[] = [
  { id: "sales", label: "会計", types: ["sale"] },
  { id: "fix", label: "取消・返金", types: ["void", "refund"] },
  { id: "cash", label: "お金", types: ["cash_in", "cash_out", "open", "close", "x"] },
  { id: "all", label: "すべて", types: ["sale", "void", "refund", "cash_in", "cash_out", "open", "close", "x"] },
];

let filter = "sales";

export function renderReceipts(app: BackStage, focusId?: number): HTMLElement {
  const body = h("div", { class: "page" });
  const holder = h("div", { class: "page" }, h("p", { class: "muted" }, "台帳を読み込んでいます…"));
  const find = h("input", { class: "field num find__input", type: "text", inputmode: "numeric", placeholder: "台帳番号", "aria-label": "台帳番号で探す" });
  let data: Data | null = null;

  async function load(): Promise<void> {
    data = await loadData(app);
    if (!data) return;
    const d = data;
    const list = h("div", { class: "card receipts" });
    const chips = h("div", { class: "chips" });
    const draw = () => {
      chips.replaceChildren(
        ...FILTERS.map((f) =>
          h("button", { class: `chipbtn${filter === f.id ? " is-on" : ""}`, type: "button", "aria-pressed": String(filter === f.id), onclick: () => ((filter = f.id), draw()) }, f.label),
        ),
      );
      drawList(d, list);
    };
    holder.replaceChildren(periodPicker(d, draw), chips, list);
    draw();
    if (focusId !== undefined) openEntry(d, focusId);
  }

  function drawList(d: Data, list: HTMLElement): void {
    const types = FILTERS.find((f) => f.id === filter)!.types;
    const voided = voidMap(d.all);
    const rows = picked(d)
      .flatMap((p) => [p.open, ...p.entries])
      .filter((e) => types.includes(e.event.type))
      .sort((a, b) => b.id - a.id);
    if (rows.length === 0) {
      list.replaceChildren(h("p", { class: "muted pad" }, "この区間には当てはまる記録がありません。"));
      return;
    }
    list.replaceChildren(
      h("div", { class: "receipts__row receipts__head", "aria-hidden": "true" }, h("span", null, "番号"), h("span", null, "時刻"), h("span", null, "種類"), h("span", null, "内容"), h("span", null, "金額")),
      ...rows.map((e) => {
        const isVoided = e.event.type === "sale" && voided.has(e.id);
        return h(
          "button",
          { class: `receipts__row${isVoided ? " is-void" : ""}`, type: "button", onclick: () => openEntry(d, e.id) },
          h("span", { class: "num" }, `#${e.id}`),
          h("span", { class: "num" }, `${hm(e.event.occurred_at)}`),
          h("span", null, h("span", { class: `kind kind--${e.event.type}` }, TYPE_LABEL[e.event.type])),
          h("span", { class: "receipts__text" }, summaryText(d, e), isVoided ? h("span", { class: "tag" }, "取消済み") : null),
          h("span", { class: "num receipts__amount" }, amountText(d, e)),
        );
      }),
    );
  }

  function summaryText(d: Data, e: LedgerEntry): string {
    switch (e.event.type) {
      case "sale":
      case "refund": {
        const text = (e.event.items ?? []).map((it) => `${productName(d, it.product_id)} ×${Math.abs(it.quantity)}`).join("、");
        const m = methodOf(e);
        return m === "cash" ? text : `${text}（${methodName(d, m)}）`;
      }
      case "void":
        return `#${e.event.ref_event_id} を取消${e.event.reason ? `: ${e.event.reason}` : ""}`;
      case "open":
      case "close":
      case "x":
        return `数えた額 ${yen(cashTotal(e.event.cash_count))}`;
      default:
        return e.event.reason ?? "";
    }
  }

  function amountText(d: Data, e: LedgerEntry): string {
    switch (e.event.type) {
      case "sale":
      case "refund":
        return money(amountOf(e));
      case "void": {
        const ref = d.all.find((x) => x.id === e.event.ref_event_id);
        return ref ? `−${yen(amountOf(ref))}` : signed(e.event.cash_delta);
      }
      case "open":
        return yen(cashTotal(e.event.cash_count));
      case "close":
      case "x":
        return e.event.cash_delta ? `差 ${signed(e.event.cash_delta)}` : "差なし";
      default:
        return signed(e.event.cash_delta);
    }
  }

  function openEntry(d: Data, id: number): void {
    const e = d.all.find((x) => x.id === id);
    if (!e) return toast(`台帳 #${id} は見つかりません`);
    const ev = e.event;
    const voided = voidMap(d.all).get(e.id);
    const when = new Date(ev.occurred_at).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const content = h(
      "div",
      { class: "detail receipt" },
      h(
        "p",
        { class: "muted" },
        `${when}・${TYPE_LABEL[ev.type]}・担当 ${operatorName(d, ev.operator)}`,
        ev.source && ev.source !== "pos" ? `・${ev.source === "discord" ? "Discord" : ev.source === "backstage" ? "BackStage" : ev.source}から` : "",
      ),
    );

    if (ev.type === "sale" || ev.type === "refund") {
      content.append(
        h(
          "div",
          { class: "detail__lines" },
          ...(ev.items ?? []).map((it) =>
            h(
              "div",
              { class: "line" },
              h("span", null, `${productName(d, it.product_id)} × ${Math.abs(it.quantity)}`),
              h("span", { class: "num muted" }, `@${yen(it.unit_price)}`),
              h("span", { class: "num" }, money(it.unit_price * it.quantity)),
            ),
          ),
          ...discountLines(d, e),
          h("div", { class: "line line--total" }, h("span", null, ev.type === "refund" ? "返金" : "合計"), h("span", { class: "num" }, money(amountOf(e)))),
        ),
      );
      if (ev.type === "sale") content.append(paymentBlock(d, e));
      if (ev.reason) content.append(h("p", null, `理由: ${ev.reason}`));
      if (voided) {
        content.append(
          h(
            "p",
            { class: "notice" },
            `この会計は #${voided.id}（${hm(voided.event.occurred_at)}）で取り消されています。${voided.event.reason ? `理由: ${voided.event.reason}` : ""}`,
          ),
        );
      }
    } else if (ev.type === "void") {
      const ref = d.all.find((x) => x.id === ev.ref_event_id);
      content.append(
        h("p", null, `会計 #${ev.ref_event_id}${ref ? `（${hm(ref.event.occurred_at)}・${yen(amountOf(ref))}）` : ""} を取り消しました。`),
        h("p", null, `理由: ${ev.reason || "（なし）"}`),
        h("button", { class: "btn", type: "button", onclick: () => openEntry(d, ev.ref_event_id!) }, `#${ev.ref_event_id} を見る`),
      );
    } else {
      content.append(cashBlock(e, d.all.some((x) => x.id < e.id && x.event.type === "close")));
    }

    void modal(`台帳 #${e.id}`, content, [{ label: "閉じる" }]);
  }

  function discountLines(d: Data, e: LedgerEntry): HTMLElement[] {
    const total = discountOf(e.event);
    if (!total) return [];
    const ids = typeof e.event.discount === "object" ? (e.event.discount.ids ?? []) : [];
    const uses = new Map<number, number>();
    for (const id of ids) uses.set(id, (uses.get(id) ?? 0) + 1);
    const out: HTMLElement[] = [];
    let rest = total;
    for (const [id, n] of uses) {
      const rule = d.discounts.find((x) => x.id === id);
      const amount = rule ? Math.min(rest, rule.discount * n) : 0;
      if (!rule || amount <= 0) continue;
      rest -= amount;
      out.push(h("div", { class: "line line--discount" }, h("span", null, `${rule.name}${n > 1 ? ` ×${n}` : ""}`), h("span", { class: "num" }, `−${yen(amount)}`)));
    }
    if (rest > 0) out.push(h("div", { class: "line line--discount" }, h("span", null, out.length || uses.size === 0 ? "値引き" : "割引"), h("span", { class: "num" }, `−${yen(rest)}`)));
    return out;
  }

  /** 預かりとおつり。cash_count は「受け取った分 − 返した分」なので、プラスとマイナスに分ける */
  function paymentBlock(d: Data, e: LedgerEntry): HTMLElement {
    const m = methodOf(e);
    if (m !== "cash") return h("p", null, `支払い: ${methodName(d, m)}（レジのお金は動いていません）`);
    const c = e.event.cash_count;
    const got = DENOMS.filter((x) => (c?.[`yen_${x}`] ?? 0) > 0);
    const back = DENOMS.filter((x) => (c?.[`yen_${x}`] ?? 0) < 0);
    const deposit = got.reduce((n, x) => n + x * c![`yen_${x}`], 0);
    const change = back.reduce((n, x) => n - x * c![`yen_${x}`], 0);
    const chips = (ds: typeof DENOMS[number][], sign: 1 | -1) => ds.map((x) => `${denomName(x)} ${sign * c![`yen_${x}`]}枚`).join("・") || "なし";
    return h(
      "div",
      { class: "detail__lines" },
      h("div", { class: "line" }, h("span", null, "預かり"), h("span", { class: "muted small" }, chips(got, 1)), h("span", { class: "num" }, yen(deposit))),
      h("div", { class: "line" }, h("span", null, "おつり"), h("span", { class: "muted small" }, chips(back, -1)), h("span", { class: "num" }, yen(change))),
    );
  }

  /** afterClose: この行より前に閉局があるか（無ければ、初めての開局） */
  function cashBlock(e: LedgerEntry, afterClose: boolean): HTMLElement {
    const c = e.event.cash_count;
    const counted = e.event.type === "open" || e.event.type === "close" || e.event.type === "x";
    return h(
      "div",
      { class: "detail__lines" },
      ...DENOMS.filter((x) => (c?.[`yen_${x}`] ?? 0) !== 0).map((x) =>
        h("div", { class: "line" }, h("span", null, denomName(x)), h("span", { class: "num muted" }, `${c![`yen_${x}`]} 枚`), h("span", { class: "num" }, yen(x * c![`yen_${x}`]))),
      ),
      h("div", { class: "line line--total" }, h("span", null, counted ? "数えた額" : "金額"), h("span", { class: "num" }, yen(cashTotal(c)))),
      !counted
        ? null
        : e.event.type === "open" && !afterClose
          ? h("p", { class: "muted small" }, "初めての開局です（前回の閉局はありません）。")
          : h("div", { class: "line" }, h("span", null, e.event.type === "open" ? "前回の閉局との差" : "理論在高との差"), h("span", { class: "num" }, signed(e.event.cash_delta))),
    );
  }

  body.append(
    h(
      "div",
      { class: "page__head" },
      h("h1", { class: "page__title" }, "レシート"),
      h(
        "form",
        {
          class: "page__tools find",
          onsubmit: (ev: Event) => {
            ev.preventDefault();
            const n = Number(find.value.trim().replace(/^#/, ""));
            if (!Number.isInteger(n) || n <= 0) return toast("台帳番号を数字で入れてください");
            if (data) openEntry(data, n);
          },
        },
        find,
        h("button", { class: "btn", type: "submit" }, "開く"),
        h("button", { class: "btn", type: "button", onclick: () => void load() }, "読み直す"),
      ),
      h("p", { class: "muted" }, "台帳の記録を、区間と種類で絞って見ます。押すとレシートの中身が出ます。打ち間違いの取消は「売上・取消」から行います。"),
    ),
    holder,
  );
  void load();
  return body;
}
