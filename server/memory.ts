import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { digest, fingerprint, replayPacket, type Packet } from "./packet.ts";
import type { Scope } from "../src/evidence/contract.ts";
import type { OrderLine } from "../src/import.ts";

// Synthetic, single-user lab policy only. No production identity or storage.
export const policy = { id: "lab-30d-v1", ttl: 30 * 86400000 } as const;
export type ReviewInput = {
  kind: "Check" | "Correction" | "Counterexample";
  note: string;
  citation: number;
  previous: number;
};
export type Review = ReviewInput & {
  version: number;
  reviewer: string;
  created: number;
};
export type Entry = {
  id: string;
  orderId: string;
  lineId: string;
  created: number;
  expires: number;
  hash: string;
  evidenceLabel: string;
  policy: string;
};
export type Lesson = {
  orderId: string;
  lineId: string;
  review: Review;
  evidence: string;
};
type Access = {
  scope: Scope;
  actor: string;
  authorized: (s: Scope) => boolean;
};
export function openMemory(
  directory: string,
  access: Access,
  now: () => number = Date.now,
) {
  const { workspace, source } = access.scope;
  const reviewer = access.actor;
  function check() {
    if (
      !reviewer ||
      !workspace ||
      !source ||
      !access.authorized({ workspace, source })
    )
      throw Error("Access denied");
  }
  check();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, digest(workspace) + ".sqlite"));
  db.exec(
    "PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA busy_timeout=2000;",
  );
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (version === 0)
    db.exec(`BEGIN IMMEDIATE;
 CREATE TABLE cases(
 id TEXT PRIMARY KEY, workspace TEXT NOT NULL, source TEXT NOT NULL, orderId TEXT NOT NULL,lineId TEXT NOT NULL,
 sku TEXT NOT NULL,dc TEXT NOT NULL,created INTEGER NOT NULL, expires INTEGER NOT NULL, policy TEXT NOT NULL,
 hash TEXT NOT NULL, token TEXT NOT NULL, packet TEXT NOT NULL, UNIQUE(workspace,source,token));
 CREATE TABLE reviews(
 caseId TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
 version INTEGER NOT NULL,previous INTEGER NOT NULL,kind TEXT NOT NULL,note TEXT NOT NULL,
 citation INTEGER NOT NULL,reviewer TEXT NOT NULL,created INTEGER NOT NULL,
 PRIMARY KEY(caseId,version));
 PRAGMA user_version=1;
 COMMIT;`);
  else if (version !== 1) {
    db.close();
    throw Error("Unsupported memory schema");
  }
  const where = "workspace=? AND source=?";
  function purge() {
    check();
    db.prepare("DELETE FROM cases WHERE " + where + " AND expires<=?").run(
      workspace,
      source,
      now(),
    );
  }
  function read(id: string) {
    purge();
    const row = db
      .prepare("SELECT packet,hash FROM cases WHERE " + where + " AND id=?")
      .get(workspace, source, id);
    if (
      !row ||
      typeof row.packet !== "string" ||
      digest(row.packet) !== row.hash
    )
      throw Error("Missing or corrupted case");
    const p = JSON.parse(row.packet) as Packet;
    if (p.request.workspace !== workspace || p.request.source !== source)
      throw Error("Outside workspace");
    return p;
  }
  function history(id: string) {
    return db
      .prepare(
        "SELECT version,previous,kind,note,citation,reviewer,created FROM reviews WHERE caseId=? ORDER BY version",
      )
      .all(id) as Review[];
  }
  purge();
  return {
    close: () => db.close(),
    purge,
    list() {
      purge();
      return db
        .prepare(
          "SELECT id,orderId,lineId,created,expires,hash,policy, CASE WHEN json_extract(packet,'$.evidence.getFulfillmentEvents.status')='OK' THEN 'Fulfillment' WHEN json_extract(packet,'$.evidence.getOrderLifecycle.status')='OK' THEN 'Promises' ELSE 'Orders only' END AS evidenceLabel FROM cases WHERE " +
            where +
            " ORDER BY created DESC,id",
        )
        .all(workspace, source) as Entry[];
    },
    async save(packet: Packet) {
      check();
      const p = structuredClone(packet);
      if (p.request.workspace !== workspace || p.request.source !== source)
        throw Error("Outside workspace");
      await replayPacket(p);
      purge();
      const text = JSON.stringify(p);
      if (Buffer.byteLength(text) > 2097152)
        throw Error("Evidence packet too large");
      const token = fingerprint(p);
      const { order_id, line_id, sku, dc } = p.expected.line;
      const created = now();
      db.prepare(
        "INSERT INTO cases VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(workspace,source,token) DO NOTHING",
      ).run(
        randomUUID(),
        workspace,
        source,
        order_id,
        line_id,
        sku,
        dc,
        created,
        created + policy.ttl,
        policy.id,
        digest(text),
        token,
        text,
      );
      return String(
        db
          .prepare("SELECT id FROM cases WHERE " + where + " AND token=?")
          .get(workspace, source, token)!.id,
      );
    },
    async replay(id: string) {
      const p = read(id);
      const report = await replayPacket(p);
      read(id);
      return { report, reviews: history(id) };
    },
    review(id: string, input: ReviewInput) {
      const p = read(id);
      if (
        !["Check", "Correction", "Counterexample"].includes(input.kind) ||
        typeof input.note !== "string" ||
        !input.note.trim() ||
        input.note.length > 500 ||
        !Number.isSafeInteger(input.citation) ||
        !p.expected.citations[input.citation] ||
        !Number.isSafeInteger(input.previous)
      )
        throw Error("Invalid review");
      const previous = history(id).length;
      if (
        previous !== input.previous ||
        (input.kind === "Correction" && !previous)
      )
        throw Error("Review conflict");
      db.prepare("INSERT INTO reviews VALUES(?,?,?,?,?,?,?,?)").run(
        id,
        previous + 1,
        previous,
        input.kind,
        input.note.trim(),
        input.citation,
        reviewer,
        now(),
      );
      return history(id);
    },
    related(line: OrderLine): Lesson[] {
      purge();
      const rows = db
        .prepare(
          `SELECT c.id FROM cases c JOIN reviews r ON r.caseId=c.id
 WHERE c.workspace=? AND c.source=? AND c.sku=? AND c.dc=? AND NOT(c.orderId=? AND c.lineId=?)
 GROUP BY c.id ORDER BY MAX(r.created) DESC,c.id LIMIT 3`,
        )
        .all(workspace, source, line.sku, line.dc, line.order_id, line.line_id);
      return rows.map((row) => {
        const id = String(row.id),
          p = read(id),
          review = history(id).at(-1)!;
        return {
          orderId: p.item.order_id,
          lineId: p.item.line_id,
          review,
          evidence: p.expected.citations[review.citation].detail,
        };
      });
    },
    remove(id: string) {
      purge();
      if (
        db
          .prepare("DELETE FROM cases WHERE " + where + " AND id=?")
          .run(workspace, source, id).changes !== 1
      )
        throw Error("Case unavailable");
    },
  };
}
