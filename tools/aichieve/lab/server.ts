import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import {
  request,
  pilot,
  fixture,
  item,
} from "../../../tests/replay-fixture.ts";
import { investigate } from "../../../server/investigate.ts";
import { openAI, limiter } from "../../../server/advisor.ts";

const host = "127.0.0.1:54110";
const key = process.env.OPENAI_API_KEY?.trim();
const advisor = process.argv.includes("--ai") && key ? openAI(key) : null;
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
    const result = await investigate(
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
    res.end(JSON.stringify(result));
  } catch {
    res.writeHead(500).end();
  }
}).listen(54110, "127.0.0.1", () =>
  console.log("Synthetic investigation lab at http://" + host),
);
