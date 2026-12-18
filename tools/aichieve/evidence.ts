// Local synthetic proof. This demo never connects to an external source.
import { req, item, source, csv } from "../../tests/evidence-fixture.ts";
import type { Result } from "../../src/evidence/contract.ts";

function read<T>(result: Result<T>) {
  if (result.status !== "OK") throw new Error(result.reason);
  return result.data;
}
const provider = source();
const worklist = read(await provider.listTopExposures(req, "closed_short", 1));
const summary = read(await provider.getServiceSummary(req));
const shortageOnly = source(csv.split("\n").slice(0, 2).join("\n"), {
  population: "SHORTAGES_ONLY",
});
const selection = read(await shortageOnly.getServiceSummary(req));
const percent = (rate: number | null) =>
  rate === null ? "Unavailable" : (rate * 100).toFixed(2) + "%";
console.log("Synthetic order snapshot");
console.table(
  (
    [
      ["Eligible orders", summary],
      ["Shortages only", selection],
    ] as const
  ).map(([population, s]) => {
    return {
      population,
      lines: s.lines,
      ordered: s.totals.ordered,
      delivered: s.totals.delivered,
      selectionCFR: percent(s.selectionCfr),
      overallCFR: percent(s.overallCfr),
    };
  }),
);
console.log(
  "Top exposure",
  worklist[0].line.order_id,
  worklist[0].line.closed_short,
  "cases closed short",
);
console.log(
  "Order history",
  (await provider.getOrderLifecycle(req, item)).status,
);
console.log(
  "Fulfillment history",
  (await provider.getFulfillmentEvents(req, item)).status,
);
