/**
 * `/api/modules` and `/api/modules/:ref`: the module ladder, private only.
 *
 * Import-free so the dashboard's `@viewer/*` alias can take it. The figures
 * are `bun wb inspect modules`' own (`infra/inspect-modules.ts` `modulesJson`,
 * over `viewer/module-ladder.ts`): the same derivation, never a second one.
 * The shapes below mirror theirs; `api-modules.ts` assigns the derivation's
 * values to them, so the compiler holds the two together.
 *
 * Neither route exists on a public handle (`withheld()`), the snapshot client
 * refuses both, and the publisher renders neither. A module's file text is not
 * here at all: it is the admin switch's, on `GET /api/config/module-defs/<ref>`.
 */

/** A module's status on its suite row (`MODULE_STATUSES`, `runner/src/module-store.ts`). */
export type ModuleStatusView = "proposed" | "check-failed" | "screening" | "rejected" | "validating" | "promoted" | "held" | "retired";

/** A figure over several scenarios (`Pooled`): its estimate, bootstrap SE and one-sided p, and which scenarios entered it. */
export interface PooledView {
  estimate: number | null;
  se: number | null;
  p: number | null;
  scenarios: Record<string, string[]>;
  excluded: { scenario: string; subject: string; why: string; refused: boolean }[];
}

/** One arm's runs on one scenario (`ArmCell`); `runIds` only on the module's own route. */
export interface ArmCellView {
  n: number;
  mean: number | null;
  sd: number | null;
  scores: number[];
  passed: number;
  runIds?: string[];
  images: string[];
  stagings: (string | null)[];
  otherStart: number;
}

/** `S̄(a) − S̄(b)` on one scenario with Welch's SE (`Lift`). */
export interface LiftView {
  delta: number | null;
  se: number | null;
  n: number;
  baselineN: number;
  refused: string | null;
}

/** One ladder row (`LadderRow`). */
export interface LadderRowView {
  module: string;
  ladder: PooledView;
  climb: Record<string, PooledView>;
  alone: PooledView;
  share: Record<string, PooledView>;
  n: Record<string, number>;
  aloneN: number;
}

export interface ScenarioCellsView {
  id: string;
  definition: string;
  cell: string;
  split: "climb" | "heldout";
  family: string;
  control: Record<string, ArmCellView>;
  modules: Record<string, Record<string, ArmCellView & { vsControl: LiftView }>>;
  alone: Record<string, ArmCellView>;
}

/** `bun wb inspect modules --suite <ref> --json`, as the command prints it. */
export interface ModulesReadoutView {
  suite: string;
  scoreVersion: number;
  bootstrap: { replicates: number; seed: number };
  definitions: string[];
  unscored: { inFlight: number; uncounted: Record<string, number>; otherCells: number };
  subjects: string[];
  ladder: LadderRowView[];
  scenarios: ScenarioCellsView[];
}

/** The scheduler's tally over a suite's squares (`campaignProgress`). */
export interface ModuleProgressView {
  want: number;
  done: number;
  attempted: number;
  capped: number;
  live: number;
}

/** One module as its suite row lists it, or as a run carried it. */
export interface ModuleEntryView {
  ref: string;
  /** Null for a module a counted run carried that the row no longer lists. */
  status: ModuleStatusView | null;
  reason: string | null;
  addedAt: number | null;
  /** The champion its screen was taken against, as the research loop recorded it; null when none was. */
  against: string | null;
  champion: boolean;
  /** Whether the research loop proposed it (`provenance.kind` "proposed"): only those are its candidates. */
  proposed: boolean;
  /** Its parent's ref, where the store holds the parent; else the parent's hash head; null for a first. */
  parent: string | null;
  /** Steps from its first ancestor the store holds: 0 for a module with no parent. */
  depth: number;
  /** Whether `module-defs` holds it: one the checks refused is only listed. */
  stored: boolean;
  /** Whether the suite measures it now (a measured status, or the champion). */
  measured: boolean;
  /** Held-out lift against control, per subject (`splitLift`); empty with no counted run. */
  heldout: Record<string, PooledView>;
  /** Its squares' tally, the module alone's among them. */
  progress: ModuleProgressView;
}

export interface ModuleSubjectView {
  model: string;
  runsPerCell: number;
  /** The primary subject is the row's first, the hosted its second. */
  role: "primary" | "hosted" | null;
}

export interface ModuleSuiteView {
  /** The row's name, `module-suites/<name>`. */
  name: string;
  /** `<name>@<version>`. */
  ref: string;
  version: number;
  enabled: boolean;
  champion: string | null;
  subjects: ModuleSubjectView[];
  alone: string | null;
  /** Why the store's reader would not expand the row, verbatim; empty when it does. */
  refused: string[];
  /** Why the readout could not be read; null when it was. */
  error: string | null;
  progress: ModuleProgressView;
  readout: ModulesReadoutView | null;
  /** The row's modules and any a counted run carried, by held-out lift, then the rest by when they were added. */
  modules: ModuleEntryView[];
}

/** One proposal as the fleet recorded it (`launch.json`, `collected.json`): never its brief, transcript or files. */
export interface ModuleProposalView {
  n: number;
  suite: string | null;
  author: string | null;
  champion: string | null;
  startedAt: number | null;
  /** `in flight`, `verdict waiting`, `staged`, or what collecting made of it. */
  state: string;
  ref: string | null;
  reason: string | null;
  costUsd: number | null;
  at: number | null;
}

export interface ModuleResearchView {
  /** `policy.moduleResearch` over its defaults; null with no block. */
  policy: {
    enabled: boolean;
    suite: string | null;
    proposer: string | null;
    approve: "auto" | "operator";
    proposalsPerDay: number;
    inFlight: number;
    /** Null: no cap. */
    localRunsPerDay: number | null;
    /** Null: no cap. */
    hostedUsdPerDay: number | null;
    proposerUsdPerDay: number;
  } | null;
  /** The research caps holding a subject for the rest of the UTC day (`moduleResearchCaps`). */
  holds: { model: string; why: string }[];
  /** Null where this viewer cannot read the proposals: they are on the fleet's volume. */
  proposals: ModuleProposalView[] | null;
  proposalsWhy: string | null;
}

export interface ModulesResponse {
  now: number;
  scoreVersion: number;
  research: ModuleResearchView;
  suites: ModuleSuiteView[];
}

/** One module's own figures on one suite: its row, its ladder row and each scenario's cells against control, its parent and itself alone. */
export interface ModuleOnSuiteView {
  name: string;
  suite: string;
  status: ModuleStatusView | null;
  reason: string | null;
  champion: boolean;
  subjects: string[];
  ladder: LadderRowView | null;
  heldout: Record<string, PooledView>;
  scenarios: {
    id: string;
    definition: string;
    cell: string;
    split: "climb" | "heldout";
    family: string;
    control: Record<string, ArmCellView>;
    module: Record<string, ArmCellView & { vsControl: LiftView }>;
    parent: Record<string, ArmCellView>;
    alone: ArmCellView | null;
  }[];
  error: string | null;
}

export interface ModuleDetailResponse {
  now: number;
  ref: string;
  id: string;
  /** The full hash; null when the store does not hold the module. */
  hash: string | null;
  stored: boolean;
  manifest: {
    publishedAt: number;
    entry: { routine: string; args?: unknown } | null;
    routines: string[];
    provenance: Record<string, unknown> | null;
    checks: Record<string, unknown> | null;
  } | null;
  /** Its workspace files by path and size: never their text. */
  files: { path: string; bytes: number }[];
  /** Root first, this module last: each ancestor the store holds, then a hash head where it holds none. */
  lineage: { ref: string; stored: boolean }[];
  /** The stored modules made from this one. */
  children: string[];
  suites: ModuleOnSuiteView[];
}
