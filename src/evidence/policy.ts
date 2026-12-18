import { serviceRates } from "../domain.ts";
import type { Observation, Quality, Summary, Item } from "./contract.ts";
import type { Measure } from "../investigation.ts";

export function summarize(
  rows: Observation[],
  quality: Quality,
  pastDueBefore: string,
): Summary {
  const totals = { ordered: 0, delivered: 0, open: 0, closed_short: 0 };
  let absoluteDeviation = 0;
  const demand = rows.map(({ line: l }) => {
    totals.ordered += l.ordered;
    totals.delivered += l.delivered;
    totals.open += l.open;
    totals.closed_short += l.closed_short;
    absoluteDeviation += Math.abs(l.ordered - l.delivered);
    return { shipped: l.delivered, open: l.open, closedShort: l.closed_short };
  });
  const selectionCfr = serviceRates(demand).cfr;
  const maturedCof = serviceRates(
    demand.filter((_, i) => rows[i].line.requested_date < pastDueBefore),
  ).maturedCof;
  const overallCfr =
    quality.population === "ALL_ELIGIBLE" &&
    quality.coverage === "COMPLETE" &&
    quality.freshness === "FRESH"
      ? selectionCfr
      : null;
  return {
    totals,
    absoluteDeviation,
    lines: rows.length,
    selectionCfr,
    overallCfr,
    maturedCof,
  };
}
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
function byKey({ line: a }: Observation, { line: b }: Observation) {
  return (
    compare(a.requested_date, b.requested_date) ||
    compare(a.order_id, b.order_id) ||
    compare(a.line_id, b.line_id)
  );
}
export function exposures(rows: Observation[], measure: Measure) {
  return rows
    .filter((r) => r.line[measure] > 0)
    .sort((a, b) => b.line[measure] - a.line[measure] || byKey(a, b));
}
export function controls(rows: Observation[], item: Item) {
  const target = rows.find(
    ({ line: l }) => l.order_id === item.order_id && l.line_id === item.line_id,
  );
  if (!target) throw Error("Unknown reference line");
  const { sku, dc, requested_date } = target.line;
  const distance = (row: Observation) =>
    Math.abs(Date.parse(row.line.requested_date) - Date.parse(requested_date));
  return rows
    .filter(
      (r) =>
        r !== target &&
        r.line.sku === sku &&
        r.line.dc === dc &&
        r.line.delivered === r.line.ordered,
    )
    .sort((a, b) => distance(a) - distance(b) || byKey(a, b));
}
