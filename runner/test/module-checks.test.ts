/**
 * The module checks (`module-checks.ts`): one good module and, for every
 * rule, a module that breaks only that rule. Synthetic throughout: invented
 * titles and names, no game text.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createSchema } from "@wrathbench/wiki/bundle";
import {
  checkModule,
  distinctiveWords,
  isIdName,
  loadRule,
  MODULE_CAPS,
  MODULE_RULES,
  readModuleDir,
  renderReport,
  sdkSurface,
  sdkSurfaceOf,
  staticRules,
  titleIndexFromBundle,
  titleIndexOf,
  scenarioWordsOf,
  type CheckContext,
  type ModuleCandidate,
  type ModuleRule,
  type ScenarioWords,
} from "../src/module-checks";
import { readModuleSuite, type ModuleSuite } from "../src/module-suite";
import { checkedIn } from "./fixtures/campaigns";
import { leadingComment, lex } from "../src/module-lex";
import { moduleDoc } from "./fixtures/module-store";
import { writeModuleDir } from "../src/modules";
import { tempDirs } from "./fixtures/temp-dirs";

const tempDir = tempDirs();

const MAIN = `// A test module. Routines:
//   play(args)  forever: look round, then wait a moment.
//   rest()      wait once.
import { look } from "./lib/look";

export async function play(args: { every?: number } = {}) {
  while (!signal.aborted) {
    look();
    await sleep(args.every ?? 100, { wake: false });
  }
}

export async function rest() {
  await sleep(10, { wake: false });
}
`;

const LOOK = `// What is in view.
export function look(): number {
  const all = state.units({ alive: true, type: "unit" }).filter((u) => u.reaction === "hostile");
  console.log(\`look: \${all.length} in view\`);
  return all.length;
}
`;

function good(files: Record<string, string> = {}, o: Partial<ModuleCandidate> = {}): ModuleCandidate {
  const all = { "main.ts": MAIN, "lib/look.ts": LOOK, ...files };
  return {
    files: Object.entries(all).map(([path, content]) => ({ path, content })),
    routines: ["play", "rest"],
    entry: { routine: "play", args: {} },
    ...o,
  };
}

/** The good module with one more file, `lib/extra.ts`, holding `code`. */
const withExtra = (code: string): ModuleCandidate => good({ "lib/extra.ts": `// extra\n${code}\n` });

const TITLES = titleIndexOf([
  ["Grumblethorn", "npc"],
  ["The Lost Spoon", "quest"],
  ["Mossvale", "zone"],
  ["Glimmer Bolt", "spell"],
  ["Teapot", "other"],
  ["Hostile", "other"],
  ...Array.from({ length: 20 }, (_, k) => [`Widget ${String.fromCharCode(65 + k)}`, "other"] as const),
]);

const SDK = sdkSurfaceOf(
  "| `castSpell` | `castSpell(spellId, targetGuid?: GuidOrUnit, options?): Promise<R>` |\n| `turnInQuest` | `turnInQuest(npcGuid: GuidOrUnit, questId, rewardIndex?, options?): Promise<R>` |\n",
  ['export type Reaction = "hostile" | "neutral" | "friendly";'],
);

const SCENARIOS: ScenarioWords[] = [
  { id: "glade-run", split: "heldout", fixture: "spoon-hollow", objective: "Carry the spoon to Brindlewick before the clock runs out." },
  { id: "slope-walk", split: "climb", objective: "Gain as many levels as you can." },
];

const CTX: CheckContext = { titles: TITLES, scenarios: SCENARIOS, sdk: SDK, skipLoad: true };

/** The rules a candidate fails, statically. */
const failing = (c: ModuleCandidate, ctx: CheckContext = CTX): ModuleRule[] => staticRules(c, ctx).filter((r) => !r.ok).map((r) => r.rule);
const reasonOf = (c: ModuleCandidate, rule: ModuleRule, ctx: CheckContext = CTX): string => staticRules(c, ctx).find((r) => r.rule === rule)?.reason ?? "";

describe("the token stream", () => {
  test("templates with substitutions to any depth, regex against division, comments", () => {
    const t = lex("const a = `x ${ {k: `in ${b / 2} ner`}.k } y` / 2; const r = /a\\/b[/]c/g.test(s); // \"no\"\n/* 'no' */ const q = 'it\\'s';");
    const strs = t.filter((x) => x.kind === "str").map((x) => x.value);
    const tpls = t.filter((x) => x.kind === "tpl").map((x) => x.value);
    expect(strs).toEqual(["it's"]);
    expect(tpls).toEqual(["x ", "in ", " ner", " y"]);
    expect(t.filter((x) => x.kind === "regex").map((x) => x.text)).toEqual(["/a\\/b[/]c/g"]);
    expect(t.filter((x) => x.kind === "punct" && x.text === "/").length).toBe(2);
  });

  test("numbers with their values and lines", () => {
    const t = lex("a\n= 0x1f + 1_000 + .5 + 2e3;");
    expect(t.filter((x) => x.kind === "num").map((x) => [x.value, x.line])).toEqual([
      [31, 2],
      [1000, 2],
      [0.5, 2],
      [2000, 2],
    ]);
  });

  test("the opening comment is the leading comment lines, and nothing after code", () => {
    expect(leadingComment("// one\n// two\n\n/* three */\ncode(); // not\n")).toBe("// one\n// two\n\n/* three */");
    expect(leadingComment("code();\n// late\n")).toBe("");
  });
});

describe("the good module", () => {
  test("passes every rule, the load included", async () => {
    const report = await checkModule(good(), { ...CTX, skipLoad: false, tickMs: 300 });
    expect(report.rules.map((r) => r.rule)).toEqual([...MODULE_RULES]);
    expect(report.rules.filter((r) => !r.ok)).toEqual([]);
    expect(report.passed).toBe(true);
    expect(report.notes).toEqual([]);
    expect(renderReport(report).split("\n")[0]).toStartWith("checks v1: passed");
  }, 30_000);

  test("its hash, when the manifest carries one, is checked", () => {
    const dir = tempDir("wrathbench-module-checks-");
    const c = good();
    // A module directory as bun wb modules export writes one (`writeModuleDir`), the layout readModuleDir reads.
    const seed = moduleDoc("tester", Object.fromEntries(c.files.map((f) => [f.path, f.content])), { entry: { routine: "play", args: {} } });
    const { candidate } = readModuleDir(writeModuleDir(dir, seed));
    expect(candidate.hash).toBe(seed.hash);
    // The fixture's manifest lists no routines; give it the good module's.
    expect(failing({ ...candidate, routines: ["play", "rest"] })).toEqual([]);
  });
});

describe("one bad module per rule", () => {
  test("files: too many, too long, a stray path, no main.ts", () => {
    expect(failing(good(Object.fromEntries(Array.from({ length: 5 }, (_, k) => [`lib/f${k}.ts`, "export const a = 1;\n"]))))).toEqual(["files"]);
    expect(reasonOf(good({ "lib/big.ts": `// big\nexport const s = "${"a".repeat(MODULE_CAPS.fileChars)}";\n` }), "files")).toContain("more than 6000");
    expect(failing(good({ "notes.md": "x" }))).toContain("files");
    expect(failing({ ...good(), files: good().files.filter((f) => f.path !== "main.ts") })).toContain("files");
  });

  test("files: over the round's target is a note, never a failure", async () => {
    const pad = `// pad\nexport const pad = ${JSON.stringify("p".repeat(MODULE_CAPS.targetChars / 2))};\n`;
    const report = await checkModule(good({ "lib/pad.ts": pad, "lib/pad2.ts": pad }), CTX);
    expect(report.passed).toBe(true);
    expect(report.notes[0]).toContain("over the 8000 target");
  });

  test("hash: files that changed after the manifest was written", () => {
    expect(failing(good({}, { hash: "0".repeat(64) }))).toEqual(["hash"]);
  });

  test("usage: no opening comment, or one too long", () => {
    expect(failing(good({ "main.ts": MAIN.replace(/^(\/\/.*\n)+/, "") }))).toEqual(["usage"]);
    expect(reasonOf(good({ "main.ts": `/* ${"u".repeat(MODULE_CAPS.usageChars)} */\n${MAIN}` }), "usage")).toContain("more than 1200");
  });

  test("exports: a routine the manifest lists that main.ts does not export, and an export it does not list", () => {
    expect(reasonOf(good({}, { routines: ["play", "rest", "flee"] }), "exports")).toContain("does not export flee");
    expect(reasonOf(good({ "main.ts": `${MAIN}export const SPEED = 3;\n` }), "exports")).toContain("exports SPEED");
  });

  test("entry: none, or not a routine", () => {
    expect(failing(good({}, { entry: null }))).toEqual(["entry"]);
    expect(reasonOf(good({}, { entry: { routine: "flee" } }), "entry")).toContain("flee is not one of the routines");
  });

  test("imports: a package, a path outside the module; a type-only import of the SDK is fine", () => {
    expect(failing(withExtra('import { readFileSync } from "node:fs";\nexport const r = readFileSync;'))).toEqual(["imports"]);
    expect(failing(withExtra('import { x } from "./missing";\nexport const y = x;'))).toEqual(["imports"]);
    expect(failing(withExtra('import type { UnitView } from "@wrathbench/sdk";\nexport const f = (u: UnitView) => u;'))).toEqual([]);
  });

  test("capability: each banned name, a dynamic import, a write to globalThis; members and keys are not free names", () => {
    for (const code of ['eval("1")', 'new Function("return 1")', 'await import("./lib/look")', "process.exit(0)", 'Bun.write("x", "y")', 'await fetch("http://x")', 'require("fs")', "globalThis.speed = 3", 'globalThis["k"] = 1', "Object.assign(globalThis, { k: 1 })", "globalThis.Bun"]) {
      expect(failing(withExtra(`export async function f() { ${code}; }`))).toEqual(["capability"]);
    }
    expect(failing(withExtra("export const o = { fetch: 1, process: 2 };\nexport const g = (a: { eval: number }) => a.eval + o.fetch + globalThis.length;"))).toEqual([]);
  });

  test("ids: up to the cap in id position passes, one more fails; other integers are not counted", () => {
    const ids = (n: number): string => Array.from({ length: n }, (_, k) => `if (q.questId === ${100 + k}) n++;`).join("\n");
    expect(failing(withExtra(`export function f(q: { questId: number }) { let n = 0;\n${ids(MODULE_CAPS.idLiterals)}\nreturn n; }`))).toEqual([]);
    expect(failing(withExtra(`export function f(q: { questId: number }) { let n = 0;\n${ids(MODULE_CAPS.idLiterals + 1)}\nreturn n; }`))).toEqual(["ids"]);
    // Each id shape: a key, a comparison either way round, an SDK parameter the reference names for an id.
    const shapes = ['sdk.castSpell(4242, "g")', "sdk.turnInQuest(g, 77)", "({ itemEntry: 5 })", "x.spellId !== 6", "7 == x.mapId", "({ area_id: 8 })", "({ zoneID: 9 })", "x.guid === 10", "({ id: 11 })"];
    const r = staticRules(withExtra(`export function f(x: any, g: string) {\n${shapes.join(";\n")};\n}`), CTX).find((y) => y.rule === "ids")!;
    expect(r.ok).toBe(false);
    expect(r.findings.map((f) => f.text)).toEqual([
      "castSpell(…4242…), its spellId",
      "turnInQuest(…77…), its questId",
      "itemEntry: 5",
      "spellId !== 6",
      "7 == mapId",
      "area_id: 8",
      "zoneID: 9",
    ].concat(["guid === 10", "id: 11"]));
    // Not ids: a reward index, a count, a non-id key, a name that only ends in the letters.
    expect(staticRules(withExtra("export function f(x: any, g: string) { sdk.turnInQuest(g, x.q, 0); const valid = 1; return { count: 3, valid: valid === 2, n: x.void === 4 }; }"), CTX).find((y) => y.rule === "ids")!.findings).toEqual([]);
  });

  test("coordinates: an object with numeric x and y, an array of three floats; computed ones are fine", () => {
    expect(failing(withExtra("export const spot = { x: -812.5, y: 41, z: 2 };"))).toEqual(["coordinates"]);
    expect(failing(withExtra("export const spot = [1.5, -2.25, 30.0];"))).toEqual(["coordinates"]);
    expect(failing(withExtra("export const p = (m: { x: number; y: number }) => ({ x: m.x + 1, y: m.y * 2 });\nexport const ints = [1, 2, 3];"))).toEqual([]);
  });

  test("location: a map, zone or area against a literal, either way round, or a switch on one", () => {
    expect(failing(withExtra("export const f = (p: any) => p.map === 0;"))).toEqual(["location"]);
    expect(failing(withExtra('export const f = (p: any) => "Mossvale" !== p.self.zone;'))).toEqual(["location", "names"]);
    expect(failing(withExtra("export const f = (p: any) => { switch (p.areaId) { case 3: return 1; } return 0; };"))).toEqual(["location"]);
    expect(failing(withExtra("export const f = (p: any, q: any) => p.map === q.map && [1].map((x) => x);"))).toEqual([]);
  });

  test("names: a creature's, a quest's or a zone's title, in any case or a template's text", () => {
    expect(failing(withExtra('export const who = "grumblethorn";'))).toEqual(["names"]);
    expect(failing(withExtra("export const q = `The Lost Spoon`;"))).toEqual(["names"]);
    expect(reasonOf(withExtra('export const at = ["Mossvale"];'), "names")).toContain('"Mossvale" (a zone)');
  });

  test("name-budget: up to the cap of other titles passes, one more fails; spells and SDK words are exempt", () => {
    const titles = (n: number): string => Array.from({ length: n }, (_, k) => JSON.stringify(`Widget ${String.fromCharCode(65 + k)}`)).join(", ");
    expect(failing(withExtra(`export const w = [${titles(MODULE_CAPS.nameBudget)}, "Glimmer Bolt", "hostile"];`))).toEqual([]);
    expect(failing(withExtra(`export const w = [${titles(MODULE_CAPS.nameBudget + 1)}];`))).toEqual(["name-budget"]);
    // A repeat is one title.
    expect(failing(withExtra(`export const w = [${titles(MODULE_CAPS.nameBudget)}, "widget a", "WIDGET A"];`))).toEqual([]);
  });

  test("names: with no bundle to read titles from, both name rules fail rather than pass blind", () => {
    expect(failing(good(), { ...CTX, titles: null })).toEqual(["names", "name-budget"]);
  });

  test("leakage: a scenario's id, its fixture, a proper noun of its objective; the reason never says which scenario", () => {
    expect(failing(withExtra('export const a = "run glade-run";'))).toEqual(["leakage"]);
    expect(failing(withExtra('export const a = "SPOON-HOLLOW";'))).toEqual(["leakage"]);
    const r = reasonOf(withExtra("export const a = `to Brindlewick now`;"), "leakage");
    expect(r).toContain('"to Brindlewick now"');
    expect(r).not.toContain("glade-run");
    // A hit on a held-out scenario's word only is withheld from the proposer; a climb's is not.
    const leak = (code: string, ctx: CheckContext = CTX) => staticRules(withExtra(code), ctx).find((x) => x.rule === "leakage")!;
    expect(leak('export const a = "spoon-hollow";').withheld).toBe(true);
    expect(leak('export const a = "slope-walk";').withheld).toBeUndefined();
    // A literal carrying a climb's word and a held-out one's is withheld all the same.
    expect(leak('export const a = "slope-walk by spoon-hollow";').withheld).toBe(true);
    const shared: CheckContext = { ...CTX, scenarios: [...SCENARIOS, { id: "glade-twin", split: "climb", fixture: "spoon-hollow" }] };
    expect(leak('export const a = "spoon-hollow";', shared).withheld).toBeUndefined();
    // Common words of an objective are not distinctive.
    expect(failing(withExtra('export const a = "gain levels before the clock";'))).toEqual([]);
    expect(distinctiveWords("Carry the spoon to Brindlewick. Then Rest at Oldmere Inn.")).toEqual(["Brindlewick", "Rest", "Oldmere"]);
  });

  test("character-names: a character key or a comparison with one", () => {
    expect(failing(withExtra('export const s = () => sdk.createSession({ character: "Qelvarin" });'))).toEqual(["character-names"]);
    expect(failing(withExtra('export const me = (x: any) => x.characterName === "Qelvarin";'))).toEqual(["character-names"]);
    expect(failing(withExtra('export const me = () => "Qelvarin" === state.self.name;'))).toEqual(["character-names"]);
    expect(failing(withExtra('export const u = (x: any) => x.name === "Qelvarin";'))).toEqual([]);
  });

  test("load: a module that does not compile, one that throws at its start, and routines the loader does not find", async () => {
    const broken = await loadRule(good({ "lib/look.ts": "export function look( {\n" }), { tickMs: 200 });
    expect(broken.ok).toBe(false);
    expect(broken.reason).toContain("does not load");
    const throws = await loadRule(good({ "main.ts": MAIN.replace("while (!signal.aborted) {", 'throw new Error("boom");\n  while (!signal.aborted) {') }), { tickMs: 300 });
    expect(throws.ok).toBe(false);
    expect(throws.reason).toContain("threw");
    expect(throws.reason).toContain("boom");
    // A plain const export is no routine: the loader names only async functions.
    const notRoutine = await loadRule(good({ "main.ts": MAIN.replace("export async function rest() {", "export const rest = 1;\nasync function unused() {") }), { tickMs: 200 });
    expect(notRoutine.ok).toBe(false);
    expect(notRoutine.reason).toContain("not the manifest's play, rest");
  }, 60_000);

  test("load: never run when the capability rule failed", async () => {
    const report = await checkModule(withExtra('export const r = () => eval("1");'), { ...CTX, skipLoad: false });
    expect(report.rules.find((r) => r.rule === "load")!.reason).toContain("not loaded");
  });
});

describe("what the rules read from", () => {
  test("a suite's scenario words: the id and split from the suite, the objective and fixture from the definition", () => {
    const r = readModuleSuite("ml@1");
    if ("error" in r) throw new Error(r.error);
    const words = scenarioWordsOf(r.suite, (ref) => checkedIn(ref));
    expect(words.map((w) => [w.id, w.split])).toEqual(r.suite.scenarios.map((s) => [s.id, s.split]));
    expect(words[0]!.objective).toBe(checkedIn(r.suite.scenarios[0]!.definition).objective!);
    expect(words[0]!.fixture).toBeUndefined();
    const staged = { objective: "Carry the spoon to Brindlewick.", start: { staged: "spoon-hollow", level: 5 } };
    const suite: ModuleSuite = { ...r.suite, scenarios: [{ ...r.suite.scenarios[0]!, id: "glade-run", definition: "staged@1", split: "heldout" }] };
    expect(scenarioWordsOf(suite, (ref) => (ref === "staged@1" ? staged : undefined))).toEqual([{ id: "glade-run", split: "heldout", fixture: "spoon-hollow", objective: "Carry the spoon to Brindlewick." }]);
    expect(scenarioWordsOf(suite, () => undefined)).toEqual([{ id: "glade-run", split: "heldout" }]);
  });

  test("id names are whole words at a name's end", () => {
    for (const n of ["id", "spellId", "questEntry", "mapID", "NPCId", "area_id", "ITEM_ENTRY", "guids"]) expect(isIdName(n)).toBe(true);
    for (const n of ["valid", "void", "paid", "rapid", "mapper", "identity", "amid"]) expect(isIdName(n)).toBe(false);
  });

  test("the pinned SDK: call parameters from its reference, and its own words from its types", () => {
    const s = sdkSurface();
    expect(s.params.get("castSpell")?.[0]).toBe("spellId");
    expect(s.params.get("turnInQuest")).toEqual(["npcGuid", "questId", "rewardIndex", "options"]);
    expect(s.vocabulary.has("hostile")).toBe(true);
  });

  test("a bundle's titles: npc and quest by their ids, zones by coordinates, spells by their opening, redirects by their target", () => {
    const db = new Database(":memory:");
    createSchema(db);
    const page = (id: number, title: string, text: string): void => {
      db.run("INSERT INTO pages (id, title, ns, text, text_len) VALUES (?, ?, 0, ?, ?)", [id, title, text, text.length]);
    };
    page(1, "Grumblethorn", "A grumpy invented creature.");
    page(2, "The Lost Spoon", "An invented errand.");
    page(3, "Glimmer Bolt", "Glimmer Bolt is an invented spell for tests.");
    page(4, "Teapot", "An invented vessel.");
    page(5, "Shiny Thing", "Use: an invented spell-like effect.");
    db.run("INSERT INTO page_ids (page_id, kind, id) VALUES (1, 'npc', 9001), (2, 'quest', 9002), (5, 'item', 9003)");
    db.run("INSERT INTO page_coords (page_id, zone, x, y, raw) VALUES (1, 'Mossvale', 1, 2, 'r')");
    db.run("INSERT INTO redirects (source, target, ns) VALUES ('Grumbles', 'Grumblethorn', 0), ('Kettle', 'Teapot', 0)");
    const idx = titleIndexFromBundle(db);
    expect(["grumblethorn", "THE LOST SPOON", "mossvale", "Glimmer Bolt", "teapot", "Shiny Thing", "grumbles", "kettle", "nothing"].map((t) => idx.kindOf(t))).toEqual([
      "npc",
      "quest",
      "zone",
      "spell",
      "other",
      "other",
      "npc",
      "other",
      undefined,
    ]);
  });
});
