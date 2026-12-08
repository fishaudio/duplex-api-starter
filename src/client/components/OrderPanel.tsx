import { Receipt, RotateCcw } from "lucide-react";
import { memo, useMemo } from "react";
import type { MenuItem, OrderSnapshot } from "../../shared/types";
import { Badge, Button, Segmented } from "./ui";

type Daypart = OrderSnapshot["daypart"];

const STATUS: Record<OrderSnapshot["status"], { label: string; tone: "default" | "success" | "error" }> = {
  open: { label: "Open", tone: "default" },
  confirmed: { label: "Confirmed", tone: "success" },
  cancelled: { label: "Cancelled", tone: "error" },
};

const money = (value: number) => `$${value.toFixed(2)}`;

/** The order screen (lines, modifiers and totals) and the menu board below it. */
export const OrderPanel = memo(function OrderPanel({
  order,
  menu,
  onReset,
  onDaypart,
}: {
  order: OrderSnapshot | null;
  menu: MenuItem[];
  onReset: () => void;
  onDaypart: (daypart: Daypart) => void;
}) {
  const daypart = order?.daypart ?? "regular";
  const status = STATUS[order?.status ?? "open"];
  const lines = order?.lines ?? [];

  const categories = useMemo(() => {
    const visible = menu.filter((item) => item.daypart === "all" || item.daypart === daypart);
    const byCategory = new Map<string, MenuItem[]>();
    for (const item of visible) {
      byCategory.set(item.category, [...(byCategory.get(item.category) ?? []), item]);
    }
    return [...byCategory.entries()];
  }, [menu, daypart]);

  return (
    <section className="col-order" aria-label="Order">
      <div className="panel-head">
        <h2 className="head-5 tnum">Order #{order?.order_number ?? "—"}</h2>
        <Badge tone={status.tone}>{status.label}</Badge>
        <div className="trail">
          <Button variant="ghost" size={32} icon={<RotateCcw className="ic" />} onClick={onReset}>
            Reset
          </Button>
        </div>
      </div>

      <div className="order-lines scroll" aria-live="polite">
        {lines.length === 0 ? (
          <div className="empty">
            <span className="ico">
              <Receipt className="ic" aria-hidden="true" />
            </span>
            <div className="body-14m">No items yet</div>
            <p className="desc-12">
              Start the call and order aloud, for example{" "}
              <q>Can I get a burger meal with a large lemon-lime soda, no pickles?</q>
            </p>
          </div>
        ) : (
          lines.map((line) => (
            <div key={line.line} className="order-line">
              <span className="qty">{line.qty}×</span>
              <div className="grow">
                <div className="name">
                  <span className="truncate">{line.name}</span>
                  {line.meal && <Badge size={16}>Meal</Badge>}
                </div>
                <div className="sub">
                  <span>
                    {line.size ? line.size.charAt(0).toUpperCase() + line.size.slice(1) : "Regular"}
                    {line.meal && line.drink ? ` · ${line.drink}` : ""}
                  </span>
                  {line.modifiers.map((modifier) => (
                    <Badge key={modifier} outline size={16}>
                      {modifier}
                    </Badge>
                  ))}
                </div>
              </div>
              <span className="price">{money(line.line_total)}</span>
            </div>
          ))
        )}
      </div>

      <div className="totals">
        <div className="t-row">
          <span>Subtotal</span>
          <span className="price">{money(order?.subtotal ?? 0)}</span>
        </div>
        <div className="t-row">
          <span>Tax (8.25%)</span>
          <span className="price">{money(order?.tax ?? 0)}</span>
        </div>
        <div className="t-total">
          <span>Total</span>
          <span className="price">{money(order?.total ?? 0)}</span>
        </div>
      </div>

      <div className="menu-board">
        <div className="panel-head">
          <h2 className="head-5">Menu</h2>
          <div className="trail" style={{ paddingRight: 8 }}>
            <Segmented
              label="Daypart"
              size={32}
              value={daypart}
              onChange={onDaypart}
              choices={[
                { value: "regular", label: "Lunch & dinner" },
                { value: "breakfast", label: "Breakfast" },
              ]}
            />
          </div>
        </div>
        <div className="menu-list scroll">
          {categories.map(([category, items]) => (
            <div key={category}>
              <div className="menu-cat">{category}</div>
              {items.map((item) => (
                <div key={item.id} className="menu-item-row">
                  <span>{item.name}</span>
                  <span className="lead" aria-hidden="true" />
                  <span className="price">{item.price.toFixed(2)}</span>
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
});
