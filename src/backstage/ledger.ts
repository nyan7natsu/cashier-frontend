import { DENOMS, type CashCount } from "../money.ts";
import { api, discountOf, type LedgerEntry, type Product, type Result } from "./api.ts";

/**
 * 台帳を読み、開局〜閉局の区間に分けて集計する。
 *
 * 台帳は足されるだけで書き換わらないので、一度読んだ分は覚えておき、
 * 次からは最後の番号より後ろだけを読む。
 */

let cache: LedgerEntry[] = [];
let lastId = 0;

/** 台帳を最新にして返す。読めなければ失敗をそのまま返す */
export async function loadLedger(): Promise<Result<LedgerEntry[]>> {
  const r = await api.ledger(lastId);
  if (!r.ok) return r;
  const fresh = (r.data.entries ?? []).filter((e) => e.id > lastId);
  cache = [...cache, ...fresh].sort((a, b) => a.id - b.id);
  lastId = Math.max(lastId, r.data.last_id ?? 0, ...fresh.map((e) => e.id));
  return { ok: true, data: cache };
}

export function cashTotal(c: Partial<CashCount> | undefined): number {
  if (!c) return 0;
  return DENOMS.reduce((sum, d) => sum + d * (c[`yen_${d}`] ?? 0), 0);
}

/** 会計の金額（明細の合計 − 値引き）。返金は数量がマイナスなので、マイナスの額になる */
export function amountOf(e: LedgerEntry): number {
  const items = e.event.items ?? [];
  return items.reduce((sum, it) => sum + it.unit_price * it.quantity, 0) - discountOf(e.event);
}

export function methodOf(e: LedgerEntry): string {
  return e.event.payment_method ?? "cash";
}

/** 取り消された会計の台帳番号 → 取消の行 */
export function voidMap(entries: readonly LedgerEntry[]): Map<number, LedgerEntry> {
  const m = new Map<number, LedgerEntry>();
  for (const e of entries) if (e.event.type === "void" && e.event.ref_event_id !== undefined) m.set(e.event.ref_event_id, e);
  return m;
}

// ---------- 区間 ----------

export type Period = {
  /** 1 から数えた番号（古い順） */
  no: number;
  open: LedgerEntry;
  /** まだ閉局していなければ null */
  close: LedgerEntry | null;
  /** 開局の次から閉局まで（閉局を含む） */
  entries: LedgerEntry[];
  /** この開局の前に閉局があったか（なければ開局の差は「初めの準備金」） */
  afterClose: boolean;
};

export function periods(all: readonly LedgerEntry[]): Period[] {
  const out: Period[] = [];
  let cur: Period | null = null;
  let closedBefore = false;
  for (const e of all) {
    if (e.event.type === "open") {
      cur = { no: out.length + 1, open: e, close: null, entries: [], afterClose: closedBefore };
      out.push(cur);
    } else if (cur) {
      cur.entries.push(e);
      if (e.event.type === "close") {
        cur.close = e;
        cur = null;
        closedBefore = true;
      }
    } else if (e.event.type === "close") {
      closedBefore = true;
    }
  }
  return out;
}

const DAY = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", weekday: "short" });
const HM = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hour12: false });

export const dayLabel = (iso: string) => DAY.format(new Date(iso));
export const hm = (iso: string) => HM.format(new Date(iso));

/** 「11/21(金) 10:12〜22:05」 */
export function periodLabel(p: Period): string {
  const start = p.open.event.occurred_at;
  const end = p.close?.event.occurred_at;
  if (!end) return `${dayLabel(start)} ${hm(start)}〜（開局中）`;
  const sameDay = dayLabel(start) === dayLabel(end);
  return `${dayLabel(start)} ${hm(start)}〜${sameDay ? "" : `${dayLabel(end)} `}${hm(end)}`;
}

// ---------- 精算（お金の動き） ----------

export type Settlement = {
  period: Period;
  openCash: number;
  /** 閉局のときに数えた額。開局中なら null */
  closeCash: number | null;
  /** 開局中なら、今の理論在高 */
  expectedNow: number;
  /** 会計の売上（明細 − 値引き。支払い方法を問わない） */
  sales: number;
  saleCount: number;
  /** 取消（マイナス） */
  voids: number;
  voidCount: number;
  /** 返金（マイナス） */
  refunds: number;
  refundCount: number;
  /** 支払い方法ごとの売上（取消・返金を引いたあと） */
  byMethod: Map<string, number>;
  /** 現金の動き（cash_delta） */
  cash: { sale: number; void: number; refund: number; cashIn: number; cashOut: number; x: number; close: number };
  /** 前回の閉局と、この開局で数えた額の差。初めての開局なら null */
  openDiff: number | null;
};

export function settle(p: Period, all: readonly LedgerEntry[]): Settlement {
  const byId = new Map(all.map((e) => [e.id, e]));
  const s: Settlement = {
    period: p,
    openCash: cashTotal(p.open.event.cash_count),
    closeCash: p.close ? cashTotal(p.close.event.cash_count) : null,
    expectedNow: 0,
    sales: 0,
    saleCount: 0,
    voids: 0,
    voidCount: 0,
    refunds: 0,
    refundCount: 0,
    byMethod: new Map(),
    cash: { sale: 0, void: 0, refund: 0, cashIn: 0, cashOut: 0, x: 0, close: 0 },
    openDiff: p.afterClose ? p.open.event.cash_delta : null,
  };
  const addMethod = (m: string, v: number) => s.byMethod.set(m, (s.byMethod.get(m) ?? 0) + v);
  let moved = 0;
  for (const e of p.entries) {
    const d = e.event.cash_delta;
    moved += d;
    switch (e.event.type) {
      case "sale":
        s.sales += amountOf(e);
        s.saleCount += 1;
        s.cash.sale += d;
        addMethod(methodOf(e), amountOf(e));
        break;
      case "void": {
        const ref = e.event.ref_event_id === undefined ? undefined : byId.get(e.event.ref_event_id);
        const v = ref ? -amountOf(ref) : d;
        s.voids += v;
        s.voidCount += 1;
        s.cash.void += d;
        addMethod(ref ? methodOf(ref) : "cash", v);
        break;
      }
      case "refund":
        s.refunds += amountOf(e);
        s.refundCount += 1;
        s.cash.refund += d;
        addMethod(methodOf(e), amountOf(e));
        break;
      case "cash_in":
        s.cash.cashIn += d;
        break;
      case "cash_out":
        s.cash.cashOut += d;
        break;
      case "x":
        s.cash.x += d;
        break;
      case "close":
        s.cash.close += d;
        break;
    }
  }
  s.expectedNow = s.openCash + moved - s.cash.close;
  return s;
}

export const netSales = (s: Settlement) => s.sales + s.voids + s.refunds;

// ---------- 商品・材料 ----------

export type ProductTotal = { id: number; qty: number; amount: number };

/** 選んだ区間で売れた商品（取消した会計は数えず、返金は引く） */
export function productTotals(ps: readonly Period[], all: readonly LedgerEntry[]): Map<number, ProductTotal> {
  const voided = voidMap(all);
  const m = new Map<number, ProductTotal>();
  for (const p of ps) {
    for (const e of p.entries) {
      if (e.event.type !== "sale" && e.event.type !== "refund") continue;
      if (e.event.type === "sale" && voided.has(e.id)) continue;
      for (const it of e.event.items ?? []) {
        const cur = m.get(it.product_id) ?? { id: it.product_id, qty: 0, amount: 0 };
        cur.qty += it.quantity;
        cur.amount += it.quantity * it.unit_price;
        m.set(it.product_id, cur);
      }
    }
  }
  return m;
}

/** 売れた商品の数から、材料をどれだけ使ったか（材料は今の商品の設定で数える） */
export function materialTotals(totals: Map<number, ProductTotal>, products: readonly Product[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const p of products) for (const it of p.items ?? []) if (!m.has(it.product_name)) m.set(it.product_name, 0);
  for (const t of totals.values()) {
    const p = products.find((x) => x.id === t.id);
    for (const it of p?.items ?? []) m.set(it.product_name, (m.get(it.product_name) ?? 0) + it.quantity * t.qty);
  }
  return m;
}

// ---------- 時間帯 ----------

export const SLOT_MIN = 30;

/** 日本時間の 0 時からの分（30 分ごとに切り下げ） */
function slotOf(iso: string): number {
  const parts = HM.formatToParts(new Date(iso));
  const h = Number(parts.find((x) => x.type === "hour")?.value ?? 0) % 24;
  const min = Number(parts.find((x) => x.type === "minute")?.value ?? 0);
  return Math.floor((h * 60 + min) / SLOT_MIN) * SLOT_MIN;
}

export type Slots = { period: Period; slots: Map<number, { amount: number; count: number }> };

/** 区間ごとに、30 分ごとの売上と会計の数（取消した会計は数えない） */
export function hourly(ps: readonly Period[], all: readonly LedgerEntry[]): Slots[] {
  const voided = voidMap(all);
  return ps.map((p) => {
    const slots = new Map<number, { amount: number; count: number }>();
    for (const e of p.entries) {
      if (e.event.type !== "sale" || voided.has(e.id)) continue;
      const k = slotOf(e.event.occurred_at);
      const cur = slots.get(k) ?? { amount: 0, count: 0 };
      cur.amount += amountOf(e);
      cur.count += 1;
      slots.set(k, cur);
    }
    return { period: p, slots };
  });
}

export const slotLabel = (min: number) => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, "0")}`;
