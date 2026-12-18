import {
  connect,
  inspect,
  saved,
  lessons,
  type Bundle,
  type Attachment,
} from "./evidence.ts";
import { createServer, type IncomingMessage } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  canonicalMapping,
  suggestMapping,
  columns,
  normalize,
  parseFile,
  ImportError,
} from "../src/import.ts";

import { openAI, validInquiry, limiter, type Advisor } from "./advisor.ts";
import type { OrderLine } from "../src/import.ts";
const advisor: Advisor | null = process.env.OPENAI_API_KEY?.trim()
  ? openAI(
      process.env.OPENAI_API_KEY.trim(),
      process.env.CFR_OPENAI_MODEL?.trim() || undefined,
    )
  : null;
const allowRequest = limiter();
const hosted = process.argv.includes("--hosted");
const port = hosted ? 8080 : 54100;
function httpsOrigin(value: string | undefined) {
  const url = new URL(value ?? "");
  if (url.protocol !== "https:" || url.origin !== value)
    throw new Error("Expected an HTTPS origin");
  return url.origin;
}
const origin = hosted
  ? httpsOrigin(process.env.CFR_SITE)
  : "http://127.0.0.1:" + port;
const upstream =
  hosted && process.env.CFR_SUPABASE
    ? httpsOrigin(process.env.CFR_SUPABASE)
    : "";
const apiKey = hosted ? process.env.CFR_ANON_KEY : undefined;
function hasAnonymousRole(key: string | undefined) {
  if (!key) return false;
  try {
    return (
      JSON.parse(Buffer.from(key.split(".")[1], "base64url").toString())
        .role === "anon"
    );
  } catch {
    return false;
  }
}
const configured = !hosted || Boolean(upstream && hasAnonymousRole(apiKey));
if (!configured)
  console.warn(
    "Pilot unavailable. Check the staging gateway and anonymous role.",
  );
const loginAttempts = new Map<string, number>();
setInterval(() => loginAttempts.clear(), 60000).unref();
const sessions = new Map<string, { jwt: string; expires: number }>();
setInterval(() => {
  for (const [key, value] of sessions)
    if (value.expires < Date.now()) sessions.delete(key);
}, 60000).unref();
class Denied extends Error {}
function check(value: unknown): asserts value {
  if (!value) throw new Denied();
}
function uuid(value: unknown): asserts value is string {
  check(
    typeof value === "string" &&
      /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value),
  );
}
function hash(data: string | Buffer) {
  return createHash("sha256").update(data).digest("hex");
}

// Fixed server configuration only. Never derive upstream destinations from request headers.
async function call(
  service: "auth" | "rest" | "storage",
  path: string,
  jwt: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
) {
  const port = { auth: 54101, rest: 54102, storage: 54103 }[service];
  const base = hosted
    ? upstream + "/" + service + "/v1"
    : "http://127.0.0.1:" + port;
  const response = await fetch(base + "/" + path, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    headers: {
      "Content-Type": Buffer.isBuffer(body)
        ? "application/octet-stream"
        : "application/json",
      ...(apiKey ? { apikey: apiKey } : {}),
      ...(jwt ? { Authorization: "Bearer " + jwt } : {}),
    },
    body: Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body),
  });
  if (response.status === 401 || response.status === 403) throw new Denied();
  return response;
}
async function json<T>(response: Response): Promise<T> {
  if (!response.ok) throw new Error("Upstream failure");
  return response.status === 204 ? (undefined as T) : await response.json();
}
async function input(req: IncomingMessage, limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    check(size < limit);
    chunks.push(chunk);
  }
  const body: unknown = JSON.parse(Buffer.concat(chunks).toString());
  check(body && typeof body === "object" && !Array.isArray(body));
  return body as Record<string, unknown>;
}
async function handle(req: IncomingMessage, op: string) {
  check(
    req.method === "POST" &&
      req.headers.origin === origin &&
      req.headers["content-type"] === "application/json",
  );
  if (!configured) throw new Error("Pilot configuration missing");
  if (op === "login") {
    const payload = await input(req, 4096);
    const { email, password } = payload;
    check(typeof email === "string" && typeof password === "string");
    if (hosted) {
      const digest = hash(email.trim().toLowerCase());
      const attempts = loginAttempts.get(digest) ?? 0;
      check(attempts < 10 && loginAttempts.size < 500 && sessions.size < 500);
      loginAttempts.set(digest, attempts + 1);
    }
    const response = await call("auth", "token?grant_type=password", "", {
      email,
      password,
    });
    check(response.ok);
    const auth = await json<{ access_token: string; expires_in: number }>(
      response,
    );
    const token = randomUUID();
    sessions.set(token, {
      jwt: auth.access_token,
      expires: Date.now() + Math.min(3600, auth.expires_in) * 1000,
    });
    return { token };
  }
  const key = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1] ?? "";
  const session = sessions.get(key);
  check(session && session.expires > Date.now());
  const { jwt } = session;
  if (op === "logout") {
    sessions.delete(key);
    check((await call("auth", "logout", jwt, {})).ok);
    return { ok: true };
  }
  const rest = async <T>(path: string, body?: object) =>
    json<T>(await call("rest", path, jwt, body));
  const workspaces = await rest<{ id: string; name: string }[]>(
    "cfr_workspaces?select=id,name",
  );
  if (op === "workspaces") return workspaces;
  check(workspaces.length > 0);
  const payload = await input(
    req,
    op === "evidence"
      ? 14200000
      : ["inspect-history", "inspect", "preview", "commit"].includes(op)
        ? 7200000
        : 4096,
  );
  const { tenant: t, id, name, data, mapping } = payload;
  uuid(t);
  check(workspaces.some((w) => w.id === t));
  const imports = "cfr_imports?select=id,name,status,created_at&tenant=eq." + t;
  if (op === "list") return rest(imports + "&order=created_at.desc");
  if (
    ["cases", "evidence", "inspect-history"].includes(op) ||
    op === "delete" ||
    op === "export" ||
    op === "investigate"
  ) {
    uuid(id);
    const [record] = await rest<{ status: string }[]>(imports + "&id=eq." + id);
    check(record);
    if (op === "delete") {
      await rest("rpc/cfr_remove", { t, iid: id, purge: false });
      const deleted = await call(
        "storage",
        "object/cfr-originals",
        jwt,
        { prefixes: [t + "/" + id] },
        "DELETE",
      );
      if (!deleted.ok) throw new Error();
      await rest("rpc/cfr_remove", { t, iid: id, purge: true });
      return { ok: true };
    }
    check(record.status === "complete");
    const active = () =>
      sessions.get(key) === session && session.expires > Date.now();
    async function verify() {
      check(
        active() &&
          (
            await rest<unknown[]>(
              imports + "&id=eq." + id + "&status=eq.complete",
            )
          ).length === 1,
      );
    }
    if (op === "inspect-history")
      return inspect(
        payload.kind as "confirmations" | "fulfillment",
        payload.file as Attachment,
      );
    if (op === "cases") {
      const { action, cid, review } = payload;
      const filter = "cfr_cases?import_id=eq." + id;
      if (action === "list") {
        const { order_id, line_id } = payload;
        check(typeof order_id === "string" && typeof line_id === "string");
        const eq = (s: string) => encodeURIComponent(s);
        return rest(
          filter +
            "&order_id=eq." +
            eq(order_id) +
            "&line_id=eq." +
            eq(line_id) +
            "&select=id,order_id,line_id,created_at,expires_at&order=created_at.desc&limit=100",
        );
      }
      uuid(cid);
      if (action === "delete") {
        check(
          (
            await call(
              "rest",
              filter + "&id=eq." + cid,
              jwt,
              undefined,
              "DELETE",
            )
          ).ok,
        );
        return { ok: true };
      }
      check(action === "review" || action === "replay");
      if (action === "review") {
        const r = review as Record<string, unknown>;
        check(
          r &&
            typeof r.note === "string" &&
            r.note.trim() &&
            r.note.length <= 500 &&
            Number.isSafeInteger(r.citation) &&
            Number.isSafeInteger(r.previous),
        );
        await rest("rpc/cfr_review", {
          iid: id,
          cid,
          prev: r.previous,
          k: r.kind,
          msg: r.note.trim(),
          ref: r.citation,
        }).catch(() => {
          throw new ImportError(
            "Review unavailable or changed. Reopen the saved case before retrying.",
          );
        });
      }
      const result = await saved(rest, t, id, cid);
      await verify();
      return result;
    }
    if (op === "investigate") {
      const { index, inquiry } = payload;
      check(
        typeof index === "number" &&
          Number.isSafeInteger(index) &&
          index >= 0 &&
          index < 10000 &&
          validInquiry(inquiry),
      );
      const [line] = await rest<OrderLine[]>(
        "cfr_lines?import_id=eq." +
          id +
          "&order=order_id,line_id&limit=1&offset=" +
          index,
      );
      check(line && (line.open > 0 || line.closed_short > 0));
      if (!advisor)
        return { error: "AI is not configured. Use the scenario guide." };
      if (!allowRequest(t))
        return { error: "Workspace limit reached. Try again in one minute." };
      let plan;
      try {
        plan = await advisor.plan(
          {
            ordered: line.ordered,
            delivered: line.delivered,
            open: line.open,
            closed_short: line.closed_short,
          },
          inquiry,
        );
      } catch {
        return {
          error:
            "The AI service could not return a complete plan. Retry or use the scenario guide.",
        };
      }
      check(
        sessions.get(key) === session &&
          session.expires > Date.now() &&
          (
            await rest<unknown[]>(
              imports + "&id=eq." + id + "&status=eq.complete",
            )
          ).length === 1,
      );
      return { plan };
    }
    const lines: OrderLine[] = [];
    for (;;) {
      const page = await rest<OrderLine[]>(
        "cfr_lines?import_id=eq." +
          id +
          "&order=order_id,line_id&limit=500&offset=" +
          lines.length,
      );
      if (!page.length) break;
      lines.push(...page);
    }
    check(
      lines.length &&
        (
          await rest<unknown[]>(
            imports + "&id=eq." + id + "&status=eq.complete",
          )
        ).length,
    );
    if (op === "evidence") {
      const { action, index, inquiry, token } = payload;
      const source = connect(t, id, lines, payload.bundle as Bundle, active);
      if (action === "attach")
        return {
          matched: source.matched,
          cutoff: source.request.cutoffUtc,
          source: source.request.source,
        };
      check(
        typeof index === "number" &&
          Number.isSafeInteger(index) &&
          lines[index],
      );
      const { order_id, line_id } = lines[index];
      const item = { order_id, line_id };
      check(action === "run" || action === "save" || action === "ask");
      await verify();
      let options;
      if (action === "ask") {
        check(advisor && validInquiry(inquiry));
        if (!allowRequest(t))
          throw new ImportError(
            "Workspace limit reached. Retry in one minute.",
          );
        options = { advisor, inquiry };
      }
      const result = await source.run(item, options);
      await verify();
      if (action === "save") {
        if (result.token !== token)
          throw new ImportError(
            "Evidence changed. Run the investigation again.",
          );
        const body = JSON.stringify(result.packet);
        if (Buffer.byteLength(body) > 2097152)
          throw new ImportError(
            "Evidence exceeds 2 MiB. Reduce the selection.",
          );
        const cid = await rest<string>("rpc/cfr_freeze", {
          iid: id,
          oid: order_id,
          lid: line_id,
          fingerprint: token,
          body,
        });
        return { cid };
      }
      const related = await lessons(rest, id, item);
      await verify();
      return { report: result.report, token: result.token, related };
    }
    return {
      lines,
      advisor: advisor
        ? { provider: advisor.provider, model: advisor.model }
        : null,
    };
  }
  check(
    typeof name === "string" &&
      name.length <= 200 &&
      !name.includes("/") &&
      !name.includes("\\") &&
      typeof data === "string",
  );
  const bytes = Buffer.from(data, "base64");
  const parsed = parseFile(name, bytes);
  if (op === "inspect")
    return {
      headers: parsed.headers,
      columns,
      mapping: suggestMapping(parsed.headers),
    };
  check(mapping && typeof mapping === "object" && !Array.isArray(mapping));
  const m = canonicalMapping(mapping as Record<string, string>);
  const { lines, totals } = normalize(parsed, m);
  if (op === "preview") return { totals, firstDate: lines[0].requested_date };
  check(op === "commit");
  const sha = hash(bytes);
  const batch = await rest<{ id: string; status: string }>("rpc/cfr_begin", {
    t,
    filename: name,
    sha,
    v: "v1-" + hash(JSON.stringify(m)),
    m,
  });
  uuid(batch.id);
  if (batch.status === "pending") {
    const path = "object/cfr-originals/" + t + "/" + batch.id;
    const upload = await call("storage", path, jwt, bytes);
    // A previous attempt can have saved the original before the transaction failed.
    if (!upload.ok && ![400, 409].includes(upload.status)) throw new Error();
    const saved = await call("storage", path, jwt);
    if (!saved.ok || hash(Buffer.from(await saved.arrayBuffer())) !== sha)
      throw new Error();
    await rest("rpc/cfr_finish", { t, iid: batch.id, facts: lines });
  }
  return { id: batch.id };
}
createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; img-src 'self' data:",
  );
  const path = req.url ?? "";
  if (req.headers.host !== new URL(origin).host) {
    res.writeHead(403).end();
    return;
  }
  if (req.method === "GET") {
    const route = path.split("?")[0];
    if (route === "/pilot") {
      res.writeHead(308, { Location: "/pilot/" }).end();
      return;
    }
    const pilot = !hosted || route.startsWith("/pilot/");
    if (pilot) res.setHeader("X-Robots-Tag", "noindex, nofollow");
    const resource = route.replace(/^\/pilot\//, "/");
    const file = resource === "/" ? "/index.html" : resource;
    if (/^\/(index\.html|assets\/[a-zA-Z0-9_.-]+)$/.test(file)) {
      const blob = await readFile(
        (pilot ? "artifacts/pilot" : "dist") + file,
      ).catch(() => null);
      if (blob) {
        const mime: Record<string, string> = {
          html: "text/html",
          js: "text/javascript",
          css: "text/css",
          svg: "image/svg+xml",
          woff2: "font/woff2",
        };
        res.setHeader(
          "Content-Type",
          mime[file.split(".").pop()!] ?? "application/octet-stream",
        );
        res.end(blob);
        return;
      }
    }
    res.writeHead(404).end();
    return;
  }
  res.setHeader("Content-Type", "application/json");
  try {
    check(path.startsWith("/api/pilot/"));
    res.end(
      JSON.stringify(await handle(req, path.slice("/api/pilot/".length))),
    );
  } catch (e) {
    res.statusCode =
      e instanceof ImportError ? 400 : e instanceof Denied ? 403 : 502;
    res.end(
      JSON.stringify({
        error:
          e instanceof ImportError
            ? e.message
            : e instanceof Denied
              ? "Access denied. Check sign-in and workspace membership."
              : "Staging request failed. Please retry. Pending imports can be retried or deleted.",
      }),
    );
  }
}).listen(port, hosted ? "0.0.0.0" : "127.0.0.1", () =>
  console.log("Synthetic pilot " + origin + "/pilot/"),
);
