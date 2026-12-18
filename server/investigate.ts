import { replay, type Stage } from "../src/evidence/replay.ts";
import { instant } from "../src/evidence/catalog.ts";
import type {
  EvidenceProvider,
  Item,
  Request,
  Result,
  Observation,
} from "../src/evidence/contract.ts";
import {
  validInquiry,
  type Advisor,
  type Inquiry,
  type Plan,
} from "./advisor.ts";

const proposals = {
  snapshot: [
    "Order snapshot",
    "Order, line, revision, requested date, delivered, open and closed quantities",
    "Confirm scope and freshness before classifying a shortfall.",
    "A complete current snapshot permits a replay. Otherwise keep the gap open.",
  ],
  confirmations: [
    "Schedule revisions",
    "Order, item, schedule, revision, original request, confirmed quantity and promised date",
    "From order entry through the last promise before delivery",
    "Full initial coverage shifts the check to later reductions or execution. An initial gap calls for sourcing checks.",
  ],
  fulfillment: [
    "Fulfillment movements",
    "Order item, delivery line, event ID, created, picked, goods issue, reversal link and closure",
    "From first delivery through final closure",
    "Compare picked and issued quantities with the final promise to locate the first execution gap.",
  ],
  reconciliation: [
    "Promise and shipment links",
    "Order, schedule revision, delivery line, quantity consumed and revised promise",
    "Immediately before and after each shipment",
    "Separate rescheduling from a reduction caused by consuming the original promise.",
  ],
  INITIAL_GAP: [
    "Sourcing eligibility at entry",
    "Material, site, effective rule, status and exception",
    "At order entry and the first availability check",
    "A valid site and active material shift the check to usable stock and claims. An exception can disprove a restriction.",
  ],
  REDUCED: [
    "Allocation change log",
    "Order item, availability check ID, allocation rule, competing claim and reassigned quantity",
    "Immediately before and after the observed reduction",
    "A matching reassignment supports an allocation hypothesis. Without one, check inventory movements and order edits.",
  ],
  LATE: [
    "Availability and scheduling dates",
    "Schedule, material, site, available date, dispatch calendar and transit time",
    "At the first late promise and each recheck",
    "Timely availability points toward dispatch constraints. Late availability calls for supply history.",
  ],
  PICK_GAP: [
    "Warehouse pick exceptions",
    "Delivery line, task, lot, available quantity, hold and release",
    "From delivery creation through picking",
    "A dated hold could explain a pick gap. A usable lot warrants checking task execution.",
  ],
} as const;

export function propose(key: keyof typeof proposals) {
  const [source, fields, window, test] = proposals[key];
  return {
    source,
    fields,
    window,
    test,
    scope:
      "Request read-only access for this item only, subject to owner approval. Include units, effective time and first visibility. Supply all revisions through the cutoff.",
  };
}

type ProviderResult = Awaited<ReturnType<typeof replay>>;
type ReplayData = Extract<ProviderResult, { status: "OK" }>["data"];
export type Investigation = ReplayData & {
  proposal: ReturnType<typeof propose> | null;
  controls: Observation[];
  controlStatus: string;
  suggestedOwner: string;
  model: "OFF" | "UNAVAILABLE" | "SUGGESTED";
  plan: Plan | null;
  calls: number;
};
export type ModelEvidence = {
  stages: { stage: Stage; cases: number }[];
  promises: { onTime: number; late: number; total: number }[];
  execution: ReplayData["execution"];
  successfulControls: number | null;
  nextSource: string | null;
};

// Deterministic retrieval owns all source selection and cutoffs. A model may
// suggest a test, never a record key, SQL statement, or operational action.
export type CaseProvider = Pick<
  EvidenceProvider,
  | "getOrderSnapshot"
  | "getOrderLifecycle"
  | "getFulfillmentEvents"
  | "getComparableControls"
>;
export async function investigate(
  provider: CaseProvider,
  request: Request,
  item: Item,
  options?: { advisor: Advisor; inquiry: Inquiry },
): Promise<Result<Investigation>> {
  const r = structuredClone(request);
  const target = structuredClone(item);
  if (
    r.purpose !== "INVESTIGATION" ||
    (options && !validInquiry(options.inquiry))
  )
    return {
      status: "ERROR",
      coverage: "UNKNOWN",
      reason: "Invalid investigation request",
    };
  let calls = 0;
  // The replay engine can make only these three item lookups.
  const tools = {
    getOrderSnapshot: () => {
      calls++;
      return provider.getOrderSnapshot(r, target);
    },
    getOrderLifecycle: () => {
      calls++;
      return provider.getOrderLifecycle(r, target);
    },
    getFulfillmentEvents: () => {
      calls++;
      return provider.getFulfillmentEvents(r, target);
    },
  };
  const finding = await replay(tools, r, target);
  if (finding.status !== "OK") return finding;
  const { meta, data } = finding;
  const { line, allocations, nextEvidence } = data;
  if (
    meta.workspace !== r.workspace ||
    meta.source !== r.source ||
    meta.cutoffUtc !== r.cutoffUtc ||
    line.order_id !== target.order_id ||
    line.line_id !== target.line_id
  )
    return {
      status: "ERROR",
      coverage: "UNKNOWN",
      reason: "Snapshot scope mismatch",
    };
  const stage = [...allocations].sort((a, b) => b.cases - a.cases)[0]?.stage;
  const key = nextEvidence === "none" ? stage : nextEvidence;
  const proposal = key ? propose(key) : null;
  let controls: Observation[] = [];
  let controlStatus = "No comparison requested";
  if (data.citations.length && line.closed_short > 0) {
    calls++;
    const result = await provider.getComparableControls(r, target, 5);
    if (result.status === "DENIED" || result.status === "BUDGET_EXCEEDED")
      return result;
    if (result.status === "OK") {
      const m = result.meta;
      if (
        m.workspace !== r.workspace ||
        m.source !== r.source ||
        m.revision !== meta.revision ||
        m.cutoffUtc !== r.cutoffUtc ||
        m.mappingVersion !== meta.mappingVersion ||
        m.viewVersion !== meta.viewVersion ||
        result.data.length > 5
      )
        return {
          status: "ERROR",
          coverage: "UNKNOWN",
          reason: "Control scope mismatch",
        };
      const cutoff = instant(r.cutoffUtc);
      controls =
        m.freshness === "FRESH"
          ? result.data.filter(
              (o) =>
                o.effectiveAt &&
                o.firstVisibleAt &&
                instant(o.effectiveAt) <= cutoff &&
                instant(o.firstVisibleAt) <= cutoff &&
                o.line.unit === "CS" &&
                o.line.dc === line.dc &&
                o.line.sku === line.sku &&
                o.line.ordered > 0 &&
                o.line.delivered === o.line.ordered &&
                o.line.requested_date >= r.window.from &&
                o.line.requested_date <= r.window.through &&
                (o.line.order_id !== line.order_id ||
                  o.line.line_id !== line.line_id),
            )
          : [];
      controlStatus = controls.length
        ? "Same SKU and DC within the requested window. Successful fulfillment challenges a blanket site restriction."
        : "No comparable successful line in the available selection.";
    } else controlStatus = "Comparison unavailable";
  }
  let plan: Plan | null = null;
  let model: Investigation["model"] = "OFF";
  if (options && data.citations.length && proposal) {
    const context: ModelEvidence = {
      stages: allocations.map(({ stage, cases }) => ({ stage, cases })),
      promises: data.timeline
        .slice(-8)
        .map(({ onTime, late, total }) => ({ onTime, late, total })),
      execution: data.execution
        ? {
            created: data.execution.created,
            picked: data.execution.picked,
            issued: data.execution.issued,
            closed: data.execution.closed,
          }
        : null,
      successfulControls: controls.length || null,
      nextSource: proposal.source,
    };
    try {
      plan = await options.advisor.plan(
        {
          ordered: line.ordered,
          delivered: line.delivered,
          open: line.open,
          closed_short: line.closed_short,
        },
        options.inquiry,
        context,
      );
      model = "SUGGESTED";
    } catch {
      model = "UNAVAILABLE";
    }
  }
  // Recheck the exact item after any asynchronous work, including model latency.
  calls++;
  const final = await provider.getOrderSnapshot(r, target);
  if (final.status !== "OK") return final;
  if (
    final.data.line.order_id !== target.order_id ||
    final.data.line.line_id !== target.line_id ||
    final.meta.revision !== meta.revision ||
    final.meta.mappingVersion !== meta.mappingVersion ||
    final.meta.viewVersion !== meta.viewVersion ||
    final.meta.workspace !== r.workspace ||
    final.meta.source !== r.source ||
    final.meta.cutoffUtc !== r.cutoffUtc
  )
    return {
      status: "ERROR",
      coverage: "UNKNOWN",
      reason: "Evidence changed during investigation",
    };
  return {
    status: "OK",
    meta,
    data: {
      ...data,
      proposal,
      controls,
      controlStatus,
      plan,
      model,
      calls,
      suggestedOwner: line.open
        ? "Fulfillment planner"
        : stage === "PICK_GAP"
          ? "Warehouse supervisor"
          : "Supply chain analyst",
    },
  };
}
