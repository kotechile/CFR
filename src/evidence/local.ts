import { limits, parseFile, ImportError } from "../import.ts";
import {
  CatalogError,
  instant,
  mapOrders,
  validateCatalog,
  validateWindow,
  type OrderCatalog,
} from "./catalog.ts";
import type {
  Capabilities,
  Coverage,
  Item,
  EvidenceProvider,
  Observation,
  Quality,
  Request,
  Result,
  Scope,
} from "./contract.ts";
import { readHistory } from "./history.ts";
import { controls, exposures, summarize } from "./policy.ts";

const capabilities: Capabilities = {
  getServiceSummary: "CONNECTED",
  listTopExposures: "CONNECTED",
  getComparableControls: "CONNECTED",
  getOrderSnapshot: "CONNECTED",
  getOrderLifecycle: "NOT_CONNECTED",
  getFulfillmentEvents: "NOT_CONNECTED",
};
const budget = {
  calls: 6,
  scannedRows: limits.rows * 6,
  resultBytes: 1024 * 1024,
  elapsedMs: 5000,
};
type HistoryKind = "confirmations" | "fulfillment";
type HistoryFile = { name: string; data: Uint8Array; coverage: Coverage };
type Options = {
  histories?: Partial<Record<HistoryKind, HistoryFile>>;
  catalog: OrderCatalog;
  file: { name: string; data: Uint8Array };
  // Bound by trusted application code, never supplied by a tool payload.
  authorized: (scope: Scope) => boolean;
  limits?: Partial<typeof budget>;
};
type Context = {
  history?: ReturnType<typeof parseFile>;
  rows: Observation[];
  quality: Quality;
  cutoff: number;
};
type Answer<T> = { data: T; truncated?: boolean };
const exceeded = {
  status: "BUDGET_EXCEEDED",
  coverage: "UNKNOWN",
  reason: "Query budget exhausted",
} as const;
const denied = {
  status: "DENIED",
  coverage: "UNKNOWN",
  reason: "Access denied",
} as const;

// Construct one provider per investigation. Each operation checks membership
// again, including discovery. No connection or catalog data on denial.
export function localOrders(options: Options): EvidenceProvider {
  const c = structuredClone(options.catalog);
  if (options.file.data.length > limits.bytes)
    throw Error("File exceeds pilot limit");
  const file = {
    name: options.file.name,
    data: Uint8Array.from(options.file.data),
  };
  const histories: Partial<Record<HistoryKind, HistoryFile>> = {};
  const connected = { ...capabilities };
  for (const kind of ["confirmations", "fulfillment"] as const) {
    const attachment = options.histories?.[kind];
    if (!attachment) continue;
    if (
      attachment.data.length > limits.bytes ||
      !["COMPLETE", "PARTIAL", "UNKNOWN"].includes(attachment.coverage)
    )
      throw new CatalogError("Invalid history attachment");
    histories[kind] = { ...attachment, data: Uint8Array.from(attachment.data) };
    connected[
      kind === "confirmations" ? "getOrderLifecycle" : "getFulfillmentEvents"
    ] = "CONNECTED";
  }
  const remaining = { ...budget, ...options.limits };
  for (const k of Object.keys(budget) as (keyof typeof budget)[]) {
    if (
      !Number.isSafeInteger(remaining[k]) ||
      remaining[k] < 0 ||
      remaining[k] > budget[k]
    )
      throw Error("Invalid budget");
  }
  const allowed = (r: Request) =>
    r.workspace === c.workspace &&
    r.source === c.source &&
    options.authorized({ workspace: c.workspace, source: c.source });
  let parsed: ReturnType<typeof parseFile> | undefined;
  async function run<T>(
    r: Request,
    kind: "metadata" | "quality" | "orders" | HistoryKind,
    answer?: (ctx: Context) => Answer<T>,
  ): Promise<Result<T>> {
    if (!allowed(r)) return denied;
    if (remaining.calls-- <= 0 || remaining.elapsedMs <= 0) return exceeded;
    const start = performance.now();
    try {
      validateCatalog(c);
      validateWindow(r.window);
      if (!["ANALYSIS", "INVESTIGATION"].includes(r.purpose))
        throw Error("Invalid purpose");
      const cutoff = instant(r.cutoffUtc);
      if (
        ((kind === "confirmations" || kind === "fulfillment") &&
          !histories[kind]) ||
        !answer
      )
        return {
          status: "NOT_CONNECTED",
          coverage: "UNKNOWN",
          reason: "Order snapshots do not include event history",
        };
      const gaps: string[] = [];
      const known = c.effectiveAt !== null && c.firstVisibleAt !== null;
      const visible =
        known &&
        instant(c.effectiveAt!) <= cutoff &&
        instant(c.firstVisibleAt!) <= cutoff;
      if (!visible)
        gaps.push(
          known ? "Snapshot unavailable at cutoff" : "Unknown snapshot clock",
        );
      const outside =
        r.window.from < c.window.from || r.window.through > c.window.through;
      if (outside) gaps.push("Requested dates outside declared coverage");
      const freshness = !visible
        ? "UNKNOWN"
        : cutoff - instant(c.effectiveAt!) > c.maxAgeMs
          ? "STALE"
          : "FRESH";
      if (freshness === "STALE") gaps.push("Refresh required");
      if (c.coverage !== "COMPLETE") gaps.push("Source coverage " + c.coverage);
      const quality: Quality = {
        population: c.population,
        availableWindow: c.window,
        coverage:
          !visible || c.coverage === "UNKNOWN"
            ? "UNKNOWN"
            : outside
              ? "PARTIAL"
              : c.coverage,
        freshness,
        gaps,
        effectiveAt: visible ? c.effectiveAt : null,
        firstVisibleAt: visible ? c.firstVisibleAt : null,
      };
      let rows: Observation[] = [];
      if (kind !== "metadata" && (kind !== "quality" || visible)) {
        if (!visible)
          return { status: "ERROR", coverage: "UNKNOWN", reason: gaps[0] };
        parsed ??= parseFile(file.name, file.data);
        if ((remaining.scannedRows -= parsed.rows.length) < 0) return exceeded;
        rows = mapOrders(parsed, c, cutoff).filter(
          ({ line }) =>
            line.requested_date >= r.window.from &&
            line.requested_date <= r.window.through,
        );
      }
      let history: Context["history"];
      if (kind === "confirmations" || kind === "fulfillment") {
        const attachment = histories[kind]!;
        history = parseFile(
          attachment.name,
          attachment.data,
          kind === "fulfillment" ? "fulfillment" : "orders",
        );
        if ((remaining.scannedRows -= history.rows.length) < 0) return exceeded;
        if (attachment.coverage !== "COMPLETE") {
          quality.gaps.push("Incomplete history extract");
          if (
            quality.coverage === "COMPLETE" ||
            attachment.coverage === "UNKNOWN"
          )
            quality.coverage = attachment.coverage;
        }
      }
      const { data, truncated = false } = answer({
        rows,
        quality,
        cutoff,
        history,
      });
      const meta = {
        workspace: c.workspace,
        source: c.source,
        purpose: r.purpose,
        cutoffUtc: r.cutoffUtc,
        window: { from: r.window.from, through: r.window.through },
        ...quality,
        viewVersion: c.viewVersion,
        mappingVersion: c.mappingVersion,
        revision: c.revision,
        queriedAt: new Date().toISOString(),
        truncated,
      };
      if (truncated) {
        meta.gaps.push("Result limit reached");
        if (meta.coverage === "COMPLETE") meta.coverage = "PARTIAL";
      }
      const result = { status: "OK", data, meta } as const;
      if (
        (remaining.resultBytes -= new TextEncoder().encode(
          JSON.stringify(result),
        ).length) < 0 ||
        performance.now() - start > remaining.elapsedMs
      )
        return exceeded;
      return allowed(r) ? structuredClone(result) : denied;
    } catch (error) {
      return {
        status: "ERROR",
        coverage: "UNKNOWN",
        reason:
          error instanceof CatalogError || error instanceof ImportError
            ? error.message
            : "Invalid request or source configuration.",
      };
    } finally {
      remaining.elapsedMs -= performance.now() - start;
    }
  }
  function bounded(rows: Observation[], limit: number, max: number) {
    if (!Number.isInteger(limit) || limit < 1 || limit > max)
      throw Error("Invalid limit");
    return { data: rows.slice(0, limit), truncated: rows.length > limit };
  }
  function snapshot(rows: Observation[], item: Item) {
    const found = rows.find(
      ({ line }) =>
        line.order_id === item.order_id && line.line_id === item.line_id,
    );
    if (!found) throw new CatalogError("Order line outside snapshot selection");
    return found;
  }
  return {
    getCapabilities: (r) => run(r, "metadata", () => ({ data: connected })),
    getDataQuality: (r) =>
      run(r, "quality", ({ quality }) => ({ data: quality })),
    getServiceSummary: (r) =>
      run(r, "orders", ({ rows, quality, cutoff }) => {
        const day = new Intl.DateTimeFormat("sv-SE", {
          timeZone: c.timeZone,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(cutoff);
        return { data: summarize(rows, quality, day) };
      }),
    listTopExposures: (r, measure, limit = 100) =>
      run(r, "orders", ({ rows }) => {
        if (measure !== "open" && measure !== "closed_short")
          throw Error("Unknown measure");
        return bounded(exposures(rows, measure), limit, 100);
      }),
    getComparableControls: (r, item, limit = 5) =>
      run(r, "orders", ({ rows }) => bounded(controls(rows, item), limit, 5)),
    getOrderSnapshot: (r, item) =>
      run(r, "orders", ({ rows }) => ({ data: snapshot(rows, item) })),
    getOrderLifecycle: (r, item) =>
      run(r, "confirmations", ({ rows, history, quality, cutoff }) => {
        snapshot(rows, item);
        return {
          data: readHistory(
            "confirmations",
            history!,
            c.source,
            item,
            cutoff,
            quality,
          ),
        };
      }),
    getFulfillmentEvents: (r, item) =>
      run(r, "fulfillment", ({ rows, history, quality, cutoff }) => {
        snapshot(rows, item);
        return {
          data: readHistory(
            "fulfillment",
            history!,
            c.source,
            item,
            cutoff,
            quality,
          ),
        };
      }),
  };
}
