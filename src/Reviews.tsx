import { useState } from "react";
import type { Review, ReviewInput, Lesson } from "../server/memory.ts";
import type { Investigation } from "../server/investigate.ts";

export function Related({ lessons }: { lessons: Lesson[] }) {
  if (!lessons.length) return null;
  return (
    <section className="related">
      <h3>Prior reviews · Same SKU and DC</h3>
      <p>
        Verify these suggestions independently. They do not affect this replay.
      </p>
      {lessons.map((l, i) => (
        <div key={i}>
          <b>
            {l.orderId} · {l.review.kind} v{l.review.version}
          </b>
          <p>{l.review.note}</p>
          <p>Cited observation · {l.evidence}</p>
        </div>
      ))}
    </section>
  );
}
export function Reviews({
  data,
  reviews,
  busy,
  submit,
}: {
  data: Investigation;
  reviews: Review[];
  busy: boolean;
  submit: (review: ReviewInput) => void;
}) {
  const [kind, setKind] = useState<ReviewInput["kind"]>("Check");
  const [note, setNote] = useState("");
  const [citation, setCitation] = useState(0);
  return (
    <section className="reviews">
      <h3>Analyst review</h3>
      {reviews.map((r) => (
        <div className="record" key={r.version}>
          <b>
            {r.kind} v{r.version} · {r.reviewer} ·{" "}
            {new Date(r.created).toLocaleString()}
          </b>
          <p>{r.note}</p>
          <span>
            Record {r.citation + 1} · {data.citations[r.citation].detail}
          </span>
          {r.previous > 0 && <p>Supersedes v{r.previous}</p>}
        </div>
      ))}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit({ kind, citation, note, previous: reviews.length });
        }}
      >
        <label>
          Review type
          <select
            value={kind}
            onChange={(e) => setKind(e.target.value as ReviewInput["kind"])}
          >
            <option>Check</option>
            {reviews.length > 0 && <option>Correction</option>}
            <option>Counterexample</option>
          </select>
        </label>
        <label>
          Cite evidence
          <select
            value={citation}
            onChange={(e) => setCitation(Number(e.target.value))}
          >
            {data.citations.map((c, i) => (
              <option value={i} key={i}>
                {i + 1} · {c.detail}
              </option>
            ))}
          </select>
        </label>
        <label>
          Analyst note
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={500}
            required
            rows={3}
            placeholder="What should another analyst verify?"
          />
        </label>
        <p>
          Synthetic notes only. The latest review can guide similar cases. Prior
          versions stay with this case.
        </p>
        <button className="solid" disabled={busy || !note.trim()}>
          Add review
        </button>
      </form>
    </section>
  );
}

import type { Report } from "../server/packet.ts";
const labels = {
  INITIAL_GAP: "Initial confirmation gap",
  REDUCED: "Confirmation reduced",
  LATE: "Promised after the requested date",
  PICK_GAP: "Picking gap",
};

export function Findings({
  report,
  lessons,
  saved,
  reviews,
  loading,
  submit,
}: {
  report: Report;
  lessons: Lesson[];
  saved: string | null;
  reviews: Review[];
  loading: boolean;
  submit: (review: ReviewInput) => void;
}) {
  const { data } = report;
  const { proposal } = data;
  return (
    <>
      {" "}
      <div
        className={data.unresolved ? "finding pending" : "finding"}
        aria-live="polite"
      >
        {data.allocations.map((a) => (
          <h3 key={a.stage}>
            {labels[a.stage]} · {a.cases} cases
          </h3>
        ))}
        {data.unresolved > 0 && <h3>{data.unresolved} cases unresolved</h3>}
        {data.gaps.map((g) => (
          <p key={g}>{g}</p>
        ))}
        <p>Root cause and preventability remain unverified.</p>
      </div>
      <p>Suggested owner · {data.suggestedOwner}</p>
      <h3>Order history</h3>
      <p>
        {data.line.ordered} ordered · {data.line.delivered} delivered ·{" "}
        {data.line.closed_short} closed short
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
            {data.execution.created} created · {data.execution.picked} picked ·{" "}
            {data.execution.issued} issued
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
          submit={(review) => submit(review)}
        />
      )}
      <h3>Successful controls</h3>
      {data.controls.map(({ line: l }) => (
        <p key={JSON.stringify([l.order_id, l.line_id])}>
          {l.order_id} · Line {l.line_id} · {l.delivered} of {l.ordered}{" "}
          delivered · {l.requested_date}
        </p>
      ))}
      <p>{data.controlStatus}</p>
      <details>
        <summary>Source records ({data.citations.length})</summary>
        <p>
          {report.meta.source} · Snapshot {report.meta.revision} · Mapping{" "}
          {report.meta.mappingVersion} · Cutoff {report.meta.cutoffUtc}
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
    </>
  );
}
export function Suggestions({ data }: { data: Investigation }) {
  return (
    <>
      {" "}
      {data.model === "UNAVAILABLE" && (
        <p>AI unavailable. The verified observations above remain available.</p>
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
  );
}
