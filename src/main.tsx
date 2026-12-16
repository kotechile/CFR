import { useState, useRef, useEffect } from "react";
import { createRoot } from "react-dom/client";
import {
  actions,
  compare,
  defaults,
  parseDecimal,
  type Assumptions,
  type Action,
} from "./domain.ts";
import route from "./route.svg";
import mark from "./mark.svg";
import "./style.css";

const labels = {
  ship910: "Ship 910 cases",
  standard: "Standard transfer",
  expedite: "Expedite",
};
const fields = {
  contributionCents: "Contribution per case ($)",
  basisCents: "Charge basis per case ($)",
  chargeBps: "Shortage charge (%)",
  adminCents: "Administration per order ($)",
  standardCents: "Standard freight ($)",
  expediteCents: "Expedite freight ($)",
  riskCents: "Expected relationship loss ($)",
};
const keys = Object.keys(fields) as (keyof typeof fields)[];
function money(cents: number | null) {
  return cents === null
    ? "Unavailable"
    : (cents / 100).toLocaleString("en-US", {
        style: "currency",
        currency: "USD",
        minimumFractionDigits: cents % 100 ? 2 : 0,
      });
}
function Editor({
  value,
  save,
  close,
}: {
  value: Assumptions;
  save: (v: Assumptions) => void;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog ref={dialog} aria-labelledby="settings" onClose={close}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const next = { ...value };
          for (const key of keys) {
            const input = form.elements.namedItem(key) as HTMLInputElement;
            const amount = parseDecimal(input.value);
            if (amount === null || (key === "chargeBps" && amount > 10000)) {
              input.setCustomValidity(
                "Enter a number from 0 to " +
                  (key === "chargeBps" ? "100" : "99,999,999.99") +
                  " with up to two decimal places.",
              );
              input.reportValidity();
              return;
            }
            next[key] = amount;
          }
          save(next);
          dialog.current?.close();
        }}
      >
        <h2 id="settings">Scenario assumptions</h2>
        <p>
          Freight covers one trip. All 90 missed sales are lost unless the
          transfer arrives on time. Administration and optional risk apply once
          per incomplete order.
        </p>
        <div className="fields">
          {keys.map((k) => (
            <label key={k}>
              {fields[k]}
              <input
                required
                inputMode="decimal"
                name={k}
                defaultValue={value[k] / 100}
                onInput={(e) => e.currentTarget.setCustomValidity("")}
              />
            </label>
          ))}
        </div>
        <div className="row">
          <button type="button" onClick={() => dialog.current?.close()}>
            Cancel
          </button>
          <button className="solid">Apply changes</button>
        </div>
      </form>
    </dialog>
  );
}
function Report({
  result,
  choice,
  value,
}: {
  result: ReturnType<typeof compare>;
  choice: Action;
  value: Assumptions;
}) {
  const { baseline: b, best, options, withoutRisk, review } = result;
  const chosen = options[choice];
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
    heading.current?.scrollIntoView({ block: "center" });
  }, [choice]);
  if (chosen.status === "blocked") return null;
  const gap = chosen.costCents - best.costCents;
  return (
    <section aria-live="polite" className="report">
      <h2 ref={heading} tabIndex={-1}>
        {labels[best.action]} has the lowest cost at {money(best.costCents)}.
      </h2>
      <p>
        You chose <b>{labels[choice]}</b>.{" "}
        {gap
          ? "That costs " + money(gap) + " more than the lowest-cost option."
          : "Your choice matches the lowest cost."}{" "}
        Net benefit versus shipping 910 is <b>{money(chosen.benefitCents)}</b>{" "}
        for your choice.
      </p>
      {review && withoutRisk && (
        <p className="warning">
          <b>Commercial review needed.</b> With risk off,{" "}
          {labels[withoutRisk.best.action]} costs{" "}
          {money(withoutRisk.best.costCents)} and the benefit of{" "}
          {labels[best.action]} is{" "}
          {money(withoutRisk.options[best.action].benefitCents)}. With risk on,
          that benefit is {money(best.benefitCents)}.
        </p>
      )}
      <div className="comparison">
        {actions.map((a) => {
          const o = options[a];
          return (
            <article key={a}>
              <h3>{labels[a]}</h3>
              {o.status === "blocked" ? (
                <p>
                  Blocked · {o.reason} No transfer. Cost and benefit
                  unavailable.
                </p>
              ) : (
                <dl>
                  {(
                    [
                      ["Remaining loss", o.lossCents],
                      ["Freight", o.freightCents],
                      ["Total cost", o.costCents],
                      ["Net benefit", o.benefitCents],
                    ] as const
                  ).map(([name, cents]) => (
                    <div key={name}>
                      <dt>{name}</dt>
                      <dd>{money(cents)}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </article>
          );
        })}
      </div>
      <h3>What shipping short costs</h3>
      <p>
        Lost contribution (90 × {money(value.contributionCents)}){" "}
        <b>{money(b.contributionCents)}</b>
        <br />
        Shortage charge (90 × {money(value.basisCents)} ×{" "}
        {value.chargeBps / 100}%) <b>{money(b.chargeCents)}</b>
        <br />
        Administration <b>{money(b.adminCents)}</b>
        <br />
        {value.riskEnabled && (
          <>
            Expected relationship loss <b>{money(b.riskCents)}</b>
            <br />
          </>
        )}
        Total loss <b>{money(b.costCents)}</b>. This is the break-even freight
        for full recovery.
      </p>
      <p>
        A timely transfer recovers all 90 sales. Benefits are estimates in USD.
      </p>
    </section>
  );
}
function App() {
  const [value, setValue] = useState<Assumptions>(defaults);
  const [choice, choose] = useState<Action | null>(null);
  const [editing, edit] = useState(false);
  const result = compare(value);
  function reset() {
    setValue(defaults);
    choose(null);
    window.scrollTo(0, 0);
  }
  return (
    <>
      <header>
        <div className="wrap row">
          <div className="brand">
            <img src={mark} alt="" />
            Order Rescue <span>Lab</span>
          </div>
          <button onClick={() => window.print()}>Print brief ↗</button>
        </div>
      </header>
      <main className="wrap">
        <div className="hero">
          <div>
            <small>Order #3003 / Nutritional powder</small>
            <h1>
              90 cases short.
              <br />
              <span>What’s your move?</span>
            </h1>
            <p>
              South can ship 910 of 1,000 cases. Midwest has 90 to spare. Is it
              worth paying to deliver the rest on time?
            </p>
            <button className="edit" onClick={() => edit(true)}>
              Edit assumptions
            </button>
          </div>
          <img
            className="route"
            src={route}
            alt="Midwest distribution center has 90 cases available for transfer to South, which is 90 short."
          />
        </div>
        <div className="controls row">
          <div className="row">
            <strong>Time to delivery</strong>
            <div className="times">
              {[144, 48, 12].map((hours) => (
                <button
                  key={hours}
                  aria-pressed={hours === value.hours}
                  onClick={() => {
                    setValue({ ...value, hours });
                    choose(null);
                  }}
                >
                  {hours} h
                </button>
              ))}
            </div>
          </div>
          <label className="toggle">
            <input
              type="checkbox"
              role="switch"
              checked={value.riskEnabled}
              onChange={() =>
                setValue({ ...value, riskEnabled: !value.riskEnabled })
              }
            />
            Relationship risk {money(value.riskCents)}
          </label>
        </div>
        <div className="print">
          {value.hours} hours to delivery · Relationship risk{" "}
          {value.riskEnabled ? "on" : "off"}
        </div>
        <div className="choices">
          {actions.map((a) => {
            const o = result.options[a];
            return (
              <button
                className="option"
                key={a}
                disabled={o.status === "blocked"}
                aria-pressed={choice === a}
                onClick={() => choose(a)}
              >
                <strong>{labels[a]}</strong>
                <span>
                  {a === "ship910"
                    ? "Close 90 short · No freight"
                    : o.requiredHours +
                      " h including handling · " +
                      money(
                        a === "standard"
                          ? value.standardCents
                          : value.expediteCents,
                      )}
                </span>
                <b>
                  {o.status === "blocked"
                    ? "Blocked · " + o.reason
                    : choice === a
                      ? "Your choice ✓"
                      : "Choose →"}
                </b>
              </button>
            );
          })}
        </div>
        {choice && <Report result={result} choice={choice} value={value} />}
        <footer className="row">
          <span>Synthetic data · Local simulation · No ERP connection</span>
          {import.meta.env.PROD && (
            <a className="pilot-link" href="/pilot/">
              Pilot sign in
            </a>
          )}
          <button onClick={reset}>↺ Reset exercise</button>
        </footer>
      </main>
      {editing && (
        <Editor value={value} save={setValue} close={() => edit(false)} />
      )}
    </>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
