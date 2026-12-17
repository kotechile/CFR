import { useEffect, useMemo, useRef, useState } from "react";
import type { OrderLine } from "./import.ts";
import {
  analyze,
  checks,
  dimensions,
  type Dimension,
  type Measure,
} from "./investigation.ts";
import "./analysis.css";

const fmt = (n: number) => n.toLocaleString("en-US");
const measures = { closed_short: "Closed short", open: "Open" };
export type Snapshot = { name: string; created_at: string; lines: OrderLine[] };

function Investigation({
  line: l,
  file,
  close,
}: {
  line: OrderLine;
  file: Snapshot;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [path, setPath] = useState<keyof typeof checks>("unknown");
  const check = checks[path];
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog ref={dialog} aria-labelledby="case-title" onClose={close}>
      <div className="row">
        <small>Cause unresolved</small>
        <button onClick={() => dialog.current?.close()}>Close</button>
      </div>
      <h2 id="case-title">
        Order {l.order_id} · Line {l.line_id}
      </h2>
      <p>
        Customer {l.customer_alias} · SKU {l.sku} · DC {l.dc}
      </p>
      <p>
        Requested {l.requested_date} · {fmt(l.ordered)} cases ordered,{" "}
        {fmt(l.delivered)} delivered, {fmt(l.open)} open and{" "}
        {fmt(l.closed_short)} closed short.
      </p>
      <p>
        Source · {file.name} imported{" "}
        {new Date(file.created_at).toLocaleString()}. Event history and first
        visibility are unknown.
      </p>
      <h3>
        Suggested owner ·{" "}
        {l.open ? "Fulfillment planner" : "Supply chain analyst"}
      </h3>
      <p>
        {l.open
          ? "Verify current status and dispatch cutoff before treating open cases as recoverable. "
          : ""}
        {l.closed_short > 0 &&
          "Trace the closed quantity back to the earliest change. "}
        Preventability is unknown.
      </p>
      <label>
        Explore a scenario
        <select
          value={path}
          onChange={(e) => setPath(e.target.value as keyof typeof checks)}
        >
          {Object.entries(checks).map(([key, c]) => (
            <option key={key} value={key}>
              {c.label}
            </option>
          ))}
        </select>
      </label>
      <div aria-live="polite" className="next-check">
        <h3>{check.question}</h3>
        <p>{check.test}</p>
        <strong>Request · {check.source}</strong>
        <p>
          {check.fields}. Include units, effective times and first visible times
          from order entry through fulfillment or the latest snapshot.
        </p>
        <p>
          Request approved read-only history for this order line and material at
          its site, plus a comparable successful line. Check related sites only
          where relevant.
        </p>
      </div>
      <p>
        Scenario choices guide the next check. They are unsaved and do not
        establish a cause or connect to any source.
      </p>
    </dialog>
  );
}

export default function Analysis({
  file,
  back,
}: {
  file: Snapshot;
  back: () => void;
}) {
  const [dimension, setDimension] = useState<Dimension>("sku");
  const [measure, setMeasure] = useState<Measure>(() =>
    file.lines.some((l) => l.closed_short) ? "closed_short" : "open",
  );
  const [search, setSearch] = useState("");
  const [group, setGroup] = useState("");
  const [limit, setLimit] = useState(10);
  const [line, setLine] = useState<OrderLine | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    title.current?.focus();
  }, []);
  const { ranking, population, affected, totals, cfr } = useMemo(
    () => analyze(file.lines, dimension, measure, search, group),
    [file, dimension, measure, search, group],
  );
  const volume = ranking.reduce((n, [, v]) => n + v, 0);
  const reset = () => {
    setGroup("");
    setLimit(10);
  };
  return (
    <main className="wrap analysis">
      <button onClick={back}>← Import history</button>
      <h1 ref={title} tabIndex={-1}>
        Shortage analysis
      </h1>
      <p>
        {file.name} · {new Date(file.created_at).toLocaleString()} · Synthetic
        pilot
      </p>
      <div className="filters">
        <label>
          Search lines
          <input
            type="search"
            placeholder="Order, customer, SKU, DC or date"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              reset();
            }}
          />
        </label>
        <label>
          Investigate
          <select
            value={measure}
            onChange={(e) => {
              setMeasure(e.target.value as Measure);
              reset();
            }}
          >
            {Object.entries(measures).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label>
          Group by
          <select
            value={dimension}
            onChange={(e) => {
              setDimension(e.target.value as Dimension);
              reset();
            }}
          >
            {Object.entries(dimensions).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
      </div>
      {group && (
        <button onClick={reset}>
          Clear {dimensions[dimension]} filter · {group} ×
        </button>
      )}
      <div className="metrics" aria-live="polite">
        {Object.entries({ ...totals, "Selection CFR": cfr }).map(([key, n]) => (
          <div key={key}>
            {key.replace("_", " ")}
            <strong>
              {n === null
                ? "—"
                : key === "Selection CFR"
                  ? (n * 100).toFixed(2) + "%"
                  : fmt(n)}
            </strong>
          </div>
        ))}
      </div>
      <p>
        {fmt(population.length)} of {fmt(file.lines.length)} imported lines. CFR
        covers the selected lines only. Company CFR requires all eligible
        orders.
      </p>
      <div className="panes">
        <section>
          <h2>By {dimensions[dimension]}</h2>
          <p>
            Top 10 by {measures[measure].toLowerCase()} cases before group
            filtering. Select a row to filter.
          </p>
          {ranking.slice(0, 10).map(([key, value]) => (
            <button
              key={key}
              className="rank"
              aria-pressed={group === key}
              onClick={() => {
                setGroup(group === key ? "" : key);
                setLimit(10);
              }}
            >
              <span>{key}</span>
              <b>
                {fmt(value)} · {((value * 100) / volume).toFixed(1)}%
              </b>
              <i style={{ width: (value * 100) / ranking[0][1] + "%" }} />
            </button>
          ))}
          {!ranking.length && <p>No matching cases.</p>}
        </section>
        <section>
          <h2>
            {measures[measure]} · {fmt(affected.length)}{" "}
            {affected.length === 1 ? "line" : "lines"}
          </h2>
          <p>Largest quantities first. Select an order line to investigate.</p>
          {affected.slice(0, limit).map((l) => (
            <button
              className="case-row"
              key={JSON.stringify([l.order_id, l.line_id])}
              onClick={() => setLine(l)}
            >
              <span>
                Order {l.order_id} · Line {l.line_id}
                <em>
                  {l.requested_date} · {l.customer_alias} · SKU {l.sku} · DC{" "}
                  {l.dc}
                </em>
              </span>
              <b>{fmt(l[measure])} CS ›</b>
            </button>
          ))}
          {!affected.length && (
            <p>No {measures[measure].toLowerCase()} lines in this selection.</p>
          )}
          {affected.length > limit && (
            <button onClick={() => setLimit(limit + 25)}>
              Show more lines
            </button>
          )}
        </section>
      </div>
      {line && (
        <Investigation file={file} line={line} close={() => setLine(null)} />
      )}
    </main>
  );
}
