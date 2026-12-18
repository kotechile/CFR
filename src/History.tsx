import { useState } from "react";
import type { Snapshot } from "./Analysis.tsx";
import type { OrderLine } from "./import.ts";
import type { Bundle, Attachment } from "../server/evidence.ts";
import type { Report } from "../server/packet.ts";
import type { Review, ReviewInput, Lesson } from "../server/memory.ts";
import { Findings, Suggestions } from "./Reviews.tsx";

type Kind = "confirmations" | "fulfillment";
type Draft = Attachment & { count: number; headers: string[] };
const message = (e: unknown) =>
  e instanceof Error ? e.message : "Request failed. Retry.";
export function History({
  file,
  attach,
}: {
  file: Snapshot;
  attach: (v?: Bundle) => void;
}) {
  const [draft, setDraft] = useState<Partial<Record<Kind, Draft>>>({});
  const [complete, setComplete] = useState(false);
  const [attested, setAttested] = useState(false);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  function reset() {
    attach();
    setStatus("");
    setAttested(false);
    setComplete(false);
    setError("");
  }
  async function inspect(kind: Kind, f?: File) {
    reset();
    setDraft({ ...draft, [kind]: undefined });
    if (!f) return;
    setBusy(true);
    try {
      const raw = { name: f.name, data: await file.readFile(f) };
      const parsed = await file.api<
        Pick<Draft, "mapping" | "headers" | "count">
      >("inspect-history", { kind, file: raw });
      setDraft({ ...draft, [kind]: { ...raw, ...parsed } });
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function link() {
    if (!draft.confirmations) return;
    const bundle = {
      confirmations: draft.confirmations,
      fulfillment: draft.fulfillment,
      complete,
      attested,
    };
    setBusy(true);
    setError("");
    try {
      const r = await file.api<{
        matched: number;
        cutoff: string;
        source: string;
      }>("evidence", { bundle, action: "attach" });
      attach(bundle);
      setStatus(
        r.source +
          " · " +
          r.matched +
          " of " +
          file.lines.length +
          " lines with confirmation records · " +
          r.cutoff,
      );
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="history">
      <summary>
        {status || "Attach confirmation and fulfillment history"}
      </summary>
      <p>
        Use synthetic CSV or XLSX files up to 5 MiB each. Selecting a file sends
        it to staging for inspection. Files stay in this tab and are resent for
        each check. Leaving analysis clears them. Saved cases remain available
        from each line.
      </p>
      <fieldset
        style={status ? { display: "none" } : undefined}
        disabled={busy || !!status}
      >
        {(["confirmations", "fulfillment"] as const).map((kind) => {
          const a = draft[kind];
          return (
            <div key={kind}>
              <label>
                {kind === "confirmations"
                  ? "Confirmation history"
                  : "Fulfillment history (optional)"}
                <input
                  type="file"
                  accept=".csv,.xlsx"
                  onChange={(e) => void inspect(kind, e.target.files?.[0])}
                />
              </label>
              {a && (
                <details open={Object.values(a.mapping).includes("")}>
                  <summary>
                    {a.count} {a.count === 1 ? "record" : "records"} · Review
                    column mapping
                  </summary>
                  <div className="grid pilot-map">
                    {Object.keys(a.mapping).map((k) => (
                      <label key={k}>
                        {k}
                        <select
                          value={a.mapping[k]}
                          onChange={(e) => {
                            reset();
                            setDraft({
                              ...draft,
                              [kind]: {
                                ...a,
                                mapping: { ...a.mapping, [k]: e.target.value },
                              },
                            });
                          }}
                        >
                          <option value="">Choose column</option>
                          {a.headers.map((h) => (
                            <option key={h}>{h}</option>
                          ))}
                        </select>
                      </label>
                    ))}
                  </div>
                </details>
              )}
            </div>
          );
        })}
        {draft.fulfillment && (
          <label>
            <input
              type="checkbox"
              checked={complete}
              onChange={(e) => setComplete(e.target.checked)}
            />{" "}
            Fulfillment history is complete through the cutoff.
          </label>
        )}
        <label>
          <input
            type="checkbox"
            checked={attested}
            onChange={(e) => setAttested(e.target.checked)}
          />{" "}
          Orders and histories share one source and snapshot. The order snapshot
          was available at the UTC extract_as_of time.
        </label>
        <button
          className="solid"
          disabled={!draft.confirmations || !attested}
          onClick={() => void link()}
        >
          Attach history
        </button>
      </fieldset>
      {status && (
        <>
          <p role="status">
            History attached. Open a shortage line and run the investigation.
          </p>
          <button onClick={reset}>Edit attachments</button>
        </>
      )}
      {busy && <p role="status">Checking files…</p>}
      {error && <p role="alert">{error}</p>}
    </details>
  );
}

type Result = {
  report: Report;
  cid?: string;
  token?: string;
  reviews?: Review[];
  related?: Lesson[];
};
type Entry = {
  id: string;
  order_id: string;
  line_id: string;
  created_at: string;
  expires_at: string;
};
export function CaseEvidence({
  file,
  line,
  bundle,
}: {
  file: Snapshot;
  line: OrderLine;
  bundle?: Bundle;
}) {
  const [result, setResult] = useState<Result>();
  const [entries, setEntries] = useState<Entry[]>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function execute(action: string, cid?: string, review?: ReviewInput) {
    setBusy(true);
    setError("");
    try {
      if (action === "list" || action === "delete") {
        if (action === "delete") {
          await file.api("cases", { action, cid });
          setResult(undefined);
        }
        setEntries(
          await file.api<Entry[]>("cases", {
            action: "list",
            order_id: line.order_id,
            line_id: line.line_id,
          }),
        );
        return;
      }
      const payload = { bundle, index: file.lines.indexOf(line), action };
      if (action === "save") {
        const record = await file.api<{ cid: string }>("evidence", {
          ...payload,
          token: result?.token,
        });
        cid = record.cid;
        action = "replay";
        setEntries(undefined);
      }
      if (cid)
        setResult(await file.api<Result>("cases", { action, cid, review }));
      else
        setResult(
          await file.api<Result>("evidence", {
            ...payload,
            inquiry:
              action === "ask"
                ? {
                    scenario: "unknown",
                    question:
                      "Which competing explanation should we check first given the replay?",
                  }
                : undefined,
          }),
        );
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  const cid = result?.cid;
  return (
    <div className="case-evidence">
      <div className="pilot-actions">
        {bundle && (
          <button
            className="solid"
            disabled={busy}
            onClick={() => void execute("run")}
          >
            Run investigation
          </button>
        )}
        <button disabled={busy} onClick={() => void execute("list")}>
          Saved cases
        </button>
      </div>
      {entries?.length === 0 && <p>No saved cases for this line.</p>}
      {entries?.map((e) => (
        <button
          key={e.id}
          disabled={busy}
          onClick={() => void execute("replay", e.id)}
        >
          Replay {new Date(e.created_at).toLocaleString()} · Expires{" "}
          {new Date(e.expires_at).toLocaleDateString()}
        </button>
      ))}
      {busy && <p role="status">Checking evidence…</p>}
      {error && <p role="alert">{error}</p>}
      {result && (
        <>
          {cid ? (
            <h3 role="status">Saved evidence · Read-only replay</h3>
          ) : (
            <p>
              Save the cited case records and controls for 30 days in this
              workspace. AI suggestions are excluded.
            </p>
          )}
          {cid ? (
            <button
              disabled={busy}
              onClick={() => {
                if (
                  confirm(
                    "Delete this case and its reviews for everyone in this workspace?",
                  )
                )
                  void execute("delete", cid);
              }}
            >
              Delete saved case
            </button>
          ) : (
            <button disabled={busy} onClick={() => void execute("save")}>
              Save evidence
            </button>
          )}
          <Findings
            report={result.report}
            lessons={result.related ?? []}
            saved={cid ?? null}
            reviews={result.reviews ?? []}
            loading={busy}
            submit={(r) => void execute("review", cid, r)}
          />
          {!cid && file.advisor && result.report.data.proposal && (
            <>
              <p>
                Send synthetic totals, confirmation and execution summaries,
                comparison count and next source to {file.advisor.provider} (
                {file.advisor.model}).
              </p>
              <button disabled={busy} onClick={() => void execute("ask")}>
                Ask AI for hypotheses
              </button>
              <Suggestions data={result.report.data} />
            </>
          )}
        </>
      )}
    </div>
  );
}
