import { describe, expect, test } from "bun:test";
import type { ModuleEntryView, ModuleSuiteView, PooledView } from "@viewer/api-types-modules";
import { cellClass, gridColumns, indented, liftClass, pooledText, rowActions, signed, statusBadge, subjectsOf, withChampion, withStatus } from "../src/lib/modules";

const pooled = (estimate: number | null, se: number | null): PooledView => ({ estimate, se, p: null, scenarios: { a: ["s1", "s2"] }, excluded: [] });

describe("the module ladder's words and shades", () => {
  test("figures are signed to three places, with the SE where there is one", () => {
    expect(signed(0.1234)).toBe("+0.123");
    expect(signed(-0.05)).toBe("−0.050");
    expect(signed(null)).toBe("–");
    expect(pooledText(pooled(0.3, 0.12))).toBe("+0.300 ± 0.120");
    expect(pooledText(pooled(0.3, null))).toBe("+0.300");
    expect(pooledText(undefined)).toBe("–");
  });

  test("a lift is shaded only beyond its own error; with none, by its sign", () => {
    expect(liftClass(0.2, 0.1)).toBe("ok");
    expect(liftClass(-0.2, 0.1)).toBe("err");
    expect(liftClass(0.05, 0.1)).toBe("");
    expect(liftClass(0.05, null)).toBe("ok");
    expect(liftClass(null, null)).toBe("dim");
    const cell = { n: 2, mean: 0.5, sd: 0.1, scores: [0.4, 0.6], passed: 1, images: [], stagings: [], otherStart: 0 };
    expect(cellClass(cell, null)).toBe("right mono");
    expect(cellClass(cell, { delta: 0.3, se: 0.1, n: 2, baselineN: 2, refused: null })).toBe("right mono ok");
    expect(cellClass(cell, { delta: null, se: null, n: 2, baselineN: 2, refused: "two images" })).toBe("right mono dim");
    expect(cellClass(undefined, null)).toBe("right mono dim");
  });

  test("the champion's badge before its status; depth indents with text alone", () => {
    expect(statusBadge({ status: "promoted", champion: true, reason: null }).text).toBe("champion");
    expect(statusBadge({ status: "rejected", champion: false, reason: "below 0" })).toMatchObject({ text: "rejected", cls: "badge err", title: "below 0" });
    expect(statusBadge({ status: null, champion: false, reason: null }).text).toBe("unlisted");
    expect(indented("a@1", 0)).toBe("a@1");
    expect(indented("a@1", 2)).toBe("  └ a@1");
  });
});

describe("the grid's columns", () => {
  const entry = (ref: string, status: ModuleEntryView["status"], champion = false): ModuleEntryView => ({
    ref, status, reason: null, addedAt: 1, against: null, champion, proposed: true, parent: null, depth: 0, stored: true, measured: true, heldout: {}, progress: { want: 0, done: 0, attempted: 0, capped: 0, live: 0 },
  });
  const suite = {
    champion: "base@000000000001",
    subjects: [{ model: "p", runsPerCell: 2, role: "primary" }, { model: "h", runsPerCell: 2, role: "hosted" }],
    readout: { subjects: ["h", "p"], ladder: ["base@000000000001", "cand@000000000002", "gone@000000000003", "held@000000000004"].map((module) => ({ module })) },
    modules: [entry("base@000000000001", "promoted", true), entry("cand@000000000002", "validating"), entry("gone@000000000003", "rejected"), entry("held@000000000004", "held"), entry("new@000000000005", "screening")],
  } as unknown as ModuleSuiteView;

  test("control, the champion alone, the champion, then the candidates with a counted run; the primary subject first", () => {
    expect(subjectsOf(suite)).toEqual(["p", "h"]);
    expect(gridColumns(suite).map((c) => [c.kind, c.label, c.subjects.length])).toEqual([
      ["control", "control", 2],
      ["alone", "alone", 1],
      ["module", "champion", 2],
      ["module", "cand", 2],
      ["module", "held", 2],
    ]);
  });
});

describe("the admin controls", () => {
  const row = {
    version: 2,
    enabled: true,
    subjects: [{ model: "p", runsPerCell: 2 }],
    modules: [
      { ref: "base@000000000001", status: "promoted", addedAt: 1 },
      { ref: "cand@000000000002", status: "proposed", reason: "waiting", addedAt: 2, against: "base@000000000001" },
    ],
    champion: "base@000000000001",
  };

  test("approve, reject, retire, make champion: never on the champion, never on what is already out", () => {
    expect(rowActions({ status: "proposed", champion: false, stored: true })).toEqual({ approve: true, reject: true, retire: true, champion: true });
    expect(rowActions({ status: "promoted", champion: true, stored: true })).toEqual({ approve: false, reject: false, retire: false, champion: false });
    expect(rowActions({ status: "check-failed", champion: false, stored: false })).toEqual({ approve: false, reject: false, retire: false, champion: false });
    expect(rowActions({ status: "held", champion: false, stored: true })).toEqual({ approve: false, reject: true, retire: true, champion: true });
    expect(rowActions({ status: "rejected", champion: false, stored: true })).toEqual({ approve: false, reject: false, retire: true, champion: false });
  });

  test("a status change keeps the row and the module's other keys, and drops a reason the new status does not carry", () => {
    const next = withStatus(row, "cand@000000000002", "screening") as Record<string, unknown> & { modules: Record<string, unknown>[] };
    expect(next.modules[1]).toEqual({ ref: "cand@000000000002", status: "screening", addedAt: 2, against: "base@000000000001" });
    expect(next.modules[0]).toEqual(row.modules[0]!);
    expect({ ...next, modules: [] } as Record<string, unknown>).toEqual({ ...row, modules: [] });
    expect((withStatus(row, "cand@000000000002", "proposed") as typeof row).modules[1]!.reason).toBe("waiting");
    expect(withStatus(row, "nobody@000000000009", "rejected")).toBe("the suite row does not list nobody@000000000009");
    expect(withStatus(null, "cand@000000000002", "rejected")).toBe("the suite row does not read");
  });

  test("making a champion names it and keeps its status, as bun wb modules assign --champion does", () => {
    const next = withChampion(row, "cand@000000000002") as typeof row;
    expect(next.champion).toBe("cand@000000000002");
    expect(next.modules).toEqual(row.modules);
    expect(withChampion(row, "nobody@000000000009")).toBe("the suite row does not list nobody@000000000009");
  });
});
