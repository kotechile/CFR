import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { workbook } from "./workbook.ts";
import { strToU8 } from "fflate";
import {
  suggestMapping,
  canonicalMapping,
  columns,
  normalize,
  parseFile,
  limits,
} from "../src/import.ts";

const fixture = readFileSync(
  new URL("./aichieve/orders-synthetic.csv", import.meta.url),
  "utf8",
).trim();
const identity = Object.fromEntries(columns.map((key) => [key, key]));
const csv = (value: string) => parseFile("orders.csv", strToU8(value));
const totals = {
  ordered: 2000,
  delivered: 1750,
  open: 200,
  closed_short: 50,
  cfr: 0.875,
  maturedCof: 1750 / 1800,
};

test("mapped synthetic CSV reconciles at summed grain", () => {
  const parsed = csv(
    fixture.replace("order_id", "Purchase").replace("ALPHA", '"ALPHA, EAST"'),
  );
  const result = normalize(parsed, { ...identity, order_id: "Purchase" });
  assert.deepEqual(result.totals, totals);
  assert.equal(result.lines[0].customer_alias, "ALPHA, EAST");
  assert.equal(result.lines[0].line_id, "10");
  assert.throws(() => normalize(parsed, identity), /Map/);
  assert.throws(
    () => normalize(parsed, { ...identity, order_id: "line_id" }),
    /Map/,
  );
});

test("reject entire batch with row-specific errors", () => {
  for (const [find, replacement, reason] of [
    ["DEMO002", "DEMO001", /Row 3: duplicate/],
    ["750", "740", /Row 2: quantity balance/],
    ["2026-01-10", "2026-02-30", /Row 2: expected/],
    ["750", "", /Row 2: delivered is required/],
    ["750", "750.1", /Row 2: delivered must/],
    ["CS", "EA", /Row 2: unit/],
    ["ALPHA", "=123", /Row 2: formula/],
  ] as const)
    assert.throws(
      () => normalize(csv(fixture.replace(find, replacement)), identity),
      reason,
    );
});
test("reject oversized and unsupported inputs", () => {
  assert.throws(() => parseFile("file.xlsm", strToU8(fixture)), /Only CSV/);
  assert.throws(
    () => parseFile("file.csv", new Uint8Array(limits.bytes + 1)),
    /5 MiB/,
  );
  assert.throws(() => csv("a\n" + "a\n".repeat(limits.rows + 1)), /10,000/);
  assert.throws(() => csv("a,a\n1,2"), /unique/);
  assert.throws(() => csv("a,".repeat(33) + "a\n1,2"), /columns/);
});

test("single-sheet XLSX reconciles and rejects executable or ambiguous parts", () => {
  const read = (bytes: Uint8Array) => parseFile("orders.xlsx", bytes);
  assert.deepEqual(normalize(read(workbook()), identity).totals, totals);
  assert.throws(() => read(workbook({}, "<f>1+1</f>")), /Formulas/);
  assert.throws(
    () => read(workbook({ "xl/vbaProject.bin": strToU8("test") })),
    /Macros/,
  );
  assert.throws(
    () =>
      read(workbook({ "xl/worksheets/sheet2.xml": strToU8("<worksheet/>") })),
    /single-sheet/,
  );
  assert.throws(
    () =>
      read(workbook({ "xl/styles.xml": new Uint8Array(limits.decompressed) })),
    /archive limits/,
  );
});

test("slash dates require explicit order, normalize to ISO and keep distinct mapping identities", () => {
  const input = csv(
    fixture
      .replace(/2026-01-1[01]/g, "3/8/2026")
      .replace(
        columns.join(","),
        columns.join(",").toUpperCase().replace("CUSTOMER_ALIAS", "CUSTOMER"),
      ),
  );
  const m = suggestMapping(input.headers);
  assert.equal(m.customer_alias, "CUSTOMER");
  assert.equal(m.requested_date, "REQUESTED_DATE");
  assert.equal(suggestMapping(["CUSTOMER", "Customer"]).customer_alias, "");
  assert.throws(() => normalize(input, m), /Row 2: choose/);
  assert.equal(
    normalize(input, { ...m, dateFormat: "MDY" }).lines[0].requested_date,
    "2026-03-08",
  );
  assert.equal(
    normalize(input, { ...m, dateFormat: "DMY" }).lines[0].requested_date,
    "2026-08-03",
  );
  assert.deepEqual(
    canonicalMapping({ ...identity, dateFormat: "ISO" }),
    identity,
  );
  assert.notDeepEqual(
    canonicalMapping({ ...m, dateFormat: "MDY" }),
    canonicalMapping({ ...m, dateFormat: "DMY" }),
  );
  assert.throws(
    () => normalize(input, { ...m, dateFormat: "guess" }),
    /valid requested/,
  );
});
test("slash dates validate leap days and reject mixed formats and impossible dates", () => {
  const read = (date: string) =>
    normalize(csv(fixture.replace(/2026-01-1[01]/g, date)), {
      ...identity,
      dateFormat: "MDY",
    });
  assert.equal(read("02/29/2024").lines[0].requested_date, "2024-02-29");
  for (const date of [
    "2/29/2026",
    "13/1/2026",
    "04/31/2025",
    "12/1/26",
    "2026-03-08",
  ])
    assert.throws(() => read(date), /Row 2/);
});
