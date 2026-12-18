import type { ParsedFile } from "../import.ts";
import { CatalogError, instant, validateWindow } from "./catalog.ts";
import type {
  LifecycleEvent,
  FulfillmentEvent,
  Item,
  Quality,
  Clock,
  Coverage,
} from "./contract.ts";

const common =
  "source_system order_id line_id event_type effective_at first_visible_at unit";
const extra = {
  confirmations:
    "schedule_line_id revision sku dc item_requested_qty item_requested_date schedule_confirmed_qty confirmed_delivery_date item_status change_reason history_coverage extract_as_of",
  fulfillment:
    "event_id delivery_id delivery_line_id event_qty reason_code reverses_event_id",
};
export const historyColumns = (kind: keyof typeof extra) =>
  (common + " " + extra[kind]).split(" ");
type RecordRow = Record<string, string>;
function number(s: string, signed = false) {
  if (
    !(signed ? /^-?\d+$/ : /^\d+$/).test(s) ||
    Math.abs(Number(s)) > 2147483647
  )
    throw new CatalogError("Invalid history quantity");
  return Number(s);
}
function date(s: string) {
  validateWindow({ from: s, through: s });
  return s;
}
function lifecycle(row: RecordRow): LifecycleEvent {
  const coverage = row.history_coverage as Coverage;
  if (
    !["COMPLETE", "PARTIAL", "UNKNOWN"].includes(coverage) ||
    !row.schedule_line_id ||
    !row.sku ||
    !row.dc ||
    !row.item_status ||
    !row.event_type ||
    !/^([1-9]\d*)$/.test(row.revision) ||
    !Number.isSafeInteger(Number(row.revision))
  )
    throw new CatalogError("Invalid schedule revision");
  instant(row.extract_as_of);
  return {
    order_id: row.order_id,
    line_id: row.line_id,
    revision: row.revision,
    scheduleId: row.schedule_line_id,
    sku: row.sku,
    dc: row.dc,
    unit: row.unit,
    requested: number(row.item_requested_qty),
    requestedDate: date(row.item_requested_date),
    confirmed: number(row.schedule_confirmed_qty),
    confirmedDate: row.confirmed_delivery_date
      ? date(row.confirmed_delivery_date)
      : null,
    event: row.event_type,
    status: row.item_status,
    reason: row.change_reason,
    coverage,
    extractAsOf: row.extract_as_of,
    effectiveAt: row.effective_at,
    firstVisibleAt: row.first_visible_at,
  };
}
function fulfillment(row: RecordRow): FulfillmentEvent {
  const stage = row.event_type as FulfillmentEvent["stage"];
  if (
    ![
      "DELIVERY_CREATED",
      "PICK",
      "GOODS_ISSUE",
      "CLOSE_SHORT",
      "CLOSE_COMPLETE",
    ].includes(stage) ||
    !row.event_id ||
    !row.delivery_id ||
    !row.delivery_line_id
  )
    throw new CatalogError("Invalid fulfillment event");
  return {
    order_id: row.order_id,
    line_id: row.line_id,
    eventId: row.event_id,
    deliveryId: row.delivery_id,
    deliveryLineId: row.delivery_line_id,
    stage,
    quantity: number(row.event_qty, true),
    unit: row.unit,
    reason: row.reason_code,
    reverses: row.reverses_event_id || null,
    effectiveAt: row.effective_at,
    firstVisibleAt: row.first_visible_at,
  };
}
function partial(q: Quality, reason: string) {
  if (q.coverage === "COMPLETE") q.coverage = "PARTIAL";
  if (!q.gaps.includes(reason)) q.gaps.push(reason);
}

export function readHistory(
  kind: "confirmations",
  file: ParsedFile,
  source: string,
  item: Item,
  cutoff: number,
  quality: Quality,
): LifecycleEvent[];
export function readHistory(
  kind: "fulfillment",
  file: ParsedFile,
  source: string,
  item: Item,
  cutoff: number,
  quality: Quality,
): FulfillmentEvent[];
export function readHistory(
  kind: keyof typeof extra,
  file: ParsedFile,
  source: string,
  item: Item,
  cutoff: number,
  quality: Quality,
) {
  const required = historyColumns(kind);
  if (
    file.headers.length !== required.length ||
    required.some((k) => !file.headers.includes(k))
  )
    throw new CatalogError("History schema mismatch");
  const seen = new Map<string, string>();
  const eventOwners = new Map<string, string>();
  const hidden = new Set<string>();
  const output: RecordRow[] = [];
  for (const cells of file.rows) {
    const row: RecordRow = Object.fromEntries(
      file.headers.map((k, i) => [k, cells[i]]),
    );
    if (row.source_system !== source)
      throw new CatalogError("History source mismatch");
    if (kind === "fulfillment") {
      const owner = JSON.stringify([row.order_id, row.line_id]);
      if (
        eventOwners.has(row.event_id) &&
        eventOwners.get(row.event_id) !== owner
      )
        throw new CatalogError("Event assigned to multiple items");
      eventOwners.set(row.event_id, owner);
    }
    if (row.order_id !== item.order_id || row.line_id !== item.line_id)
      continue;
    if (
      !row.effective_at ||
      !row.first_visible_at ||
      instant(row.effective_at) > cutoff ||
      instant(row.first_visible_at) > cutoff
    ) {
      partial(quality, "Incomplete history at cutoff");
      hidden.add(row.revision);
      continue;
    }
    const key =
      kind === "confirmations"
        ? JSON.stringify([row.revision, row.schedule_line_id])
        : row.event_id;
    const fingerprint = JSON.stringify(cells);
    if (seen.has(key)) {
      if (seen.get(key) !== fingerprint)
        throw new CatalogError("Conflicting history records");
      continue;
    }
    seen.set(key, fingerprint);
    if (row.unit !== "CS")
      throw new CatalogError("History requires case quantities");
    output.push(row);
  }
  // A partially visible replacement set cannot represent the new promise.
  const events =
    kind === "confirmations"
      ? output.filter((r) => !hidden.has(r.revision)).map(lifecycle)
      : output.map(fulfillment);
  if (!events.length) partial(quality, "No history for this item");
  for (const e of events) {
    if (
      "coverage" in e &&
      (e.coverage !== "COMPLETE" ||
        instant(e.extractAsOf) < instant(quality.effectiveAt!) ||
        instant(e.extractAsOf) > cutoff)
    )
      partial(quality, "Unverified confirmation coverage");
  }
  events.sort(
    (a: Clock, b: Clock) => instant(a.effectiveAt!) - instant(b.effectiveAt!),
  );
  return events;
}
