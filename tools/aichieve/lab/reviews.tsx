import { useState } from "react";
import type { Review, ReviewInput, Lesson } from "../../../server/memory.ts";
import type { Investigation } from "../../../server/investigate.ts";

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
