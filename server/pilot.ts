import { createServer, type IncomingMessage } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { columns, normalize, parseFile, ImportError } from "../src/import.ts";

const port = 54100;
const origin = "http://127.0.0.1:" + port;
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

// Only fixed loopback SSH forwards. No service-role key or privileged connection.
async function call(
  service: "auth" | "rest" | "storage",
  path: string,
  jwt: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
) {
  const port = { auth: 54101, rest: 54102, storage: 54103 }[service];
  const response = await fetch("http://127.0.0.1:" + port + "/" + path, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    headers: {
      "Content-Type": Buffer.isBuffer(body)
        ? "application/octet-stream"
        : "application/json",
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
async function input(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    check(size < 7200000);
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
  const payload = await input(req);
  if (op === "login") {
    const { email, password } = payload;
    check(typeof email === "string" && typeof password === "string");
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
  const { tenant: t, id, name, data, mapping } = payload;
  uuid(t);
  check(workspaces.some((w) => w.id === t));
  const imports = "cfr_imports?select=id,name,status,created_at&tenant=eq." + t;
  if (op === "list") return rest(imports + "&order=created_at.desc");
  if (op === "delete" || op === "export") {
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
    const lines: unknown[] = [];
    for (;;) {
      const page = await rest<unknown[]>(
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
    return { lines };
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
  if (op === "inspect") return { headers: parsed.headers, columns };
  check(mapping && typeof mapping === "object" && !Array.isArray(mapping));
  const m = Object.fromEntries(
    columns.map((k) => [k, (mapping as Record<string, string>)[k]]),
  );
  const { lines, totals } = normalize(parsed, m);
  if (op === "preview") return { totals };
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
  if (req.headers.host !== "127.0.0.1:" + port) {
    res.writeHead(403).end();
    return;
  }
  if (req.method === "GET") {
    const file = path === "/" || path === "/pilot/" ? "/index.html" : path;
    if (/^\/(index\.html|assets\/[a-zA-Z0-9_.-]+)$/.test(file)) {
      const blob = await readFile("artifacts/pilot" + file).catch(() => null);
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
              : "Staging request failed. Check the tunnel and retry. Pending imports can be retried or deleted.",
      }),
    );
  }
}).listen(port, "127.0.0.1", () =>
  console.log("Synthetic pilot " + origin + "/pilot/"),
);
