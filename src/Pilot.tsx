import { useEffect, useRef, useState } from "react";
import mark from "./mark.svg";
import "./style.css";
import "./pilot.css";
import Analysis, { type Snapshot } from "./Analysis";

type Workspace = { id: string; name: string };
type ImportRecord = Workspace & {
  status: "pending" | "complete" | "deleting";
  created_at: string;
};
type Session = { token: string; workspaces: Workspace[] };
type Inspection = {
  mapping: Record<string, string>;
  headers: string[];
  columns: string[];
};
type Draft = Inspection & {
  name: string;
  data: string;
};
type Totals = {
  ordered: number;
  delivered: number;
  open: number;
  closed_short: number;
  cfr: number | null;
  maturedCof: number | null;
};

async function post<T>(
  operation: string,
  body: object,
  token?: string,
): Promise<T> {
  const response = await fetch("/api/pilot/" + operation, {
    method: "POST",
    mode: "same-origin",
    redirect: "error",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      ...(token && { Authorization: "Bearer " + token }),
    },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || result === null) {
    throw new Error(
      result?.error ||
        "The pilot is unavailable. Check the staging connection and retry.",
    );
  }
  return result;
}

async function readFile(file: File) {
  if (!/\.(csv|xlsx)$/i.test(file.name))
    throw new Error("Choose a CSV or XLSX file.");
  if (file.size > 5 * 1024 * 1024)
    throw new Error("Choose a file of 5 MiB or less.");
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () =>
      reject(new Error("Unable to read the selected file."));
    reader.readAsDataURL(file);
  });
}

const percent = new Intl.NumberFormat("en-US", {
  style: "percent",
  maximumFractionDigits: 2,
});
function rate(value: number | null) {
  return value === null ? "Unavailable" : percent.format(value);
}

function Reconciliation({ totals }: { totals: Totals }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <section>
      <h2 tabIndex={-1} ref={heading}>
        Review case totals
      </h2>
      <dl>
        {[
          ["Ordered", totals.ordered.toLocaleString("en-US")],
          ["Delivered", totals.delivered.toLocaleString("en-US")],
          ["Open", totals.open.toLocaleString("en-US")],
          ["Closed short", totals.closed_short.toLocaleString("en-US")],
          ["Case fill rate (CFR)", rate(totals.cfr)],
          ["Matured COF", rate(totals.maturedCof)],
        ].map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <p>
        Rates cover imported lines only. Shortage-only files cannot measure
        company CFR. Matured COF excludes open cases.
      </p>
    </section>
  );
}

export default function Pilot() {
  const [session, setSession] = useState<Session | null>(null);
  const [analysis, setAnalysis] = useState<(Snapshot & { id: string }) | null>(
    null,
  );
  const [tenant, setTenant] = useState("");
  const [history, setHistory] = useState<ImportRecord[] | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [firstDate, setFirstDate] = useState("");
  const [totals, setTotals] = useState<Totals | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const feedback = useRef<HTMLParagraphElement>(null);
  const workspace = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (error || notice) feedback.current?.focus();
  }, [error, notice]);
  useEffect(() => {
    if (session) workspace.current?.focus();
  }, [session]);

  async function run(message: string, job: () => Promise<void>) {
    if (busy) return;
    setBusy(message);
    setError("");
    setNotice("");
    try {
      await job();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Please try again.");
    } finally {
      setBusy("");
    }
  }

  function resetDraft() {
    setDraft(null);
    setTotals(null);
  }

  function clearWorkspace() {
    setAnalysis(null);
    setTenant("");
    setHistory(null);
    resetDraft();
  }

  async function refresh(id: string) {
    setHistory(null);
    setHistory(
      await post<ImportRecord[]>("list", { tenant: id }, session?.token),
    );
  }

  function signOut() {
    void run("Signing out…", async () => {
      try {
        await post("logout", {}, session?.token);
      } catch {
        throw new Error(
          "Signed out locally. The server could not confirm session revocation.",
        );
      } finally {
        clearWorkspace();
        setSession(null);
      }
    });
  }

  function exportRows(id: string) {
    void run("Exporting rows…", async () => {
      const { lines } = await post<{ lines: unknown[] }>(
        "export",
        { tenant, id },
        session?.token,
      );
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(lines, null, 2)], {
          type: "application/json",
        }),
      );
      const link = document.createElement("a");
      link.href = url;
      link.download = "orders-" + id + ".json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }

  function remove(record: ImportRecord) {
    if (
      !window.confirm(
        "Delete the original file, imported rows, saved cases and reviews for “" +
          record.name +
          "”? This cannot be undone.",
      )
    )
      return;
    void run("Deleting import…", async () => {
      await post("delete", { tenant, id: record.id }, session?.token);
      setNotice("Import deleted.");
      await refresh(tenant);
    });
  }

  function submitDraft(current: Draft) {
    const { name, data, mapping } = current;
    const payload = { tenant, name, data, mapping };
    if (!totals) {
      void run("Checking order lines…", async () => {
        const preview = await post<{ totals: Totals; firstDate: string }>(
          "preview",
          payload,
          session?.token,
        );
        setFirstDate(preview.firstDate);
        setTotals(preview.totals);
      });
    } else {
      void run("Saving import…", async () => {
        const result = await post<{ id: string }>(
          "commit",
          payload,
          session?.token,
        );
        setNotice(
          history?.some(
            (item) => item.id === result.id && item.status === "complete",
          )
            ? "This import already exists. No rows were added."
            : "Import complete.",
        );
        resetDraft();
        await refresh(tenant);
      });
    }
  }

  return (
    <div className="pilot">
      <header>
        <div className="wrap row">
          <div className="brand">
            <img src={mark} alt="" />
            Aichieve <span>Pilot</span>
          </div>
          {import.meta.env.BASE_URL === "/pilot/" &&
            location.protocol === "https:" &&
            !session && (
              <a className="pilot-link" href="/">
                Order Rescue Lab
              </a>
            )}
          {session && (
            <button disabled={!!busy} onClick={signOut}>
              Sign out
            </button>
          )}
        </div>
      </header>
      {analysis ? (
        <Analysis
          file={analysis}
          back={() => {
            setAnalysis(null);
            requestAnimationFrame(() =>
              document.getElementById("analyze-" + analysis.id)?.focus(),
            );
          }}
        />
      ) : (
        <main className="wrap">
          <div className="pilot-intro">
            <h1>Order imports</h1>
            <p>
              <strong>Synthetic data only.</strong> Never upload customer data
              to this staging environment.
            </p>
            <p>
              {location.protocol === "https:"
                ? "Inspect file sends the full file over HTTPS to the staging server for validation."
                : "The local server validates your file and sends committed imports over SSH."}{" "}
              When you commit, the original and order lines stay in private
              Supabase storage until you delete the import.
            </p>
          </div>
          <div className="pilot-work">
            <p role={error ? "alert" : "status"} tabIndex={-1} ref={feedback}>
              {error || notice || busy}
            </p>
            <fieldset disabled={!!busy}>
              {!session ? (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    const credentials = new FormData(event.currentTarget);
                    void run("Signing in…", async () => {
                      const { token } = await post<{ token: string }>(
                        "login",
                        Object.fromEntries(credentials),
                      );
                      const workspaces = await post<Workspace[]>(
                        "workspaces",
                        {},
                        token,
                      );
                      setSession({ token, workspaces });
                    });
                  }}
                >
                  <h2>Sign in to staging</h2>
                  <label>
                    Email
                    <input
                      type="email"
                      name="email"
                      autoComplete="username"
                      required
                    />
                  </label>
                  <label>
                    Password
                    <input
                      type="password"
                      name="password"
                      autoComplete="current-password"
                      required
                    />
                  </label>
                  <button className="solid">Sign in</button>
                </form>
              ) : (
                <>
                  <label>
                    Workspace
                    <select
                      id="workspace"
                      ref={workspace}
                      value={tenant}
                      onChange={(event) => {
                        const next = event.target.value;
                        clearWorkspace();
                        setTenant(next);
                        void run("Loading imports…", async () => {
                          if (next) await refresh(next);
                        });
                      }}
                    >
                      <option value="">Choose a workspace</option>
                      {session.workspaces.map((w) => (
                        <option key={w.id} value={w.id}>
                          {w.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  {!session.workspaces.length && (
                    <p>Your account has no authorized workspaces.</p>
                  )}
                  {tenant && (
                    <>
                      {!draft ? (
                        <form
                          key={tenant}
                          onSubmit={(event) => {
                            event.preventDefault();
                            const file = new FormData(event.currentTarget).get(
                              "file",
                            );
                            if (!(file instanceof File)) return;
                            void run("Reading headers…", async () => {
                              const data = await readFile(file);
                              const { headers, columns, mapping } =
                                await post<Inspection>(
                                  "inspect",
                                  { tenant, name: file.name, data },
                                  session.token,
                                );
                              setDraft({
                                name: file.name,
                                data,
                                headers,
                                columns,
                                mapping,
                              });
                            });
                          }}
                        >
                          <label>
                            Order file
                            <input
                              type="file"
                              name="file"
                              accept=".csv,.xlsx"
                              required
                              aria-describedby="file-help"
                            />
                          </label>
                          <p id="file-help">
                            CSV or single-sheet XLSX with one order line per row
                            in cases. No macros or formulas. Up to 5 MiB, 20 MiB
                            unpacked, 10,000 rows and 32 columns.
                          </p>
                          <button className="solid">Inspect file</button>
                        </form>
                      ) : (
                        <form
                          onSubmit={(event) => {
                            event.preventDefault();
                            submitDraft(draft);
                          }}
                        >
                          <strong>{draft.name}</strong>
                          {totals ? (
                            <>
                              <Reconciliation totals={totals} />
                              <p>
                                First requested date{" "}
                                <strong>{firstDate}</strong>
                              </p>
                            </>
                          ) : (
                            <section>
                              <h2>Map columns</h2>
                              <p>
                                Choose one date format for the file and check
                                each column match.
                              </p>
                              <div className="pilot-map">
                                <label>
                                  Requested date format
                                  <select
                                    name="dateFormat"
                                    value={draft.mapping.dateFormat ?? "ISO"}
                                    onChange={(event) =>
                                      setDraft({
                                        ...draft,
                                        mapping: {
                                          ...draft.mapping,
                                          dateFormat: event.target.value,
                                        },
                                      })
                                    }
                                  >
                                    <option value="ISO">
                                      Year-month-day (2026-12-07)
                                    </option>
                                    <option value="MDY">
                                      Month/day/year (12/7/2026)
                                    </option>
                                    <option value="DMY">
                                      Day/month/year (7/12/2026)
                                    </option>
                                  </select>
                                </label>
                                {draft.columns.map((column) => (
                                  <label key={column}>
                                    {column.replaceAll("_", " ")}
                                    <select
                                      name={column}
                                      required
                                      value={draft.mapping[column]}
                                      onChange={(event) => {
                                        setDraft({
                                          ...draft,
                                          mapping: {
                                            ...draft.mapping,
                                            [column]: event.target.value,
                                          },
                                        });
                                      }}
                                    >
                                      <option value="">Select column</option>
                                      {draft.headers.map((header) => (
                                        <option key={header} value={header}>
                                          {header}
                                        </option>
                                      ))}
                                    </select>
                                  </label>
                                ))}
                              </div>
                            </section>
                          )}
                          <div className="pilot-actions">
                            <button className="solid">
                              {totals ? "Commit import" : "Preview totals"}
                            </button>
                            {totals && (
                              <button
                                type="button"
                                onClick={() => {
                                  setTotals(null);
                                  setError("");
                                }}
                              >
                                Edit mapping
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                resetDraft();
                                setError("");
                              }}
                            >
                              Cancel
                            </button>
                          </div>
                        </form>
                      )}
                      <section aria-label="Import history">
                        <div className="pilot-actions">
                          <h2>Import history</h2>
                          <button
                            onClick={() =>
                              void run("Refreshing imports…", () =>
                                refresh(tenant),
                              )
                            }
                          >
                            Refresh
                          </button>
                        </div>
                        {history?.length === 0 && (
                          <p>No imports in this workspace.</p>
                        )}
                        {history?.map((item) => (
                          <article key={item.id}>
                            <h3>{item.name}</h3>
                            <p>
                              {item.status === "complete"
                                ? "Complete"
                                : item.status === "deleting"
                                  ? "Deletion pending"
                                  : "Pending"}{" "}
                              · {new Date(item.created_at).toLocaleString()}
                            </p>
                            <div className="pilot-actions">
                              {item.status === "complete" && (
                                <>
                                  <button
                                    className="solid"
                                    id={"analyze-" + item.id}
                                    onClick={() =>
                                      void run(
                                        "Loading order lines…",
                                        async () => {
                                          const { lines, advisor } = await post<
                                            Pick<Snapshot, "lines" | "advisor">
                                          >(
                                            "export",
                                            { tenant, id: item.id },
                                            session?.token,
                                          );
                                          setAnalysis({
                                            ...item,
                                            lines,
                                            advisor,
                                            api: (op, fields) =>
                                              post(
                                                op,
                                                {
                                                  ...fields,
                                                  tenant,
                                                  id: item.id,
                                                },
                                                session?.token,
                                              ),
                                            readFile,
                                            ask: (index, inquiry) =>
                                              post(
                                                "investigate",
                                                {
                                                  tenant,
                                                  id: item.id,
                                                  index,
                                                  inquiry,
                                                },
                                                session?.token,
                                              ),
                                          });
                                        },
                                      )
                                    }
                                  >
                                    Analyze import
                                  </button>
                                  <button onClick={() => exportRows(item.id)}>
                                    Export JSON
                                  </button>
                                </>
                              )}
                              <button
                                className="pilot-delete"
                                onClick={() => remove(item)}
                              >
                                {item.status === "deleting"
                                  ? "Retry deletion"
                                  : "Delete"}
                              </button>
                            </div>
                          </article>
                        ))}
                      </section>
                    </>
                  )}
                </>
              )}
            </fieldset>
          </div>
        </main>
      )}
    </div>
  );
}
