import { compare, defaults } from "../../src/domain.ts";
export function evaluate({ hours, action, freightUsd, riskUsd }) {
  const { baseline, options } = compare({
    ...defaults,
    hours,
    standardCents: freightUsd * 100,
    expediteCents: freightUsd * 100,
    riskEnabled: riskUsd > 0,
    riskCents: riskUsd * 100,
  });
  const { status, casesMoved, costCents, benefitCents } = options[action];
  return {
    status,
    casesMoved,
    baselineCents: baseline.costCents,
    optionCents: costCents,
    benefitCents,
  };
}
