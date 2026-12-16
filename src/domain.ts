export const actions = ["ship910", "standard", "expedite"] as const;
export type Action = (typeof actions)[number];
export const defaults = {
  hours: 48,
  contributionCents: 800,
  basisCents: 4000,
  chargeBps: 300,
  adminCents: 7500,
  riskCents: 25000,
  riskEnabled: false,
  standardCents: 30000,
  expediteCents: 65000,
};
export type Assumptions = typeof defaults;

export function parseDecimal(text: string) {
  const match = /^(\d{1,8})(?:\.(\d{1,2}))?$/.exec(text.trim());
  return match
    ? Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"))
    : null;
}

// Synthetic evidence uses hours relative to the decision. A lane must be valid and known.
export const sampleEvidence = {
  donorEaches: 540,
  eachPerCase: 6 as number | null,
  committedEaches: 0 as number | null,
  effectiveFrom: -24,
  expiresAt: 168,
  firstVisible: 0,
  approved: true,
};
type Evidence = typeof sampleEvidence;
const travel = { ship910: 0, standard: 72, expedite: 24 };
const shortage = 1000 - 910;
function blockReason(hours: number, required: number, e: Evidence) {
  if (hours < required)
    return "Needs " + required + " h, only " + hours + " h left.";
  if (
    !e.approved ||
    !(e.effectiveFrom <= 0 && e.expiresAt > 0 && e.firstVisible <= 0)
  )
    return "Lane unverified at decision time.";
  if (
    !e.eachPerCase ||
    !Number.isSafeInteger(e.eachPerCase) ||
    e.eachPerCase < 1
  )
    return "Missing case conversion.";
  if (
    e.committedEaches === null ||
    !Number.isSafeInteger(e.committedEaches) ||
    e.committedEaches < 0
  )
    return "Unverified commitments.";
  if (
    !Number.isSafeInteger(e.donorEaches) ||
    e.donorEaches - e.committedEaches < shortage * e.eachPerCase
  )
    return "Insufficient verified free stock.";
  return null;
}

function rank(v: Assumptions, e: Evidence) {
  const contributionCents = shortage * v.contributionCents;
  // Round the aggregate charge once, half up to the nearest cent.
  const chargeCents = Math.floor(
    (shortage * v.basisCents * v.chargeBps + 5000) / 10000,
  );
  const riskCents = v.riskEnabled ? v.riskCents : 0;
  const lossCents = contributionCents + chargeCents + v.adminCents + riskCents;
  const baseline = {
    action: "ship910" as Action,
    status: "eligible" as const,
    requiredHours: 0,
    casesMoved: 0,
    reason: null,
    contributionCents,
    chargeCents,
    adminCents: v.adminCents,
    riskCents,
    lossCents,
    freightCents: 0,
    costCents: lossCents,
    benefitCents: 0,
  };
  function transfer(action: "standard" | "expedite") {
    const requiredHours = travel[action];
    const reason = blockReason(v.hours, requiredHours, e);
    if (reason)
      return {
        action,
        requiredHours,
        status: "blocked" as const,
        reason,
        casesMoved: 0,
        lossCents: null,
        freightCents: null,
        costCents: null,
        benefitCents: null,
      };
    const freightCents =
      action === "standard" ? v.standardCents : v.expediteCents;
    return {
      action,
      requiredHours,
      status: "eligible" as const,
      reason: null,
      casesMoved: shortage,
      lossCents: 0,
      freightCents,
      costCents: freightCents,
      benefitCents: lossCents - freightCents,
    };
  }
  const options = {
    ship910: baseline,
    standard: transfer("standard"),
    expedite: transfer("expedite"),
  };
  type Eligible = Extract<(typeof options)[Action], { status: "eligible" }>;
  let best: Eligible = baseline;
  for (const option of Object.values(options)) {
    if (option.status === "eligible" && option.costCents < best.costCents)
      best = option;
  }
  return { options, baseline, best };
}

export function compare(v: Assumptions, e: Evidence = sampleEvidence) {
  for (const key of Object.keys(defaults) as (keyof Assumptions)[]) {
    const n = v[key];
    if (
      key === "riskEnabled"
        ? typeof n !== "boolean"
        : typeof n !== "number" ||
          !Number.isSafeInteger(n) ||
          n < 0 ||
          n > 9999999999
    )
      throw new RangeError(key);
  }
  if (v.chargeBps > 10000) throw new RangeError("chargeBps");
  const result = rank(v, e);
  const withoutRisk = v.riskEnabled
    ? rank({ ...v, riskEnabled: false }, e)
    : null;
  return {
    ...result,
    withoutRisk,
    review:
      withoutRisk !== null && withoutRisk.best.action !== result.best.action,
  };
}

export function fixedFeeCents(delivered: number, ordered: number) {
  if (
    !Number.isSafeInteger(ordered) ||
    !Number.isSafeInteger(delivered) ||
    delivered < 0 ||
    ordered < delivered
  )
    throw new RangeError("Invalid delivery");
  return ordered === 0
    ? null
    : BigInt(delivered) * 100n < BigInt(ordered) * 98n
      ? 50000
      : 0;
}

type Line = {
  shipped: number;
  open: number;
  closedShort: number;
  excluded?: boolean;
};
export function serviceRates(lines: Line[]) {
  let shipped = 0,
    ordered = 0,
    matured = 0;
  for (const line of lines) {
    if (line.excluded) continue;
    const quantities = [line.shipped, line.open, line.closedShort];
    if (quantities.some((n) => !Number.isSafeInteger(n) || n < 0))
      throw new RangeError("Invalid quantity");
    shipped += line.shipped;
    matured += line.shipped + line.closedShort;
    ordered += line.shipped + line.closedShort + line.open;
    if (!Number.isSafeInteger(ordered))
      throw new RangeError("Quantity overflow");
  }
  return {
    cfr: ordered ? shipped / ordered : null,
    maturedCof: matured ? shipped / matured : null,
  };
}
