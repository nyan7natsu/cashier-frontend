import type { CashCount } from "../money.ts";
import type { DiscountRule } from "../pricing.ts";

/** backstage の API。認証は Discord ログインの Cookie（同じオリジンなので自動で付く） */

export type Session = {
  user_id: string;
  user_name: string;
  expires_at: string;
};

export type Status = {
  is_open: boolean;
  cash_count: CashCount | null;
  expected_cash: number;
  last_event_id: number;
};

export type Product = {
  id: number;
  name: string;
  price: number;
  category?: string;
  /** false なら売り止め */
  enabled?: boolean;
  /** レシピ（材料と数量） */
  items?: { product_name: string; quantity: number }[];
};

export type SaleItem = { product_id: number; quantity: number; unit_price: number };

/** 割引のルール（BackStage では id が必ずある） */
export type Discount = DiscountRule & { id: number };

export type EventType = "sale" | "void" | "refund" | "cash_in" | "cash_out" | "open" | "close" | "x";

/** 台帳の 1 行（/api/backstage/ledger）。種類によって入っている項目が違う */
export type LedgerEntry = {
  id: number;
  recorded_at: string;
  event: {
    type: EventType;
    idempotency_key: string;
    source: string;
    cash_delta: number;
    discount: number | { discount_price: number; ids?: number[] };
    operator: string | number;
    occurred_at: string;
    cash_count?: CashCount;
    /** sale は正の数量、refund は負の数量 */
    items?: SaleItem[];
    /** void・refund の理由 */
    reason?: string;
    /** void が取り消した会計の台帳番号 */
    ref_event_id?: number;
    /** 支払い方法（まだサーバーが対応していなければ無い。無ければ現金） */
    payment_method?: string;
  };
};

/** 支払い方法（/api/register/payment_methods） */
export type PaymentMethod = { id: string; name: string; enabled?: boolean };

/** /api/backstage/sales の 1 件（台帳の行そのもの） */
export type SaleEntry = {
  id: number;
  recorded_at: string;
  event: {
    idempotency_key: string;
    occurred_at: string;
    operator: string | number;
    items: SaleItem[];
    /** 以前の台帳は数値、今は { discount_price, ids }。discountOf() で読む */
    discount: number | { discount_price: number; ids?: number[] };
    cash_delta: number;
    cash_count: CashCount;
    voided?: boolean;
    void_reason?: string;
    /** 支払い方法（無ければ現金） */
    payment_method?: string;
  };
  voided?: boolean;
};

export type Mismatch = {
  error: "cash_count_mismatch";
  detail?: string;
  expected?: number;
  reported?: number;
  diff?: number;
};

export type Result<T> =
  | { ok: true; data: T }
  | { ok: false; kind: "network" }
  | { ok: false; kind: "http"; status: number; body: Record<string, unknown> | null };

const TIMEOUT_MS = 10_000;

/**
 * JSON の中の大きな整数（Discord の ID など）を、精度を落とさないよう文字列のまま読む。
 * 16 桁以上の数字だけを対象にする
 */
function parseJsonKeepingIds(text: string): unknown {
  const safe = text.replace(/([:\[,]\s*)(\d{16,})(?=\s*[,\]}])/g, '$1"$2"');
  return JSON.parse(safe);
}

async function request<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<Result<T>> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return { ok: false, kind: "network" };
  }
  let parsed: unknown = null;
  try {
    const text = await res.text();
    parsed = text ? parseJsonKeepingIds(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    return { ok: false, kind: "http", status: res.status, body: (parsed as Record<string, unknown>) ?? null };
  }
  return { ok: true, data: parsed as T };
}

export const api = {
  session: () => request<Session>("GET", "/backstage/discord/session"),
  status: () => request<Status>("GET", "/register/status"),
  /** 売り止め（enabled: false）の商品も含めて取る。過去の会計の商品名を出すため */
  products: () => request<{ products: Product[] }>("GET", "/register/products?all=true"),
  sales: () => request<{ sales: SaleEntry[] }>("GET", "/backstage/sales"),
  open: (body: { idempotency_key: string; cash_count: CashCount; ignore_mismatch?: boolean }) =>
    request<{ event_id: number }>("POST", "/backstage/open", body),
  xReport: (body: { idempotency_key: string; cash_count: CashCount; ignore_mismatch?: boolean }) =>
    request<{ event_id: number }>("POST", "/backstage/x_report", body),
  /** 売れた分の材料の合計（台帳の全期間、取消を除く） */
  items: () => request<{ item_counts: Record<string, number> }>("GET", "/backstage/items"),
  void: (body: { idempotency_key: string; target_key: string; reason: string }) =>
    request<{ void_event_id: number }>("POST", "/backstage/void", body),
  /** 台帳。lastId より後の行だけを返す（0 なら全部） */
  ledger: (lastId = 0) => request<{ entries: LedgerEntry[]; last_id: number }>("GET", `/backstage/ledger?last_id=${lastId}`),
  /** 商品を 1 つ足すか直す（id が同じなら置き換え） */
  saveProduct: (p: Product) => request<{ status: string }>("POST", "/register/products", p),
  /** 商品の一覧を丸ごと置き換える（並べ替え用。今ある商品は消せない） */
  putProducts: (ps: Product[]) => request<{ status: string }>("PUT", "/register/products", ps),
  /** 売り止めの割引も含めて取る */
  discounts: () => request<{ discounts: Discount[] }>("GET", "/register/discounts?all=true"),
  saveDiscount: (d: Discount) => request<{ status: string }>("POST", "/register/discounts", d),
  putDiscounts: (ds: Discount[]) => request<{ status: string }>("PUT", "/register/discounts", ds),
  /** 金種ごとの「少ない・多い」の目安（Cookie で読めないサーバーでは 401） */
  threshold: () => request<{ near_full: CashCount; near_empty: CashCount }>("GET", "/cash/threshold"),
  /** 担当者の名前（Cookie で読めないサーバーでは 401） */
  operators: () => request<{ operators: { id: string; name: string }[] }>("GET", "/register/operators"),
  /** 支払い方法（まだ無いサーバーでは 404） */
  paymentMethods: () => request<{ payment_methods: PaymentMethod[] }>("GET", "/register/payment_methods"),
};

export const LOGIN_URL = "/api/backstage/discord/login";
export const LOGOUT_URL = "/api/backstage/discord/logout";

/** 失敗を、人が読める短い文にする */
export function describe(r: Exclude<Result<unknown>, { ok: true }>): string {
  if (r.kind === "network") return "サーバーにつながりません（オフラインかもしれません）";
  const error = typeof r.body?.error === "string" ? r.body.error : "";
  switch (r.status) {
    case 401:
      return "ログインが切れました。もう一度ログインしてください";
    case 409:
      if (error.includes("already open")) return "レジはもう開いています";
      if (error.includes("closed")) return "レジが閉じています";
      if (error.includes("state")) return "ほかの操作と重なりました。もう一度試してください";
      return "今はこの操作ができません";
    case 422:
      return error === "cash_count_mismatch" ? "数えたお金が理論在高と合いません" : "入力の内容が受け付けられませんでした";
    default:
      return r.status >= 500 ? `サーバーでエラーが起きました（${r.status}）` : `エラー（${r.status}）`;
  }
}

/** 会計の値引き額。台帳の古い形（数値）と新しい形（{ discount_price, ids }）の両方を読む */
export function discountOf(e: { discount: SaleEntry["event"]["discount"] }): number {
  const d = e.discount;
  if (typeof d === "number") return d;
  return typeof d?.discount_price === "number" ? d.discount_price : 0;
}
