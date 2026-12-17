import test from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/investigation.ts";
const first = {
  order_id: "A",
  line_id: "1",
  sku: "P",
  dc: "D",
  customer_alias: "North",
  requested_date: "2026-12-01",
  unit: "CS",
  ordered: 10,
  delivered: 2,
  open: 5,
  closed_short: 3,
};
const lines = [
  first,
  {
    ...first,
    line_id: "2",
    sku: "Q",
    ordered: 20,
    delivered: 16,
    open: 0,
    closed_short: 4,
  },
  {
    ...first,
    order_id: "B",
    dc: "East",
    ordered: 100,
    delivered: 100,
    open: 0,
    closed_short: 0,
  },
];
test("rank by closed volume while retaining successful controls in selection CFR", () => {
  const a = analyze(lines, "sku", "closed_short", "", "");
  assert.deepEqual(a.ranking, [
    ["Q", 4],
    ["P", 3],
  ]);
  assert.equal(a.cfr, 118 / 130);
  assert.deepEqual(
    a.affected.map((l) => l.line_id),
    ["2", "1"],
  );
  assert.deepEqual(a.totals, {
    ordered: 130,
    delivered: 118,
    open: 5,
    closed_short: 7,
  });
});
test("separate risk from closed quantities and intersect filters", () => {
  const a = analyze(lines, "dc", "open", " north ", "D");
  assert.deepEqual(a.ranking, [["D", 5]]);
  assert.deepEqual(a.affected, [first]);
  assert.equal(a.cfr, 18 / 30);
  assert.equal(analyze(lines, "sku", "open", "missing", "").cfr, null);
  assert.deepEqual(
    analyze(lines, "requested_date", "closed_short", "", "").ranking,
    [["2026-12-01", 7]],
  );
});
