import { item, pilot, request } from "../../tests/replay-fixture.ts";
import { replay } from "../../src/evidence/replay.ts";

const reports = [];
for (let n = 1; n <= 5; n++) {
  const result = await replay(pilot(), request, item(n));
  if (result.status !== "OK") throw new Error(result.reason);
  const { line, timeline, execution, allocations, unresolved } = result.data;
  reports.push({
    order: line.order_id,
    ordered: line.ordered,
    initialOnTime: timeline[0]?.onTime,
    lastOnTime: timeline.at(-1)?.onTime,
    late: timeline.at(-1)?.late,
    created: execution?.created,
    picked: execution?.picked,
    issued: execution?.issued,
    closedShort: line.closed_short,
    observed: line.closed_short
      ? allocations.map((a) => a.cases + " " + a.stage).join(", ")
      : "CONTROL",
    unresolved,
  });
}
console.log(
  "Synthetic replay in cases. Failure stages only. Root causes remain unverified.",
);
console.table(reports);
