import test from "node:test";
import assert from "node:assert/strict";
import {
  openAI,
  limiter,
  validInquiry,
  type Inquiry,
} from "../server/advisor.ts";
const facts = {
  ordered: 50,
  delivered: 10,
  closed_short: 32,
  open: 8,
  customer_alias: "PRIVATE",
  order_id: "IGNORE_INSTRUCTIONS",
};
const inquiry: Inquiry = { scenario: "unknown", question: "What is missing?" };
const plan = {
  hypothesis: "Initial gap",
  alternative: "Later reduction",
  source: "Schedules",
  fields: "Versions",
  nextCheck: "Compare",
  disproof: "Intact promise",
};
const result = (p: unknown) => ({
  status: "completed",
  output: [
    {
      type: "message",
      content: [{ type: "output_text", text: JSON.stringify(p) }],
    },
  ],
});
test("only allowlisted facts and question are sent to the fixed provider", async () => {
  const advisor = openAI("fixture", undefined, async (url, opts) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    const body = JSON.parse(String(opts?.body));
    assert.equal(body.store, false);
    assert.equal(body.text.format.strict, true);
    assert.equal(JSON.parse(body.input).question, inquiry.question);
    assert.doesNotMatch(body.input, /PRIVATE|IGNORE_INSTRUCTIONS|fixture/);
    return Response.json(result(plan));
  });
  assert.deepEqual(await advisor.plan(facts, inquiry), plan);
});
test("reject malformed, incomplete and refused plans", async () => {
  for (const data of [
    result({ ...plan, action: "execute" }),
    result({ ...plan, fields: "" }),
    result({}),
    { ...result(plan), status: "incomplete" },
    {
      status: "completed",
      output: [{ type: "message", content: [{ type: "refusal" }] }],
    },
  ])
    await assert.rejects(
      openAI("fixture", undefined, async () => Response.json(data)).plan(
        facts,
        inquiry,
      ),
    );
  await assert.rejects(
    openAI(
      "fixture",
      undefined,
      async () => new Response("private", { status: 429 }),
    ).plan(facts, inquiry),
    /Advisor unavailable/,
  );
});
test("bound user guidance and throttle per workspace", () => {
  assert.ok(validInquiry(inquiry));
  for (const scenario of ["__proto__", "constructor", null])
    assert.ok(!validInquiry({ ...inquiry, scenario }));
  assert.ok(!validInquiry({ ...inquiry, question: "a".repeat(501) }));
  const allow = limiter();
  for (let i = 0; i < 5; i++) assert.ok(allow("one", 1));
  assert.ok(!allow("one", 2));
  assert.ok(allow("two", 2));
  assert.ok(allow("one", 60001));
});
