/**
 * The module ladder: each suite's modules by held-out lift against the
 * control, their lineage and status, the per-scenario grid against control,
 * the suite's progress and the research loop's state; `/modules/:ref` is one
 * module. With the admin switch, the controls the store already takes: the
 * suite on or off, and approve, reject, retire or make champion on a row.
 *
 * Private: the public build has no route here (`main.tsx`), the shell mounts
 * the page only against a private viewer (`isPrivatePage`), and the snapshot
 * client refuses its two reads. Everything on it comes from the viewer's module routes (`api.modules`),
 * which is `bun wb inspect modules`' own readout; a module's file text only
 * from the admin switch's config API.
 */

import { A, useParams } from "@solidjs/router";
import { For, Show, createSignal, type JSX } from "solid-js";
import { SNAPSHOT_MODE, api } from "../api/client";
import { ConfigError, configApi } from "../api/config-client";
import type { ModuleDetailResponse, ModuleEntryView, ModuleOnSuiteView, ModulesResponse, ModuleSuiteView } from "@viewer/api-types-modules";
import { InfoHint } from "../components/InfoHint";
import { progressText, progressTitle, truncate } from "../lib/campaigns";
import { displayError } from "../lib/errors";
import { useFeeds } from "../lib/feeds";
import { fmtUsd, fmtWhen, shortRunId, stamp } from "../lib/format";
import {
  bySplit,
  cellClass,
  cellText,
  cellTitle,
  fmtBytes,
  gridCell,
  gridColumns,
  indented,
  ladderOf,
  perSubject,
  pooledClass,
  pooledText,
  pooledTitle,
  rowActions,
  statusBadge,
  subjectsOf,
  withChampion,
  withStatus,
} from "../lib/modules";
import { poll, type Poll } from "../lib/poll";

/** A suite's reading is held a minute server-side; the statuses are read fresh. */
const POLL_MS = 30_000;

/** How much of a status's reason the ladder shows; the rest is in the hover. */
const REASON_CHARS = 32;

/** A ref's id, where a column has no room for its hash. */
function idOf(ref: string): string {
  const at = ref.indexOf("@");
  return at < 0 ? ref : ref.slice(0, at);
}

const PAGE_NOTE =
  "Each module suite's modules, ordered by held-out lift against the unseeded control (the ladder number), with the climb lift, the module alone and the model share per subject: bun wb inspect modules' own figures. Private: never published.";

export default function Modules() {
  const params = useParams<{ ref?: string }>();
  const feeds = useFeeds();
  const admin = (): boolean => !SNAPSHOT_MODE && feeds.info.latest?.admin === true;
  return (
    <div class="page">
      <Show when={params.ref} keyed fallback={<Ladder admin={admin()} />}>
        {(ref) => <Detail moduleRef={decodedRef(ref)} admin={admin()} />}
      </Show>
    </div>
  );
}

/** A write through the config client: null when it took, else the store's refusal verbatim. */
async function write(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (e) {
    return e instanceof ConfigError ? e.message : e instanceof Error ? e.message : String(e);
  }
}

function Ladder(props: { admin: boolean }) {
  const feed: Poll<ModulesResponse> | null = SNAPSHOT_MODE ? null : poll(() => api.modules(), POLL_MS);
  const body = (): ModulesResponse | undefined => feed?.latest;
  return (
    <>
      <h1>
        modules
        <InfoHint label="about this page" text={PAGE_NOTE} />
      </h1>
      <Show when={feed?.error !== undefined}>
        <div class="banner bad">{displayError(feed?.error)}</div>
      </Show>
      <Show when={body()} fallback={<p class="dim">loading…</p>}>
        {(b) => (
          <>
            <Show when={b().suites.length === 0}>
              <p class="dim">no module suite in the config store</p>
            </Show>
            <For each={b().suites}>{(s) => <Suite suite={s} admin={props.admin} refresh={() => feed?.refresh()} />}</For>
            <Research body={b()} />
          </>
        )}
      </Show>
    </>
  );
}

function Suite(props: { suite: ModuleSuiteView; admin: boolean; refresh: () => void }) {
  const s = (): ModuleSuiteView => props.suite;
  const [line, setLine] = createSignal<{ ok: boolean; text: string } | null>(null);
  const key = (): string => `module-suites/${s().name}`;
  const run = async (fn: () => Promise<unknown>, done: string): Promise<void> => {
    const err = await write(fn);
    setLine(err === null ? { ok: true, text: done } : { ok: false, text: err });
    props.refresh();
  };
  const toggle = (): Promise<void> => run(() => configApi.patch(key(), { enabled: !s().enabled }), `${s().name} ${s().enabled ? "disabled" : "enabled"}`);
  /** Rebuild the row from its value as it is now, never the one the page last polled. */
  const change = (build: (row: unknown) => Record<string, unknown> | string, done: string): Promise<void> =>
    run(async () => {
      const now = await configApi.row(key());
      const next = build(now.value);
      if (typeof next === "string") throw new Error(next);
      await configApi.put(key(), next);
    }, done);
  const subjects = (): string[] => subjectsOf(s());
  return (
    <>
      <h2 class="section">
        {s().ref}{" "}
        <Show when={props.admin} fallback={<span class={s().enabled ? "badge ok" : "badge dim"}>{s().enabled ? "enabled" : "disabled"}</span>}>
          <button type="button" class={s().enabled ? "on" : ""} title={`${key()}.enabled: whether the suite's squares run; a run in flight finishes`} onClick={() => void toggle()}>
            {s().enabled ? "enabled" : "disabled"}
          </button>
        </Show>
      </h2>
      <Show when={line()}>{(l) => <p class={l().ok ? "ok" : "err"}>{l().text}</p>}</Show>
      <dl class="tuple">
        <dt>champion</dt>
        <dd class="mono">
          <Show when={s().champion} fallback="—">
            {(c) => <A href={moduleHref(c())}>{c()}</A>}
          </Show>
        </dd>
        <dt>subjects</dt>
        <dd>
          <For each={s().subjects}>
            {(x, i) => (
              <>
                <Show when={i() > 0}>{" · "}</Show>
                <span title={`${x.role ?? "subject"}: ${x.runsPerCell} run(s) a square`}>{x.model}</span>
              </>
            )}
          </For>
          <Show when={s().alone}>
            {(a) => <span class="dim" title="the module driven by no model">{` · alone ${a()}`}</span>}
          </Show>
        </dd>
        <dt>progress</dt>
        <dd class="mono" title={`${progressTitle(s().progress)} · the scheduler's tally over the suite's squares`}>
          <Progress p={s().progress} />
        </dd>
        <Show when={s().readout}>
          {(r) => (
            <>
              <dt>scored</dt>
              <dd class="mono" title={r().definitions.join("\n")}>
                {scoredText(r())}
              </dd>
            </>
          )}
        </Show>
      </dl>
      <For each={s().refused}>{(r) => <p class="err">{r}</p>}</For>
      <Show when={s().error}>{(e) => <p class="err">{e()}</p>}</Show>

      <h3 class="section">ladder</h3>
      <div class="scroller">
        <table>
          <thead>
            <tr>
              <th>module</th>
              <th>status</th>
              <th class="right" title="L: the held-out lift against control, every subject weighted equally; the ladder's order">
                L
              </th>
              <th class="right" title={`held-out lift against control per subject: ${subjects().join(" · ")}`}>
                held-out
              </th>
              <th class="right" title={`climb lift against control per subject: ${subjects().join(" · ")}`}>
                climb
              </th>
              <th class="right" title="the module alone: its mean score with no model driving, over every scenario it ran">
                alone
              </th>
              <th class="right" title={`model share per subject, over the directed scenarios: the module driven against the module alone · ${subjects().join(" · ")}`}>
                share
              </th>
              <th class="right" title="its squares: counted runs of those owed, and runs live now">
                runs
              </th>
              <Show when={props.admin}>
                <th />
              </Show>
              <th title="the module it was made from">parent</th>
              <th title="why it has its status, as the row records it">reason</th>
            </tr>
          </thead>
          <tbody>
            <Show when={s().modules.length === 0}>
              <tr>
                <td colSpan={props.admin ? 11 : 10} class="dim">
                  no module on the row
                </td>
              </tr>
            </Show>
            <For each={s().modules}>{(m) => <LadderRow suite={s()} m={m} subjects={subjects()} admin={props.admin} change={change} />}</For>
          </tbody>
        </table>
      </div>

      <Show when={s().readout}>{(r) => <Grid suite={s()} readout={r()} />}</Show>
    </>
  );
}

function scoredText(r: NonNullable<ModuleSuiteView["readout"]>): string {
  const scored = r.scenarios.reduce((a, t) => a + Object.values(t.control).reduce((x, c) => x + c.n, 0) + Object.values(t.alone).reduce((x, c) => x + c.n, 0) + Object.values(t.modules).reduce((x, bs) => x + Object.values(bs).reduce((y, c) => y + c.n, 0), 0), 0);
  const uncounted = Object.values(r.unscored.uncounted).reduce((a, n) => a + n, 0);
  return `${scored} counted run(s) scored${r.unscored.inFlight > 0 ? ` · ${r.unscored.inFlight} in flight` : ""}${uncounted > 0 ? ` · ${uncounted} not counted` : ""} · score v${r.scoreVersion}`;
}

function Progress(props: { p: ModuleSuiteView["progress"] }) {
  return (
    <>
      {progressText(props.p)}
      <Show when={props.p.live > 0}>
        {" · "}
        <span class="dot live" />
        {props.p.live} live
      </Show>
    </>
  );
}

/** A ref is URL-safe as it is (`<id>@<hash12>`, lowercase): an encoded `@` would reach the page as `%40`. */
function moduleHref(ref: string): string {
  return `/modules/${ref}`;
}

/** The route's ref as written, whether or not the link that led here encoded it. */
function decodedRef(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function Badge(props: { m: Pick<ModuleEntryView, "status" | "champion" | "reason"> }) {
  const b = () => statusBadge(props.m);
  return (
    <span class={b().cls} title={b().title}>
      {b().text}
    </span>
  );
}

/** Figures per subject in one cell, each shaded by its own sign beyond its error. */
function PerSubject(props: { subjects: string[]; figures: Parameters<typeof perSubject>[1]; what: string }) {
  return (
    <For each={perSubject(props.subjects, props.figures)}>
      {(f, i) => (
        <>
          <Show when={i() > 0}>{" · "}</Show>
          <span class={f.cls} title={pooledTitle(`${props.what}, ${f.subject}`, f.p, f.subject)}>
            {f.text}
          </span>
        </>
      )}
    </For>
  );
}

function LadderRow(props: {
  suite: ModuleSuiteView;
  m: ModuleEntryView;
  subjects: string[];
  admin: boolean;
  change: (build: (row: unknown) => Record<string, unknown> | string, done: string) => Promise<void>;
}) {
  const m = (): ModuleEntryView => props.m;
  const l = () => ladderOf(props.suite.readout, m().ref);
  const n = (): string => {
    const x = l();
    return x === undefined ? "no counted run" : `${props.subjects.map((s) => `${s} ${x.n[s] ?? 0}`).join(" · ")} · alone ${x.aloneN} counted`;
  };
  return (
    <tr>
      <td class="mono" title={m().against !== null ? `screened against ${m().against}` : m().ref}>
        <Show when={m().stored} fallback={<span class="dim">{indented(m().ref, m().depth)}</span>}>
          <A href={moduleHref(m().ref)}>{indented(m().ref, m().depth)}</A>
        </Show>
      </td>
      <td>
        <Badge m={m()} />
      </td>
      <td class={`right mono ${pooledClass(l()?.ladder)}`.trimEnd()} title={pooledTitle("L, held-out against control", l()?.ladder)}>
        {pooledText(l()?.ladder)}
      </td>
      <td class="right mono">
        <PerSubject subjects={props.subjects} figures={m().heldout} what="held-out against control" />
      </td>
      <td class="right mono">
        <PerSubject subjects={props.subjects} figures={l()?.climb} what="climb against control" />
      </td>
      <td class="right mono" title={pooledTitle("alone, mean score", l()?.alone)}>
        {l()?.alone.estimate == null ? "–" : l()!.alone.estimate!.toFixed(3)}
      </td>
      <td class="right mono">
        <PerSubject subjects={props.subjects} figures={l()?.share} what="model share" />
      </td>
      <td class="right mono" title={`${progressTitle(m().progress)} · ${n()}`}>
        <Progress p={m().progress} />
      </td>
      <Show when={props.admin}>
        <td>
          <RowControls suite={props.suite} m={m()} change={props.change} />
        </td>
      </Show>
      <td class="mono dim" title={m().parent ?? ""}>
        {m().parent === null ? "—" : idOf(m().parent!)}
      </td>
      <td class="dim" title={m().reason ?? ""}>
        {truncate(m().reason ?? "—", REASON_CHARS)}
      </td>
    </tr>
  );
}

/**
 * Approve, reject, retire, make champion: each rebuilt from the row as it is
 * now, and on an enabled suite asked twice, as `bun wb modules assign` asks
 * for `--yes` there.
 */
function RowControls(props: { suite: ModuleSuiteView; m: ModuleEntryView; change: (build: (row: unknown) => Record<string, unknown> | string, done: string) => Promise<void> }) {
  const [asking, setAsking] = createSignal<string | null>(null);
  const can = () => rowActions(props.m);
  const ref = (): string => props.m.ref;
  const actions = (): { id: string; label: string; done: string; title: string; build: (row: unknown) => Record<string, unknown> | string }[] => [
    ...(can().approve ? [{ id: "approve", label: "approve", done: "screening", title: "screen it: the primary subject on the climb split, two runs a square", build: (r: unknown) => withStatus(r, ref(), "screening") }] : []),
    ...(can().reject ? [{ id: "reject", label: "reject", done: "rejected", title: "rejected: no longer measured", build: (r: unknown) => withStatus(r, ref(), "rejected") }] : []),
    ...(can().retire ? [{ id: "retire", label: "retire", done: "retired", title: "retired: no longer measured", build: (r: unknown) => withStatus(r, ref(), "retired") }] : []),
    ...(can().champion ? [{ id: "champion", label: "champion", done: "the champion", title: "the suite's champion: measured on every square, and what the next proposal varies", build: (r: unknown) => withChampion(r, ref()) }] : []),
  ];
  const go = (a: ReturnType<typeof actions>[number]): void => {
    if (props.suite.enabled && asking() !== a.id) {
      setAsking(a.id);
      return;
    }
    setAsking(null);
    void props.change(a.build, `${ref()}: ${a.done}`);
  };
  return (
    <>
      <For each={actions()}>
        {(a, i) => (
          <>
            <Show when={i() > 0}>{" "}</Show>
            <button type="button" class={asking() === a.id ? "on" : ""} title={props.suite.enabled ? `${a.title} · the suite is enabled: click again to write` : a.title} onClick={() => go(a)}>
              {asking() === a.id ? `really ${a.label}` : a.label}
            </button>
          </>
        )}
      </For>
      <Show when={asking() !== null}>
        {" "}
        <button type="button" onClick={() => setAsking(null)}>
          cancel
        </button>
      </Show>
    </>
  );
}

/** Scenarios by split × control, the champion alone, the champion and the candidates, per subject. */
function Grid(props: { suite: ModuleSuiteView; readout: NonNullable<ModuleSuiteView["readout"]> }) {
  const cols = () => gridColumns(props.suite);
  const width = (): number => 1 + cols().reduce((a, c) => a + c.subjects.length, 0);
  return (
    <>
      <h3 class="section" title="each cell the mean score of its counted runs (n in its hover), a module's shaded by its lift against control beyond its own error">
        scenarios
      </h3>
      <div class="scroller">
        <table>
          <thead>
            <tr>
              <th rowSpan={2}>scenario</th>
              <For each={cols()}>
                {(c) => (
                  <th class="right" colSpan={c.subjects.length} rowSpan={c.kind === "alone" ? 2 : 1} title={c.title}>
                    {c.label}
                  </th>
                )}
              </For>
            </tr>
            <tr>
              <For each={cols().filter((c) => c.kind !== "alone")}>
                {(c) => (
                  <For each={c.subjects}>
                    {(s) => (
                      <th class="right" title={s}>
                        {s}
                      </th>
                    )}
                  </For>
                )}
              </For>
            </tr>
          </thead>
          <tbody>
            <For each={bySplit(props.readout.scenarios)}>
              {(g) => (
                <>
                  <tr>
                    <td colSpan={width()} class="dim">
                      {g.label}
                    </td>
                  </tr>
                  <For each={g.rows}>
                    {(t) => (
                      <tr>
                        <td title={`${t.definition} ${t.cell} · ${t.family}`}>{t.id}</td>
                        <For each={cols()}>
                          {(c) => (
                            <For each={c.subjects}>
                              {(s) => {
                                const x = () => gridCell(t, c, s);
                                return (
                                  <td class={cellClass(x().cell, x().lift)} title={cellTitle(x().cell, x().lift, `${t.id} · ${c.label}${s === "" ? "" : ` · ${s}`}`)}>
                                    {cellText(x().cell)}
                                  </td>
                                );
                              }}
                            </For>
                          )}
                        </For>
                      </tr>
                    )}
                  </For>
                </>
              )}
            </For>
          </tbody>
        </table>
      </div>
    </>
  );
}

/** The research loop: its switch and caps, what holds a subject today, and the proposals. */
function Research(props: { body: ModulesResponse }) {
  const r = () => props.body.research;
  return (
    <>
      <h2 class="section">research</h2>
      <Show when={r().policy} fallback={<p class="dim">no policy.moduleResearch block</p>}>
        {(p) => (
          <dl class="tuple">
            <dt>autoresearch</dt>
            <dd>
              <span class={p().enabled ? "badge ok" : "badge dim"} title="policy.moduleResearch.enabled: starts and stops new proposals only">
                {p().enabled ? "on" : "off"}
              </span>{" "}
              <span class="dim">
                suite {p().suite ?? "none"} · proposer {p().proposer ?? "none"} · approve {p().approve}
              </span>
            </dd>
            <dt>caps</dt>
            <dd class="mono" title="policy.moduleResearch: the daily caps in effect">
              {p().proposalsPerDay} proposal(s)/day · {p().inFlight} in flight · proposer {fmtUsd(p().proposerUsdPerDay)}/day · primary {p().localRunsPerDay === null ? "no cap" : `${p().localRunsPerDay} runs/day`} · hosted{" "}
              {p().hostedUsdPerDay === null ? "no cap" : `${fmtUsd(p().hostedUsdPerDay)}/day`}
            </dd>
            <For each={r().holds}>
              {(h) => (
                <>
                  <dt>held</dt>
                  <dd class="warn" title="the hosted subject's spend is read from its runs' own charge here; the fleet also reads the last pass's at-list figure">
                    {h.why}
                  </dd>
                </>
              )}
            </For>
          </dl>
        )}
      </Show>
      <h3 class="section">proposals</h3>
      <Show when={r().proposals} fallback={<p class="dim" title={r().proposalsWhy ?? ""}>not on this viewer's volume</p>}>
        {(ps) => (
          <div class="scroller">
            <table>
              <thead>
                <tr>
                  <th class="right">n</th>
                  <th>state</th>
                  <th>module</th>
                  <th>varies</th>
                  <th>started</th>
                  <th class="right">cost</th>
                </tr>
              </thead>
              <tbody>
                <Show when={ps().length === 0}>
                  <tr>
                    <td colSpan={6} class="dim">
                      none yet
                    </td>
                  </tr>
                </Show>
                <For each={ps()}>
                  {(p) => (
                    <tr>
                      <td class="right mono">{p.n}</td>
                      <td title={p.reason ?? ""}>
                        <span class={p.state === "check-failed" || p.state === "failed" ? "err" : p.state === "in flight" ? "warn" : ""}>{p.state}</span>
                      </td>
                      <td class="mono">{p.ref ?? "—"}</td>
                      <td class="mono dim">{p.champion ?? "—"}</td>
                      <td class="dim" title={stamp(p.startedAt)}>
                        {fmtWhen(p.startedAt)}
                      </td>
                      <td class="right mono dim">{fmtUsd(p.costUsd)}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        )}
      </Show>
    </>
  );
}

// ------------------------------------------------------------------ one module

function Detail(props: { moduleRef: string; admin: boolean }) {
  const feed: Poll<ModuleDetailResponse> | null = SNAPSHOT_MODE ? null : poll(() => api.module(props.moduleRef), POLL_MS);
  const d = (): ModuleDetailResponse | undefined => feed?.latest;
  return (
    <>
      <h1>
        <A href="/modules">modules</A> / <span class="mono">{props.moduleRef}</span>
      </h1>
      <Show when={feed?.error !== undefined}>
        <div class="banner bad">{displayError(feed?.error)}</div>
      </Show>
      <Show when={d()} fallback={<p class="dim">loading…</p>}>
        {(m) => (
          <>
            <dl class="tuple">
              <dt>hash</dt>
              <dd class="mono" title={m().hash ?? ""}>
                {m().hash === null ? "not stored: the checks refused it" : m().hash!.slice(0, 12)}
              </dd>
              <Show when={m().manifest}>
                {(f) => (
                  <>
                    <dt>published</dt>
                    <dd title={stamp(f().publishedAt)}>{fmtWhen(f().publishedAt)}</dd>
                    <dt>entry</dt>
                    <dd class="mono">{f().entry?.routine ?? "—"}</dd>
                    <dt>routines</dt>
                    <dd class="mono">{f().routines.join(", ") || "—"}</dd>
                    <dt>made by</dt>
                    <dd>{provenanceText(f().provenance)}</dd>
                    <dt>checks</dt>
                    <dd class={f().checks?.["passed"] === false ? "err" : ""}>{f().checks === null ? "—" : f().checks!["passed"] === true ? "passed" : f().checks!["passed"] === false ? "failed" : "reported"}</dd>
                  </>
                )}
              </Show>
              <dt>lineage</dt>
              <dd class="mono">
                <For each={m().lineage}>
                  {(x, i) => (
                    <>
                      <Show when={i() > 0}>{" → "}</Show>
                      <Show when={x.stored && x.ref !== m().ref} fallback={<span class={x.stored ? "" : "dim"}>{x.ref}</span>}>
                        <A href={moduleHref(x.ref)}>{x.ref}</A>
                      </Show>
                    </>
                  )}
                </For>
              </dd>
              <Show when={m().children.length > 0}>
                <dt>children</dt>
                <dd class="mono">
                  <For each={m().children}>
                    {(c, i) => (
                      <>
                        <Show when={i() > 0}>{" · "}</Show>
                        <A href={moduleHref(c)}>{c}</A>
                      </>
                    )}
                  </For>
                </dd>
              </Show>
            </dl>
            <Files m={m()} admin={props.admin} />
            <For each={m().suites}>{(s) => <OnSuite s={s} />}</For>
          </>
        )}
      </Show>
    </>
  );
}

function provenanceText(p: Record<string, unknown> | null): string {
  if (p === null) return "—";
  const kind = typeof p["kind"] === "string" ? p["kind"] : "?";
  const author = typeof p["author"] === "string" ? ` by ${p["author"]}` : "";
  return `${kind}${author}`;
}

/** The files by path and size; their text only through the admin switch's config API, and only when asked for. */
function Files(props: { m: ModuleDetailResponse; admin: boolean }) {
  const [text, setText] = createSignal<{ path: string; content: string }[] | null>(null);
  const [err, setErr] = createSignal<string | null>(null);
  const load = async (): Promise<void> => {
    if (SNAPSHOT_MODE) return;
    try {
      const row = await configApi.row(`module-defs/${props.m.ref}`);
      const files = ((row.value as { files?: { path: string; content: string }[] } | null)?.files ?? []).map((f) => ({ path: f.path, content: f.content }));
      setText(files);
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <Show when={props.m.files.length > 0}>
      <h2 class="section">
        files{" "}
        <Show when={props.admin && !SNAPSHOT_MODE}>
          <button type="button" class={text() !== null ? "on" : ""} title="the files' text, from the config store (admin only)" onClick={() => (text() === null ? void load() : setText(null))}>
            {text() === null ? "show" : "hide"}
          </button>
        </Show>
      </h2>
      <Show when={err()}>{(e) => <p class="err">{e()}</p>}</Show>
      <Show
        when={text()}
        fallback={
          <div class="scroller">
            <table>
              <tbody>
                <For each={props.m.files}>
                  {(f) => (
                    <tr>
                      <td class="mono">{f.path}</td>
                      <td class="right mono dim">{fmtBytes(f.bytes)}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        }
      >
        {(fs) => (
          <For each={fs()}>
            {(f) => (
              <div class="detail">
                <p class="mono">{f.path}</p>
                <pre class="block mono">{f.content}</pre>
              </div>
            )}
          </For>
        )}
      </Show>
    </Show>
  );
}

/** One suite's figures for this module, and each scenario's cells against control, its parent and itself alone, with its runs. */
function OnSuite(props: { s: ModuleOnSuiteView }) {
  const s = (): ModuleOnSuiteView => props.s;
  const parentOf = (): boolean => s().scenarios.some((t) => Object.keys(t.parent).length > 0);
  const arms = (): ("control" | "parent" | "module")[] => (parentOf() ? ["control", "parent", "module"] : ["control", "module"]);
  const width = (): number => 3 + arms().length * s().subjects.length;
  return (
    <>
      <h2 class="section">
        {s().suite} <Badge m={{ status: s().status, champion: s().champion, reason: s().reason }} />
      </h2>
      <Show when={s().error}>{(e) => <p class="err">{e()}</p>}</Show>
      <Show when={s().reason}>{(r) => <p class="dim">{r()}</p>}</Show>
      <Show when={s().ladder}>
        {(l) => (
          <dl class="tuple">
            <dt>L</dt>
            <dd class={`mono ${pooledClass(l().ladder)}`.trimEnd()} title={pooledTitle("L, held-out against control", l().ladder)}>
              {pooledText(l().ladder)}
            </dd>
            <dt>held-out</dt>
            <dd class="mono">
              <PerSubject subjects={s().subjects} figures={s().heldout} what="held-out against control" />
            </dd>
            <dt>climb</dt>
            <dd class="mono">
              <PerSubject subjects={s().subjects} figures={l().climb} what="climb against control" />
            </dd>
            <dt>alone</dt>
            <dd class="mono" title={pooledTitle("alone, mean score", l().alone)}>
              {l().alone.estimate === null ? "–" : l().alone.estimate!.toFixed(3)}
            </dd>
            <dt>share</dt>
            <dd class="mono">
              <PerSubject subjects={s().subjects} figures={l().share} what="model share" />
            </dd>
          </dl>
        )}
      </Show>
      <div class="scroller">
        <table>
          <thead>
            <tr>
              <th rowSpan={2}>scenario</th>
              <For each={arms()}>
                {(a) => (
                  <th class="right" colSpan={s().subjects.length}>
                    {a === "module" ? "this" : a}
                  </th>
                )}
              </For>
              <th class="right" rowSpan={2} title="this module driven by no model">
                alone
              </th>
              <th rowSpan={2} title="this module's runs on the scenario, by subject then alone: each its run page">runs</th>
            </tr>
            <tr>
              <For each={arms()}>{() => <For each={s().subjects}>{(x) => <th class="right">{x}</th>}</For>}</For>
            </tr>
          </thead>
          <tbody>
            <For each={bySplit(s().scenarios)}>
              {(g) => (
                <>
                  <tr>
                    <td colSpan={width()} class="dim">
                      {g.label}
                    </td>
                  </tr>
                  <For each={g.rows}>
                    {(t) => (
                      <tr>
                        <td title={`${t.definition} ${t.cell} · ${t.family}`}>{t.id}</td>
                        <For each={arms()}>
                          {(a) => (
                            <For each={s().subjects}>
                              {(x) => {
                                const cell = () => (a === "control" ? t.control[x] : a === "parent" ? t.parent[x] : t.module[x]);
                                const lift = () => (a === "module" ? (t.module[x]?.vsControl ?? null) : null);
                                return (
                                  <td class={cellClass(cell(), lift())} title={cellTitle(cell(), lift(), `${t.id} · ${a} · ${x}`)}>
                                    {cellText(cell())}
                                  </td>
                                );
                              }}
                            </For>
                          )}
                        </For>
                        <td class={cellClass(t.alone ?? undefined, null)} title={cellTitle(t.alone ?? undefined, null, `${t.id} · alone`)}>
                          {cellText(t.alone ?? undefined)}
                        </td>
                        <td class="dim">
                          <RunLinks ids={[...Object.values(t.module).flatMap((c) => c.runIds ?? []), ...(t.alone?.runIds ?? [])]} />
                        </td>
                      </tr>
                    )}
                  </For>
                </>
              )}
            </For>
          </tbody>
        </table>
      </div>
    </>
  );
}

/** This module's runs on a scenario, numbered, each a link to its page with its id in the hover. */
function RunLinks(props: { ids: string[] }): JSX.Element {
  return (
    <Show when={props.ids.length > 0} fallback="—">
      <For each={props.ids}>
        {(id, i) => (
          <>
            <Show when={i() > 0}>{" "}</Show>
            <A href={`/run/${encodeURIComponent(id)}`} title={shortRunId(id) === id ? id : `${shortRunId(id)} · ${id}`}>
              {i() + 1}
            </A>
          </>
        )}
      </For>
    </Show>
  );
}
