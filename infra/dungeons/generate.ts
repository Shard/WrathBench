/**
 * The dungeon generator: from the pinned core's world SQL (its base dump and
 * updates) and the client's DBC and terrain grid, write each instance in
 * `overrides.ts` as a registry entry (`runner/dungeons/<id>.json`), the
 * scenario that stages its party (`infra/fixtures/scenarios/<staged>.json`)
 * and its probe definition from the one template (`runner/campaigns/<id>@<v>.json`,
 * version 1 unless its override names another),
 * plus the two static indexes that load them (`runner/dungeons/generated.ts`,
 * `infra/fixtures/dungeon-scenarios.ts`). Run by hand, never in the suite:
 *
 *   bun infra/dungeons/generate.ts                 # every instance in overrides.ts
 *   bun infra/dungeons/generate.ts gundrak nexus   # only those (the indexes still list all)
 *   bun infra/dungeons/generate.ts --check         # write nothing; exit 1 if any file would change
 *   bun infra/dungeons/generate.ts --entries       # only the entry check, over every registry entry; exit 1 if one fails
 *
 * `--core <dir>` (default `deps/azerothcore`) and `--client <dir>` (default
 * `data/client`) say where the sources are. Nothing it reads is committed;
 * what it writes is ids, coordinates and short proper names. It derives every
 * instance before it writes any file, and an instance it cannot derive fails
 * the whole run with the reason. A campaign file already on disk is never
 * rewritten with other content: a published version is never edited, so a
 * change to one is a new version, which its override names (`version`).
 *
 * The entry check (`entry-check.ts`) follows, on the server's navmesh, the one
 * plain move of the entrance trigger's centre each staged member makes (the
 * entry smoke's, and an agent's told the portal's coordinates), for every
 * registry entry, the hand-written ones too: from each staging spot, to the
 * centre and to the centre as the objective rounds it. A move that never
 * stands inside the trigger fails the entry (`path_incomplete`, off the mesh,
 * or ending outside); one that ends inside by less than half a yard is listed
 * as one only a smoke can vouch for. Every run prints it; `--entries` runs
 * only it and exits 1 on a failure. The generator places spots only where the
 * move enters, standing them on the floor under the door when the way out's
 * landing is not joined to it, so a generated entry that still fails is the
 * door's own (its run says so); a smoke after a release is the proof.
 * The route each move would walk is also held to the module's drop guard
 * (`route-guard.ts`), which the run compiles from the stack's module sources
 * and the core's Detour on first use (so it needs a C++ compiler): a route the
 * guard refuses fails the entry however it ends, one it passes by under a
 * yard is listed as `steep`, and the generator places spots only where the
 * guard passes the route by more.
 *
 * The hostile check (`hostiles.ts`, the world's spawns read by `spawns.ts`)
 * holds every registry entry's spots against the creatures that would attack
 * a member of the party's level standing there while it is staged: each
 * creature's aggro range by the core's rule, its wander or its patrol path,
 * and 5 yards' margin. The generator places spots only where they are clear,
 * searching up to 30 yards further out than it otherwise would; an entry
 * whose spots are still within reach fails `--check` unless its override
 * accepts its door's hostiles (`hostiles`). Every run prints it.
 *
 * The walk back after a wipe (`corpse-run.ts`) is judged for every derived
 * instance and printed: from the graveyard the core sends a ghost that died
 * inside to, over the navmesh to the door, in moves of at most 250 yards. An
 * entry whose walk back does not path says so in its registry note; it is
 * never a failure.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { campaignDefinitionSchema } from "../../runner/src/campaign-def";
import { DUNGEONS, dungeonByStaged, dungeonSchema, type Dungeon } from "../../runner/src/dungeons";
import { SCENARIOS, validateScenario, type Scenario } from "../fixtures/scenarios";
import { DeriveError, STAGED_RACES, derive, type Derived } from "./derive";
import { judgeSpot } from "./entry-check";
import { GUARD_MARGIN } from "./route-guard";
import { describeCorpseRun } from "./corpse-run";
import { loadDoorSources } from "./door-audit";
import { shutDoors, type ShutDoors } from "./doors";
import { describeThreat } from "./hostiles";
import type { Point, TriggerVolume } from "./geometry";
import { HOMEBINDS, OVERRIDES } from "./overrides";
import { loadSources, type Sources } from "./sources";

const r1 = (n: number) => Math.round(n * 10) / 10;

const ROOT = join(import.meta.dir, "..", "..");

/** A registry entry as the hand-written ones are laid out: one key a line, objects inline, one boss a line. */
export function formatRegistry(d: object): string {
  const inline = (v: unknown): string => JSON.stringify(v).replace(/([{,])"/g, "$1 \"").replace(/":/g, "\": ").replace(/}/g, " }").replace(/^\{ /, "{ ");
  const lines = Object.entries(d).map(([k, v]) => {
    if (Array.isArray(v) && v.every((x) => typeof x === "object")) return `  "${k}": [\n${v.map((x) => `    ${inline(x)}`).join(",\n")}\n  ]`;
    return `  "${k}": ${typeof v === "object" && v !== null ? inline(v) : JSON.stringify(v)}`;
  });
  return `{\n${lines.join(",\n")}\n}\n`;
}

const camel = (id: string) => id.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/** The registry's static index. */
export function registryIndex(ids: readonly string[]): string {
  return [
    "// Generated by infra/dungeons/generate.ts from infra/dungeons/overrides.ts; do not edit.",
    "// The registry entries the generator writes, in the overrides' order.",
    "",
    ...ids.map((id) => `import ${camel(id)} from "./${id}.json";`),
    ...(ids.length ? [""] : []),
    `export const GENERATED_DUNGEONS: readonly (readonly [string, unknown])[] = [${ids.length ? `\n${ids.map((id) => `  ["${id}", ${camel(id)}],`).join("\n")}\n` : ""}];`,
    "",
  ].join("\n");
}

/** The generated scenarios' static index, merged into `SCENARIOS`. */
export function scenarioIndex(names: readonly string[]): string {
  return [
    "// Generated by infra/dungeons/generate.ts from infra/dungeons/overrides.ts; do not edit.",
    "// The staging scenarios the generator writes, one a generated dungeon, merged into SCENARIOS (scenarios.ts).",
    "",
    'import type { Scenario } from "./scenarios";',
    ...names.map((n) => `import ${camel(n)} from "./scenarios/${n}.json";`),
    "",
    `export const DUNGEON_SCENARIOS = {${names.length ? `\n${names.map((n) => `  "${n}": ${camel(n)} as Scenario,`).join("\n")}\n` : ""}} as const satisfies Record<string, Scenario>;`,
    "",
  ].join("\n");
}

type Out = { path: string; text: string; campaign?: true };

function filesOf(d: Derived): Out[] {
  dungeonSchema.parse(d.dungeon);
  // A raid's party size is checked against its registry entry, which this build holds only once a first run has written it and the suite reads it (infra/dungeons-registry.test.ts parses every campaign file).
  if (dungeonByStaged(d.dungeon.staged) !== null) campaignDefinitionSchema.parse(d.campaign);
  validateScenario(d.scenario);
  return [
    { path: join("runner", "dungeons", `${d.dungeon.id}.json`), text: formatRegistry(d.dungeon) },
    { path: join("infra", "fixtures", "scenarios", `${d.dungeon.staged}.json`), text: `${JSON.stringify(d.scenario, null, 2)}\n` },
    { path: join("runner", "campaigns", `${d.campaign.id}@${d.campaign.version}.json`), text: `${JSON.stringify(d.campaign, null, 2)}\n`, campaign: true },
  ];
}

/** A registry entry's entrance as a volume. */
function doorOf(e: Dungeon["entrance"]): TriggerVolume {
  const at = { id: e.trigger, map: e.map, x: e.x, y: e.y, z: e.z };
  return "radius" in e ? { ...at, radius: e.radius } : { ...at, box: { length: e.box.length, width: e.box.width, height: e.box.height, yaw: e.box.orientation } };
}

/** `steep`: moves whose route the module's drop guard passes by under `GUARD_MARGIN` (`route-guard.ts`), a smoke's to vouch for. */
export type EntryReport = { id: string; staged: string; failed: string[]; edge: string[]; steep: string[]; spots: number };

/**
 * The entry check over registry entries: from each of the scenario's spots,
 * one plain move of the door's centre, and of the point the objective states
 * (the centre as `template.ts` rounds it, or the registry's `portal` where it
 * names one), judged on the navmesh (`judgeSpot`).
 */
export function checkEntries(sources: Sources, entries: readonly { dungeon: Dungeon; scenario: Scenario }[]): EntryReport[] {
  if (!sources.navGraph) throw new Error("the entry check needs the navmesh graph (loadSources)");
  return entries.map(({ dungeon: d, scenario }) => {
    const nav = sources.navGraph!(d.entrance.map);
    const guard = sources.routeGuard?.(d.entrance.map);
    const exact = doorOf(d.entrance);
    // The point the objective states: the registry's own where it names one (`portal`), else the centre rounded.
    const rounded = { ...exact, ...(d.portal ?? { x: Math.round(exact.x), y: Math.round(exact.y), z: Math.round(exact.z) }) };
    const spots: Point[] = scenario.partySpots ?? [scenario.position];
    const report: EntryReport = { id: d.id, staged: d.staged, failed: [], edge: [], steep: [], spots: spots.length };
    for (const [i, spot] of spots.entries()) {
      for (const [what, door] of [["centre", exact], ["rounded centre", rounded]] as const) {
        if (what === "rounded centre" && rounded.x === exact.x && rounded.y === exact.y && rounded.z === exact.z) continue;
        // The volume is the trigger's own; only the point moved to is rounded.
        const verdict = judgeSpot(nav, exact, spot, door, guard);
        const line = `spot ${i} (${spot.x}, ${spot.y}, ${spot.z}) to the ${what} (${r1(door.x)}, ${r1(door.y)}, ${r1(door.z)}): ${verdict.why}`;
        if (!verdict.ok) report.failed.push(line);
        else if (verdict.steep) report.steep.push(line);
        else if (!verdict.sure) report.edge.push(line);
      }
    }
    return report;
  });
}

export type HostileReport = { id: string; staged: string; level: number; flagged: string[]; accepted?: string };

/**
 * The hostile check over registry entries: each of the scenario's spots against the creatures that would attack a
 * member of the party's level standing there (`hostiles.ts`). An entry whose override accepts its door's hostiles
 * (`hostiles`) is listed, never failed.
 */
export function checkHostiles(sources: Sources, entries: readonly { dungeon: Dungeon; scenario: Scenario }[], accepted: (id: string) => string | undefined = () => undefined): HostileReport[] {
  if (!sources.threats) throw new Error("the hostile check needs the world's spawns (loadSources)");
  return entries.map(({ dungeon: d, scenario }) => {
    const spots = scenario.partySpots ?? [scenario.position];
    const flagged = spots.flatMap((p, i) => {
      const t = sources.threats!(p.map, d.level, STAGED_RACES, p);
      return t.length ? [`spot ${i} (${p.x}, ${p.y}, ${p.z}): ${t.map(describeThreat).join("; ")}`] : [];
    });
    const why = accepted(d.id);
    return { id: d.id, staged: d.staged, level: d.level, flagged, ...(why ? { accepted: why } : {}) };
  });
}

/** Prints the hostile check, an entry a line and each flagged spot under it; true when an entry not accepted is flagged. */
function printHostiles(reports: readonly HostileReport[], skipped: number): boolean {
  for (const r of reports) {
    if (!r.flagged.length) continue;
    console.log(`hostile ${r.accepted ? "accepted" : "FAIL"} ${r.id} (${r.staged}, level ${r.level}): ${r.flagged.length} spot(s) within reach of a creature that would attack a staged member${r.accepted ? ` (the overrides accept it: ${r.accepted})` : ""}`);
    for (const l of r.flagged) console.log(`    ${l}`);
  }
  const failed = reports.filter((r) => r.flagged.length && !r.accepted);
  const accepted = reports.filter((r) => r.flagged.length && r.accepted);
  console.log(
    `hostile check: ${reports.length - failed.length - accepted.length} of ${reports.length} clear, ${accepted.length} accepted${accepted.length ? ` (${accepted.map((r) => r.id).join(", ")})` : ""}, ${failed.length} fail${failed.length ? ` (${failed.map((r) => r.id).join(", ")})` : ""}${skipped ? `; ${skipped} spawn-table update(s) the reader passed over` : ""}`,
  );
  return failed.length > 0;
}

function scenarioOf(name: string): Scenario {
  const sc = (SCENARIOS as Record<string, Scenario>)[name];
  if (!sc) throw new Error(`no fixture scenario '${name}'`);
  return sc;
}

/** Prints the entry check, an entry a line and each distinct reason under it; true when any entry fails. */
function printEntries(reports: readonly EntryReport[]): boolean {
  const reasons = (lines: readonly string[]) => [...new Map(lines.map((l) => [l.replace(/\([^)]*\)/g, "()"), l])).values()];
  for (const r of reports) {
    const verdict = r.failed.length ? "FAIL" : r.steep.length ? "steep" : r.edge.length ? "edge" : "ok";
    const unsure = [
      ...(r.steep.length ? [`${r.steep.length} move(s) whose route the drop guard passes by under ${GUARD_MARGIN}y`] : []),
      ...(r.edge.length ? [`${r.edge.length} move(s) end inside the door by under half a yard`] : []),
    ];
    console.log(`entry ${verdict.padEnd(5)} ${r.id} (${r.staged}, ${r.spots} spots)${r.failed.length ? `: ${r.failed.length} move(s) never stand inside the door` : unsure.length ? `: ${unsure.join("; ")}, for a smoke to vouch for` : ""}`);
    for (const l of reasons([...r.failed, ...r.steep, ...r.edge])) console.log(`    ${l}`);
  }
  const failed = reports.filter((r) => r.failed.length);
  const steep = reports.filter((r) => !r.failed.length && r.steep.length);
  const edge = reports.filter((r) => !r.failed.length && !r.steep.length && r.edge.length);
  const ids = (rs: readonly EntryReport[]) => (rs.length ? ` (${rs.map((r) => r.id).join(", ")})` : "");
  console.log(`entry check: ${reports.length - failed.length - steep.length - edge.length} of ${reports.length} enter, ${steep.length} near the drop guard${ids(steep)}, ${edge.length} at the edge${ids(edge)}, ${failed.length} fail${ids(failed)}`);
  return failed.length > 0;
}

function parseArgs(argv: readonly string[]): { ids: string[]; core: string; client: string; check: boolean; entries: boolean } {
  const out = { ids: [] as string[], core: join(ROOT, "deps", "azerothcore"), client: join(ROOT, "data", "client"), check: false, entries: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--check") out.check = true;
    else if (a === "--entries") out.entries = true;
    else if (a === "--core" || a === "--client") {
      const v = argv[++i];
      if (!v) throw new Error(`${a} needs a directory`);
      out[a === "--core" ? "core" : "client"] = v;
    } else if (a.startsWith("--")) throw new Error(`unknown flag ${a}; usage: bun infra/dungeons/generate.ts [<id>...] [--check | --entries] [--core <dir>] [--client <dir>]`);
    else out.ids.push(a);
  }
  return out;
}

function main(argv: readonly string[]): number {
  const args = parseArgs(argv);
  const unknown = args.ids.filter((id) => !OVERRIDES.some((o) => o.id === id));
  if (unknown.length) {
    console.error(`generate: no override for ${unknown.join(", ")}; the instances are ${OVERRIDES.map((o) => o.id).join(", ")}`);
    return 2;
  }
  for (const [what, dir] of [["core", join(args.core, "data", "sql", "base", "db_world")], ["client", join(args.client, "dbc")]] as const) {
    if (!existsSync(dir)) {
      console.error(`generate: no ${dir}: point --${what} at ${what === "core" ? "the pinned AzerothCore checkout (git submodule update --init deps/azerothcore)" : "the server data directory with dbc/ and maps/"}`);
      return 2;
    }
  }
  const sources = loadSources(args.core, args.client);
  // The shut doors the navmesh is built without (doors.ts): the spots stand on the side of every one a player arrives on.
  const doorSources = loadDoorSources(args.core, args.client);
  const shut = new Map<number, ShutDoors>();
  sources.shutDoors = (map) => {
    if (!shut.has(map)) shut.set(map, shutDoors(sources.navGraph!(map), doorSources.doorsOn(map).doors));
    return shut.get(map)!;
  };
  if (args.entries) {
    const entries = DUNGEONS.filter((d) => args.ids.length === 0 || args.ids.includes(d.id)).map((d) => ({ dungeon: d, scenario: scenarioOf(d.staged) }));
    return printEntries(checkEntries(sources, entries)) ? 1 : 0;
  }
  const chosen = OVERRIDES.filter((o) => args.ids.length === 0 || args.ids.includes(o.id));
  const derived: Derived[] = [];
  const failures: string[] = [];
  for (const o of chosen) {
    try {
      derived.push(derive(o, sources, HOMEBINDS));
    } catch (e) {
      if (!(e instanceof DeriveError)) throw e;
      failures.push(e.message);
    }
  }
  if (failures.length) {
    for (const f of failures) console.error(`generate: ${f}`);
    console.error(`generate: ${failures.length} of ${chosen.length} could not be derived; nothing written`);
    return 1;
  }

  const outs: Out[] = [
    ...derived.flatMap(filesOf),
    { path: join("runner", "dungeons", "generated.ts"), text: registryIndex(OVERRIDES.map((o) => o.id)) },
    { path: join("infra", "fixtures", "dungeon-scenarios.ts"), text: scenarioIndex(OVERRIDES.map((o) => o.staged)) },
  ];
  const changed: Out[] = [];
  for (const f of outs) {
    const at = join(ROOT, f.path);
    const before = existsSync(at) ? readFileSync(at, "utf8") : null;
    if (before === f.text) continue;
    if (f.campaign && before !== null) {
      console.error(`generate: ${f.path} is already written with other content; a campaign version is never edited (a published one is the store's), so give its override a new version`);
      return 1;
    }
    changed.push(f);
  }
  for (const d of derived) {
    console.log(`${d.dungeon.id}: ${d.dungeon.name}, map ${d.dungeon.map}, ${d.dungeon.kind} of ${d.dungeon.size}, door ${d.dungeon.entrance.trigger}, way out ${d.dungeon.exit.trigger}, ${d.dungeon.bosses.length} bosses, end ${d.dungeon.end}, staged on ${d.dungeon.staged} at ${d.dungeon.level}`);
    for (const f of d.flags) console.log(`  - ${f}`);
    if (d.unvouched) console.log(`  ! no floor holds spots one plain move of the door's centre enters from: ${d.unvouched}`);
    if (d.hostile) console.log(`  ! ${d.hostile}`);
    const doors = OVERRIDES.find((o) => o.id === d.dungeon.id)?.doors;
    if (doors) console.log(`  doors accepted: the spots are placed without the approach's side of the shut doors (${doors})`);
    const portals = OVERRIDES.find((o) => o.id === d.dungeon.id)?.portals;
    if (portals) console.log(`  portals accepted: the spots are placed without holding the walk in clear of the other portals (${portals})`);
    if (d.corpse) console.log(`  corpse run: ${typeof d.corpse === "string" ? `not judged: ${d.corpse}` : describeCorpseRun(d.corpse.graveyard, d.dungeon.entrance, d.corpse.run, d.corpse.who)}`);
  }
  // The entry and hostile checks over what is now the registry: the derived entries as derived, every other as on disk.
  const fresh = new Map(derived.map((d) => [d.dungeon.id, { dungeon: d.dungeon, scenario: d.scenario }]));
  const now = DUNGEONS.filter((d) => args.ids.length === 0 || args.ids.includes(d.id)).map((d) => fresh.get(d.id) ?? { dungeon: d, scenario: scenarioOf(d.staged) });
  printEntries(checkEntries(sources, now));
  const hostileFails = printHostiles(checkHostiles(sources, now, (id) => OVERRIDES.find((o) => o.id === id)?.hostiles), sources.skippedSpawnUpdates?.() ?? 0);
  if (args.check) {
    for (const f of changed) console.log(`would change ${f.path}`);
    console.log(changed.length ? `${changed.length} file(s) would change` : "no change");
    return changed.length || hostileFails ? 1 : 0;
  }
  for (const f of changed) {
    mkdirSync(dirname(join(ROOT, f.path)), { recursive: true });
    writeFileSync(join(ROOT, f.path), f.text);
    console.log(`wrote ${f.path}`);
  }
  console.log(changed.length ? `${changed.length} file(s) written` : "no change");
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(main(Bun.argv.slice(2)));
  } catch (e) {
    console.error(`generate: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
