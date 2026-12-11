/**
 * The module ladder page's derivations (`pages/Modules.tsx`), pure so they
 * are testable without a browser. Every figure is the viewer's
 * (`api.modules`, `bun wb inspect modules`' own readout); this file only
 * words, orders and shades them, and builds the suite row an admin control
 * writes.
 */

import type {
  ArmCellView,
  LiftView,
  ModuleEntryView,
  ModulesReadoutView,
  ModuleStatusView,
  ModuleSuiteView,
  PooledView,
  ScenarioCellsView,
} from "@viewer/api-types-modules";

/** A figure as the page prints it: signed, three places, or a dash. */
export function signed(n: number | null | undefined): string {
  if (n === null || n === undefined) return "–";
  return `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(3)}`;
}

/** A pooled figure in a cell: its estimate, with its SE when it has one. */
export function pooledText(p: PooledView | undefined): string {
  if (p === undefined || p.estimate === null) return "–";
  return p.se === null ? signed(p.estimate) : `${signed(p.estimate)} ± ${p.se.toFixed(3)}`;
}

/** How many scenarios entered a pooled figure: for one subject, or the most any subject had. */
function scenariosIn(p: PooledView, subject?: string): number {
  if (subject !== undefined) return p.scenarios[subject]?.length ?? 0;
  return Math.max(0, ...Object.values(p.scenarios).map((x) => x.length));
}

/** Every number a pooled figure rests on, for its hover. */
export function pooledTitle(what: string, p: PooledView | undefined, subject?: string): string {
  if (p === undefined) return `${what}: no counted run`;
  const refused = new Set(p.excluded.filter((x) => x.refused).map((x) => x.scenario)).size;
  const missing = new Set(p.excluded.filter((x) => !x.refused && (subject === undefined || x.subject === subject)).map((x) => x.scenario)).size;
  const parts = [p.estimate === null ? `${what}: none yet` : `${what}: ${signed(p.estimate)}${p.se === null ? " (SE undefined: an arm of a scenario has one run)" : ` ± ${p.se.toFixed(3)} SE`} over ${scenariosIn(p, subject)} scenario(s)`];
  if (p.p !== null) parts.push(`bootstrap p(≤0) ${p.p.toFixed(3)}`);
  if (missing > 0) parts.push(`${missing} scenario(s) without both sides`);
  if (refused > 0) parts.push(`${refused} refused: two images or staging hashes`);
  return parts.join(" · ");
}

/**
 * A lift's shade, by its sign beyond its own error: `ok` above +1 SE, `err`
 * below −1 SE, plain within it, `dim` with nothing to read. With no SE (one
 * run a side) the sign alone shades it.
 */
export function liftClass(delta: number | null | undefined, se: number | null | undefined): string {
  if (delta === null || delta === undefined) return "dim";
  if (se !== null && se !== undefined && Math.abs(delta) <= se) return "";
  return delta > 0 ? "ok" : delta < 0 ? "err" : "";
}

export function pooledClass(p: PooledView | undefined): string {
  return liftClass(p?.estimate, p?.se);
}

/** The status word as a badge: the champion first, then what the row says. */
export function statusBadge(m: Pick<ModuleEntryView, "status" | "champion" | "reason">): { text: string; cls: string; title: string } {
  const title = m.reason ?? STATUS_TITLE[m.status ?? "none"];
  if (m.champion) return { text: "champion", cls: "badge ok", title: `the suite's champion: measured on every square${m.reason !== null ? ` · ${m.reason}` : ""}` };
  const cls: Record<ModuleStatusView | "none", string> = {
    proposed: "badge warn",
    "check-failed": "badge err",
    screening: "badge",
    rejected: "badge err",
    validating: "badge",
    promoted: "badge ok",
    held: "badge warn",
    retired: "badge dim",
    none: "badge dim",
  };
  return { text: m.status ?? "unlisted", cls: cls[m.status ?? "none"], title };
}

const STATUS_TITLE: Record<ModuleStatusView | "none", string> = {
  proposed: "checked, waiting for the operator to screen it",
  "check-failed": "the static checks refused it: never stored, never run",
  screening: "measured on the climb split by the primary subject, two runs a square",
  rejected: "rejected: no longer measured",
  validating: "measured on every square, every subject and alone",
  promoted: "promoted: measured on every square",
  held: "held: a stage could not decide it, or it waits for the operator",
  retired: "retired: no longer measured",
  none: "a counted run carried it; the suite row no longer lists it",
};

/** A ref's text in the ladder: indented by its depth in the lineage, no component of its own. */
export function indented(ref: string, depth: number): string {
  return depth <= 0 ? ref : `${"  ".repeat(depth - 1)}└ ${ref}`;
}

/** Per-subject figures in one cell, the primary subject first, as the subjects are listed: the estimate, its SE in the hover. */
export function perSubject(subjects: readonly string[], figures: Record<string, PooledView> | undefined): { text: string; cls: string; subject: string; p: PooledView | undefined }[] {
  return subjects.map((s) => {
    const p = figures?.[s];
    return { text: signed(p?.estimate), cls: pooledClass(p), subject: s, p };
  });
}

/** The scored subjects in the row's order (the primary first), then any only the runs name. */
export function subjectsOf(suite: Pick<ModuleSuiteView, "subjects" | "readout">): string[] {
  const named = suite.subjects.map((s) => s.model);
  const scored = suite.readout?.subjects ?? [];
  return [...named.filter((s) => scored.includes(s)), ...scored.filter((s) => !named.includes(s))];
}

// ------------------------------------------------------------------ the grid

/** One column of the per-scenario grid: the control, the champion alone, the champion, or a candidate. */
export interface GridColumn {
  kind: "control" | "alone" | "module";
  /** The module, for `alone` and `module`. */
  ref: string | null;
  label: string;
  title: string;
  /** Per subject for the control and the modules; one column, for every subject, alone. */
  subjects: string[];
}

/**
 * The grid's columns: the control, the champion alone, the champion, then the
 * candidates (screening, validating or held, with a counted run), as the
 * ladder orders them.
 */
export function gridColumns(suite: ModuleSuiteView): GridColumn[] {
  const subjects = subjectsOf(suite);
  const ran = new Set((suite.readout?.ladder ?? []).map((l) => l.module));
  const cols: GridColumn[] = [{ kind: "control", ref: null, label: "control", title: "no seed: the workspace started empty", subjects }];
  const champion = suite.champion;
  if (champion !== null && ran.has(champion)) {
    cols.push({ kind: "alone", ref: champion, label: "alone", title: `${champion} driven by no model: the module's own floor, one cell for every subject`, subjects: [""] });
    cols.push({ kind: "module", ref: champion, label: "champion", title: champion, subjects });
  }
  for (const m of suite.modules) {
    if (m.champion || !ran.has(m.ref)) continue;
    if (m.status !== "screening" && m.status !== "validating" && m.status !== "held") continue;
    cols.push({ kind: "module", ref: m.ref, label: m.ref.slice(0, m.ref.indexOf("@")), title: `${m.ref} · ${m.status}`, subjects });
  }
  return cols;
}

/** The cell a column has on a scenario for a subject, and its lift against control when it is a module's. */
export function gridCell(t: ScenarioCellsView, col: GridColumn, subject: string): { cell: ArmCellView | undefined; lift: LiftView | null } {
  if (col.kind === "control") return { cell: t.control[subject], lift: null };
  if (col.kind === "alone") return { cell: t.alone[col.ref!], lift: null };
  const c = t.modules[col.ref!]?.[subject];
  return { cell: c, lift: c?.vsControl ?? null };
}

/** A cell's figure: the mean score, two places. */
export function cellText(c: ArmCellView | undefined): string {
  return c === undefined || c.mean === null ? "–" : c.mean.toFixed(2);
}

/** A cell's hover: n, passes, the spread, and the lift against control with why it was not read. */
export function cellTitle(c: ArmCellView | undefined, lift: LiftView | null, where: string): string {
  if (c === undefined) return `${where}: no counted run`;
  const parts = [`${where}: mean ${cellText(c)}`, `n ${c.n}`, `${c.passed} passed`];
  if (c.sd !== null) parts.push(`sd ${c.sd.toFixed(3)}`);
  if (c.otherStart > 0) parts.push(`${c.otherStart} not the pinned start`);
  if (lift !== null) {
    if (lift.refused !== null) parts.push(`vs control refused: ${lift.refused}`);
    else if (lift.delta !== null) parts.push(`Δ ${signed(lift.delta)}${lift.se === null ? " (SE undefined)" : ` ± ${lift.se.toFixed(3)} SE`} vs control (n ${lift.n} vs ${lift.baselineN})`);
  }
  return parts.join(" · ");
}

/** A cell's class: a module's shaded by its lift against control, every other plain, an empty one dim. */
export function cellClass(c: ArmCellView | undefined, lift: LiftView | null): string {
  if (c === undefined || c.n === 0) return "right mono dim";
  if (lift === null) return "right mono";
  return `right mono ${lift.refused !== null ? "dim" : liftClass(lift.delta, lift.se)}`.trimEnd();
}

/** The scenarios grouped by split, the climb first. */
export function bySplit<T extends { split: "climb" | "heldout" }>(scenarios: readonly T[]): { split: "climb" | "heldout"; label: string; rows: T[] }[] {
  return (["climb", "heldout"] as const)
    .map((split) => ({ split, label: split === "climb" ? "climb" : "held-out", rows: scenarios.filter((s) => s.split === split) }))
    .filter((g) => g.rows.length > 0);
}

/** The ladder row the readout has for a module, if a counted run carried it. */
export function ladderOf(readout: ModulesReadoutView | null, ref: string) {
  return readout?.ladder.find((l) => l.module === ref);
}

// ------------------------------------------------------------------ admin writes

/** What a row's admin controls may do to a module. */
export interface RowActions {
  approve: boolean;
  reject: boolean;
  retire: boolean;
  champion: boolean;
}

/**
 * Which controls a module's row offers: approve a proposal (to screening),
 * reject or retire anything but the champion that is not already out, and
 * make a stored module the champion. The champion is never rejected or
 * retired here: the row must keep one.
 */
export function rowActions(m: Pick<ModuleEntryView, "status" | "champion" | "stored">): RowActions {
  const out = m.status === "rejected" || m.status === "retired" || m.status === "check-failed";
  return {
    approve: m.status === "proposed",
    reject: !m.champion && m.status !== null && !out,
    retire: !m.champion && m.status !== null && m.status !== "retired" && m.status !== "check-failed",
    champion: !m.champion && m.stored && m.status !== null && m.status !== "check-failed" && m.status !== "rejected",
  };
}

function obj(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * The suite row with `ref`'s status changed, as `withModuleStatuses`
 * (`runner/src/module-store.ts`) changes it by hand: the status set, the old
 * reason dropped unless the status is the same, its `addedAt` and `against`
 * kept, every other key of the row and every other module as they were. A
 * string is why it cannot be: the row does not read, or does not list it.
 */
export function withStatus(row: unknown, ref: string, status: ModuleStatusView): Record<string, unknown> | string {
  const r = obj(row);
  if (r === null || !Array.isArray(r["modules"])) return "the suite row does not read";
  const modules = (r["modules"] as unknown[]).map((m) => obj(m) ?? {});
  const at = modules.findIndex((m) => m["ref"] === ref);
  if (at < 0) return `the suite row does not list ${ref}`;
  const { reason, ...rest } = modules[at]!;
  modules[at] = { ...rest, status, ...(rest["status"] === status && reason !== undefined ? { reason } : {}) };
  return { ...r, modules };
}

/** The suite row with `ref` its champion, as `bun wb modules assign <suite> <ref> --champion` writes it: its status kept. */
export function withChampion(row: unknown, ref: string): Record<string, unknown> | string {
  const r = obj(row);
  if (r === null || !Array.isArray(r["modules"])) return "the suite row does not read";
  if (!(r["modules"] as unknown[]).some((m) => obj(m)?.["ref"] === ref)) return `the suite row does not list ${ref}`;
  return { ...r, champion: ref };
}

/** A size in bytes, as a file list shows it. */
export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KB`;
}
