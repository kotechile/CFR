import test from "node:test";
import assert from "node:assert/strict";
import {
  compare,
  defaults,
  sampleEvidence,
  fixedFeeCents,
  serviceRates,
  parseDecimal,
} from "../src/domain.ts";

test("inclusive transfer deadlines", () => {
  for (const [action, hours] of [
    ["standard", 72],
    ["expedite", 24],
  ] as const) {
    assert.equal(
      compare({ ...defaults, hours }).options[action].casesMoved,
      90,
    );
    assert.equal(
      compare({ ...defaults, hours: hours - 1 }).options[action].status,
      "blocked",
    );
  }
});
test("no execution or valuation without free converted inventory and timely evidence", () => {
  for (const change of [
    { donorEaches: 539 },
    { committedEaches: 1 },
    { committedEaches: null },
    { eachPerCase: null },
    { firstVisible: 1 },
    { effectiveFrom: 1 },
    { expiresAt: 0 },
    { approved: false },
  ]) {
    const { options, best } = compare(
      { ...defaults, hours: 144 },
      { ...sampleEvidence, ...change },
    );
    assert.equal(best.action, "ship910");
    for (const o of [options.standard, options.expedite]) {
      assert.equal(o.status, "blocked");
      assert.equal(o.casesMoved, 0);
      assert.equal(o.costCents, null);
      assert.equal(o.benefitCents, null);
    }
  }
});
test("commercial review compares separately frozen risk scenarios", () => {
  const result = compare({
    ...defaults,
    expediteCents: 100000,
    riskEnabled: true,
  });
  assert.equal(result.review, true);
  assert.equal(result.best.benefitCents, 15300);
  assert.equal(result.withoutRisk?.options.expedite.benefitCents, -9700);
  assert.equal(
    compare({ ...defaults, expediteCents: 90300 }).best.action,
    "ship910",
  );
});
test("fixed fee is separate and strictly below target", () => {
  assert.equal(fixedFeeCents(979, 1000), 50000);
  assert.equal(fixedFeeCents(980, 1000), 0);
  assert.equal(fixedFeeCents(0, 0), null);
});
test("sum quantities before dividing, exclude customer exceptions", () => {
  const open = { shipped: 0, open: 200, closedShort: 0 };
  assert.deepEqual(
    serviceRates([
      open,
      { shipped: 750, open: 0, closedShort: 50 },
      { ...open, excluded: true },
    ]),
    { cfr: 0.75, maturedCof: 0.9375 },
  );
  assert.deepEqual(serviceRates([]), { cfr: null, maturedCof: null });
  assert.deepEqual(serviceRates([open]), { cfr: 0, maturedCof: null });
});
test("exact decimal conversion and half-cent aggregate rounding", () => {
  assert.equal(parseDecimal("1.15"), 115);
  for (const invalid of ["", "1.111", "-1", "1e2"])
    assert.equal(parseDecimal(invalid), null);
  assert.equal(
    compare({ ...defaults, basisCents: 1, chargeBps: 500 }).baseline
      .chargeCents,
    5,
  );
  assert.throws(() => compare({ ...defaults, chargeBps: 10001 }));
});
