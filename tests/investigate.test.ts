import { test } from "node:test";
import assert from "node:assert/strict";
import { investigate } from "../server/investigate.ts";
import { openAI, type Advisor, type Inquiry } from "../server/advisor.ts";
import { pilot, request, item, fixture } from "./replay-fixture.ts";
import { source, req, item as order } from "./evidence-fixture.ts";
const inquiry: Inquiry = { scenario: "unknown", question: "Which source?" };
const response = {
  hypothesis: "A",
  alternative: "B",
  nextCheck: "Compare",
  source: "Rules",
  fields: "Versions",
  disproof: "A control",
};
const denied = {
  status: "DENIED",
  coverage: "UNKNOWN",
  reason: "Access denied",
} as const;

test("verified stages select different evidence requests with traceable records", async () => {
  for (const [i, name] of [
    "Sourcing eligibility at entry",
    "Allocation change log",
    "Availability and scheduling dates",
    "Warehouse pick exceptions",
  ].entries()) {
    const result = await investigate(pilot(), request, item(i + 1));
    assert.equal(result.status, "OK");
    const { citations, calls, proposal, rootCause, controls, model } =
      result.data;
    assert.equal(calls, 5);
    assert.equal(model, "OFF");
    assert.equal(rootCause, null);
    assert.equal(proposal?.source, name);
    assert.equal(controls[0].line.order_id, "TEST05");
    assert.equal(citations.length, i === 2 ? 9 : 7);
    assert.ok(
      citations.every(
        (c) =>
          c.firstVisibleAt <= request.cutoffUtc &&
          c.effectiveAt <= request.cutoffUtc,
      ),
    );
    assert.ok(citations.some((c) => c.key === item(i + 1).order_id + "-E2"));
    assert.ok(
      citations.some(
        (c) => c.kind === "confirmation" && c.key === '["2","01"]',
      ),
    );
  }
});
test("missing histories request a single next view and preserve prior observations", async () => {
  for (const mode of ["orders", "confirmations"] as const) {
    const result = await investigate(pilot(fixture(), mode), request, item(2));
    assert.equal(result.status, "OK");
    assert.equal(
      result.data.proposal?.source,
      mode === "orders" ? "Schedule revisions" : "Fulfillment movements",
    );
    assert.equal(result.data.timeline.length, mode === "orders" ? 0 : 2);
    assert.equal(result.data.unresolved, 40);
    assert.deepEqual(result.data.allocations, []);
    assert.equal(result.data.citations.length, mode === "orders" ? 1 : 3);
  }
});
test("withheld confirmation has no citation and cannot yield a reduction", async () => {
  const f = fixture();
  f.confirmations[4] = f.confirmations[4].replace(
    "2026-12-05T10:02:00Z",
    "2026-12-09T00:00:00Z",
  );
  const result = await investigate(pilot(f), request, item(2));
  assert.equal(result.status, "OK");
  assert.equal(result.data.citations.length, 1);
  assert.equal(result.data.proposal?.source, "Schedule revisions");
  assert.equal(result.data.unresolved, 40);
});
test("provider denials, budget limits and scope conflicts stop before model use", async () => {
  let calls = 0;
  const advisor: Advisor = {
    provider: "test",
    model: "test",
    async plan() {
      calls++;
      return response;
    },
  };
  const p = pilot();
  p.getComparableControls = async () => denied;
  assert.equal(
    (await investigate(p, request, item(1), { advisor, inquiry })).status,
    "DENIED",
  );
  const low = source(undefined, {}, { limits: { calls: 1 } });
  assert.equal(
    (
      await investigate(low, { ...req, purpose: "INVESTIGATION" }, order, {
        advisor,
        inquiry,
      })
    ).status,
    "BUDGET_EXCEEDED",
  );
  const bad = pilot();
  const read = bad.getOrderSnapshot;
  bad.getOrderSnapshot = async (r, i) => {
    const x = await read(r, i);
    if (x.status === "OK") x.meta.workspace = "south";
    return x;
  };
  assert.equal(
    (await investigate(bad, request, item(1), { advisor, inquiry })).status,
    "ERROR",
  );
  assert.equal(calls, 0);
});
test("model receives only normalized case evidence and no raw IDs or change text", async () => {
  let seen = false;
  const advisor = openAI("fixture", undefined, async (_, init) => {
    const body = JSON.parse(String(init?.body));
    const data = JSON.parse(body.input);
    assert.doesNotMatch(
      body.input,
      /TEST02|TEST05|ERP1|ITEM01|EAST|DO_NOT_SEND|2026-12/,
    );
    assert.deepEqual(data.evidence.stages, [{ stage: "REDUCED", cases: 40 }]);
    assert.equal(data.evidence.successfulControls, 1);
    assert.equal(data.evidence.promises.length, 2);
    assert.equal(data.evidence.nextSource, "Allocation change log");
    assert.equal(data.evidence.execution.issued, 60);
    seen = true;
    return Response.json({
      status: "completed",
      output: [
        {
          type: "message",
          content: [{ type: "output_text", text: JSON.stringify(response) }],
        },
      ],
    });
  });
  const f = fixture();
  f.confirmations[4] = f.confirmations[4].replace("UNKNOWN", "DO_NOT_SEND");
  const result = await investigate(pilot(f), request, item(2), {
    advisor,
    inquiry,
  });
  assert.equal(result.status, "OK");
  assert.ok(seen);
  assert.equal(result.data.model, "SUGGESTED");
  assert.equal(result.data.rootCause, null);
});
test("outage preserves replay while revoked access suppresses the result", async () => {
  const advisor: Advisor = {
    provider: "test",
    model: "test",
    async plan() {
      throw Error("Offline");
    },
  };
  const result = await investigate(pilot(), request, item(4), {
    advisor,
    inquiry,
  });
  assert.equal(result.status, "OK");
  assert.equal(result.data.model, "UNAVAILABLE");
  assert.equal(result.data.allocations[0].stage, "PICK_GAP");
  const provider = pilot();
  advisor.plan = async () => {
    provider.getOrderSnapshot = async () => denied;
    return response;
  };
  assert.deepEqual(
    await investigate(provider, request, item(4), { advisor, inquiry }),
    denied,
  );
});
