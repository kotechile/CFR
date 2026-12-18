import { localOrders } from "../src/evidence/local.ts";
import { workbook } from "./workbook.ts";
import { columns } from "../src/import.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { OrderCatalog } from "../src/evidence/catalog.ts";
import type { Result } from "../src/evidence/contract.ts";
import { csv, catalog, req, item, source, window } from "./evidence-fixture.ts";

function ok<T>(result: Result<T>) {
  assert.equal(result.status, "OK");
  return result;
}

test("M2 summary is independent of worklist and history availability", async () => {
  const p = source();
  const capabilities = ok(await p.getCapabilities(req)).data;
  assert.equal(capabilities.getOrderLifecycle, "NOT_CONNECTED");
  assert.equal(capabilities.getFulfillmentEvents, "NOT_CONNECTED");
  assert.equal((await p.getOrderLifecycle(req, item)).status, "NOT_CONNECTED");
  assert.equal(
    (await p.getFulfillmentEvents(req, item)).status,
    "NOT_CONNECTED",
  );
  const top = ok(await p.listTopExposures(req, "closed_short", 1));
  assert.equal(top.data.length, 1);
  assert.equal(top.data[0].line.closed_short, 50);
  const a = ok(await p.getServiceSummary(req));
  assert.equal(a.data.overallCfr, 0.875);
  assert.equal(a.data.maturedCof, 1750 / 1800);
  assert.equal(a.data.absoluteDeviation, 250);
  assert.deepEqual(a.data.totals, {
    ordered: 2000,
    delivered: 1750,
    open: 200,
    closed_short: 50,
  });
  assert.equal(a.meta.coverage, "COMPLETE");
  assert.equal(a.meta.mappingVersion, "m1");
  assert.equal(ok(await p.getServiceSummary(req)).data.overallCfr, 0.875);
  assert.equal((await p.getCapabilities(req)).status, "BUDGET_EXCEEDED");
});

const alternate: OrderCatalog["fields"] = {
  order_id: "VBELN",
  line_id: "POSNR",
  sku: "MATNR",
  dc: "WERKS",
  customer_alias: "PARTNER",
  requested_date: "DATE",
  unit: "UNIT",
  ordered: "PLAN",
  delivered: "SHIPPED",
  open: "PENDING",
  closed_short: "CUT",
};
const eaches = [
  columns.map((k) => alternate[k]).join(","),
  "00071,010,ABC,P1,WH,1/10/2026,EA,6000,4500,1200,300",
  "00072,010,ABC,P2,WH,1/11/2026,EA,6000,6000,0,0",
].join("\n");
const other = { workspace: "south", source: "sap" };
const sap: OrderCatalog = {
  ...catalog,
  ...other,
  fields: alternate,
  mappingVersion: "m2",
  dateFormat: "MDY",
  conversions: ["P1", "P2"].map((sku) => ({
    sku,
    id: sku + "-pack",
    unit: "EA",
    unitsPerCase: 6,
    validFrom: "2026-01-01T00:00:00Z",
    validUntil: "2026-02-01T00:00:00Z",
    firstVisibleAt: req.cutoffUtc,
  })),
};
function second(overrides: Partial<OrderCatalog> = {}, text = eaches) {
  return source(
    text,
    { ...sap, ...overrides },
    { authorized: (s) => s.workspace === "south" && s.source === "sap" },
  );
}
test("two companies reconcile equivalent facts with different keys, columns and dated units", async () => {
  const request = { ...req, ...other };
  const p = second();
  assert.deepEqual(
    ok(await p.getServiceSummary(request)).data,
    ok(await source().getServiceSummary(req)).data,
  );
  const a = ok(await p.listTopExposures(request, "open"));
  assert.equal(a.meta.source, "sap");
  assert.equal(a.data[0].line.order_id, "00071");
  assert.equal(a.data[0].line.open, 200);
  assert.equal(a.data[0].raw.open, 1200);
  assert.equal(a.data[0].raw.unit, "EA");
  assert.equal(a.data[0].conversionId, "P1-pack");
  assert.equal((await p.getDataQuality(req)).status, "DENIED");
});
test("unknown, late, ambiguous, expired and fractional conversions block comparison", async () => {
  const [rule] = sap.conversions;
  for (const p of [
    second({ conversions: [] }),
    second({ conversions: [...sap.conversions, rule] }),
    second({
      conversions: sap.conversions.map((r) => ({
        ...r,
        validUntil: catalog.effectiveAt!,
      })),
    }),
    second({
      conversions: sap.conversions.map((r) => ({
        ...r,
        firstVisibleAt: "2026-01-13T00:00:00Z",
      })),
    }),
    second({}, eaches.replace("4500", "4501")),
  ]) {
    assert.equal(
      (await p.getServiceSummary({ ...req, ...other })).status,
      "ERROR",
    );
  }
});
test("denied queries disclose no metadata and membership revocation takes effect immediately", async () => {
  let permitted = true;
  const p = source(csv, {}, { authorized: () => permitted });
  assert.equal(
    (await p.getCapabilities({ ...req, source: "elsewhere" })).status,
    "DENIED",
  );
  assert.equal(
    (await p.getServiceSummary({ ...req, workspace: "south" })).status,
    "DENIED",
  );
  ok(await p.getDataQuality(req));
  permitted = false;
  for (const result of [
    await p.getServiceSummary(req),
    await p.getCapabilities(req),
    await p.getOrderLifecycle(req, item),
  ]) {
    assert.equal(result.status, "DENIED");
    assert.ok(!("meta" in result));
  }
});
test("selection rates, missing fields, explicit zeros and empty windows stay distinct", async () => {
  const short = csv.split("\n").slice(0, 2).join("\n");
  const s = ok(
    await source(short, { population: "SHORTAGES_ONLY" }).getServiceSummary(
      req,
    ),
  );
  assert.equal(s.data.overallCfr, null);
  assert.equal(s.data.selectionCfr, 0.75);
  const day = {
    ...req,
    window: { from: window.through, through: window.through },
  };
  const a = ok(await source().getServiceSummary(day));
  assert.equal(a.data.totals.closed_short, 0);
  assert.equal(a.data.overallCfr, 1);
  const empty = ok(
    await source(short, { population: "SELECTION" }).getServiceSummary(day),
  );
  assert.equal(empty.data.lines, 0);
  assert.equal(empty.data.selectionCfr, null);
  for (const bad of [
    csv.replace(",750,", ",,"),
    csv.replace(",750,", ",null,"),
    csv.replace("sku", "product"),
    csv.replace("DEMO002", "DEMO001"),
    csv.replace("1000,750", "700,750"),
  ]) {
    assert.equal((await source(bad).getDataQuality(req)).status, "ERROR");
  }
  for (const bad of [
    { approved: false },
    { fields: { ...catalog.fields, sku: "absent" } },
    { fields: { ...catalog.fields, sku: "dc" } },
  ]) {
    assert.equal(
      (await source(csv, bad).getServiceSummary(req)).status,
      "ERROR",
    );
  }
});
test("late, stale and partial snapshots never establish overall CFR", async () => {
  for (const times of [
    { firstVisibleAt: null },
    { effectiveAt: null },
    { effectiveAt: "2026-01-12T02:00:01Z" },
    { firstVisibleAt: "2026-01-12T02:00:01Z" },
  ]) {
    const p = source(csv, times);
    assert.equal(ok(await p.getDataQuality(req)).data.coverage, "UNKNOWN");
    assert.equal((await p.listTopExposures(req, "open")).status, "ERROR");
  }
  for (const options of [
    { coverage: "UNKNOWN" as const },
    { coverage: "PARTIAL" as const },
    { maxAgeMs: 1 },
  ]) {
    const result = ok(await source(csv, options).getServiceSummary(req));
    assert.equal(result.data.overallCfr, null);
    assert.ok(result.meta.gaps.length);
  }
  const wide = ok(
    await source().getServiceSummary({
      ...req,
      window: { ...window, from: "2026-01-01" },
    }),
  );
  assert.equal(wide.meta.coverage, "PARTIAL");
  assert.equal(wide.data.overallCfr, null);
  assert.equal(
    (await source().getServiceSummary({ ...req, cutoffUtc: "bad" })).status,
    "ERROR",
  );
});
test("rank ties deterministically and match successful controls by product, site and requested date proximity", async () => {
  const extra = csv.split("\n")[1].replace("DEMO001", "DEMO000");
  const p = source(csv.replace("SKU02", "SKU01") + "\n" + extra);
  const a = ok(await p.listTopExposures(req, "open", 1));
  assert.equal(a.data[0].line.order_id, "DEMO000");
  assert.equal(a.meta.truncated, true);
  assert.equal(a.meta.coverage, "PARTIAL");
  assert.equal(
    ok(await p.getComparableControls(req, item)).data[0].line.order_id,
    "DEMO002",
  );
  assert.equal(
    ok(await source().getComparableControls(req, item)).data.length,
    0,
  );
  assert.equal((await p.listTopExposures(req, "open", 101)).status, "ERROR");
  assert.equal((await p.getComparableControls(req, item, 6)).status, "ERROR");
});
test("call, scan, time and response budgets fail closed", async () => {
  for (const limits of [
    { calls: 0 },
    { scannedRows: 1 },
    { elapsedMs: 0 },
    { resultBytes: 1 },
  ]) {
    assert.equal(
      (await source(csv, {}, { limits }).getServiceSummary(req)).status,
      "BUDGET_EXCEEDED",
    );
  }
});

test("maturity uses the facility calendar and excludes orders due today", async () => {
  const s = ok(
    await source(csv, { timeZone: "America/New_York" }).getServiceSummary(req),
  );
  assert.equal(s.data.maturedCof, 750 / 800);
  assert.equal(s.data.overallCfr, 1750 / 2000);
});
test("a query cannot mutate future results or disclose raw values in quality errors", async () => {
  const p = source();
  const a = ok(await p.listTopExposures(req, "open"));
  a.data[0].line.open = 0;
  a.meta.availableWindow.from = "2027-01-01";
  assert.equal(
    ok(await p.listTopExposures(req, "open")).data[0].line.open,
    200,
  );
  const error = await source(csv.replace("750", "PRIVATE")).getDataQuality(req);
  assert.equal(error.status, "ERROR");
  assert.doesNotMatch(error.reason, /PRIVATE/);
  const missing = await second({ conversions: [] }).getDataQuality({
    ...req,
    ...other,
  });
  assert.equal(missing.status, "ERROR");
  assert.match(missing.reason, /conversion/);
});

test("XLSX and CSV produce identical normalized evidence", async () => {
  const sheet = localOrders({
    catalog,
    file: { name: "orders.xlsx", data: workbook() },
    authorized: (s) =>
      s.workspace === catalog.workspace && s.source === catalog.source,
  });
  assert.deepEqual(
    ok(await sheet.getServiceSummary(req)).data,
    ok(await source().getServiceSummary(req)).data,
  );
  assert.deepEqual(
    ok(await sheet.listTopExposures(req, "open")).data,
    ok(await source().listTopExposures(req, "open")).data,
  );
});
