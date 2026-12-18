import {
  columns,
  limits,
  normalize,
  type OrderLine,
  type ParsedFile,
} from "../import.ts";
import type {
  Clock,
  Coverage,
  Observation,
  Population,
  Scope,
  Window,
} from "./contract.ts";

// Only fixed, non-source messages are safe for the calling service.
export class CatalogError extends Error {}

type Conversion = {
  id: string;
  sku: string;
  unit: string;
  unitsPerCase: number;
  validFrom: string;
  validUntil: string;
  firstVisibleAt: string;
};
// Approved, pre-scoped eligible lines. Snapshot clocks describe the extract,
// never the individual events that preceded it.
export type OrderCatalog = Scope &
  Clock & {
    owner: string;
    approved: boolean;
    mappingVersion: string;
    viewVersion: string;
    revision: string;
    grain: "ORDER_LINE";
    timeZone: string;
    population: Population;
    coverage: Coverage;
    window: Window;
    maxAgeMs: number;
    fields: Record<keyof OrderLine, string>;
    dateFormat: "ISO" | "MDY" | "DMY";
    conversions: Conversion[];
  };
export function instant(s: string) {
  if (
    typeof s !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(s) ||
    !Number.isFinite(Date.parse(s)) ||
    new Date(s).toISOString().slice(0, 19) !== s.slice(0, 19)
  )
    throw new CatalogError("Invalid UTC timestamp");
  return Date.parse(s);
}
export function validateWindow(w: Window) {
  for (const d of [w.from, w.through]) instant(d + "T00:00:00Z");
  if (w.from > w.through) throw new CatalogError("Invalid date range");
}
export function validateCatalog(c: OrderCatalog) {
  if (
    c.approved !== true ||
    c.grain !== "ORDER_LINE" ||
    ![
      c.workspace,
      c.source,
      c.owner,
      c.viewVersion,
      c.mappingVersion,
      c.revision,
      c.timeZone,
    ].every((v) => typeof v === "string" && v.trim()) ||
    !["COMPLETE", "PARTIAL", "UNKNOWN"].includes(c.coverage) ||
    !["ALL_ELIGIBLE", "SELECTION", "SHORTAGES_ONLY"].includes(c.population) ||
    !Number.isSafeInteger(c.maxAgeMs) ||
    c.maxAgeMs <= 0
  )
    throw new CatalogError("Invalid catalog");
  validateWindow(c.window);
  new Intl.DateTimeFormat("en", { timeZone: c.timeZone });
  if (c.effectiveAt !== null) instant(c.effectiveAt);
  if (c.firstVisibleAt !== null) instant(c.firstVisibleAt);
  const names = columns.map((k) => c.fields[k]);
  if (
    Object.keys(c.fields).length !== columns.length ||
    names.some((v) => typeof v !== "string" || !v.trim()) ||
    new Set(names).size !== columns.length
  )
    throw new CatalogError("Invalid mapping");
  if (
    new Set(c.conversions.map((rule) => rule.id)).size !== c.conversions.length
  )
    throw new CatalogError("Duplicate conversion ID");
  for (const rule of c.conversions) {
    if (
      !rule.id.trim() ||
      !rule.sku.trim() ||
      !rule.unit.trim() ||
      !Number.isSafeInteger(rule.unitsPerCase) ||
      rule.unitsPerCase <= 0 ||
      instant(rule.validFrom) >= instant(rule.validUntil)
    )
      throw new CatalogError("Invalid conversion");
    instant(rule.firstVisibleAt);
  }
}

export function mapOrders(
  file: ParsedFile,
  c: OrderCatalog,
  cutoff: number,
): Observation[] {
  if (
    file.rows.length > limits.rows ||
    file.headers.length !== columns.length ||
    new Set(file.headers).size !== columns.length ||
    columns.some((k) => !file.headers.includes(c.fields[k]))
  )
    throw new CatalogError("Schema drift");
  const positions = new Map(
    columns.map((k) => [k, file.headers.indexOf(c.fields[k])]),
  );
  const index = (key: keyof OrderLine) => positions.get(key)!;
  const active = new Map<string, Conversion[]>();
  const at = c.effectiveAt === null ? null : instant(c.effectiveAt);
  if (at !== null)
    for (const rule of c.conversions) {
      if (
        instant(rule.validFrom) > at ||
        instant(rule.validUntil) <= at ||
        instant(rule.firstVisibleAt) > cutoff
      )
        continue;
      const key = JSON.stringify([rule.sku, rule.unit]);
      if (!active.has(key)) active.set(key, []);
      active.get(key)!.push(rule);
    }
  const quantities = ["ordered", "delivered", "open", "closed_short"] as const;
  const originals: Pick<Observation, "raw" | "conversionId">[] = [];
  const rows = file.rows.map((row) => {
    if (
      row.length !== file.headers.length ||
      row.some((v) => typeof v !== "string" || !v.trim() || v.length > 256)
    )
      throw new CatalogError("Missing value");
    const unit = row[index("unit")];
    const converted = [...row];
    let divisor = 1,
      conversionId: string | null = null;
    if (unit !== "CS") {
      if (!c.effectiveAt) throw new CatalogError("Missing conversion date");
      const rules = active.get(JSON.stringify([row[index("sku")], unit])) ?? [];
      if (rules.length !== 1)
        throw new CatalogError("Missing or ambiguous conversion");
      divisor = rules[0].unitsPerCase;
      conversionId = rules[0].id;
    }
    const raw = { unit, ordered: 0, delivered: 0, open: 0, closed_short: 0 };
    for (const k of quantities) {
      const s = row[index(k)],
        value = Number(s);
      if (
        !/^\d+$/.test(s) ||
        !Number.isSafeInteger(value) ||
        value % divisor !== 0
      )
        throw new CatalogError("Invalid or fractional case quantity");
      raw[k] = value;
      converted[index(k)] = String(value / divisor);
    }
    converted[index("unit")] = "CS";
    originals.push({ raw, conversionId });
    return converted;
  });
  const { lines } = normalize(
    { headers: file.headers, rows },
    { ...c.fields, dateFormat: c.dateFormat },
  );
  return lines.map((line, i) => {
    if (
      line.requested_date < c.window.from ||
      line.requested_date > c.window.through
    )
      throw new CatalogError("Outside catalog window");
    return {
      line,
      ...originals[i],
      revision: c.revision,
      effectiveAt: c.effectiveAt,
      firstVisibleAt: c.firstVisibleAt,
    };
  });
}
