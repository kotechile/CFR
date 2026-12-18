import { createHash } from "node:crypto";
import {
  investigate,
  type CaseProvider,
  type Investigation,
} from "./investigate.ts";
import type { Request, Item, Result } from "../src/evidence/contract.ts";

export type Report = Extract<Result<Investigation>, { status: "OK" }>;
type Responses = {
  [K in keyof CaseProvider]?: Awaited<ReturnType<CaseProvider[K]>>;
};
export type Packet = {
  rules: "replay-v1";
  schema: 1;
  request: Request;
  item: Item;
  evidence: Responses;
  expected: Investigation;
};
export const digest = (s: string) =>
  createHash("sha256").update(s).digest("hex");

// The display fingerprint excludes volatile query times. The stored digest
// below covers all bytes including the original query times.
export function fingerprint(packet: Packet) {
  return digest(
    JSON.stringify(packet, (key, value) =>
      key === "queriedAt" ? undefined : value,
    ),
  );
}
export async function capture(
  provider: CaseProvider,
  r: Request,
  item: Item,
  options?: Parameters<typeof investigate>[3],
) {
  const evidence: Responses = {};
  const read: CaseProvider = {
    async getOrderSnapshot(...args) {
      const next = await provider.getOrderSnapshot(...args);
      if (!evidence.getOrderSnapshot) evidence.getOrderSnapshot = next;
      else if (
        next.status === "OK" &&
        evidence.getOrderSnapshot.status === "OK" &&
        JSON.stringify(next.data) !==
          JSON.stringify(evidence.getOrderSnapshot.data)
      )
        throw Error("Snapshot changed");
      return next;
    },
    async getOrderLifecycle(...args) {
      return (evidence.getOrderLifecycle = await provider.getOrderLifecycle(
        ...args,
      ));
    },
    async getFulfillmentEvents(...args) {
      return (evidence.getFulfillmentEvents =
        await provider.getFulfillmentEvents(...args));
    },
    async getComparableControls(...args) {
      return (evidence.getComparableControls =
        await provider.getComparableControls(...args));
    },
  };
  const report = await investigate(read, r, item, options);
  if (report.status !== "OK") throw Error("Case unavailable");
  for (const result of Object.values(evidence)) {
    if (
      result.status === "OK" &&
      (result.meta.workspace !== r.workspace ||
        result.meta.source !== r.source ||
        result.meta.cutoffUtc !== r.cutoffUtc)
    )
      throw Error("Evidence outside scope");
  }
  const packet: Packet = structuredClone({
    rules: "replay-v1",
    schema: 1,
    request: r,
    item,
    evidence,
    expected: { ...report.data, model: "OFF", plan: null },
  });
  return { packet, report, token: fingerprint(packet) };
}

export async function replayPacket(packet: Packet) {
  if (packet.schema !== 1 || packet.rules !== "replay-v1")
    throw Error("Unsupported replay version");
  const e = packet.evidence;
  function required<T>(v: T | undefined): T {
    if (!v) throw Error("Missing frozen evidence");
    return v;
  }
  const replayed = await investigate(
    {
      getOrderSnapshot: async () => required(e.getOrderSnapshot),
      getOrderLifecycle: async () => required(e.getOrderLifecycle),
      getFulfillmentEvents: async () => required(e.getFulfillmentEvents),
      getComparableControls: async () => required(e.getComparableControls),
    },
    packet.request,
    packet.item,
  );
  if (
    replayed.status !== "OK" ||
    JSON.stringify(replayed.data) !== JSON.stringify(packet.expected)
  )
    throw Error("Replay differs from saved result");
  return replayed;
}
