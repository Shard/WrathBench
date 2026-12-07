/**
 * A credential's usage budget's rule (operator, 2026-10-16; credentials since
 * #429): the two thresholds, the reading's key, staleness, and the
 * driver-side tracker. Synthetic figures only.
 */
import { describe, expect, test } from "bun:test";
import {
  EXHAUSTED_PCT,
  SUBSCRIPTION_RESET_CEILING_MS,
  SubscriptionUsageTracker,
  capReset,
  gateClassOf,
  liveWindows,
  newestByCredential,
  parseSubscriptionUsage,
  thresholdOf,
  thresholdsOf,
  usageHold,
  usageKeyOf,
  windowLabel,
  describeWindows,
  type SubscriptionUsage,
} from "../src/subscription-usage";

const NOW = 1_900_000_000_000;
const H = 3_600_000;

describe("the two thresholds", () => {
  test("are the credential's usage budget, carried by the run; no budget is the quota-reset rule alone", () => {
    expect(thresholdsOf({ scored: 70, freeplay: 85 })).toEqual({ scored: 70, freeplay: 85 });
    expect(thresholdsOf(undefined)).toEqual({ scored: EXHAUSTED_PCT, freeplay: EXHAUSTED_PCT });
  });

  test("a scored episode reads the scored threshold, freeplay its own, and a probe only a spent window", () => {
    const t = { scored: 70, freeplay: 85 };
    expect(thresholdOf(gateClassOf("e90"), t)).toBe(70);
    expect(thresholdOf(gateClassOf("e360"), t)).toBe(70);
    expect(thresholdOf(gateClassOf("freeplay"), t)).toBe(85);
    expect(thresholdOf(gateClassOf("probing"), t)).toBe(100);
    expect(thresholdOf(gateClassOf(undefined), t)).toBe(100);
  });
});

describe("the reading's key", () => {
  test("is the credential a run took; a hand-launched run keys on its variable under a prefix no credential id has", () => {
    expect(usageKeyOf({ credential: "claude-2", credentialEnv: "CLAUDE_CODE_OAUTH_TOKEN_2" })).toBe("claude-2");
    expect(usageKeyOf({ credentialEnv: "CODEX_HOME_2" })).toBe("env:CODEX_HOME_2");
    expect(usageKeyOf({}, "CLAUDE_CODE_OAUTH_TOKEN")).toBe("env:CLAUDE_CODE_OAUTH_TOKEN");
    expect(usageKeyOf({})).toBeNull();
  });

  test("a 0.5 reading, keyed by its lane, is no reading of any credential", () => {
    expect(parseSubscriptionUsage({ lane: "claude-code:CLAUDE_CODE_OAUTH_TOKEN", observedAt: 1, windows: [] })).toBeUndefined();
  });
});

describe("windows, staleness and holds", () => {
  const usage = (windows: SubscriptionUsage["windows"], observedAt = NOW): SubscriptionUsage => ({ credential: "chatgpt-1", observedAt, windows });

  test("a window counts until its reset; one without a reset until its own length past the reading; one with neither never", () => {
    const u = usage(
      [
        { usedPercent: 90, windowMinutes: 300, resetsAt: NOW + H },
        { usedPercent: 90, windowMinutes: 300, resetsAt: NOW - 1 },
        { usedPercent: 90, windowMinutes: 60, resetsAt: null },
        { usedPercent: 90, windowMinutes: null, resetsAt: null },
      ],
      NOW - 30 * 60_000,
    );
    expect(liveWindows(u, NOW).map((w) => w.resetsAt ?? w.windowMinutes)).toEqual([NOW + H, 60]);
    expect(liveWindows(u, NOW + 2 * H)).toEqual([]);
  });

  test("a hold names the windows at or over the threshold, until the last of them resets, capped at seven days", () => {
    const u = usage([
      { usedPercent: 82, windowMinutes: 300, resetsAt: NOW + H },
      { usedPercent: 85, windowMinutes: 10_080, resetsAt: NOW + 20 * H },
      { usedPercent: 10, windowMinutes: 43_200, resetsAt: NOW + 400 * H },
    ]);
    expect(usageHold(u, 80, NOW)).toMatchObject({ threshold: 80, until: NOW + 20 * H });
    expect(usageHold(u, 80, NOW)!.windows).toHaveLength(2);
    expect(usageHold(u, 90, NOW)).toBeNull();
    expect(usageHold(undefined, 80, NOW)).toBeNull();
    expect(usageHold(usage([{ usedPercent: 100, windowMinutes: null, resetsAt: NOW + 900 * H }]), 100, NOW)!.until).toBe(NOW + SUBSCRIPTION_RESET_CEILING_MS);
    expect(capReset(NOW - 1, NOW)).toBeUndefined();
    expect(capReset(NOW + H, NOW)).toBe(NOW + H);
  });

  test("the newest reading per credential wins; a malformed one is no reading", () => {
    const a = usage([{ usedPercent: 10, windowMinutes: 300, resetsAt: NOW + H }], NOW - H);
    const b = usage([{ usedPercent: 50, windowMinutes: 300, resetsAt: NOW + H }], NOW);
    expect(newestByCredential([b, a, null]).get("chatgpt-1")).toBe(b);
    expect(parseSubscriptionUsage(JSON.parse(JSON.stringify(b)))).toEqual(b);
    expect(parseSubscriptionUsage({ credential: "x", observedAt: "soon", windows: [] })).toBeUndefined();
    expect(parseSubscriptionUsage({ credential: "x", observedAt: 1, windows: [{ usedPercent: "lots" }] })).toEqual({ credential: "x", observedAt: 1, windows: [] });
    expect(windowLabel({ usedPercent: 1, windowMinutes: 10_080, resetsAt: null })).toBe("week");
    expect(windowLabel({ usedPercent: 1, windowMinutes: 300, resetsAt: null })).toBe("5h");
    expect(windowLabel({ usedPercent: 1, windowMinutes: 43_200, resetsAt: null })).toBe("month");
    expect(windowLabel({ usedPercent: 1, windowMinutes: 2_880, resetsAt: null })).toBe("2d");
    // A reset past the seven-day ceiling is named, with where it stops counting.
    const far = NOW + 9 * 24 * H;
    expect(describeWindows([{ usedPercent: 20, windowMinutes: 43_200, resetsAt: far }], NOW)).toBe(
      `month 20% (resets ${new Date(far).toISOString()}, counted only to ${new Date(NOW + 7 * 24 * H).toISOString()})`,
    );
  });
});

describe("SubscriptionUsageTracker", () => {
  test("records a reading only when it changed", () => {
    const written: SubscriptionUsage[] = [];
    const t = new SubscriptionUsageTracker("chatgpt-1", (u) => written.push(u));
    const w = [{ usedPercent: 20, windowMinutes: 10_080, resetsAt: NOW + H }];
    t.observe(w, NOW);
    t.observe(w.map((x) => ({ ...x })), NOW + 1);
    t.observe([{ ...w[0]!, usedPercent: 21 }], NOW + 2);
    t.observe([], NOW + 3);
    expect(written.map((u) => u.windows[0]!.usedPercent)).toEqual([20, 21]);
  });

  test("a spent quota waits for the most-used window's reset, recorded as spent; a stated reset stands in when none was seen", () => {
    const written: SubscriptionUsage[] = [];
    const t = new SubscriptionUsageTracker("claude-code:CLAUDE_CODE_OAUTH_TOKEN", (u) => written.push(u));
    t.observe(
      [
        { usedPercent: 40, windowMinutes: 300, resetsAt: NOW + H },
        { usedPercent: 97, windowMinutes: 10_080, resetsAt: NOW + 30 * H },
      ],
      NOW,
    );
    expect(t.quotaReset(NOW + 5)).toBe(NOW + 30 * H);
    expect(written.at(-1)!.windows.map((w) => w.usedPercent)).toEqual([40, 100]);

    const fresh = new SubscriptionUsageTracker("claude-code:CLAUDE_CODE_OAUTH_TOKEN", (u) => written.push(u));
    expect(fresh.quotaReset(NOW)).toBeUndefined();
    expect(fresh.quotaReset(NOW, NOW + 2 * H)).toBe(NOW + 2 * H);
    expect(fresh.current!.windows).toEqual([{ usedPercent: 100, windowMinutes: null, resetsAt: NOW + 2 * H }]);
    // A past reset is no wait at all.
    expect(new SubscriptionUsageTracker("l", () => {}).quotaReset(NOW, NOW - 1)).toBeUndefined();
  });

  test("a writer that throws never reaches the turn", () => {
    const t = new SubscriptionUsageTracker("l", () => {
      throw new Error("disk");
    });
    expect(() => t.observe([{ usedPercent: 1, windowMinutes: 300, resetsAt: NOW + H }], NOW)).not.toThrow();
    expect(t.freeplayHold(80, NOW)).toBeNull();
  });

  test("a stated reset wins over the reading's guess at the spent window", () => {
    // Five hours at 90% and a week at 50%: the guess would be the five-hour
    // window, an hour out; the CLI says 96 hours.
    const t = new SubscriptionUsageTracker("claude-code:CLAUDE_CODE_OAUTH_TOKEN", () => {});
    t.observe(
      [
        { usedPercent: 90, windowMinutes: 300, resetsAt: NOW + H },
        { usedPercent: 50, windowMinutes: 10_080, resetsAt: NOW + 100 * H },
      ],
      NOW,
    );
    expect(t.quotaReset(NOW, NOW + 96 * H)).toBe(NOW + 96 * H);
    expect(t.current!.windows.at(-1)).toEqual({ usedPercent: 100, windowMinutes: null, resetsAt: NOW + 96 * H });
    // The usage budget holds until then, not until the guessed hour.
    expect(usageHold(t.current, 100, NOW + 2 * H)?.until).toBe(NOW + 96 * H);
  });

  test("a seeded reading stands in for the run's own until it has one, and is not written", () => {
    const written: SubscriptionUsage[] = [];
    const t = new SubscriptionUsageTracker("chatgpt-1", (u) => written.push(u));
    t.seed({ credential: "chatgpt-1", observedAt: NOW - H, windows: [{ usedPercent: 96, windowMinutes: 10_080, resetsAt: NOW + 3 * H }] });
    t.seed({ credential: "chatgpt-2", observedAt: NOW, windows: [] });
    expect(written).toEqual([]);
    expect(t.quotaReset(NOW)).toBe(NOW + 3 * H);
    expect(written.at(-1)!.windows[0]!.usedPercent).toBe(100);
  });
});

describe("the seven-day ceiling", () => {
  test("every reading expires within seven days of being taken, whatever its reset says", () => {
    // A monthly window spent, its reset 30 days out.
    const monthly: SubscriptionUsage = { credential: "opencode-go", observedAt: NOW, windows: [{ usedPercent: 100, windowMinutes: null, resetsAt: NOW + 30 * 24 * H }] };
    expect(usageHold(monthly, 100, NOW + 6 * 24 * H)).not.toBeNull();
    expect(usageHold(monthly, 100, NOW + 8 * 24 * H)).toBeNull();
    // A reset mis-scaled (seconds × 1000 twice over) cannot hold the credential for good.
    const misScaled: SubscriptionUsage = { credential: "chatgpt-1", observedAt: NOW, windows: [{ usedPercent: 95, windowMinutes: 300, resetsAt: NOW * 1000 }] };
    expect(usageHold(misScaled, 80, NOW + H)!.until).toBe(NOW + SUBSCRIPTION_RESET_CEILING_MS);
    expect(usageHold(misScaled, 80, NOW + SUBSCRIPTION_RESET_CEILING_MS + 1)).toBeNull();
    expect(liveWindows(misScaled, NOW + 8 * 24 * H)).toEqual([]);
  });
});

describe("a per-model cap", () => {
  const scoped: SubscriptionUsage = {
    credential: "claude-1",
    observedAt: NOW,
    windows: [
      { usedPercent: 40, windowMinutes: 10_080, resetsAt: NOW + 50 * H },
      { usedPercent: 100, windowMinutes: 10_080, resetsAt: NOW + 50 * H, family: "opus" },
    ],
  };

  test("holds only its family's launches; a credential-wide window holds every one", () => {
    expect(usageHold(scoped, 80, NOW, "claude-opus-4-8")).not.toBeNull();
    expect(usageHold(scoped, 80, NOW, "opus")).not.toBeNull();
    expect(usageHold(scoped, 80, NOW, "sonnet")).toBeNull();
    expect(usageHold(scoped, 80, NOW, "claude-haiku-5-5")).toBeNull();
    // No model named: only the credential-wide windows bind.
    expect(usageHold(scoped, 80, NOW)).toBeNull();
    const wide: SubscriptionUsage = { ...scoped, windows: [{ usedPercent: 100, windowMinutes: 10_080, resetsAt: NOW + 50 * H }] };
    expect(usageHold(wide, 80, NOW, "sonnet")).not.toBeNull();
    expect(usageHold(wide, 80, NOW, "claude-opus-4-8")).not.toBeNull();
    expect(windowLabel(scoped.windows[1]!)).toBe("week opus");
  });

  test("a spent cap survives a newer reading that does not mention it, until it ends", () => {
    const newer: SubscriptionUsage = { credential: scoped.credential, observedAt: NOW + H, windows: [{ usedPercent: 45, windowMinutes: 10_080, resetsAt: NOW + 50 * H }] };
    const held = newestByCredential([newer, scoped]).get(scoped.credential)!;
    expect(held.observedAt).toBe(NOW + H);
    expect(held.windows.find((w) => w.family === "opus")?.usedPercent).toBe(100);
    expect(usageHold(held, 80, NOW + 2 * H, "opus")).not.toBeNull();
    expect(usageHold(held, 80, NOW + 2 * H, "sonnet")).toBeNull();
    // A newer reading that says the cap is back is believed.
    const cleared: SubscriptionUsage = { ...newer, windows: [...newer.windows, { usedPercent: 10, windowMinutes: 10_080, resetsAt: NOW + 50 * H, family: "opus" }] };
    expect(usageHold(newestByCredential([cleared, scoped]).get(scoped.credential), 80, NOW + 2 * H, "opus")).toBeNull();
    // The tracker keeps it across its own readings the same way.
    const t = new SubscriptionUsageTracker(scoped.credential, () => {});
    t.observe(scoped.windows, NOW);
    t.observe(newer.windows, NOW + H);
    expect(t.freeplayHold(80, NOW + 2 * H, "claude-opus-4-8")).not.toBeNull();
    expect(t.freeplayHold(80, NOW + 2 * H, "claude-sonnet-5")).toBeNull();
  });
});

describe("a refusal of one model family (QuotaScope)", () => {
  // The CLI's usage-credits refusal: rateLimitType seven_day_overage_included,
  // resetsAt 1796806800 (epoch s). The clock three days before it, inside the ceiling.
  const RESET = 1_796_806_800_000;
  const T = RESET - 3 * 24 * H;
  const scope = { family: "fable", windowMinutes: 10_080 };
  /** Another run's reading of the credential: five hours at 20%, the week at 57%, both credential-wide. */
  const seed: SubscriptionUsage = {
    credential: "claude-1",
    observedAt: T - H,
    windows: [
      { usedPercent: 20, windowMinutes: 300, resetsAt: T + 2 * H },
      { usedPercent: 57, windowMinutes: 10_080, resetsAt: T + 4 * 24 * H },
    ],
  };
  const tracker = (written: SubscriptionUsage[] = []): SubscriptionUsageTracker => {
    const t = new SubscriptionUsageTracker("claude-1", (u) => written.push(u));
    t.seed(seed);
    return t;
  };

  test("spends that family's window to the refusal's reset; the credential's windows stay as read", () => {
    const written: SubscriptionUsage[] = [];
    const t = tracker(written);
    expect(t.quotaReset(T, RESET, "claude-fable-5", scope)).toBe(RESET);
    const u = written.at(-1)!;
    expect(u.windows.filter((w) => w.family === undefined).map((w) => w.usedPercent)).toEqual([20, 57]);
    expect(u.windows.filter((w) => w.family !== undefined)).toEqual([{ usedPercent: 100, windowMinutes: 10_080, resetsAt: RESET, family: "fable" }]);
    // The refused family is held until the reset; every other family, and a launch naming none, is open.
    expect(usageHold(u, 100, T + H, "claude-fable-5")?.until).toBe(RESET);
    expect(usageHold(u, 80, T + H, "fable")).not.toBeNull();
    expect(usageHold(u, 80, T + H, "claude-opus-5-5")).toBeNull();
    expect(usageHold(u, 100, T + H)).toBeNull();
    expect(usageHold(u, 100, RESET + 1, "claude-fable-5")).toBeNull();
  });

  test("is carried across a later credential-wide reading from another run until its reset", () => {
    const written: SubscriptionUsage[] = [];
    tracker(written).quotaReset(T, RESET, "claude-fable-5", scope);
    const refused = written.at(-1)!;
    const later: SubscriptionUsage = { credential: "claude-1", observedAt: T + 2 * H, windows: [{ usedPercent: 58, windowMinutes: 10_080, resetsAt: T + 4 * 24 * H }] };
    const newest = newestByCredential([later, refused]).get("claude-1")!;
    expect(newest.observedAt).toBe(T + 2 * H);
    expect(usageHold(newest, 100, T + 3 * H, "claude-fable-5")?.until).toBe(RESET);
    expect(usageHold(newest, 80, T + 3 * H, "claude-opus-5-5")).toBeNull();
    expect(usageHold(newest, 100, RESET + 1, "claude-fable-5")).toBeNull();
    // And by a tracker that reads on after it.
    const t = tracker();
    t.quotaReset(T, RESET, "claude-fable-5", scope);
    t.observe(later.windows, T + 2 * H);
    expect(t.freeplayHold(100, T + 3 * H, "claude-fable-5")).not.toBeNull();
    expect(t.freeplayHold(80, T + 3 * H, "claude-opus-5-5")).toBeNull();
  });

  test("with no stated reset it never promotes a credential-wide window: the family's own window, else its length", () => {
    const written: SubscriptionUsage[] = [];
    const t = tracker(written);
    expect(t.quotaReset(T, undefined, "claude-fable-5", scope)).toBe(T + 7 * 24 * H);
    expect(written.at(-1)!.windows.filter((w) => w.usedPercent >= EXHAUSTED_PCT).map((w) => w.family)).toEqual(["fable"]);
    // A live window of that family already read gives the reset.
    const known = new SubscriptionUsageTracker("claude-1", () => {});
    known.seed({ ...seed, windows: [...seed.windows, { usedPercent: 90, windowMinutes: 10_080, resetsAt: T + 50 * H, family: "fable" }] });
    expect(known.quotaReset(T, undefined, "claude-fable-5", scope)).toBe(T + 50 * H);
    expect(known.current!.windows.filter((w) => w.family === "fable").map((w) => w.usedPercent)).toEqual([100]);
    // Neither a reset nor a length: nothing is recorded, and the pause falls back to the ladder.
    const blind: SubscriptionUsage[] = [];
    expect(tracker(blind).quotaReset(T, undefined, "claude-fable-5", { family: "fable", windowMinutes: null })).toBeUndefined();
    expect(blind).toEqual([]);
  });
});

describe("the operator's line", () => {
  test("leaves out a window that has already ended, as the gate does", () => {
    const old = NOW - 2 * 24 * H;
    const windows = [
      { usedPercent: 28, windowMinutes: 10_080, resetsAt: old },
      { usedPercent: 40, windowMinutes: 300, resetsAt: NOW + H },
    ];
    expect(describeWindows(windows, NOW - 3 * 24 * H, NOW)).toBe(`5h 40% (resets ${new Date(NOW + H).toISOString()})`);
    expect(describeWindows([windows[0]!], NOW - 3 * 24 * H, NOW)).toBe("");
    // Without a clock it describes the reading as taken.
    expect(describeWindows([windows[0]!], NOW - 3 * 24 * H)).toBe(`week 28% (resets ${new Date(old).toISOString()})`);
  });
});
