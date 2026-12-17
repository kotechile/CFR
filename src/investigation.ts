import type { OrderLine } from "./import.ts";
import { serviceRates } from "./domain.ts";

export const dimensions = {
  sku: "SKU",
  dc: "DC",
  customer_alias: "Customer",
  requested_date: "Requested date",
};
export type Dimension = keyof typeof dimensions;
export type Measure = "closed_short" | "open";
export function analyze(
  lines: OrderLine[],
  dimension: Dimension,
  measure: Measure,
  search: string,
  group: string,
) {
  const query = search.trim().toLowerCase();
  const matching = lines.filter(
    (l) =>
      !query ||
      [
        l.order_id,
        l.line_id,
        l.sku,
        l.dc,
        l.customer_alias,
        l.requested_date,
      ].some((v) => v.toLowerCase().includes(query)),
  );
  const buckets = new Map<string, number>();
  for (const l of matching)
    if (l[measure])
      buckets.set(l[dimension], (buckets.get(l[dimension]) ?? 0) + l[measure]);
  const ranking = [...buckets].sort(
    ([a, x], [b, y]) => y - x || a.localeCompare(b),
  );
  const population = matching.filter((l) => !group || l[dimension] === group);
  const affected = population
    .filter((l) => l[measure] > 0)
    .sort(
      (a, b) =>
        b[measure] - a[measure] ||
        a.requested_date.localeCompare(b.requested_date),
    );
  const totals = population.reduce(
    (s, l) => ({
      ordered: s.ordered + l.ordered,
      delivered: s.delivered + l.delivered,
      open: s.open + l.open,
      closed_short: s.closed_short + l.closed_short,
    }),
    { ordered: 0, delivered: 0, open: 0, closed_short: 0 },
  );
  const { cfr } = serviceRates(
    population.map((l) => ({
      shipped: l.delivered,
      open: l.open,
      closedShort: l.closed_short,
      excluded: false,
    })),
  );
  return { ranking, population, affected, totals, cfr };
}

// These are conditional investigation paths, never evidence of a cause.
export const checks = {
  unknown: {
    label: "Unknown",
    question: "Did the confirmed quantity ever cover the request?",
    source: "Order and schedule changes",
    fields:
      "Schedule line, requested and confirmed quantities, rejection, change sequence, delivery and goods issue events",
    test: "An initial gap points to sourcing or availability. A later reduction points to reallocation. An intact promise shifts attention to fulfillment.",
  },
  initial: {
    label: "Never fully confirmed",
    question: "Could this site supply the material at order entry?",
    source: "Material master and sourcing rules",
    fields:
      "Material status, successor, site eligibility, exceptions and planning network coverage",
    test: "Check the effective site rule (S1) and product restrictions (S2). A valid site and active product shift the check to availability and competing commitments. A missing site in a partial extract proves nothing.",
  },
  reduced: {
    label: "Confirmation reduced",
    question: "Did a stock or allocation change precede the reduction?",
    source: "Availability checks and inventory movements",
    fields:
      "Confirmation revisions, allocation rules (SAP aATP or equivalent), reservations, usable stock, donor targets, lanes and dispatch deadlines",
    test: "Compare competing claims with usable balances before and after the change. Surplus elsewhere (S3) is a lead only. Verify free stock and transfer time before proposing a move.",
  },
  execution: {
    label: "Confirmation held",
    question: "Where did fulfillment stop?",
    source: "Delivery, warehouse and quality events",
    fields:
      "Delivery line, picked quantity, lot holds, releases, goods issue, reversals and refusal events",
    test: "A pick gap warrants checking available lots. A full goods issue warrants checking reversals and customer receipt before attributing a warehouse failure.",
  },
  supply: {
    label: "Expected supply missed",
    question: "Did the frozen plan miss its release deadline?",
    source: "MRP snapshots, production and component history",
    fields:
      "Plan version, linked production order, planned and actual output, bill of materials (BOM), component receipts and quality release",
    test: "Compare actual completion and release against the frozen plan. Timely output shifts attention to release or transit. Missing actuals or a month-end balance alone block a depletion finding (S4).",
  },
};
