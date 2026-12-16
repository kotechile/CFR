import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { verifyOriginals } from "./recovery.mjs";
test("recovery rejects incomplete batches, missing files and corrupt bytes", () => {
  const file = Buffer.from("synthetic");
  const item = {
    status: "complete",
    id: "a",
    digest: createHash("sha256").update(file).digest("hex"),
  };
  const rows = { imports: [item] };
  const files = new Map([["a", file]]);
  verifyOriginals(rows, files);
  assert.throws(() => verifyOriginals(rows, new Map()), /missing/);
  assert.throws(
    () => verifyOriginals(rows, new Map([["a", Buffer.from("changed")]])),
    /checksum/,
  );
  assert.throws(() =>
    verifyOriginals({ imports: [{ ...item, status: "pending" }] }, files),
  );
});
