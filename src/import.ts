import { parse } from "csv-parse/sync";
import { Unzip, UnzipInflate, unzipSync } from "fflate";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { serviceRates } from "./domain.ts";

export const limits = {
  bytes: 5 * 1024 * 1024,
  rows: 10_000,
  columns: 32,
  decompressed: 20 * 1024 * 1024,
};
export const columns = [
  "order_id",
  "line_id",
  "customer_alias",
  "sku",
  "dc",
  "requested_date",
  "unit",
  "ordered",
  "delivered",
  "open",
  "closed_short",
] as const;
export type ParsedFile = { headers: string[]; rows: string[][] };
type Quantity = "ordered" | "delivered" | "open" | "closed_short";
export type OrderLine = Record<
  Exclude<(typeof columns)[number], Quantity>,
  string
> &
  Record<Quantity, number>;

export class ImportError extends Error {}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ImportError(message);
}

function decode(data: Uint8Array) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    throw new ImportError("Expected UTF-8 text.");
  }
}

function csv(data: Uint8Array): string[][] {
  try {
    return parse(decode(data), {
      relax_column_count: true,
      max_record_size: 16384,
      to: limits.rows + 2,
      on_record(record: string[], context: { lines: number }) {
        check(
          record.length <= limits.columns,
          "Row " + context.lines + ": too many columns.",
        );
        return record;
      },
    });
  } catch (error) {
    if (error instanceof Error && /^Row \d+:/.test(error.message)) throw error;
  }
  throw new ImportError("Invalid UTF-8 CSV. Check quoting and record size.");
}

export function parseFile(
  name: string,
  data: Uint8Array,
  mode: "orders" | "fulfillment" = "orders",
): ParsedFile {
  check(
    data.length > 0 && data.length <= limits.bytes,
    "File must be between 1 byte and 5 MiB.",
  );
  check(
    /\.(csv|xlsx)$/i.test(name),
    "Only CSV and single-sheet XLSX files are accepted.",
  );
  let records: string[][];
  try {
    records = /\.csv$/i.test(name) ? csv(data) : xlsx(data);
  } catch (error) {
    if (error instanceof ImportError) throw error;
    // Third-party errors can contain source values.
    records = [];
  }
  check(records.length > 0, "Invalid or empty file.");
  check(records.length >= 2, "Include a header and at least one order line.");
  check(records.length <= limits.rows + 1, "Maximum 10,000 data rows.");
  const clean = records.map((record, i) => {
    check(
      record.length === records[0].length,
      "Row " + (i + 1) + ": column count differs from header.",
    );
    return record.map((cell, column) => {
      const value = cell.trim();
      check(
        !/^[=+@-]/.test(value) ||
          (mode === "fulfillment" &&
            i > 0 &&
            records[0][column] === "event_qty" &&
            /^-\d+$/.test(value)),
        "Row " + (i + 1) + ": formula-like values are not allowed.",
      );
      check(
        value.length <= 256 && !/[\p{Cc}]/u.test(value),
        "Row " + (i + 1) + ": invalid or oversized cell.",
      );
      return value;
    });
  });
  const [headers, ...rows] = clean;
  check(
    headers.every(Boolean) && new Set(headers).size === headers.length,
    "Column names must be unique and nonempty.",
  );
  return { headers, rows };
}

export function suggestMapping(headers: string[]) {
  return Object.fromEntries(
    columns.map((key) => {
      const matches = headers.filter(
        (h) =>
          h.toLowerCase() === key ||
          (key === "customer_alias" && h.toLowerCase() === "customer"),
      );
      return [
        key,
        headers.includes(key) ? key : matches.length === 1 ? matches[0] : "",
      ];
    }),
  );
}

// Preserve the original mapping hash for all existing ISO imports.
export function canonicalMapping(mapping: Record<string, string>) {
  const m = Object.fromEntries(columns.map((key) => [key, mapping[key]]));
  const format = mapping.dateFormat ?? "ISO";
  check(
    format === "ISO" || format === "MDY" || format === "DMY",
    "Choose a valid requested date format.",
  );
  if (format !== "ISO") m.dateFormat = format;
  return m;
}

function requestedDate(raw: string, format: string = "ISO", ref: string) {
  let iso = raw;
  if (format !== "ISO") {
    const parts = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);
    check(
      parts,
      ref +
        "expected a valid " +
        (format === "MDY" ? "M/D/YYYY" : "D/M/YYYY") +
        " date.",
    );
    const [, first, second, year] = parts;
    const [month, day] = format === "MDY" ? [first, second] : [second, first];
    iso = year + "-" + month.padStart(2, "0") + "-" + day.padStart(2, "0");
  } else if (raw.includes("/")) {
    throw new ImportError(
      ref +
        "choose Month/day/year or Day/month/year under Requested date format.",
    );
  }
  const date = new Date(iso + "T00:00:00Z");
  check(
    /^\d{4}-\d\d-\d\d$/.test(iso) &&
      !iso.startsWith("0000") &&
      Number.isFinite(+date) &&
      date.toISOString().slice(0, 10) === iso,
    ref +
      (format === "ISO"
        ? "expected a valid YYYY-MM-DD date."
        : "invalid calendar date. Check the requested date format."),
  );
  return iso;
}

export function normalize(parsed: ParsedFile, mapping: Record<string, string>) {
  const { dateFormat } = canonicalMapping(mapping);
  const indices = columns.map((key) => parsed.headers.indexOf(mapping[key]));
  check(
    !indices.includes(-1) && new Set(indices).size === columns.length,
    "Map a distinct source column to every required field.",
  );
  const identities = new Set<string>();
  const sums = { ordered: 0, delivered: 0, open: 0, closed_short: 0 };
  const lines = parsed.rows.map((row, i): OrderLine => {
    const ref = "Row " + (i + 2) + ": ";
    const fields = indices.map((idx, j) => {
      const value = row[idx];
      check(value, ref + columns[j] + " is required.");
      return value;
    });
    const [order_id, line_id, customer_alias, sku, dc, rawDate, unit] = fields;
    const id = JSON.stringify([order_id, line_id]);
    check(!identities.has(id), ref + "duplicate order line.");
    identities.add(id);
    check(unit === "CS", ref + "unit must be CS (cases).");
    const requested_date = requestedDate(rawDate, dateFormat, ref);
    const [ordered, delivered, open, closed_short] = fields
      .slice(7)
      .map((value, j) => {
        check(
          /^\d+$/.test(value) && Number(value) <= 2147483647,
          ref + columns[j + 7] + " must be a nonnegative whole case quantity.",
        );
        return Number(value);
      });
    check(
      ordered > 0 && ordered === delivered + open + closed_short,
      ref +
        "quantity balance requires positive ordered cases equal to delivered + open + closed short.",
    );
    sums.ordered += ordered;
    sums.delivered += delivered;
    sums.open += open;
    sums.closed_short += closed_short;
    return {
      order_id,
      line_id,
      customer_alias,
      sku,
      dc,
      requested_date,
      unit,
      ordered,
      delivered,
      open,
      closed_short,
    };
  });
  const rates = serviceRates(
    lines.map((line) => ({
      shipped: line.delivered,
      open: line.open,
      closedShort: line.closed_short,
    })),
  );
  return { lines, totals: { ...sums, ...rates } };
}

// Check the directory first, then bound real output in small streaming chunks.
// Never trust a declared ZIP length to allocate an unbounded buffer.
function unpack(data: Uint8Array) {
  const sizes = new Map<string, number>();
  let declared = 0;
  unzipSync(data, {
    filter({ name, originalSize }) {
      declared += originalSize;
      check(
        sizes.size < 128 && declared <= limits.decompressed,
        "XLSX exceeds archive limits.",
      );
      check(
        !sizes.has(name) && !name.includes("..") && /^[\w.[\]/-]+$/.test(name),
        "Invalid XLSX part name.",
      );
      check(
        !/vba|macro|activex|externalLinks|embeddings/i.test(name) &&
          /(?:\.xml|\.rels|\/)$/.test(name),
        "Macros or embedded content are not supported.",
      );
      sizes.set(name, originalSize);
      return false;
    },
  });
  const parts = new Map<string, string>();
  const archive = new Unzip((file) => {
    const size = sizes.get(file.name);
    check(size !== undefined, "Invalid XLSX archive.");
    sizes.delete(file.name);
    const bytes = new Uint8Array(size);
    let offset = 0;
    file.ondata = (error, chunk, final) => {
      if (error instanceof ImportError) throw error;
      check(
        !error && offset + chunk.length <= size,
        "Invalid XLSX decompressed size.",
      );
      bytes.set(chunk, offset);
      offset += chunk.length;
      if (final) {
        check(offset === size, "Incomplete XLSX entry.");
        const xml = decode(bytes);
        check(
          !/<!DOCTYPE|<!ENTITY|<([\w.-]+:)?f[\s/>]|macroEnabled|vbaProject|TargetMode\s*=\s*["']External/i.test(
            xml,
          ),
          "Formulas, macros and external references are not accepted.",
        );
        parts.set(file.name, xml);
      }
    };
    file.start();
  });
  archive.register(UnzipInflate);
  for (let i = 0; i < data.length; i += 2048)
    archive.push(data.subarray(i, i + 2048), i + 2048 >= data.length);
  check(!sizes.size, "Missing XLSX parts.");
  return parts;
}

type TextCell = { t?: string | { "#text": string } };
type Cell = { "@_r": string; "@_t"?: string; v?: string; is?: TextCell };
type SheetRow = { "@_r": string; c: Cell[] };
function cellText(node?: TextCell) {
  const text = typeof node?.t === "string" ? node.t : node?.t?.["#text"];
  check(
    typeof text === "string",
    "Use plain text cells without rich formatting.",
  );
  return text;
}
function xlsx(data: Uint8Array): string[][] {
  const parts = unpack(data);
  const parser = new XMLParser({
    ignoreAttributes: false,
    removeNSPrefix: true,
    parseTagValue: false,
    maxNestedTags: 40,
    isArray: (key) => ["row", "c", "si", "sheet"].includes(key),
  });
  const workbook = parts.get("xl/workbook.xml");
  const sheets = Array.from(parts.keys()).filter((path) =>
    /^xl\/worksheets\/[^/]+\.xml$/i.test(path),
  );
  check(
    parts.has("[Content_Types].xml") &&
      workbook &&
      sheets.length === 1 &&
      parser.parse(workbook, true)?.workbook?.sheets?.sheet?.length === 1,
    "Expected a single-sheet XLSX workbook.",
  );
  const strings = parts.get("xl/sharedStrings.xml");
  const shared: TextCell[] = strings
    ? (parser.parse(strings, true)?.sst?.si ?? [])
    : [];
  const xml = parts.get(sheets[0])!;
  check(XMLValidator.validate(xml) === true, "Malformed worksheet XML.");
  const rows: SheetRow[] = parser.parse(xml)?.worksheet?.sheetData?.row;
  check(
    Array.isArray(rows) && rows.length <= limits.rows + 1,
    "Expected a worksheet with up to 10,000 data rows.",
  );
  return rows.map((row, i) => {
    const ref = "Row " + (i + 1) + ": ";
    check(
      Number(row["@_r"]) === i + 1 &&
        Array.isArray(row.c) &&
        row.c.length <= limits.columns,
      ref + "expected contiguous rows with at most 32 columns.",
    );
    const values: string[] = [];
    for (const cell of row.c) {
      const address = /^([A-Z]{1,2})(\d+)$/.exec(cell["@_r"]);
      check(
        address && Number(address[2]) === i + 1,
        ref + "invalid cell address.",
      );
      const column = [...address[1]].reduce(
        (n, c) => n * 26 + c.charCodeAt(0) - 64,
        0,
      );
      check(
        column <= limits.columns && column > values.length,
        ref + "invalid column order or more than 32 columns.",
      );
      while (values.length < column - 1) values.push("");
      const v = cell.v ?? "";
      check(typeof v === "string", ref + "invalid value.");
      switch (cell["@_t"]) {
        case "inlineStr":
          values.push(cellText(cell.is));
          break;
        case "s":
          check(/^\d+$/.test(v), ref + "invalid shared string.");
          values.push(cellText(shared[Number(v)]));
          break;
        case undefined:
        case "n":
        case "d":
          values.push(v);
          break;
        default:
          throw new ImportError(ref + "unsupported cell type.");
      }
    }
    return values;
  });
}
