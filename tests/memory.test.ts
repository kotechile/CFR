import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openMemory, policy } from "../server/memory.ts";
import { capture, digest } from "../server/packet.ts";
import { fixture, pilot, item, request } from "./replay-fixture.ts";

const access = { scope: request, actor: "Analyst", authorized: () => true };
const review = {
  kind: "Check" as const,
  note: "Inspect revisions",
  previous: 0,
  citation: 1,
};
function dir(t: TestContext) {
  const d = mkdtempSync(join(tmpdir(), "cfr-memory-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}
const dbPath = (d: string) => join(d, digest(request.workspace) + ".sqlite");

test("frozen evidence reproduces the original finding after a change and a cold restore", async (t) => {
  const d = dir(t),
    copy = dir(t);
  const m = openMemory(d, access);
  const original = await capture(pilot(), request, item(2));
  const id = await m.save(original.packet);
  assert.equal(
    await m.save((await capture(pilot(), request, item(2))).packet),
    id,
  );
  m.review(id, review);
  m.close();
  copyFileSync(dbPath(d), dbPath(copy));
  const f = fixture();
  f.confirmations = f.confirmations.map((s) =>
    s.includes("TEST02,")
      ? s.replace("100,2026-12-07,ACTIVE", "60,2026-12-07,ACTIVE")
      : s,
  );
  const changed = await capture(pilot(f), request, item(2));
  assert.equal(changed.report.data.allocations[0].stage, "INITIAL_GAP");
  assert.notEqual(changed.token, original.token);
  const restored = openMemory(copy, access);
  const replayed = await restored.replay(id);
  assert.equal(replayed.report.data.allocations[0].stage, "REDUCED");
  assert.deepEqual(replayed.report.data, original.report.data);
  assert.equal(replayed.reviews[0].note, review.note);
  restored.close();
});
test("reviews are cited, append-only and independent of a similar line's replay", async (t) => {
  const m = openMemory(dir(t), access);
  const a = await capture(pilot(), request, item(2)),
    b = await capture(pilot(), request, item(4));
  const id = await m.save(a.packet);
  assert.throws(() => m.review(id, { ...review, citation: 500 }));
  assert.throws(() => m.review(id, { ...review, kind: "Correction" }));
  m.review(id, review);
  assert.throws(() => m.review(id, review));
  assert.equal(m.related(a.report.data.line).length, 0);
  assert.equal(m.related(b.report.data.line)[0].review.note, review.note);
  m.review(id, {
    ...review,
    kind: "Correction",
    note: "Verify competing claims",
    previous: 1,
  });
  assert.equal(m.related(b.report.data.line)[0].review.kind, "Correction");
  m.review(id, {
    ...review,
    kind: "Counterexample",
    previous: 2,
    note: "The control also had supply",
  });
  assert.equal(m.related(b.report.data.line)[0].review.kind, "Counterexample");
  assert.deepEqual(
    (await m.replay(id)).reviews.map((r) => r.previous),
    [0, 1, 2],
  );
  assert.equal(m.related({ ...b.report.data.line, dc: "OTHER" }).length, 0);
  assert.deepEqual(
    (await capture(pilot(), request, item(4))).report.data,
    b.report.data,
  );
  m.remove(id);
  assert.deepEqual(m.related(b.report.data.line), []);
  await assert.rejects(m.replay(id));
  m.close();
});
test("workspace isolation, source isolation and revocation include in-flight replay", async (t) => {
  const d = dir(t);
  let member = true;
  const m = openMemory(d, { ...access, authorized: () => member });
  const { packet } = await capture(pilot(), request, item(1));
  const id = await m.save(packet);
  m.review(id, review);
  for (const scope of [
    { ...request, workspace: "south" },
    { ...request, source: "alternate" },
  ]) {
    const other = openMemory(d, { ...access, scope });
    assert.deepEqual(other.list(), []);
    await assert.rejects(other.replay(id));
    await assert.rejects(other.save(packet));
    assert.throws(() => other.remove(id));
    assert.throws(() => other.review(id, review));
    other.close();
  }
  const pending = m.replay(id);
  member = false;
  await assert.rejects(pending, /denied/);
  assert.throws(() => m.list());
  assert.throws(() => m.related(packet.expected.line));
  assert.throws(() => m.remove(id));
  await assert.rejects(m.save(packet));
  m.close();
});
test("retention clock removes packets and linked notes, including expired restores", async (t) => {
  let clock = 100;
  const d = dir(t),
    copy = dir(t);
  const m = openMemory(d, access, () => clock);
  const id = await m.save((await capture(pilot(), request, item(1))).packet);
  m.review(id, review);
  assert.equal(m.list()[0].policy, policy.id);
  m.close();
  copyFileSync(dbPath(d), dbPath(copy));
  clock += policy.ttl;
  for (const root of [d, copy]) {
    const next = openMemory(root, access, () => clock);
    assert.deepEqual(next.list(), []);
    next.close();
    const raw = new DatabaseSync(dbPath(root));
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM reviews").get()?.n, 0);
    raw.close();
  }
});
test("hash verification and replay regression reject altered packets", async (t) => {
  const d = dir(t),
    m = openMemory(d, access);
  const { packet } = await capture(pilot(), request, item(1));
  const id = await m.save(packet);
  packet.expected.unresolved = 999;
  await assert.rejects(m.save(packet), /differs/);
  const raw = new DatabaseSync(dbPath(d));
  raw.exec("UPDATE cases SET packet='{}'");
  raw.close();
  await assert.rejects(m.replay(id), /corrupted/);
  m.close();
});
test("prompts and optional AI commentary never enter case memory", async () => {
  const x = await capture(pilot(), request, item(2), {
    inquiry: { scenario: "unknown", question: "private question" },
    advisor: {
      provider: "test",
      model: "mock",
      async plan() {
        return {
          hypothesis: "private answer",
          alternative: "B",
          nextCheck: "C",
          source: "D",
          fields: "E",
          disproof: "F",
        };
      },
    },
  });
  assert.equal(x.report.data.model, "SUGGESTED");
  assert.doesNotMatch(
    JSON.stringify(x.packet),
    /private question|private answer/,
  );
  assert.equal(x.token, (await capture(pilot(), request, item(2))).token);
});
