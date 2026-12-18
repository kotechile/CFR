// Synthetic-only rehearsal. Never capture auth credentials or unrelated tenants.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
function snapshot(tenant) {
  return `select jsonb_build_object(
  'workspaces',(select jsonb_agg(w) from cfr_workspaces w where w.id='${tenant}'),
  'members',(select jsonb_agg(m) from cfr_members m where m.tenant='${tenant}'),
  'imports',(select jsonb_agg(i order by i.id) from cfr_imports i where i.tenant='${tenant}'),
  'cases',(select jsonb_agg(c order by c.id) from cfr_cases c join cfr_imports i on i.id=c.import_id where i.tenant='${tenant}'),
  'reviews',(select jsonb_agg(r order by r.case_id,r.version) from cfr_reviews r join cfr_cases c on c.id=r.case_id join cfr_imports i on i.id=c.import_id where i.tenant='${tenant}'),
  'lines',(select jsonb_agg(l order by l.import_id,l.order_id,l.line_id) from cfr_lines l join cfr_imports i on i.id=l.import_id where i.tenant='${tenant}'));`;
}

function restoreDb({ host, stack, source, rows }) {
  // The only Supabase dependencies stubbed here are external catalogs and role names.
  // Actual Storage and Auth are exercised separately through the staging APIs.
  const migration = readFileSync(
    new URL("../supabase/migrations/202612160001_pilot.sql", import.meta.url),
    "utf8",
  );
  // The disposable restore has no scheduler. Restore the data schema only.
  const evidence =
    readFileSync(
      new URL(
        "../supabase/migrations/202612180001_evidence.sql",
        import.meta.url,
      ),
      "utf8",
    ).split("create extension if not exists pg_cron;")[0] + "commit;";
  const encoded = Buffer.from(JSON.stringify(rows)).toString("base64");
  const input = `
 create role anon;
 create role authenticated;
 create schema auth;
 create table auth.users(id uuid primary key);
 insert into auth.users values ('${source.uid}');
 create function auth.uid() returns uuid language sql as 'select null::uuid';
 create schema storage;
 create table storage.objects(bucket_id text,name text);
 create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
 ${migration}
 ${evidence}
 begin;
 create temp table archive as select convert_from(decode('${encoded}','base64'),'UTF8')::jsonb as data;
 ${["workspaces", "members", "imports", "lines", "cases", "reviews"].map((k) => `insert into public.cfr_${k} select r.* from archive a cross join lateral jsonb_populate_recordset(null::public.cfr_${k},a.data->'${k}') r;`).join("\n")}
 commit;
 ${snapshot(source.tenant)}`;
  const command = `set -eu
 image=$(docker inspect --format '{{.Image}}' supabase-db-${stack})
 docker run --pull=never -i --rm --network none --read-only --tmpfs /tmp:rw,nosuid,nodev,size=256m --user postgres --memory=512m --cpus=1 --entrypoint sh "$image" -ec '
 initdb -D /tmp/data --no-sync --locale=C -E UTF8 -A trust >/dev/null
 pg_ctl -D /tmp/data -o "-k /tmp -c listen_addresses=" -l /tmp/log start >/dev/null
 psql -h /tmp -X -qAt -v ON_ERROR_STOP=1'`;
  const result = spawnSync("ssh", ["-o", "BatchMode=yes", host, command], {
    input,
    encoding: "utf8",
    timeout: 60000,
  });
  if (result.status !== 0)
    throw new Error(
      "Isolated restore failed: " + result.stderr.split("\n")[0].slice(0, 140),
    );
  assert.equal(
    sha(JSON.stringify(JSON.parse(result.stdout))),
    sha(JSON.stringify(rows)),
    "restored database snapshot differs",
  );
}
export function verifyOriginals(rows, files) {
  assert.equal(files.size, rows.imports.length, "missing or extra originals");
  for (const item of rows.imports) {
    assert.equal(item.status, "complete");
    assert(files.has(item.id), "missing original");
    assert.equal(
      sha(files.get(item.id)),
      item.digest,
      "original checksum mismatch",
    );
  }
}
export async function rehearse({
  host,
  stack,
  source,
  other,
  sql,
  storage,
  app,
  ok,
  denied,
}) {
  assert(/^[a-z][\w-]+$/.test(host) && /^[a-z0-9]{20,32}$/.test(stack));
  const { tenant, uid, key, jwt } = source;
  const rows = JSON.parse(sql(snapshot(tenant)));
  assert.deepEqual(rows.members, [{ member: uid, tenant }]);
  assert.equal(rows.imports.length, 2);
  assert.equal(rows.lines.length, 4);
  assert.equal(rows.cases.length, 1);
  assert.equal(rows.reviews.length, 2);
  assert.equal(sha(rows.cases[0].packet), rows.cases[0].hash);
  const files = new Map();
  async function download(t, id) {
    const r = await storage(jwt, "cfr-originals/" + t + "/" + id);
    assert(r.ok, "original unavailable");
    return Buffer.from(await r.arrayBuffer());
  }
  for (const i of rows.imports) files.set(i.id, await download(tenant, i.id));
  verifyOriginals(rows, files);
  restoreDb({ host, stack, source, rows });
  console.log(
    "Isolated PostgreSQL restore matched workspace, membership, batches, lines, cases and reviews",
  );
  const target = randomUUID();
  sql(
    `begin;insert into cfr_workspaces values('${target}','Synthetic recovery');insert into cfr_members values('${target}','${uid}');commit;`,
  );
  try {
    for (const i of rows.imports) {
      const { id } = await ok(
        app("commit", key, {
          tenant: target,
          name: i.name,
          mapping: i.mapping,
          data: files.get(i.id).toString("base64"),
        }),
        "restore original",
      );
      assert.equal(sha(await download(target, id)), i.digest);
      await denied(
        storage(other.jwt, "cfr-originals/" + target + "/" + id),
        "restored original isolation",
      );
      const { lines } = await ok(
        app("export", key, { tenant: target, id }),
        "replayed lines",
      );
      assert.deepEqual(
        lines,
        rows.lines
          .filter((l) => l.import_id === i.id)
          .map((l) => ({ ...l, import_id: id })),
      );
    }
    console.log(
      "Restored CSV and XLSX match original bytes and normalized facts",
    );
  } finally {
    const batches = await ok(
      app("list", key, { tenant: target }),
      "recovery cleanup list",
    );
    for (const { id } of batches)
      await ok(app("delete", key, { tenant: target, id }), "recovery cleanup");
    assert.equal(
      sql(
        `select count(*) from storage.objects where bucket_id='cfr-originals' and split_part(name,'/',1)='${target}'`,
      ),
      "0",
    );
    sql(`delete from cfr_workspaces where id='${target}'`);
  }
}
