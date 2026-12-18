import { catalog } from "./evidence-fixture.ts";
import { localOrders } from "../src/evidence/local.ts";
import type { Request } from "../src/evidence/contract.ts";

export const window = { from: "2026-12-07", through: "2026-12-07" };
export const request: Request = {
  workspace: "north",
  source: "ERP1",
  purpose: "INVESTIGATION",
  cutoffUtc: "2026-12-08T00:00:00Z",
  window,
};
export const item = (n: number) => ({ order_id: "TEST0" + n, line_id: "10" });
export function fixture() {
  const orders = [
    "order_id,line_id,customer_alias,sku,dc,requested_date,unit,ordered,delivered,open,closed_short",
  ];
  const confirmations = [
    "source_system,order_id,line_id,schedule_line_id,revision,event_type,effective_at,first_visible_at,sku,dc,unit,item_requested_qty,item_requested_date,schedule_confirmed_qty,confirmed_delivery_date,item_status,change_reason,history_coverage,extract_as_of",
  ];
  const fulfillment = [
    "source_system,order_id,line_id,event_id,delivery_id,delivery_line_id,event_type,event_qty,unit,effective_at,first_visible_at,reason_code,reverses_event_id",
  ];
  for (let n = 1; n <= 5; n++) {
    const id = item(n).order_id;
    const delivered = n === 5 ? 100 : 60;
    orders.push(
      [
        id,
        10,
        "DEMO",
        "ITEM01",
        "EAST",
        window.from,
        "CS",
        100,
        delivered,
        0,
        100 - delivered,
      ].join(","),
    );
    for (const revision of [1, 2]) {
      const time = revision === 1 ? "2026-12-01T10" : "2026-12-05T10";
      const onTime =
        n === 1 || n === 3 || (n === 2 && revision === 2) ? 60 : 100;
      for (const schedule of n === 3 ? ["01", "02"] : ["01"]) {
        confirmations.push(
          [
            "ERP1",
            id,
            10,
            schedule,
            revision,
            revision === 1 ? "FIRST_CHECK" : "RECHECK",
            time + ":00:00Z",
            time + ":02:00Z",
            "ITEM01",
            "EAST",
            "CS",
            100,
            window.from,
            schedule === "01" ? onTime : 40,
            schedule === "01" ? window.from : "2026-12-09",
            "ACTIVE",
            "UNKNOWN",
            "COMPLETE",
            request.cutoffUtc,
          ].join(","),
        );
      }
    }
    const amounts = [
      n === 4 ? 100 : delivered,
      delivered,
      delivered,
      100 - delivered,
    ];
    [
      "DELIVERY_CREATED",
      "PICK",
      "GOODS_ISSUE",
      n === 5 ? "CLOSE_COMPLETE" : "CLOSE_SHORT",
    ].forEach((stage, i) => {
      const time = window.from + "T1" + i;
      fulfillment.push(
        [
          "ERP1",
          id,
          10,
          id + "-E" + i,
          "D" + n,
          10,
          stage,
          amounts[i],
          "CS",
          time + ":00:00Z",
          time + ":01:00Z",
          "UNKNOWN",
          "",
        ].join(","),
      );
    });
  }
  return { orders, confirmations, fulfillment };
}
export function pilot(
  files = fixture(),
  mode: "full" | "orders" | "confirmations" = "full",
) {
  function file(rows: string[]) {
    return {
      name: "synthetic.csv",
      data: Buffer.from(rows.join("\n")),
      coverage: "COMPLETE" as const,
    };
  }
  return localOrders({
    catalog: {
      ...catalog,
      source: request.source,
      window,
      effectiveAt: request.cutoffUtc,
      firstVisibleAt: request.cutoffUtc,
    },
    authorized: (s) => s.workspace === "north" && s.source === "ERP1",
    file: file(files.orders),
    histories: {
      confirmations: mode === "orders" ? undefined : file(files.confirmations),
      fulfillment: mode === "full" ? file(files.fulfillment) : undefined,
    },
  });
}
