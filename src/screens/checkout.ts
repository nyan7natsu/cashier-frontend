import type { App } from "../app.ts";
import { h } from "../dom.ts";
import { yen } from "../money.ts";
import type { SaleRecord } from "../queue.ts";
import { renderProducts } from "./products.ts";

/**
 * 会計（預かり・確定後）の画面を、横向き（PC・iPad）では商品の画面に重ねて出す。
 *
 * - 左の 2/3: 商品の画面を暗くして、そのまま下に残す（触れない）。暗いところを押すと onScrim
 * - 真ん中の 1/3: 明細（ticket）
 * - 右の 1/3: panel（キーパッド、確定後の画面）
 *
 * 縦向きでは panel だけを出す（下の商品と明細は CSS で隠す）。
 * 回転しても描き直さずに済むよう、どちらの向きでも同じ中身を作っておく
 */
export function checkoutLayer(
  app: App,
  kind: "payment" | "done",
  panel: HTMLElement,
  ticket: HTMLElement,
  onScrim: () => void,
): HTMLElement {
  return h(
    "div",
    { class: `checkout checkout--${kind}` },
    h("div", { class: "checkout__under", inert: true, "aria-hidden": "true" }, renderProducts(app)),
    h("div", { class: "checkout__scrim", onclick: onScrim }),
    ticket,
    panel,
  );
}

type Line = { name: string; qty: number; amount: number };
type Discount = { label: string; amount: number };

function ticketBody(title: string, lines: Line[], discounts: Discount[], total: number): Node[] {
  const count = lines.reduce((n, l) => n + l.qty, 0);
  return [
    h("h2", { class: "ticket__title" }, `${title}（${count}点）`),
    h(
      "div",
      { class: "ticket__lines" },
      ...lines.map((l) =>
        h(
          "div",
          { class: "ticket__line" },
          h("span", { class: "ticket__name" }, l.name),
          h("span", { class: "ticket__qty num" }, `×${l.qty}`),
          h("span", { class: "num" }, yen(l.amount)),
        ),
      ),
      ...discounts.map((d) =>
        h(
          "div",
          { class: "ticket__line ticket__line--discount" },
          h("span", { class: "ticket__name" }, d.label),
          h("span", null),
          h("span", { class: "num" }, `−${yen(d.amount)}`),
        ),
      ),
    ),
    h("div", { class: "ticket__total" }, h("span", null, "合計"), h("span", { class: "num" }, yen(total))),
  ];
}

/** これから会計する分（選んでいる商品）の明細 */
export function cartTicket(app: App): Node[] {
  const lines = app.products
    .filter((p) => app.qty(p.id) > 0)
    .map((p) => ({ name: p.name, qty: app.qty(p.id), amount: p.price * app.qty(p.id) }));
  const discounts = app.autoDiscount.applied.map((a) => ({ label: a.count > 1 ? `${a.name} ×${a.count}` : a.name, amount: a.amount }));
  if (app.discount > 0) discounts.push({ label: "値引き", amount: app.discount });
  return ticketBody("お会計", lines, discounts, app.total);
}

/** 確定した会計の明細。割引の名前は、送った discount_ids から引く */
export function saleTicket(app: App, sale: SaleRecord): Node[] {
  const lines = sale.payload.items.map((it) => ({
    name: app.products.find((p) => p.id === it.product_id)?.name ?? `商品 ${it.product_id}`,
    qty: it.quantity,
    amount: it.unit_price * it.quantity,
  }));

  const uses = new Map<number, number>();
  for (const id of sale.payload.discount_ids ?? []) uses.set(id, (uses.get(id) ?? 0) + 1);
  const discounts: Discount[] = [];
  let rest = sale.payload.discount;
  for (const [id, n] of uses) {
    const rule = app.discounts.find((d) => d.id === id);
    if (!rule) continue;
    const amount = Math.min(rest, rule.discount * n);
    discounts.push({ label: n > 1 ? `${rule.name} ×${n}` : rule.name, amount });
    rest -= amount;
  }
  // 割引のルールで説明できない分は、手で入れた値引き（ルールが消えていたときもここに入る）
  if (rest > 0) discounts.push({ label: discounts.length > 0 || uses.size === 0 ? "値引き" : "割引", amount: rest });

  return ticketBody("会計済み", lines, discounts, sale.total);
}
