import { createRoot } from "react-dom/client";
import { useState, useEffect, useRef } from "react";
import type {
  Summary,
  Observation,
  Result,
} from "../../../src/evidence/contract.ts";
import type { Investigation } from "../../../server/investigate.ts";
import type { Entry, Lesson, Review } from "../../../server/memory.ts";
import { Related, Reviews } from "./reviews.tsx";
import mark from "../../../src/mark.svg";
import "../../../src/style.css";
import "./lab.css";

type Dashboard = {
  summary: Summary;
  work: Observation[];
  model: string | null;
};
type Report = Extract<Result<Investigation>, { status: "OK" }>;
const labels = {
  INITIAL_GAP: "Initial confirmation gap",
  REDUCED: "Confirmation reduced",
  LATE: "Promised after the requested date",
  PICK_GAP: "Picking gap",
};
function Lab() {
  const [dashboard, setDashboard] = useState<Dashboard>();
  const [report, setReport] = useState<Report>();
  const [order, setOrder] = useState("");
  const [mode, setMode] = useState("full");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [token, setToken] = useState("");
  const [saved, setSaved] = useState("");
  const [reviews, setReviews] = useState<Review[]>([]);
  const [lessons, setLessons] = useState<Lesson[]>([]);
  const [notice, setNotice] = useState("");
  const version = useRef(0);
  const title = useRef<HTMLHeadingElement>(null);
  async function memory(action: string, id = "", review?: unknown) {
    if (loading) return;
    const ticket = ++version.current;
    setLoading(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/memory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, id, order, mode, token, review }),
      });
      if (!response.ok) throw Error();
      const next = await response.json();
      if (ticket !== version.current) return;
      setEntries(next.entries);
      if (action === "delete") {
        await load(order, mode);
        setNotice("Saved case and reviews deleted.");
        return;
      }
      setReport(next.report);
      setSaved(next.id);
      setReviews(next.reviews);
      setLessons([]);
      setOrder(next.report.data.line.order_id);
      setNotice(
        action === "review"
          ? "Review added."
          : action === "save"
            ? "Evidence saved and replay verified."
            : "Replay verified from saved evidence.",
      );
      if (action === "replay") title.current?.focus();
    } catch {
      if (ticket === version.current)
        setError("Could not verify the saved case. Refresh and retry.");
    } finally {
      if (ticket === version.current) setLoading(false);
    }
  }
  async function load(id: string, scope: string, ai = false) {
    const ticket = ++version.current;
    setSaved("");
    setReviews([]);
    setLessons([]);
    setToken("");
    setNotice("");
    setOrder(id);
    setMode(scope);
    setLoading(true);
    setError("");
    if (!ai) setReport(undefined);
    try {
      const response = await fetch(
        "/case/" + id + "/" + scope + (ai ? "/ai" : ""),
        { method: "POST" },
      );
      if (!response.ok) throw Error();
      const next: Result<Investigation> & {
        entries: Entry[];
        token: string;
        lessons: Lesson[];
      } = await response.json();
      if (ticket !== version.current) return;
      if (next.status !== "OK") {
        setReport(undefined);
        setError(next.reason);
        return;
      }
      setReport(next);
      setEntries(next.entries);
      setToken(next.token);
      setLessons(next.lessons);
    } catch {
      if (ticket === version.current)
        setError("Request unavailable. Choose a line to retry.");
    } finally {
      if (ticket === version.current) setLoading(false);
    }
  }
  useEffect(() => {
    fetch("/dashboard")
      .then((r) => r.json())
      .then((d: Dashboard) => {
        setDashboard(d);
        void load(d.work[0].line.order_id, "full");
      })
      .catch(() => setError("Unable to open the synthetic orders."));
  }, []);
  const data = report?.data;
  const proposal = data?.proposal;
  return (
    <>
      <header>
        <div className="wrap row">
          <div className="brand">
            <img src={mark} alt="" />
            Aichieve
          </div>
          <strong>Synthetic lab</strong>
        </div>
      </header>
      <main className="wrap lab">
        <h1>Shortage investigation</h1>
        {dashboard && (
          <p>
            {dashboard.summary.lines} lines · {dashboard.summary.totals.ordered}{" "}
            cases ordered · {dashboard.summary.totals.delivered} delivered ·{" "}
            {dashboard.summary.totals.closed_short} closed short
          </p>
        )}
        <div className="split">
          <aside>
            <h2>Short orders</h2>
            {dashboard?.work.map(({ line: l }) => (
              <button
                key={l.order_id}
                aria-pressed={!saved && order === l.order_id}
                onClick={() => {
                  void load(l.order_id, mode);
                  title.current?.focus();
                }}
              >
                {l.order_id} <span>{l.closed_short} CS</span>
              </button>
            ))}
            <label>
              Available evidence
              <select
                value={mode}
                onChange={(e) => void load(order, e.target.value)}
              >
                <option value="full">Orders + promises + fulfillment</option>
                <option value="confirmations">Orders + promises</option>
                <option value="orders">Orders only</option>
              </select>
            </label>
            <p>
              {saved
                ? "Changing this selection returns to current evidence."
                : "Change the evidence to see which conclusions still hold."}
            </p>
            <div className="archive">
              <h3>Saved evidence ({entries.length})</h3>
              <p>Local storage · 30 days from save</p>
              {entries.map((entry) => (
                <button
                  disabled={loading}
                  key={entry.id}
                  aria-pressed={saved === entry.id}
                  onClick={() => void memory("replay", entry.id)}
                >
                  <span>
                    Replay {entry.orderId} · {entry.evidenceLabel}
                  </span>
                  <span>{new Date(entry.created).toLocaleString()}</span>
                </button>
              ))}
            </div>
          </aside>
          <article aria-busy={loading}>
            <h2 tabIndex={-1} ref={title}>
              {order}
              {data ? " · Line " + data.line.line_id : ""}
            </h2>
            {notice && <p role="status">{notice}</p>}
            {error && <p role="alert">{error}</p>}
            {loading && <p role="status">Checking evidence…</p>}
            {data && report && (
              <>
                <p>
                  SKU {data.line.sku} · DC {data.line.dc} · Requested{" "}
                  <time>{data.line.requested_date}</time>
                </p>
                {saved ? (
                  <div className="saved">
                    <b>
                      Frozen evidence ·{" "}
                      {entries.find((e) => e.id === saved)?.hash.slice(0, 12)}
                    </b>
                    <button
                      disabled={loading}
                      onClick={() => void load(order, mode)}
                    >
                      Return to current case
                    </button>
                    <button
                      disabled={loading}
                      onClick={() => {
                        if (
                          confirm("Delete this local case and all its reviews?")
                        )
                          void memory("delete", saved);
                      }}
                    >
                      Delete saved case
                    </button>
                  </div>
                ) : (
                  <button
                    disabled={loading || !token}
                    onClick={() => void memory("save")}
                  >
                    Save evidence
                  </button>
                )}
                <div
                  className={data.unresolved ? "finding pending" : "finding"}
                  aria-live="polite"
                >
                  {data.allocations.map((a) => (
                    <h3 key={a.stage}>
                      {labels[a.stage]} · {a.cases} cases
                    </h3>
                  ))}
                  {data.unresolved > 0 && (
                    <h3>{data.unresolved} cases unresolved</h3>
                  )}
                  {data.gaps.map((g) => (
                    <p key={g}>{g}</p>
                  ))}
                  <p>Root cause and preventability remain unverified.</p>
                </div>
                <p>Suggested owner · {data.suggestedOwner}</p>
                <h3>Order history</h3>
                <p>
                  {data.line.ordered} ordered · {data.line.delivered} delivered
                  · {data.line.closed_short} closed short
                </p>
                {data.timeline.map((t) => (
                  <div className="step" key={t.revision}>
                    <b>{t.effectiveAt.slice(0, 10)}</b>
                    <span>
                      {t.onTime} confirmed on time · {t.late} late
                    </span>
                  </div>
                ))}
                {data.execution && (
                  <div className="step">
                    <b>Fulfillment</b>
                    <span>
                      {data.execution.created} created · {data.execution.picked}{" "}
                      picked · {data.execution.issued} issued
                    </span>
                  </div>
                )}
                {proposal && (
                  <>
                    <h3>Next check · {proposal.source}</h3>
                    <p>{proposal.test}</p>
                    <details>
                      <summary>View read-only data request</summary>
                      <p>
                        <b>Fields</b> · {proposal.fields}
                      </p>
                      <p>
                        <b>Window</b> · {proposal.window}
                      </p>
                      <p>{proposal.scope}</p>
                    </details>
                  </>
                )}
                <Related lessons={lessons} />
                {saved && (
                  <Reviews
                    key={saved + ":" + reviews.length}
                    data={data}
                    reviews={reviews}
                    busy={loading}
                    submit={(review) => void memory("review", saved, review)}
                  />
                )}
                <h3>Successful controls</h3>
                {data.controls.map(({ line: l }) => (
                  <p key={JSON.stringify([l.order_id, l.line_id])}>
                    {l.order_id} · Line {l.line_id} · {l.delivered} of{" "}
                    {l.ordered} delivered · {l.requested_date}
                  </p>
                ))}
                <p>{data.controlStatus}</p>
                <details>
                  <summary>Source records ({data.citations.length})</summary>
                  <p>
                    {report.meta.source} · Snapshot {report.meta.revision} ·
                    Mapping {report.meta.mappingVersion} · Cutoff{" "}
                    {report.meta.cutoffUtc}
                  </p>
                  {data.citations.map((c, i) => (
                    <div className="record" key={c.kind + c.key}>
                      <b>
                        {i + 1}. {c.kind} · {c.key}
                      </b>
                      <p>{c.detail}</p>Effective {c.effectiveAt} · Visible{" "}
                      {c.firstVisibleAt}
                    </div>
                  ))}
                </details>
                <p>{data.calls} evidence calls · Read-only</p>
                {!saved && dashboard?.model && (
                  <>
                    <p>
                      Send synthetic totals, replay summary, control count and
                      suggested source to OpenAI ({dashboard.model}).
                    </p>
                    <button
                      className="solid"
                      disabled={loading}
                      onClick={() => void load(order, mode, true)}
                    >
                      Ask AI for hypotheses
                    </button>
                  </>
                )}
                {data.model === "UNAVAILABLE" && (
                  <p>
                    AI unavailable. The verified observations above remain
                    available.
                  </p>
                )}
                {data.plan && (
                  <>
                    <h3>Unverified AI suggestions</h3>
                    {Object.entries(data.plan).map(([i, v]) => (
                      <p key={i}>
                        <b>
                          {
                            (
                              {
                                hypothesis: "Possible explanation",
                                alternative: "Alternative",
                                nextCheck: "Check first",
                                source: "Source",
                                fields: "Evidence",
                                disproof: "Challenge",
                              } as Record<string, string>
                            )[i]
                          }
                        </b>{" "}
                        · {v}
                      </p>
                    ))}
                  </>
                )}
              </>
            )}
          </article>
        </div>
      </main>
    </>
  );
}
createRoot(document.getElementById("root")!).render(<Lab />);
