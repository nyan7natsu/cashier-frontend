import { h, toast } from "../dom.ts";
import { yen } from "../money.ts";
import { bestDiscount } from "../pricing.ts";
import { api, describe, type Discount, type Product, type Result } from "./api.ts";
import type { BackStage } from "./main.ts";
import { modal } from "./pages.ts";

/**
 * 商品と割引の編集。
 *
 * - 消さずに「売り止め」（enabled: false）にする。過去の会計や、端末の送信待ちが商品を参照しているため
 * - 1 件ずつの変更は POST（同じ id なら置き換え）、並べ替えは PUT（一覧を丸ごと送る）
 * - レジには、次に商品を読み直したときに反映される
 */

const REFLECT_NOTE = "保存するとすぐサーバーに残り、レジには次に商品を読み直したとき（数分以内、またはメニューの「商品を読み直す」）に反映されます。";

/** 失敗を文にする。422 ならサーバーの理由も添える */
function failText(r: Exclude<Result<unknown>, { ok: true }>): string {
  const detail = r.kind === "http" && typeof r.body?.detail === "string" ? `（${r.body.detail}）` : "";
  return describe(r) + detail;
}

async function loadCatalog(app: BackStage): Promise<{ products: Product[]; discounts: Discount[] } | null> {
  const [p, d] = await Promise.all([api.products(), api.discounts()]);
  if (!p.ok) {
    if (p.kind === "http" && p.status === 401) app.expired();
    else toast(`商品を読めませんでした: ${describe(p)}`);
    return null;
  }
  return { products: p.data.products ?? [], discounts: d.ok ? (d.data.discounts ?? []) : [] };
}

const categoriesOf = (products: readonly Product[]) => [...new Set(products.map((p) => p.category ?? ""))].filter((c) => c !== "");

function datalist(id: string, values: readonly string[]): HTMLDataListElement {
  return h("datalist", { id }, ...values.map((v) => h("option", { value: v })));
}

const toInt = (v: string) => {
  const t = v.trim().replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  return /^\d+$/.test(t) ? Number(t) : NaN;
};

// ---------- 商品 ----------

export function renderProducts(app: BackStage): HTMLElement {
  const body = h("div", { class: "page" });
  const table = h("div", { class: "card catalog" }, h("p", { class: "muted pad" }, "読み込んでいます…"));
  const orderBar = h("div", { class: "orderbar", hidden: true });
  let products: Product[] = [];
  let discounts: Discount[] = [];
  /** 並べ替えたが、まだ保存していない順番 */
  let draft: Product[] | null = null;

  async function load(): Promise<void> {
    const c = await loadCatalog(app);
    if (!c) return;
    products = c.products;
    discounts = c.discounts;
    draft = null;
    draw();
  }

  /** 同じカテゴリーが続くところを 1 つのまとまりにする（レジの見出しと同じ） */
  function blocks(list: Product[]): Product[][] {
    const out: Product[][] = [];
    for (const p of list) {
      const last = out[out.length - 1];
      if (last && (last[0].category ?? "") === (p.category ?? "")) last.push(p);
      else out.push([p]);
    }
    return out;
  }

  function move(list: Product[], id: number, delta: -1 | 1): void {
    const bs = blocks(list);
    const b = bs.find((x) => x.some((p) => p.id === id))!;
    const i = b.findIndex((p) => p.id === id);
    const j = i + delta;
    if (j < 0 || j >= b.length) return;
    [b[i], b[j]] = [b[j], b[i]];
    draft = bs.flat();
    draw();
  }

  function moveBlock(list: Product[], index: number, delta: -1 | 1): void {
    const bs = blocks(list);
    const j = index + delta;
    if (j < 0 || j >= bs.length) return;
    [bs[index], bs[j]] = [bs[j], bs[index]];
    draft = bs.flat();
    draw();
  }

  async function saveOrder(): Promise<void> {
    if (!draft) return;
    const r = await api.putProducts(draft);
    if (!r.ok) {
      if (r.kind === "http" && r.status === 401) return app.expired();
      return toast(`並び順を保存できませんでした: ${failText(r)}`);
    }
    toast("並び順を保存しました");
    await load();
  }

  async function save(p: Product, message: string): Promise<boolean> {
    const before = products.find((x) => x.id === p.id);
    const r = await api.saveProduct(p);
    if (!r.ok) {
      if (r.kind === "http" && r.status === 401) {
        app.expired();
        return false;
      }
      toast(`保存できませんでした: ${failText(r)}`);
      return false;
    }
    // 足したとき・カテゴリーを変えたときは、そのカテゴリーのまとまりの最後へ置く（見出しが分かれないように）
    if (!before || (before.category ?? "") !== (p.category ?? "")) {
      const rest = products.filter((x) => x.id !== p.id);
      const at = rest.map((x) => x.category ?? "").lastIndexOf(p.category ?? "");
      const next = at < 0 ? [...rest, p] : [...rest.slice(0, at + 1), p, ...rest.slice(at + 1)];
      const o = await api.putProducts(next);
      if (!o.ok) toast(`保存しましたが、並び順を直せませんでした: ${failText(o)}`);
    }
    toast(message);
    await load();
    return true;
  }

  function draw(): void {
    const list = draft ?? products;
    orderBar.hidden = !draft;
    orderBar.replaceChildren(
      h("span", null, "並び順を変えました。保存するとレジの並びも変わります。"),
      h("button", { class: "btn", type: "button", onclick: () => ((draft = null), draw()) }, "元に戻す"),
      h("button", { class: "btn btn--primary", type: "button", onclick: () => void saveOrder() }, "並び順を保存"),
    );
    if (list.length === 0) {
      table.replaceChildren(h("p", { class: "muted pad" }, "商品がありません。「商品を足す」から作ってください。"));
      return;
    }
    const bs = blocks(list);
    table.replaceChildren(
      h(
        "div",
        { class: "catalog__row catalog__head", "aria-hidden": "true" },
        h("span", null, "順番"),
        h("span", null, "商品"),
        h("span", null, "価格"),
        h("span", null, "状態"),
        h("span", null),
      ),
      ...bs.flatMap((b, bi) => [
        h(
          "div",
          { class: "catalog__group" },
          h("span", { class: "catalog__updown" }, arrow("▲", `${b[0].category || "カテゴリーなし"} を上へ`, bi === 0, () => moveBlock(list, bi, -1)), arrow("▼", `${b[0].category || "カテゴリーなし"} を下へ`, bi === bs.length - 1, () => moveBlock(list, bi, 1))),
          h("b", null, b[0].category || "（カテゴリーなし）"),
          h("span", { class: "muted small" }, `${b.length} 品`),
        ),
        ...b.map((p, i) => productRow(list, p, i === 0, i === b.length - 1)),
      ]),
    );
  }

  function arrow(label: string, aria: string, disabled: boolean, onclick: () => void): HTMLButtonElement {
    return h("button", { class: "iconbtn", type: "button", "aria-label": aria, disabled, onclick }, label);
  }

  function productRow(list: Product[], p: Product, first: boolean, last: boolean): HTMLElement {
    const off = p.enabled === false;
    const items = p.items ?? [];
    return h(
      "div",
      { class: `catalog__row${off ? " is-off" : ""}` },
      h("span", { class: "catalog__updown" }, arrow("▲", `${p.name} を上へ`, first, () => move(list, p.id, -1)), arrow("▼", `${p.name} を下へ`, last, () => move(list, p.id, 1))),
      h(
        "span",
        { class: "catalog__name" },
        h("b", null, p.name),
        h("span", { class: "muted small" }, `#${p.id}${items.length ? `・材料 ${items.map((it) => `${it.product_name} ${it.quantity}`).join("、")}` : ""}`),
      ),
      h("span", { class: "num" }, yen(p.price)),
      h(
        "button",
        {
          class: `switch${off ? "" : " is-on"}`,
          type: "button",
          role: "switch",
          "aria-checked": String(!off),
          "aria-label": `${p.name} を売る`,
          disabled: !!draft,
          onclick: () => void save({ ...p, enabled: off }, off ? `${p.name} を販売中にしました` : `${p.name} を売り止めにしました`),
        },
        h("span", { class: "switch__knob", "aria-hidden": "true" }),
        off ? "売り止め" : "販売中",
      ),
      h("button", { class: "btn", type: "button", disabled: !!draft, onclick: () => edit(p) }, "編集"),
    );
  }

  function edit(p: Product | null): void {
    const isNew = p === null;
    const base: Product = p ?? { id: Math.max(0, ...products.map((x) => x.id)) + 1, name: "", price: 0, category: "", enabled: true, items: [] };
    const name = h("input", { class: "field", type: "text", value: base.name, "aria-label": "商品名" });
    const price = h("input", { class: "field num", type: "text", inputmode: "numeric", value: isNew ? "" : String(base.price), placeholder: "150", "aria-label": "価格" });
    const category = h("input", { class: "field", type: "text", value: base.category ?? "", list: "bs-categories", "aria-label": "カテゴリー" });
    const enabled = h("input", { type: "checkbox", checked: base.enabled !== false });
    const materials = h("div", { class: "rows" });
    const materialNames = [...new Set(products.flatMap((x) => (x.items ?? []).map((it) => it.product_name)))];
    const error = h("p", { class: "error", role: "alert" });

    const addMaterial = (n = "", q = 1) => {
      const row = h(
        "div",
        { class: "rows__row" },
        h("input", { class: "field", type: "text", value: n, list: "bs-materials", placeholder: "材料の名前", "aria-label": "材料の名前" }),
        h("input", { class: "field num rows__qty", type: "text", inputmode: "numeric", value: String(q), "aria-label": "1 個あたりの量" }),
        h("button", { class: "iconbtn", type: "button", "aria-label": "この材料を外す", onclick: () => row.remove() }, "×"),
      );
      materials.append(row);
    };
    for (const it of base.items ?? []) addMaterial(it.product_name, it.quantity);

    const usedBy = discounts.filter((d) => d.take.some((t) => t.category === (base.category ?? "")));

    void modal(
      isNew ? "商品を足す" : `商品 #${base.id} を編集`,
      h(
        "div",
        { class: "detail form" },
        datalist("bs-categories", categoriesOf(products)),
        datalist("bs-materials", materialNames),
        h("label", { class: "label" }, "商品名", name),
        h("div", { class: "form__two" }, h("label", { class: "label" }, "価格（円）", price), h("label", { class: "label" }, "カテゴリー", category)),
        !isNew && usedBy.length
          ? h("p", { class: "muted small" }, `カテゴリーを変えると、割引「${usedBy.map((d) => d.name).join("」「")}」の対象から外れます。`)
          : null,
        h("label", { class: "check" }, enabled, "レジで売る（外すと売り止め。特別販売モードでは売れます）"),
        h(
          "div",
          { class: "label" },
          "材料（1 個あたり）",
          materials,
          h("button", { class: "btn btn--small", type: "button", onclick: () => addMaterial() }, "＋ 材料を足す"),
        ),
        h("p", { class: "muted small" }, REFLECT_NOTE),
        error,
      ),
      [
        { label: "やめる" },
        {
          label: isNew ? "足す" : "保存",
          primary: true,
          keepOpen: true,
          run: async (close) => {
            const n = name.value.trim();
            const pr = toInt(price.value);
            if (!n) return void (error.textContent = "商品名を入れてください");
            if (!Number.isInteger(pr)) return void (error.textContent = "価格は 0 以上の整数（円）で入れてください");
            const items: { product_name: string; quantity: number }[] = [];
            for (const row of materials.querySelectorAll<HTMLElement>(".rows__row")) {
              const [mName, mQty] = row.querySelectorAll("input");
              const mn = mName.value.trim();
              if (!mn) continue;
              const q = toInt(mQty.value);
              if (!Number.isInteger(q) || q <= 0) return void (error.textContent = `「${mn}」の量は 1 以上の整数で入れてください`);
              if (items.some((x) => x.product_name === mn)) return void (error.textContent = `材料「${mn}」が 2 回入っています`);
              items.push({ product_name: mn, quantity: q });
            }
            const next: Product = { ...base, name: n, price: pr, category: category.value.trim(), enabled: enabled.checked, items };
            if (await save(next, isNew ? `${n} を足しました` : `${n} を保存しました`)) close();
          },
        },
      ],
    );
    queueMicrotask(() => name.focus());
  }

  body.append(
    h(
      "div",
      { class: "page__head" },
      h("h1", { class: "page__title" }, "商品"),
      h(
        "span",
        { class: "page__tools" },
        h("button", { class: "btn", type: "button", onclick: () => void load() }, "読み直す"),
        h("button", { class: "btn btn--primary", type: "button", onclick: () => edit(null) }, "＋ 商品を足す"),
      ),
      h("p", { class: "muted" }, `レジに出す商品と、その並び順です。売らなくなった商品は消さずに「売り止め」にします。${REFLECT_NOTE}`),
    ),
    orderBar,
    table,
  );
  void load();
  return body;
}

// ---------- 割引 ----------

export function renderDiscounts(app: BackStage): HTMLElement {
  const body = h("div", { class: "page" });
  const table = h("div", { class: "card catalog" }, h("p", { class: "muted pad" }, "読み込んでいます…"));
  const trial = h("div", { class: "card trial" });
  let products: Product[] = [];
  let discounts: Discount[] = [];
  const cart = new Map<number, number>();
  let trialAll = false;

  async function load(): Promise<void> {
    const c = await loadCatalog(app);
    if (!c) return;
    products = c.products;
    discounts = c.discounts;
    draw();
    drawTrial();
  }

  async function save(d: Discount, message: string): Promise<boolean> {
    const r = await api.saveDiscount(d);
    if (!r.ok) {
      if (r.kind === "http" && r.status === 401) {
        app.expired();
        return false;
      }
      toast(`保存できませんでした: ${failText(r)}`);
      return false;
    }
    toast(message);
    await load();
    return true;
  }

  const condText = (d: Discount) => d.take.map((t) => `${t.category || "（カテゴリーなし）"} ${t.quantity} 個`).join(" ＋ ");

  function draw(): void {
    const cats = new Set(products.filter((p) => p.enabled !== false).map((p) => p.category ?? ""));
    if (discounts.length === 0) {
      table.replaceChildren(h("p", { class: "muted pad" }, "割引はまだありません。「割引を足す」から作ってください。"));
      return;
    }
    table.replaceChildren(
      h(
        "div",
        { class: "catalog__row catalog__row--discount catalog__head", "aria-hidden": "true" },
        h("span", null, "割引"),
        h("span", null, "条件"),
        h("span", null, "引く額"),
        h("span", null, "状態"),
        h("span", null),
      ),
      ...discounts.map((d) => {
        const off = d.enabled === false;
        const missing = d.take.filter((t) => !cats.has(t.category)).map((t) => t.category || "（カテゴリーなし）");
        return h(
          "div",
          { class: `catalog__row catalog__row--discount${off ? " is-off" : ""}` },
          h("span", { class: "catalog__name" }, h("b", null, d.name), h("span", { class: "muted small" }, `#${d.id}`)),
          h(
            "span",
            null,
            condText(d),
            missing.length ? h("span", { class: "tag tag--warn" }, `販売中の商品がないカテゴリー: ${missing.join("、")}`) : null,
          ),
          h("span", { class: "num" }, `−${yen(d.discount)}`),
          h(
            "button",
            {
              class: `switch${off ? "" : " is-on"}`,
              type: "button",
              role: "switch",
              "aria-checked": String(!off),
              "aria-label": `${d.name} を使う`,
              onclick: () => void save({ ...d, enabled: off }, off ? `${d.name} を使うようにしました` : `${d.name} を止めました`),
            },
            h("span", { class: "switch__knob", "aria-hidden": "true" }),
            off ? "止めている" : "使う",
          ),
          h("button", { class: "btn", type: "button", onclick: () => edit(d) }, "編集"),
        );
      }),
    );
  }

  function edit(d: Discount | null): void {
    const isNew = d === null;
    const base: Discount = d ?? { id: Math.max(0, ...discounts.map((x) => x.id)) + 1, name: "", discount: 0, enabled: false, take: [] };
    const cats = categoriesOf(products);
    const name = h("input", { class: "field", type: "text", value: base.name, placeholder: "3個割引", "aria-label": "割引の名前" });
    const amount = h("input", { class: "field num", type: "text", inputmode: "numeric", value: isNew ? "" : String(base.discount), placeholder: "50", "aria-label": "引く額" });
    const enabled = h("input", { type: "checkbox", checked: base.enabled !== false });
    const conds = h("div", { class: "rows" });
    const error = h("p", { class: "error", role: "alert" });

    const addCond = (c = cats[0] ?? "", q = 1) => {
      const select = h("select", { class: "field", "aria-label": "カテゴリー" }, ...[...new Set([...cats, c])].map((x) => h("option", { value: x, selected: x === c }, x || "（カテゴリーなし）")));
      const row = h(
        "div",
        { class: "rows__row" },
        select,
        h("input", { class: "field num rows__qty", type: "text", inputmode: "numeric", value: String(q), "aria-label": "個数" }),
        h("span", { class: "muted small" }, "個"),
        h("button", { class: "iconbtn", type: "button", "aria-label": "この条件を外す", onclick: () => row.remove() }, "×"),
      );
      conds.append(row);
    };
    if (base.take.length) for (const t of base.take) addCond(t.category, t.quantity);
    else addCond();

    void modal(
      isNew ? "割引を足す" : `割引 #${base.id} を編集`,
      h(
        "div",
        { class: "detail form" },
        h("div", { class: "form__two" }, h("label", { class: "label" }, "名前（レジとレシートに出ます）", name), h("label", { class: "label" }, "1 回で引く額（円）", amount)),
        h(
          "div",
          { class: "label" },
          "条件（これを全部含むと 1 回引く。2 組あれば 2 回）",
          conds,
          h("button", { class: "btn btn--small", type: "button", onclick: () => addCond() }, "＋ 条件を足す"),
        ),
        h("label", { class: "check" }, enabled, "レジで使う"),
        h("p", { class: "muted small" }, "1 つの商品は 1 つの割引にしか使わず、レジはいちばん安くなる組み合わせを選びます。下の「試算」で確かめられます。"),
        error,
      ),
      [
        { label: "やめる" },
        {
          label: isNew ? "足す" : "保存",
          primary: true,
          keepOpen: true,
          run: async (close) => {
            const n = name.value.trim();
            const a = toInt(amount.value);
            if (!n) return void (error.textContent = "名前を入れてください");
            if (!Number.isInteger(a) || a <= 0) return void (error.textContent = "引く額は 1 以上の整数（円）で入れてください");
            const take: { category: string; quantity: number }[] = [];
            for (const row of conds.querySelectorAll<HTMLElement>(".rows__row")) {
              const c = row.querySelector("select")!.value;
              const q = toInt(row.querySelector("input")!.value);
              if (!Number.isInteger(q) || q <= 0) return void (error.textContent = "個数は 1 以上の整数で入れてください");
              const same = take.find((t) => t.category === c);
              if (same) same.quantity += q;
              else take.push({ category: c, quantity: q });
            }
            if (take.length === 0) return void (error.textContent = "条件を 1 つ以上入れてください");
            const next: Discount = { ...base, name: n, discount: a, enabled: enabled.checked, take };
            if (await save(next, isNew ? `${n} を足しました` : `${n} を保存しました`)) close();
          },
        },
      ],
    );
    queueMicrotask(() => name.focus());
  }

  /** 試算: 商品を選ぶと、レジと同じ計算でどの割引が当たるかを出す */
  function drawTrial(): void {
    const shown = products.filter((p) => trialAll || p.enabled !== false);
    const rules = discounts.filter((d) => trialAll || d.enabled !== false);
    const result = bestDiscount(cart, products, rules.map((d) => ({ ...d, enabled: true })));
    const subtotal = [...cart].reduce((sum, [id, q]) => sum + (products.find((p) => p.id === id)?.price ?? 0) * q, 0);
    const bump = (id: number, delta: number) => {
      const q = Math.max(0, (cart.get(id) ?? 0) + delta);
      if (q === 0) cart.delete(id);
      else cart.set(id, q);
      drawTrial();
    };
    trial.replaceChildren(
      h(
        "div",
        { class: "trial__head" },
        h("h2", null, "試算"),
        h(
          "label",
          { class: "check" },
          h("input", { type: "checkbox", checked: trialAll, onchange: (e: Event) => ((trialAll = (e.target as HTMLInputElement).checked), drawTrial()) }),
          "売り止めの商品と、止めている割引も含める",
        ),
        h("button", { class: "btn btn--small", type: "button", onclick: () => (cart.clear(), drawTrial()) }, "空にする"),
      ),
      h(
        "div",
        { class: "trial__body" },
        h(
          "div",
          { class: "trial__items" },
          ...shown.map((p) =>
            h(
              "div",
              { class: `trial__item${cart.get(p.id) ? " is-on" : ""}` },
              h("span", { class: "trial__name" }, p.name, h("span", { class: "muted small" }, `${p.category || "—"}・${yen(p.price)}`)),
              h("button", { class: "iconbtn", type: "button", "aria-label": `${p.name} を減らす`, onclick: () => bump(p.id, -1) }, "−"),
              h("span", { class: "num trial__qty" }, String(cart.get(p.id) ?? 0)),
              h("button", { class: "iconbtn", type: "button", "aria-label": `${p.name} を増やす`, onclick: () => bump(p.id, 1) }, "＋"),
            ),
          ),
        ),
        h(
          "div",
          { class: "trial__result" },
          h("div", { class: "line" }, h("span", null, "小計"), h("span", { class: "num" }, yen(subtotal))),
          ...(result.applied.length
            ? result.applied.map((a) =>
                h("div", { class: "line line--discount" }, h("span", null, a.count > 1 ? `${a.name} ×${a.count}` : a.name), h("span", { class: "num" }, `−${yen(a.amount)}`)),
              )
            : [h("div", { class: "line muted" }, h("span", null, cart.size ? "当てはまる割引はありません" : "左で商品を選んでください"))]),
          h("div", { class: "line line--total" }, h("span", null, "合計"), h("span", { class: "num" }, yen(subtotal - result.total))),
        ),
      ),
    );
  }

  body.append(
    h(
      "div",
      { class: "page__head" },
      h("h1", { class: "page__title" }, "割引"),
      h(
        "span",
        { class: "page__tools" },
        h("button", { class: "btn", type: "button", onclick: () => void load() }, "読み直す"),
        h("button", { class: "btn btn--primary", type: "button", onclick: () => edit(null) }, "＋ 割引を足す"),
      ),
      h("p", { class: "muted" }, `カテゴリーの商品を決まった数だけ含むと、自動で引く割引です。新しい割引は「止めている」状態で作るので、試算で確かめてから「使う」にしてください。${REFLECT_NOTE}`),
    ),
    table,
    trial,
  );
  void load();
  return body;
}
