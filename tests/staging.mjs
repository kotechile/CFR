// Explicit opt-in, ephemeral synthetic users. SQL is used only to set up,
// revoke, independently verify and clean up fixtures, never to import.
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { hashSync } from "bcryptjs";
import { chromium } from "playwright";
import { rehearse } from "./recovery.mjs";
import { workbook } from "./workbook.ts";
import { columns } from "../src/import.ts";
const [host, stack] = process.argv.slice(2);
assert(
  /^[a-z][\w-]+$/.test(host ?? "") && /^[a-z0-9]{20,32}$/.test(stack ?? ""),
  "Supply staging SSH alias and stack UUID",
);
function sql(input) {
  const r = spawnSync(
    "ssh",
    [
      "-o",
      "BatchMode=yes",
      host,
      "docker exec -i supabase-db-" +
        stack +
        " psql -X -qAt -U postgres -v ON_ERROR_STOP=1",
    ],
    { input, encoding: "utf8" },
  );
  if (r.status !== 0)
    throw new Error(
      "Fixture SQL failed: " + r.stderr.split("\n")[0].replace(/\$.*/, ""),
    );
  return r.stdout.trim();
}
const hosted = process.argv.includes("--hosted");
const origin = hosted ? process.env.CFR_TEST_ORIGIN : "http://127.0.0.1:54100";
if (hosted)
  assert(
    new URL(origin).protocol === "https:" && new URL(origin).origin === origin,
  );
const fixture = readFileSync("tests/aichieve/orders-synthetic.csv", "utf8");
const mapping = Object.fromEntries(columns.map((c) => [c, c]));
const people = ["North", "South"].map((name) => {
  const uid = randomUUID(),
    tenant = randomUUID(),
    email = uid + "@example.invalid",
    password = randomUUID();
  return { uid, tenant, name, email, password };
});
function request(
  port,
  path,
  token,
  body,
  method = body === undefined ? "GET" : "POST",
) {
  return fetch(
    (port === 54100 ? origin : "http://127.0.0.1:" + port) + "/" + path,
    {
      method,
      headers: {
        origin,
        "Content-Type": Buffer.isBuffer(body)
          ? "application/octet-stream"
          : "application/json",
        ...(token ? { Authorization: "Bearer " + token } : {}),
      },
      body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
      redirect: "error",
    },
  );
}
async function ok(response, label) {
  const res = await response;
  assert(res.ok, label + " " + res.status);
  return res.json();
}
const app = (op, key, body) => request(54100, "api/pilot/" + op, key, body);
const rest = (jwt, path, body, method) =>
  request(54102, path, jwt, body, method);
const storage = (jwt, path, body, method) =>
  request(54103, "object/" + path, jwt, body, method);
const bucket = "cfr-originals";
async function denied(response, label) {
  const r = await response;
  if (r.ok) assert.deepEqual(await r.json(), [], label);
  else
    assert(
      [400, 401, 403, 404].includes(r.status),
      label + " status " + r.status,
    );
}
async function isolated(actor, target) {
  const { tenant, id } = target;
  const { jwt, key } = actor;
  const path = tenant + "/" + id;
  const filter = "cfr_lines?import_id=eq." + id;
  await denied(rest(jwt, "cfr_imports?tenant=eq." + tenant), "list metadata");
  await denied(rest(jwt, filter), "read rows");
  await denied(
    rest(jwt, "rpc/cfr_begin", {
      t: tenant,
      filename: "test.csv",
      sha: "0".repeat(64),
      v: "v1-" + "0".repeat(64),
      m: {},
    }),
    "insert batch",
  );
  await denied(
    rest(jwt, "rpc/cfr_finish", { t: tenant, iid: id, facts: [] }),
    "finish",
  );
  await denied(rest(jwt, filter, { sku: "blocked" }, "PATCH"), "modify");
  await denied(
    rest(jwt, "rpc/cfr_remove", { t: tenant, iid: id, purge: false }),
    "delete batch",
  );
  await denied(rest(jwt, filter, undefined, "DELETE"), "delete rows");
  await denied(
    app("investigate", key, {
      tenant,
      id,
      index: 0,
      inquiry: { scenario: "unknown", question: "" },
    }),
    "investigate",
  );
  for (const op of ["list", "export", "delete"])
    await denied(app(op, key, { tenant, id }), op);
  await denied(
    storage(jwt, "list/" + bucket, { prefix: tenant }),
    "list originals",
  );
  await denied(storage(jwt, bucket + "/" + path), "download original");
  await denied(
    storage(jwt, "sign/" + bucket + "/" + path, { expiresIn: 60 }),
    "sign original",
  );
  await denied(
    storage(
      jwt,
      bucket + "/" + tenant + "/" + randomUUID(),
      Buffer.from("blocked"),
    ),
    "write",
  );
  await denied(
    storage(jwt, bucket + "/" + path, Buffer.from("blocked"), "PUT"),
    "overwrite",
  );
  await denied(
    storage(jwt, bucket, { prefixes: [path] }, "DELETE"),
    "delete original",
  );
}
async function browserRun(person, width) {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(6000);
    let errors = 0;
    page.on("pageerror", () => errors++);
    page.on("console", (m) => {
      if (m.type() === "error") errors++;
    });
    const click = (name) =>
      page.getByRole("button", { name, exact: true }).click();
    const shot = async (label) => {
      await page.screenshot({
        path: "artifacts/import-" + width + "-" + label + ".png",
        fullPage: true,
      });
      assert(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
    };
    await page.goto(origin + "/pilot/");
    await page.getByLabel("Email").fill(person.email);
    await page.getByLabel("Password").fill(person.password);
    await page.keyboard.press("Enter");
    await page.locator("#workspace").selectOption(person.tenant);
    const alternate = fixture
      .replace(
        columns.join(","),
        columns.join(",").toUpperCase().replace("CUSTOMER_ALIAS", "CUSTOMER"),
      )
      .replace(/2026-01-1[01]/g, "3/8/2026");
    await page.locator("input[type=file]").setInputFiles({
      name: "alternate.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(alternate),
    });
    await click("Inspect file");
    const format = page.getByLabel("Requested date format");
    await format.waitFor();
    assert.equal(
      await page.locator("[name=customer_alias]").inputValue(),
      "CUSTOMER",
    );
    await format.selectOption(width === 390 ? "DMY" : "MDY");
    await click("Preview totals");
    await page.getByText(width === 390 ? "2026-08-03" : "2026-03-08").waitFor();
    await shot("alternate");
    await click("Cancel");
    await page
      .locator("input[type=file]")
      .setInputFiles("tests/aichieve/orders-synthetic.csv");
    await click("Inspect file");
    await page.locator("[name=order_id]").waitFor();
    await shot("map");
    await click("Preview totals");
    await page.getByText("97.22%").waitFor();
    await page.getByText("87.5%").waitFor();
    await shot("review");
    await click("Commit import");
    await page.getByText("Import complete.").waitFor();
    await shot("complete");
    await click("Analyze import");
    await page.getByText("Shortage analysis").waitFor();
    await page.getByText("87.50%").waitFor();
    await page.getByLabel("Group by").selectOption("dc");
    await page.locator(".rank").click();
    await page.getByLabel("Investigate").selectOption("open");
    await shot("analysis");
    await page.locator(".case-row").focus();
    await page.keyboard.press("Enter");
    await page.getByLabel("Explore a scenario").selectOption("supply");
    await page.getByText(/Missing actuals/).waitFor();
    if (!hosted && process.env.CFR_MOCK_ADVISOR === "1") {
      await page.getByLabel("Question (optional)").fill("What should I check?");
      await click("Ask AI");
      await page.getByText("AI suggestions · Unverified").waitFor();
      await page.getByText("Order confirmations", { exact: true }).waitFor();
      await shot("advisor");
      await page.getByLabel("Explore a scenario").selectOption("unknown");
      assert.equal(
        await page.getByText("AI suggestions · Unverified").count(),
        0,
      );
    } else {
      assert.ok(
        (await page.getByText("AI unavailable.").isVisible()) ||
          (await page.getByRole("button", { name: "Ask AI" }).isVisible()),
      );
    }
    await shot("investigation");
    await page.keyboard.press("Escape");
    await click("← Import history");
    const download = page.waitForEvent("download");
    await click("Export JSON");
    const file = await download;
    assert.equal(JSON.parse(readFileSync(await file.path(), "utf8")).length, 2);
    await file.delete();
    await click("Sign out");
    await page.getByLabel("Email").waitFor();
    assert.equal(errors, 0);
  } finally {
    await browser.close();
  }
}
const [a, b] = people;
const stage = spawnSync(
  "ssh",
  [
    "-o",
    "BatchMode=yes",
    host,
    'docker inspect --format \'{{index .Config.Labels "coolify.environmentName"}} {{index .Config.Labels "coolify.projectName"}}\' supabase-db-' +
      stack,
  ],
  { encoding: "utf8" },
);
assert.equal(
  stage.stdout.trim().toLowerCase(),
  "staging cfr",
  "Refusing to seed outside CFR staging",
);
try {
  sql(
    "begin;" +
      people
        .map(
          (p) => `
 insert into auth.users(instance_id,id,aud,role,email,encrypted_password,email_confirmed_at,raw_app_meta_data,raw_user_meta_data,created_at,updated_at,confirmation_token,recovery_token,email_change_token_new,email_change) values('00000000-0000-0000-0000-000000000000','${p.uid}','authenticated','authenticated','${p.email}','${hashSync(p.password, 10)}',now(),'{"provider":"email","providers":["email"]}','{}',now(),now(),'','','','');
 insert into public.cfr_workspaces values('${p.tenant}','Synthetic ${p.name}');
 insert into public.cfr_members values('${p.tenant}','${p.uid}');`,
        )
        .join("") +
      "commit;",
  );
  for (const p of people) {
    const { email, password, tenant } = p;
    const credentials = { email, password };
    p.jwt = (
      await ok(
        request(54101, "token?grant_type=password", "", credentials),
        "ordinary user login",
      )
    ).access_token;
    p.key = (await ok(app("login", "", credentials), "pilot login")).token;
    assert.deepEqual(
      (await ok(app("workspaces", p.key, {}), "workspaces")).map((w) => w.id),
      [tenant],
    );
    const payload = {
      tenant,
      name: "orders-synthetic.csv",
      data: Buffer.from(fixture).toString("base64"),
      mapping,
    };
    for (const bad of [
      fixture.replace("750", "740"),
      fixture.replace("DEMO002", "DEMO001"),
    ]) {
      const r = await app("commit", p.key, {
        ...payload,
        data: Buffer.from(bad).toString("base64"),
      });
      assert.equal(r.status, 400);
      assert.match((await r.json()).error, /Row [23]/);
    }
    assert.deepEqual(
      await ok(app("list", p.key, { tenant }), "no invalid batches"),
      [],
    );
    await browserRun(p, p === a ? 1440 : 390);
    const [saved] = await ok(app("list", p.key, { tenant }), "history");
    p.id = saved.id;
    assert.equal((await ok(app("commit", p.key, payload), "retry")).id, p.id);
    assert.equal(
      (await ok(app("export", p.key, { tenant, id: p.id }), "export")).lines
        .length,
      2,
    );
    console.log(p.name, "browser, validation, retry and export passed");
  }
  for (const [actor, target] of [
    [a, b],
    [b, a],
    [{}, a],
    [{}, b],
  ]) {
    await isolated(actor, target);
    console.log(actor.name ?? "anonymous", "denied for", target.name);
  }
  for (const p of people) {
    assert.equal(
      await (await storage(p.jwt, bucket + "/" + p.tenant + "/" + p.id)).text(),
      fixture,
    );
    assert.equal((await ok(rest(p.jwt, "cfr_lines"), "own lines")).length, 2);
  }

  const xlsx = {
    tenant: a.tenant,
    name: "orders.xlsx",
    data: Buffer.from(workbook()).toString("base64"),
    mapping,
  };
  const preview = await ok(app("preview", a.key, xlsx), "XLSX preview");
  assert.deepEqual(preview.totals, {
    ordered: 2000,
    delivered: 1750,
    open: 200,
    closed_short: 50,
    cfr: 0.875,
    maturedCof: 1750 / 1800,
  });
  const commits = await Promise.all(
    [1, 2].map(() => ok(app("commit", a.key, xlsx), "concurrent XLSX commit")),
  );
  assert.equal(commits[0].id, commits[1].id);
  assert.equal(
    (
      await ok(
        app("export", a.key, { tenant: a.tenant, id: commits[0].id }),
        "xlsx export",
      )
    ).lines.length,
    2,
  );
  console.log("single-sheet XLSX and concurrent retry passed");
  if (process.argv[4] === "--recovery") {
    await rehearse({
      host,
      stack,
      source: a,
      other: b,
      sql,
      storage,
      app,
      ok,
      denied,
    });
  }
  const pending = await ok(
    rest(a.jwt, "rpc/cfr_begin", {
      t: a.tenant,
      filename: "interrupted.csv",
      sha: "a".repeat(64),
      v: "v1-" + "a".repeat(64),
      m: mapping,
    }),
    "pending",
  );
  const pendingPath = bucket + "/" + a.tenant + "/" + pending.id;
  await denied(
    storage(b.jwt, pendingPath, Buffer.from(fixture)),
    "other tenant pending write",
  );
  await ok(storage(a.jwt, pendingPath, Buffer.from(fixture)), "pending upload");
  const { lines } = await ok(
    app("export", a.key, { tenant: a.tenant, id: a.id }),
    "fixture",
  );
  const fail = await rest(a.jwt, "rpc/cfr_finish", {
    t: a.tenant,
    iid: pending.id,
    facts: [lines[0], lines[0]],
  });
  assert.equal(fail.status, 409);
  assert.equal(
    sql(
      "select count(*) from public.cfr_lines where import_id='" +
        pending.id +
        "'",
    ),
    "0",
  );
  await ok(
    app("delete", a.key, { tenant: a.tenant, id: pending.id }),
    "cancel pending",
  );
  await denied(storage(a.jwt, pendingPath), "deleted pending original");
  console.log("partial transaction rolled back and pending upload removed");
  sql("delete from public.cfr_members where member='" + a.uid + "'");
  try {
    await isolated(a, a);
    console.log("revocation passed");
  } finally {
    sql(
      "insert into public.cfr_members values('" +
        a.tenant +
        "','" +
        a.uid +
        "')",
    );
  }
} finally {
  for (const p of people) {
    if (!p.key) continue;
    const list = await ok(
      app("list", p.key, { tenant: p.tenant }),
      "cleanup list",
    );
    for (const { id } of list)
      await ok(
        app("delete", p.key, { tenant: p.tenant, id }),
        "cleanup deletion",
      );
  }
  const ids = people.map((p) => "'" + p.tenant + "'").join(",");
  assert.equal(
    sql(
      "select count(*) from storage.objects where bucket_id='cfr-originals' and split_part(name,'/',1) in (" +
        ids +
        ");select count(*) from public.cfr_imports where tenant in (" +
        ids +
        ");",
    ),
    "0\n0",
  );
  sql(
    "begin;delete from public.cfr_workspaces where id in (" +
      ids +
      ");delete from auth.users where id in (" +
      people.map((p) => "'" + p.uid + "'").join(",") +
      ");commit;",
  );
  console.log("synthetic users, tenants and imports removed");
}
