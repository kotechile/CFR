import type { OrderLine } from "../import.ts";
import type { Measure } from "../investigation.ts";

export type Coverage = "COMPLETE" | "PARTIAL" | "UNKNOWN";
export type Population = "ALL_ELIGIBLE" | "SHORTAGES_ONLY" | "SELECTION";
export type Window = { from: string; through: string };
export type Scope = { workspace: string; source: string };
export type Request = Scope & {
  cutoffUtc: string;
  purpose: "ANALYSIS" | "INVESTIGATION";
  window: Window;
};
export type Item = Pick<OrderLine, "order_id" | "line_id">;
export type Clock = {
  effectiveAt: string | null;
  firstVisibleAt: string | null;
};
export type Quantities = Pick<
  OrderLine,
  "ordered" | "delivered" | "open" | "closed_short"
>;
export type Observation = Clock & {
  line: OrderLine;
  raw: Quantities & { unit: string };
  conversionId: string | null;
  revision: string;
};
export type LifecycleEvent = Clock &
  Item & {
    revision: string;
    scheduleId: string;
    sku: string;
    dc: string;
    requestedDate: string;
    status: string;
    reason: string;
    coverage: Coverage;
    extractAsOf: string;
    event: string;
    requested: number;
    confirmed: number;
    confirmedDate: string | null;
    unit: string;
  };
export type FulfillmentEvent = Clock &
  Item & {
    eventId: string;
    deliveryId: string;
    deliveryLineId: string;
    reason: string;
    stage:
      | "DELIVERY_CREATED"
      | "PICK"
      | "GOODS_ISSUE"
      | "CLOSE_SHORT"
      | "CLOSE_COMPLETE";
    quantity: number;
    unit: string;
    reverses: string | null;
  };
export type Quality = Clock & {
  population: Population;
  coverage: Coverage;
  availableWindow: Window;
  freshness: "FRESH" | "STALE" | "UNKNOWN";
  gaps: string[];
};
export type Metadata = Quality &
  Request & {
    viewVersion: string;
    mappingVersion: string;
    revision: string;
    queriedAt: string;
    truncated: boolean;
  };
export type Result<T> =
  | { status: "OK"; data: T; meta: Metadata }
  | {
      status: "DENIED" | "NOT_CONNECTED" | "ERROR" | "BUDGET_EXCEEDED";
      coverage: "UNKNOWN";
      reason: string;
    };
export type Summary = {
  totals: Quantities;
  lines: number;
  absoluteDeviation: number;
  selectionCfr: number | null;
  overallCfr: number | null;
  maturedCof: number | null;
};
export type Capability =
  | "getServiceSummary"
  | "listTopExposures"
  | "getComparableControls"
  | "getOrderSnapshot"
  | "getOrderLifecycle"
  | "getFulfillmentEvents";
export type Capabilities = Record<Capability, "CONNECTED" | "NOT_CONNECTED">;
export interface EvidenceProvider {
  getCapabilities(request: Request): Promise<Result<Capabilities>>;
  getDataQuality(request: Request): Promise<Result<Quality>>;
  getServiceSummary(request: Request): Promise<Result<Summary>>;
  listTopExposures(
    request: Request,
    measure: Measure,
    limit?: number,
  ): Promise<Result<Observation[]>>;
  getComparableControls(
    request: Request,
    item: Item,
    limit?: number,
  ): Promise<Result<Observation[]>>;
  getOrderSnapshot(request: Request, item: Item): Promise<Result<Observation>>;
  getOrderLifecycle(
    request: Request,
    item: Item,
  ): Promise<Result<LifecycleEvent[]>>;
  getFulfillmentEvents(
    request: Request,
    item: Item,
  ): Promise<Result<FulfillmentEvent[]>>;
}
