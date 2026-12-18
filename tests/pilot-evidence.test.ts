import { test } from "node:test";
import assert from "node:assert/strict";
import { connect, inspect, type Bundle } from "../server/evidence.ts";
import { fixture, item } from "./replay-fixture.ts";
import { normalize, parseFile, suggestMapping } from "../src/import.ts";
import { replayPacket } from "../server/packet.ts";
const data = fixture();
const orders = parseFile("orders.csv", Buffer.from(data.orders.join("\n")));
const { lines } = normalize(orders, suggestMapping(orders.headers));
function attachment(kind: "confirmations" | "fulfillment", rows = data[kind]) {
  const a = {
    name: "events.csv",
    data: Buffer.from(rows.join("\n")).toString("base64"),
    mapping: {},
  };
  return { ...a, mapping: inspect(kind, a).mapping };
}
const bundle: Bundle = {
  attested: true,
  complete: true,
  confirmations: attachment("confirmations"),
  fulfillment: attachment("fulfillment"),
};
const source = (override: Partial<Bundle> = {}) =>
  connect("workspace", "import", lines, { ...bundle, ...override }, () => true);
test("mapped pilot files distinguish four stages, retain a control and replay without extracts", async () => {
  const a = attachment(
    "confirmations",
    data.confirmations.map((s) => s.replace("revision", "VERSION")),
  );
  a.mapping.revision = "VERSION";
  const c = source({ confirmations: a });
  assert.equal(c.matched, 5);
  for (const [i, stage] of [
    "INITIAL_GAP",
    "REDUCED",
    "LATE",
    "PICK_GAP",
  ].entries()) {
    const r = await c.run(item(i + 1));
    assert.deepEqual(r.report.data.allocations, [{ stage, cases: 40 }]);
    assert.equal(r.report.data.controls[0].line.order_id, "TEST05");
    assert.deepEqual((await replayPacket(r.packet)).data, r.report.data);
    assert.equal((await c.run(item(i + 1))).token, r.token);
  }
});
test("invalid joins, missing attestation and conflicting times block attachment", () => {
  assert.throws(() => source({ attested: false }));
  for (const [from, to] of [
    ["TEST01", "OTHER"],
    ["EAST", "WEST"],
    ["ERP1", "ERP2"],
    ["2026-12-08", "2026-12-09"],
    ["ITEM01", "OTHER"],
  ]) {
    const rows = [...data.confirmations];
    rows[1] = rows[1].replace(from, to);
    assert.throws(() =>
      source({ confirmations: attachment("confirmations", rows) }),
    );
  }
});
test("unverified fulfillment stays unresolved and an explicit AI request cannot affect saved findings", async () => {
  const c = source({ complete: false });
  const r = await c.run(item(1));
  assert.equal(r.report.data.unresolved, 40);
  let sent = "";
  const ai = await c.run(item(1), {
    inquiry: { scenario: "unknown", question: "Check?" },
    advisor: {
      provider: "test",
      model: "test",
      async plan(...args) {
        sent = JSON.stringify(args);
        throw Error("offline");
      },
    },
  });
  assert.equal(ai.report.data.model, "UNAVAILABLE");
  assert.match(sent, /promises/);
  assert.doesNotMatch(sent, /TEST0|ITEM01|EAST/);
  assert.equal(ai.token, r.token);
});
