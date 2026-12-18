import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import {
  request,
  pilot,
  fixture,
  item,
} from "../../../tests/replay-fixture.ts";
import { capture } from "../../../server/packet.ts";
import { openMemory } from "../../../server/memory.ts";
import { openAI, limiter } from "../../../server/advisor.ts";

const testing = process.argv.includes("--test");
const port = testing ? 54111 : 54110;
const host = "127.0.0.1:" + port;
const memory = openMemory(
  testing
    ? process.argv[process.argv.indexOf("--test") + 1]
    : "artifacts/lab-memory",
  {
    scope: request,
    actor: "Synthetic analyst",
    authorized: (s) =>
      s.workspace === request.workspace && s.source === request.source,
  },
);
setInterval(memory.purge, 60 * 60 * 1000).unref();
const key = process.env.OPENAI_API_KEY?.trim();
const advisor =
  !testing && process.argv.includes("--ai") && key ? openAI(key) : null;
const allow = limiter();
createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
  );
  const path = req.url;
  if (req.headers.host !== host || !path) return res.writeHead(403).end();
  try {
    if (
      req.method === "GET" &&
      (path === "/" || /^\/assets\/[\w.-]+\.(js|css|woff2|svg)$/.test(path))
    ) {
      const file = path === "/" ? "/index.html" : path;
      const mime: Record<string, string> = {
        html: "text/html",
        js: "text/javascript",
        css: "text/css",
        woff2: "font/woff2",
        svg: "image/svg+xml",
      };
      const bytes = await readFile("artifacts/investigation" + file);
      return res
        .writeHead(200, { "Content-Type": mime[file.split(".").at(-1)!] })
        .end(bytes);
    }
    res.setHeader("Content-Type", "application/json");
    if (path === "/dashboard" && req.method === "GET") {
      const provider = pilot();
      const r = { ...request, purpose: "ANALYSIS" as const };
      const summary = await provider.getServiceSummary(r);
      const work = await provider.listTopExposures(r, "closed_short");
      if (summary.status !== "OK" || work.status !== "OK") throw Error();
      return res.end(
        JSON.stringify({
          summary: summary.data,
          work: work.data,
          model: advisor?.model ?? null,
        }),
      );
    }
    if (req.method !== "POST" || req.headers.origin !== "http://" + host)
      return res.writeHead(403).end();
    if (path === "/memory") {
      if (req.headers["content-type"] !== "application/json")
        return res.writeHead(400).end();
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 8192) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks).toString());
      let payload = {};
      switch (input.action) {
        case "list":
          break;
        case "save": {
          const { order, mode, token } = input;
          if (
            typeof order !== "string" ||
            !/^TEST0[1-4]$/.test(order) ||
            !["full", "orders", "confirmations"].includes(mode)
          )
            throw Error();
          const fresh = await capture(
            pilot(fixture(), mode),
            request,
            item(Number(order.at(-1))),
          );
          if (fresh.token !== token) return res.writeHead(409).end();
          const id = await memory.save(fresh.packet);
          payload = { id, ...(await memory.replay(id)) };
          break;
        }
        case "replay":
          payload = { id: input.id, ...(await memory.replay(input.id)) };
          break;
        case "review":
          memory.review(input.id, input.review);
          payload = { id: input.id, ...(await memory.replay(input.id)) };
          break;
        case "delete":
          memory.remove(input.id);
          break;
        default:
          return res.writeHead(400).end();
      }
      return res.end(JSON.stringify({ ...payload, entries: memory.list() }));
    }
    const route =
      /^\/case\/TEST0([1-4])\/(full|orders|confirmations)(\/ai)?$/.exec(path);
    if (
      !route ||
      req.method !== "POST" ||
      req.headers.origin !== "http://" + host
    )
      return res.writeHead(403).end();
    const mode =
      route[2] === "full"
        ? "full"
        : route[2] === "orders"
          ? "orders"
          : "confirmations";
    if (route[3] && (!advisor || !allow(request.workspace)))
      return res.writeHead(429).end();
    const { report, token } = await capture(
      pilot(fixture(), mode),
      request,
      item(Number(route[1])),
      route[3] && advisor
        ? {
            advisor,
            inquiry: {
              scenario: "unknown",
              question: "Which competing explanations should I test next?",
            },
          }
        : undefined,
    );
    res.end(
      JSON.stringify({
        ...report,
        token,
        lessons: memory.related(report.data.line),
        entries: memory.list(),
      }),
    );
  } catch {
    res.writeHead(500).end();
  }
}).listen(port, "127.0.0.1", () =>
  console.log("Synthetic investigation lab at http://" + host),
);
