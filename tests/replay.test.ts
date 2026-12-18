import { test } from "node:test";
import assert from "node:assert/strict";
import { replay } from "../src/evidence/replay.ts";
import { fixture, item, pilot, request } from "./replay-fixture.ts";

async function inspect(n: number, f = fixture()) {
  const result = await replay(pilot(f), request, item(n));
  assert.equal(result.status, "OK");
  const report = result.data;
  assert.equal(
    report.allocations.reduce((sum, a) => sum + a.cases, report.unresolved),
    report.line.closed_short,
  );
  assert.equal(report.rootCause, null);
  return report;
}
test("equal short quantities have four different observable failure stages", async () => {
  for (const [i, stage] of [
    "INITIAL_GAP",
    "REDUCED",
    "LATE",
    "PICK_GAP",
  ].entries()) {
    const r = await inspect(i + 1);
    assert.deepEqual(r.allocations, [{ stage, cases: 40 }]);
    assert.deepEqual(r.gaps, []);
    assert.equal(r.timeline.length, 2);
    assert.equal(r.execution?.issued, 60);
  }
  const control = await inspect(5);
  assert.equal(control.unresolved, 0);
  assert.deepEqual(control.allocations, []);
  const p = pilot();
  const controls = await p.getComparableControls(request, item(2));
  assert.equal(controls.status, "OK");
  assert.deepEqual(
    controls.data.map((o) => o.line.order_id),
    ["TEST05"],
  );
  const caps = await p.getCapabilities(request);
  assert.equal(caps.status, "OK");
  assert.equal(caps.data.getOrderLifecycle, "CONNECTED");
  assert.equal(caps.data.getFulfillmentEvents, "CONNECTED");
});
test("split promises count once per revision and duplicate snapshots are idempotent", async () => {
  const f = fixture();
  f.confirmations.push(...f.confirmations.slice(1));
  f.fulfillment.push(...f.fulfillment.slice(1));
  const r = await inspect(3, f);
  assert.deepEqual(
    r.timeline.map((t) => [t.onTime, t.late, t.total]),
    [
      [60, 40, 100],
      [60, 40, 100],
    ],
  );
  assert.equal(r.execution?.issued, 60);
});
test("mixed reductions and execution gaps partition the short quantity", async () => {
  const f = fixture();
  f.confirmations = f.confirmations.map((row) =>
    row.includes("TEST04,")
      ? row.replace(
          ",100,2026-12-07,ACTIVE",
          row.includes("FIRST_CHECK")
            ? ",90,2026-12-07,ACTIVE"
            : ",80,2026-12-07,ACTIVE",
        )
      : row,
  );
  const i = f.fulfillment.findIndex((s) => s.includes("TEST04-E0"));
  f.fulfillment[i] = f.fulfillment[i].replace("CREATED,100", "CREATED,80");
  const r = await inspect(4, f);
  assert.deepEqual(r.allocations, [
    { stage: "INITIAL_GAP", cases: 10 },
    { stage: "REDUCED", cases: 10 },
    { stage: "PICK_GAP", cases: 20 },
  ]);
});
test("partial posts and linked reversals net by document and stage", async () => {
  const f = fixture();
  const issue = f.fulfillment[3];
  const move = (id: string, qty: number, minute: string, ref = "") =>
    issue
      .replace("TEST01-E2", id)
      .replace("ISSUE,60", "ISSUE," + qty)
      .replace("12:00", "12:" + minute)
      .replace("12:01", "12:55") + ref;
  f.fulfillment.push(move("R", -20, "15", "TEST01-E2"), move("P", 20, "30"));
  const r = await inspect(1, f);
  assert.equal(r.execution?.issued, 60);
  assert.equal(r.unresolved, 0);
  f.fulfillment.push(move("EXCESS", -50, "40", "TEST01-E2"));
  assert.equal((await inspect(1, f)).unresolved, 40);
});
test("late visibility withholds a complete revision and blocks diagnosis", async () => {
  for (const time of ["2026-12-05T10:02:00Z", "2026-12-05T10:00:00Z"]) {
    const f = fixture();
    f.confirmations[8] = f.confirmations[8].replace(
      time,
      "2026-12-08T00:00:01Z",
    );
    const result = await pilot(f).getOrderLifecycle(request, item(3));
    assert.equal(result.status, "OK");
    assert.equal(result.meta.coverage, "PARTIAL");
    assert.deepEqual(
      result.data.map((e) => e.revision),
      ["1", "1"],
    );
    assert.equal((await inspect(3, f)).unresolved, 40);
  }
});
test("missing initial checks, unknown coverage, conflicting revisions and mismatched totals stay unresolved", async () => {
  for (const edit of [
    (f: ReturnType<typeof fixture>) => f.confirmations.splice(1, 1),
    (f: ReturnType<typeof fixture>) =>
      (f.confirmations[1] = f.confirmations[1].replace("COMPLETE", "UNKNOWN")),
    (f: ReturnType<typeof fixture>) =>
      f.confirmations.push(f.confirmations[1].replace(",60,", ",55,")),
    (f: ReturnType<typeof fixture>) =>
      (f.fulfillment[3] = f.fulfillment[3].replace("ISSUE,60", "ISSUE,59")),
    (f: ReturnType<typeof fixture>) =>
      (f.fulfillment[4] = f.fulfillment[4].replace("SHORT,40", "SHORT,41")),
    (f: ReturnType<typeof fixture>) =>
      (f.confirmations[1] = f.confirmations[1].replace("ITEM01", "OTHER")),
    (f: ReturnType<typeof fixture>) =>
      (f.fulfillment[3] = f.fulfillment[3].replace("ERP1", "ERP2")),
  ]) {
    const f = fixture();
    edit(f);
    const r = await inspect(1, f);
    assert.equal(r.unresolved, 40);
    assert.ok(r.gaps.length);
    assert.deepEqual(r.allocations, []);
  }
});
test("workspace, item and cutoff restrict history lookups", async () => {
  const p = pilot();
  assert.equal(
    (await p.getOrderLifecycle({ ...request, workspace: "south" }, item(1)))
      .status,
    "DENIED",
  );
  assert.equal(
    (await p.getFulfillmentEvents(request, item(8))).status,
    "ERROR",
  );
  assert.equal(
    (
      await p.getOrderLifecycle(
        { ...request, cutoffUtc: "2026-12-07T00:00:00Z" },
        item(1),
      )
    ).status,
    "ERROR",
  );
});

test("loss of access during replay withholds the entire result", async () => {
  const p = pilot();
  p.getFulfillmentEvents = async () => ({
    status: "DENIED",
    coverage: "UNKNOWN",
    reason: "Access denied",
  });
  const result = await replay(p, request, item(2));
  assert.equal(result.status, "DENIED");
  assert.ok(!("data" in result));
});

test("unpicked delivery without a pick record cannot establish a pick gap", async () => {
  const f = fixture();
  f.fulfillment.push(
    f.fulfillment[1]
      .replace("TEST01-E0", "E-NEW")
      .replace(",D1,", ",D-NEW,")
      .replace("CREATED,60", "CREATED,10"),
  );
  const result = await inspect(1, f);
  assert.match(result.gaps[0], /pick evidence/);
  assert.equal(result.unresolved, 40);
});

test("ambiguous schedule shifts and gaps in physical execution preserve unallocated quantities", async () => {
  const f = fixture();
  f.confirmations = f.confirmations.filter(
    (row) => !row.includes("TEST03,10,02,1"),
  );
  assert.equal((await inspect(3, f)).unresolved, 40);
  const g = fixture();
  g.fulfillment = g.fulfillment.map((row) =>
    row.includes("TEST04-E1") ? row.replace("PICK,60", "PICK,80") : row,
  );
  const report = await inspect(4, g);
  assert.deepEqual(report.allocations, [{ stage: "PICK_GAP", cases: 20 }]);
  assert.equal(report.unresolved, 20);
});
