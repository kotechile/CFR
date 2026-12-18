import {
  columns,
  ImportError,
  parseFile,
  limits,
  type OrderLine,
} from "../src/import.ts";
import { localOrders } from "../src/evidence/local.ts";
import {
  instant,
  CatalogError,
  type OrderCatalog,
} from "../src/evidence/catalog.ts";
import { historyColumns, readHistory } from "../src/evidence/history.ts";
import type { Item, Quality } from "../src/evidence/contract.ts";
import {
  capture,
  digest,
  fingerprint,
  replayPacket,
  type Packet,
} from "./packet.ts";
import type { Review, Lesson } from "./memory.ts";

type Kind = "confirmations" | "fulfillment";
export type Attachment = {
  name: string;
  data: string;
  mapping: Record<string, string>;
};
export type Bundle = {
  confirmations: Attachment;
  fulfillment?: Attachment;
  complete: boolean;
  attested: boolean;
};
export type Rest = <T>(path: string, body?: object) => Promise<T>;
function ensure(v: unknown, message: string): asserts v {
  if (!v) throw new ImportError(message);
}
function parse(kind: Kind, a: Attachment) {
  ensure(
    (kind === "confirmations" || kind === "fulfillment") &&
      typeof a?.name === "string" &&
      typeof a.data === "string",
    "Select a history file.",
  );
  return parseFile(
    a.name,
    Buffer.from(a.data, "base64"),
    kind === "fulfillment" ? "fulfillment" : "orders",
  );
}
export function inspect(kind: Kind, a: Attachment) {
  const { headers, rows } = parse(kind, a);
  return {
    headers,
    count: rows.length,
    mapping: Object.fromEntries(
      historyColumns(kind).map((k) => {
        const matches = headers.filter((h) => h.toLowerCase() === k);
        return [k, matches.length === 1 ? matches[0] : ""];
      }),
    ),
  };
}
function file(headers: readonly string[], rows: (string | number)[][]) {
  const data = Buffer.from(
    [
      headers.join(","),
      ...rows.map((r) =>
        r.map((v) => '"' + String(v).replaceAll('"', '""') + '"').join(","),
      ),
    ].join("\n"),
  );
  ensure(
    data.length <= limits.bytes,
    "Mapped extract exceeds 5 MiB. Reduce the selection.",
  );
  return { data, name: "extract.csv" };
}
const key = (x: Item) => JSON.stringify([x.order_id, x.line_id]);
export function connect(
  workspace: string,
  id: string,
  lines: OrderLine[],
  bundle: Bundle,
  active: () => boolean,
) {
  ensure(
    bundle?.attested === true && bundle.confirmations,
    "Confirm that the orders and histories describe the same snapshot.",
  );
  const orders = new Map(lines.map((l) => [key(l), l]));
  const dates = lines.map((l) => l.requested_date).sort();
  const window = { from: dates[0], through: dates.at(-1)! };
  let source = "",
    cutoffUtc = "";
  const histories: NonNullable<Parameters<typeof localOrders>[0]["histories"]> =
    {};
  const mappings = [];
  let matched = 0;
  for (const kind of ["confirmations", "fulfillment"] as const) {
    const a = bundle[kind];
    if (!a) continue;
    const { headers, rows } = parse(kind, a);
    const fields = historyColumns(kind);
    const indices = fields.map((k) => headers.indexOf(a.mapping?.[k]));
    ensure(
      indices.every((i) => i >= 0) && new Set(indices).size === fields.length,
      "Map every field to a distinct column.",
    );
    mappings.push(fields.map((k, i) => [k, headers[indices[i]]]));
    const mapped = rows.map((r) => indices.map((i) => r[i]));
    const grouped = new Map<string, string[][]>();
    const owners = new Map<string, string>();
    for (const cells of mapped) {
      const r = Object.fromEntries(fields.map((k, i) => [k, cells[i]]));
      const item = { order_id: r.order_id, line_id: r.line_id };
      const k = key(item),
        line = orders.get(k);
      ensure(
        line && r.unit === "CS",
        "Every event must match an imported order and line in CS.",
      );
      source ||= r.source_system;
      ensure(
        source && source === r.source_system,
        "Use a single source system for both histories.",
      );
      if (kind === "confirmations") {
        cutoffUtc ||= r.extract_as_of;
        ensure(
          cutoffUtc &&
            r.extract_as_of === cutoffUtc &&
            line.sku === r.sku &&
            line.dc === r.dc,
          "Check SKU, DC and the shared extract_as_of timestamp.",
        );
      } else {
        ensure(
          !owners.has(r.event_id) || owners.get(r.event_id) === k,
          "An event belongs to multiple lines.",
        );
        owners.set(r.event_id, k);
      }
      if (!grouped.has(k)) grouped.set(k, []);
      grouped.get(k)!.push(cells);
    }
    if (kind === "confirmations") matched = grouped.size;
    try {
      const cutoff = instant(cutoffUtc);
      for (const [k, rows] of grouped) {
        const q: Quality = {
          coverage: "COMPLETE",
          population: "SELECTION",
          availableWindow: window,
          effectiveAt: cutoffUtc,
          firstVisibleAt: cutoffUtc,
          freshness: "FRESH",
          gaps: [],
        };
        const parsed = { headers: fields, rows };
        const item = orders.get(k)!;
        if (kind === "confirmations")
          readHistory(kind, parsed, source, item, cutoff, q);
        else readHistory(kind, parsed, source, item, cutoff, q);
      }
    } catch (e) {
      if (e instanceof CatalogError)
        throw new ImportError(kind + " · " + e.message);
      throw e;
    }
    histories[kind] = {
      ...file(fields, mapped),
      coverage:
        kind === "confirmations" || bundle.complete === true
          ? "COMPLETE"
          : "PARTIAL",
    };
  }
  const request = {
    workspace,
    source,
    window,
    cutoffUtc,
    purpose: "INVESTIGATION" as const,
  };
  const catalog: OrderCatalog = {
    ...request,
    owner: "Synthetic pilot analyst",
    approved: true,
    grain: "ORDER_LINE",
    timeZone: "UTC",
    dateFormat: "ISO",
    revision: id,
    viewVersion: "pilot-v1",
    mappingVersion: digest(JSON.stringify(mappings)),
    fields: Object.fromEntries(
      columns.map((k) => [k, k]),
    ) as OrderCatalog["fields"],
    population: "SELECTION",
    coverage: "COMPLETE",
    effectiveAt: cutoffUtc,
    firstVisibleAt: cutoffUtc,
    maxAgeMs: 1,
    conversions: [],
  };
  return {
    request,
    matched,
    run: (item: Item, options?: Parameters<typeof capture>[3]) => {
      const target = orders.get(key(item));
      ensure(
        target && (target.closed_short || target.open),
        "Select an affected order line.",
      );
      const related = lines.filter(
        (l) => l.sku === target.sku && l.dc === target.dc,
      );
      const provider = localOrders({
        catalog,
        histories,
        file: file(
          columns,
          related.map((l) => columns.map((k) => l[k])),
        ),
        authorized: (s) =>
          active() && s.workspace === workspace && s.source === source,
      });
      return capture(provider, request, item, options);
    },
  };
}

export async function saved(
  rest: Rest,
  workspace: string,
  id: string,
  cid: string,
) {
  const [record] = await rest<
    {
      packet: string;
      token: string;
      hash: string;
      order_id: string;
      line_id: string;
    }[]
  >("cfr_cases?import_id=eq." + id + "&id=eq." + cid);
  ensure(
    record && digest(record.packet) === record.hash,
    "Evidence unavailable or expired.",
  );
  const p: Packet = JSON.parse(record.packet);
  ensure(
    p.request.workspace === workspace &&
      p.evidence.getOrderSnapshot?.status === "OK" &&
      p.evidence.getOrderSnapshot.meta.revision === id &&
      key(p.expected.line) === key(record) &&
      key(p.item) === key(record) &&
      fingerprint(p) === record.token,
    "Evidence identity mismatch.",
  );
  const report = await replayPacket(p);
  const reviews = await rest<(Review & { created_at: string })[]>(
    "cfr_reviews?case_id=eq." + cid + "&order=version",
  );
  return {
    report,
    cid,
    reviews: reviews.map((r) => ({
      ...r,
      previous: r.version - 1,
      created: Date.parse(r.created_at),
    })),
  };
}
export async function lessons(
  rest: Rest,
  id: string,
  item: Item,
): Promise<Lesson[]> {
  return rest("rpc/cfr_lessons", {
    iid: id,
    oid: item.order_id,
    lid: item.line_id,
  });
}
