import { instant } from "./catalog.ts";
import type {
  EvidenceProvider,
  Request,
  Item,
  LifecycleEvent,
  FulfillmentEvent,
  Observation,
  Result,
} from "./contract.ts";

type PromiseState = {
  revision: string;
  onTime: number;
  late: number;
  total: number;
  effectiveAt: string;
};
export type Stage = "INITIAL_GAP" | "REDUCED" | "LATE" | "PICK_GAP";
type Allocation = { stage: Stage; cases: number };
class Gap extends Error {}
function requireFact(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Gap(reason);
}

function promises(events: LifecycleEvent[], { line }: Observation) {
  const revisions = new Map<string, LifecycleEvent[]>();
  for (const e of events) {
    requireFact(
      e.requested === line.ordered &&
        e.requestedDate === line.requested_date &&
        e.sku === line.sku &&
        e.dc === line.dc &&
        e.status === "ACTIVE",
      "Verify request, status or sourcing changes",
    );
    if (!revisions.has(e.revision)) revisions.set(e.revision, []);
    revisions.get(e.revision)!.push(e);
  }
  const timeline: PromiseState[] = [];
  for (const [revision, group] of [...revisions].sort(
    ([a], [b]) => Number(a) - Number(b),
  )) {
    const first = group[0];
    requireFact(
      Number(revision) === timeline.length + 1 &&
        first.event === (timeline.length ? "RECHECK" : "FIRST_CHECK"),
      "Missing initial check or intermediate revision",
    );
    requireFact(
      !timeline.length ||
        instant(first.effectiveAt!) >= instant(timeline.at(-1)!.effectiveAt),
      "Conflicting revision sequence",
    );
    let onTime = 0,
      late = 0;
    for (const e of group) {
      requireFact(
        e.effectiveAt === first.effectiveAt &&
          e.event === first.event &&
          e.extractAsOf === first.extractAsOf,
        "Inconsistent schedule revision",
      );
      requireFact(
        e.confirmed === 0 || e.confirmedDate,
        "Missing promised delivery date",
      );
      if (e.confirmedDate && e.confirmedDate > line.requested_date)
        late += e.confirmed;
      else onTime += e.confirmed;
    }
    requireFact(onTime + late <= line.ordered, "Promises exceed demand");
    timeline.push({
      revision,
      onTime,
      late,
      total: onTime + late,
      effectiveAt: first.effectiveAt!,
    });
  }
  requireFact(timeline.length, "Missing first check");
  return timeline;
}

function execution(events: FulfillmentEvent[], { line }: Observation) {
  const originals = new Map<
    string,
    { event: FulfillmentEvent; balance: number }
  >();
  const deliveries = new Map<
    string,
    { DELIVERY_CREATED: number; PICK: number; GOODS_ISSUE: number }
  >();
  let closed = 0,
    closure = false;
  const pickRecords = new Set<string>();
  let firstDelivery = Infinity;
  for (const e of events) {
    const doc = JSON.stringify([e.deliveryId, e.deliveryLineId]);
    const stage = e.stage;
    if (stage === "CLOSE_COMPLETE" || stage === "CLOSE_SHORT") {
      requireFact(
        !e.reverses &&
          e.quantity >= 0 &&
          (stage === "CLOSE_SHORT" ? e.quantity > 0 : e.quantity === 0),
        "Verify closure or reopening",
      );
      closed += e.quantity;
      closure = true;
      continue;
    }
    requireFact(!closure, "Movement after closure requires review");
    firstDelivery = Math.min(firstDelivery, instant(e.effectiveAt!));
    const d = deliveries.get(doc) ?? {
      DELIVERY_CREATED: 0,
      PICK: 0,
      GOODS_ISSUE: 0,
    };
    if (e.reverses) {
      const original = originals.get(e.reverses);
      requireFact(
        original &&
          original.event.stage === stage &&
          original.event.deliveryId === e.deliveryId &&
          original.event.deliveryLineId === e.deliveryLineId &&
          e.quantity < 0 &&
          original.balance >= -e.quantity,
        "Unmatched or excessive reversal",
      );
      original.balance += e.quantity;
    } else {
      requireFact(
        e.quantity >= 0,
        "Negative movement without reversal reference",
      );
      originals.set(e.eventId, { event: e, balance: e.quantity });
    }
    if (stage === "PICK") pickRecords.add(doc);
    d[stage] += e.quantity;
    requireFact(
      d.DELIVERY_CREATED >= d.PICK && d.PICK >= d.GOODS_ISSUE,
      "Missing or conflicting delivery stages",
    );
    deliveries.set(doc, d);
  }
  let created = 0,
    picked = 0,
    issued = 0;
  for (const [doc, d] of deliveries) {
    requireFact(
      !d.DELIVERY_CREATED || pickRecords.has(doc),
      "Missing pick evidence for a delivery",
    );
    created += d.DELIVERY_CREATED;
    picked += d.PICK;
    issued += d.GOODS_ISSUE;
  }
  requireFact(
    closure &&
      closed === line.closed_short &&
      issued === line.delivered &&
      created <= line.ordered &&
      line.open === 0,
    "Reconcile net goods issue, closure and open demand to the order",
  );
  return { created, picked, issued, closed, firstDelivery };
}

// Classify observed stages only. No initiating cause or preventability is inferred.
export async function replay(
  provider: Pick<
    EvidenceProvider,
    "getOrderSnapshot" | "getOrderLifecycle" | "getFulfillmentEvents"
  >,
  r: Request,
  item: Item,
) {
  const snapshot = await provider.getOrderSnapshot(r, item);
  if (snapshot.status !== "OK") return snapshot;
  const observation = snapshot.data;
  const { line } = observation;
  const allocations: Allocation[] = [];
  let timeline: PromiseState[] = [];
  const gaps: string[] = [];
  let nextEvidence:
    "snapshot" | "confirmations" | "fulfillment" | "reconciliation" | "none" =
    "snapshot";
  const citations: {
    kind: "order" | "confirmation" | "fulfillment";
    key: string;
    effectiveAt: string;
    firstVisibleAt: string;
    detail: string;
  }[] = [];
  let executionTotals: {
    created: number;
    picked: number;
    issued: number;
    closed: number;
  } | null = null;
  const cutoff = instant(r.cutoffUtc);
  function checked<T>(result: Result<T>): T {
    if (result.status !== "OK") throw new Gap(result.reason);
    const m = result.meta;
    requireFact(
      m.workspace === r.workspace &&
        m.source === r.source &&
        m.cutoffUtc === r.cutoffUtc &&
        m.revision === snapshotMeta.revision &&
        m.mappingVersion === snapshotMeta.mappingVersion &&
        m.viewVersion === snapshotMeta.viewVersion,
      "Incompatible evidence scope or version",
    );
    requireFact(
      m.coverage === "COMPLETE" && !m.truncated && m.freshness === "FRESH",
      m.gaps.join(". ") || "Incomplete or stale evidence",
    );
    return result.data;
  }
  const snapshotMeta = snapshot.meta;
  try {
    checked(snapshot);
    requireFact(
      line.order_id === item.order_id &&
        line.line_id === item.line_id &&
        observation.effectiveAt &&
        observation.firstVisibleAt &&
        instant(observation.effectiveAt) <= cutoff &&
        instant(observation.firstVisibleAt) <= cutoff,
      "Snapshot unavailable at cutoff",
    );
    citations.push({
      kind: "order",
      key: JSON.stringify([line.order_id, line.line_id, observation.revision]),
      effectiveAt: observation.effectiveAt,
      firstVisibleAt: observation.firstVisibleAt,
      detail: `${line.ordered} ordered, ${line.delivered} delivered, ${line.open} open, ${line.closed_short} closed short`,
    });
    nextEvidence = "confirmations";
    const history = await provider.getOrderLifecycle(r, item);
    if (history.status === "DENIED" || history.status === "BUDGET_EXCEEDED")
      return history;
    const schedules = checked(history);
    function validateEvents(events: (LifecycleEvent | FulfillmentEvent)[]) {
      for (const e of events) {
        requireFact(
          e.order_id === item.order_id &&
            e.line_id === item.line_id &&
            e.unit === "CS" &&
            e.effectiveAt &&
            e.firstVisibleAt &&
            instant(e.effectiveAt) <= instant(observation.effectiveAt!) &&
            instant(e.firstVisibleAt) <= cutoff,
          "Unmatched or unavailable event",
        );
      }
    }
    validateEvents(schedules);
    timeline = promises(schedules, observation);
    for (const e of schedules)
      citations.push({
        kind: "confirmation",
        key: JSON.stringify([e.revision, e.scheduleId]),
        effectiveAt: e.effectiveAt!,
        firstVisibleAt: e.firstVisibleAt!,
        detail: `${e.confirmed} confirmed for ${e.confirmedDate ?? "unknown date"}`,
      });
    nextEvidence = "fulfillment";
    const fulfillment = await provider.getFulfillmentEvents(r, item);
    if (
      fulfillment.status === "DENIED" ||
      fulfillment.status === "BUDGET_EXCEEDED"
    )
      return fulfillment;
    const movements = checked(fulfillment);
    validateEvents(movements);
    const { firstDelivery, ...totals } = execution(movements, observation);
    executionTotals = totals;
    for (const e of movements)
      citations.push({
        kind: "fulfillment",
        key: e.eventId,
        effectiveAt: e.effectiveAt!,
        firstVisibleAt: e.firstVisibleAt!,
        detail: `${e.stage} · ${e.quantity} cases${e.reverses ? " reversing " + e.reverses : ""}`,
      });
    nextEvidence = "reconciliation";
    const last = timeline.at(-1)!;
    requireFact(
      instant(last.effectiveAt) < firstDelivery,
      "Separate shipment consumption from later confirmation changes",
    );
    requireFact(
      last.onTime >= totals.created,
      "Delivery exceeds on-time promise. Verify fulfillment links",
    );
    // A late promise and a later reduction can overlap. Do not guess lineage.
    const peak = Math.max(...timeline.map((s) => s.total));
    requireFact(
      timeline.every((s) => s.late === last.late),
      "Trace rescheduled quantities before assigning stages",
    );
    const add = (stage: Stage, cases: number) => {
      if (cases > 0) allocations.push({ stage, cases });
    };
    add("INITIAL_GAP", line.ordered - peak);
    add("REDUCED", peak - last.total);
    add("LATE", last.late);
    add("PICK_GAP", totals.created - totals.picked);
    nextEvidence = "none";
  } catch (error) {
    if (!(error instanceof Gap)) throw error;
    gaps.push(error.message);
  }
  const unresolved =
    line.closed_short - allocations.reduce((sum, a) => sum + a.cases, 0);
  if (unresolved && !gaps.length) {
    nextEvidence = "fulfillment";
    gaps.push("Trace the remaining delivery or goods issue gap");
  }
  return {
    status: "OK" as const,
    meta: snapshotMeta,
    data: {
      line,
      timeline,
      execution: executionTotals,
      allocations,
      unresolved,
      gaps,
      rootCause: null,
      nextEvidence,
      citations,
    },
  };
}
