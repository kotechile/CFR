import { readFileSync } from "node:fs";
import { columns } from "../src/import.ts";
import { localOrders } from "../src/evidence/local.ts";
import type { OrderCatalog } from "../src/evidence/catalog.ts";
import type { Request } from "../src/evidence/contract.ts";

export const csv = readFileSync(
  "tests/aichieve/orders-synthetic.csv",
  "utf8",
).trim();
const fields = Object.fromEntries(
  columns.map((k) => [k, k]),
) as OrderCatalog["fields"];
const scope = { workspace: "north", source: "orders" };
export const window = { from: "2026-01-10", through: "2026-01-11" };
export const catalog: OrderCatalog = {
  ...scope,
  window,
  fields,
  grain: "ORDER_LINE",
  owner: "Analyst",
  approved: true,
  mappingVersion: "m1",
  viewVersion: "orders-v1",
  revision: "v1",
  timeZone: "UTC",
  dateFormat: "ISO",
  population: "ALL_ELIGIBLE",
  coverage: "COMPLETE",
  effectiveAt: "2026-01-12T01:00:00Z",
  firstVisibleAt: "2026-01-12T02:00:00Z",
  maxAgeMs: 3600000,
  conversions: [],
};
export const req: Request = {
  ...scope,
  window,
  cutoffUtc: "2026-01-12T02:00:00Z",
  purpose: "ANALYSIS",
};
export const item = { order_id: "DEMO001", line_id: "10" };
export function source(
  text = csv,
  override: Partial<OrderCatalog> = {},
  options: Partial<
    Pick<Parameters<typeof localOrders>[0], "authorized" | "limits">
  > = {},
) {
  return localOrders({
    catalog: { ...catalog, ...override },
    file: { name: "fixture.csv", data: Buffer.from(text) },
    authorized: (s) => s.workspace === "north" && s.source === "orders",
    ...options,
  });
}
