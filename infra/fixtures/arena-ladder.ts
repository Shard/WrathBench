/**
 * An arena ladder as a deployment running one would hold it, invented whole:
 * a pool in the config store, its match rows written by the row's own writer,
 * and two runs a match with a provider's charge on them, so the viewer reads
 * it as it would read real ones. Models, results and runs are all made up.
 *
 * It holds one of each thing the page has to show: an entrant that has won
 * every match, a pair whose only match is void and so owes it still, a void
 * that was replayed, a capped round the server named a winner in, a side that
 * stopped, a round only one side read, an entrant with no match yet, and two
 * entrants connected to nobody else; and, in a table of its own, a match of the
 * earlier format of three rounds.
 *
 * Two of its matches carry their six characters' session records
 * (`arena-traces.ts`), for the match replay: the five arenas, a
 * capped round, one read from one side only, a void one, characters that die
 * and one whose record stops in the middle of a round. A third is still being
 * played, as its job and its two runs leave one on disk: a round ruled and the
 * next being fought.
 *
 * For the arena route's tests and the screenshot rig's `?episode=arena`
 * (`dashboard-shots.ts`).
 */

import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ARENA_MATCH_VERSION, roundOf, writeArenaMatch, type ArenaColour, type ArenaMatch, type ArenaMatchSide, type ArenaReading, type RoundEnd } from "../../runner/src/arena-match";
import { ARENA_SIDE_FILE, type ArenaSideState } from "../../runner/src/arena-side";
import { ARENA_FORMAT, drawArenas } from "../../runner/src/arena-episode";
import { ARENA_MAP_IDS, ARENA_POOL_KEY } from "../../runner/src/arena-pool";
import { comparabilityOf } from "../../runner/src/comparability";
import { loadRunConfig } from "../../runner/src/config";
import { ConfigStore } from "../../runner/src/config-store";
import { ARENA_EPISODE_ID } from "../../runner/src/episodes";
import { arenaStateFile, writeArenaState } from "../arena-record";
import { TILED_MAPS } from "../../viewer/worldmap";
import { writeArenaSessions, type TracedRound } from "./arena-traces";
import { Trajectory } from "../../runner/src/trajectory";

const MIN = 60_000;
export const FX_ARENA_VERSION = "harness-1.0-300-gf1x7u4e5";
/** On every model, run and match id: what a sweep of the public site searches for. */
export const FX_ARENA_SENTINEL = "fxarena";

interface Entrant {
  name: string;
  model: string;
  effort?: string;
  /** In points: what its rounds are drawn from. */
  strength: number;
  /** Per run, as a provider would bill it; null leaves its runs unpriced. */
  usd: number | null;
}
const entrant = (id: string, strength: number, usd: number | null, effort?: string): Entrant => ({ name: `${FX_ARENA_SENTINEL}-${id}`, model: `${FX_ARENA_SENTINEL}/${id}`, ...(effort !== undefined ? { effort } : {}), strength, usd });

/** The pool, strongest first; the last has not played. */
const POOL: Entrant[] = [
  entrant("aurora-2", 420, 3.84, "high"),
  entrant("borealis-large", 190, 2.1),
  entrant("cirrus-5.1", 130, 0.62, "medium"),
  entrant("dune-pro", 40, 1.35),
  entrant("ember-flash", -20, 0.09),
  entrant("fjord-70b", -110, null),
  entrant("glade-mini", -190, 0.17, "low"),
  entrant("harbor-nano", -330, 0.04),
  entrant("islet-3", 0, 0.5),
];
/** Played each other once, before either was in a pool with anyone else. */
const APART: Entrant[] = [entrant("jetty-1", 60, 0.33), entrant("knoll-1", -60, 0.41)];

/** mulberry32: the same ladder every time. */
function generator(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ROSTER = [
  { member: "mage", role: "damage", race: 7, class: 8, spec: "frost" },
  { member: "priest", role: "healer", race: 1, class: 5, spec: "discipline" },
  { member: "rogue", role: "damage", race: 1, class: 4, spec: "combat" },
] as const;

export interface ArenaFixture {
  pool: string[];
  matchIds: string[];
  runIds: string[];
  /** The matches with session records. */
  replayable: { full: string; voided: string; playing: string };
}

export async function writeArenaFixture(runsDir: string, configDbPath: string, o: { now: number }): Promise<ArenaFixture> {
  const store = new ConfigStore(configDbPath, { env: {} });
  try {
    const roster = Object.fromEntries(POOL.map((e) => [e.name, { tier: "t0", model: e.model, ...(e.effort !== undefined ? { effort: e.effort } : {}), campaignOnly: true }]));
    if (store.isEmpty()) store.seed({ accounts: { pool: ["FXACCT"] }, roster, queue: [] }, { actor: "fixture" });
    else for (const [name, entry] of Object.entries(roster)) store.put(`roster/${name}`, entry, { actor: "fixture" });
    store.put(ARENA_POOL_KEY, { entrants: POOL.map((e) => e.name) }, { actor: "fixture" });
  } finally {
    store.close();
  }

  const rand = generator(0xa7e4a);
  const out: ArenaFixture = { pool: POOL.map((e) => e.name), matchIds: [], runIds: [], replayable: { full: "", voided: "", playing: "" } };
  let n = 0;

  const writeRun = async (runId: string, e: Entrant, startedAt: number, minutes: number, playing = false) => {
    const dir = join(runsDir, runId);
    mkdirSync(dir, { recursive: true });
    let clock = startedAt;
    const traj = new Trajectory(dir, { now: () => clock });
    const accounts = ROSTER.map((_, i) => `FXA${i + 1}`);
    const config = {
      ...loadRunConfig({ driver: "openai", account: "FXACCT", race: 1, class: 1, loop: "program", yield: true, model: e.model, ...(e.effort !== undefined ? { effort: e.effort } : {}), fanout: { characters: ROSTER.length, accounts } }),
      runId,
      token: "f1a7".repeat(16),
      runsDir,
    };
    const tuple = comparabilityOf(config, FX_ARENA_VERSION);
    await traj.writeMeta({ runId, harnessVersion: FX_ARENA_VERSION, startedAt, config, comparability: tuple });
    for (let turn = 1; turn <= 4; turn++) {
      clock = startedAt + turn * MIN;
      traj.append({ t: "request", turn, adapter: "stub", promptChars: 9000 });
      traj.append({ t: "response", turn, message: { role: "assistant", content: `Turn ${turn}.` }, usage: { prompt_tokens: 9000, completion_tokens: 400, ...(e.usd !== null ? { cost: (e.usd * (0.8 + 0.4 * rand())) / 4 } : {}) } });
    }
    clock = startedAt + minutes * MIN;
    if (!playing) await traj.setTermination(runId, "episode-limit" as never);
    traj.close();
    out.runIds.push(runId);
    // As the row's reader would find it in meta.json.
    return JSON.parse(JSON.stringify(tuple)) as ArenaMatch["sides"]["a"]["tuple"];
  };

  /** What happens to a round beyond its two sides playing it out. */
  type Twist = { round: number; end?: RoundEnd; onlyRead?: ArenaMatchSide; disagree?: true; serverSays?: ArenaMatchSide };
  const play = async (a: Entrant, b: Entrant, twist: { rounds?: Twist[]; void?: ArenaMatch["void"]; sweep?: true; traced?: { maps: number[]; leaves?: string }; playing?: true; former?: true } = {}) => {
    const k = n++;
    const id = `${FX_ARENA_SENTINEL}-m${String(k + 1).padStart(2, "0")}`;
    // One being played is a minute and a half into its second round.
    const startedAt = twist.playing === true ? o.now - 17.5 * MIN : o.now - (40 - k) * 55 * MIN;
    const names = (s: ArenaMatchSide) => ROSTER.map((m, i) => ({ ...m, character: `${s === "a" ? "Red" : "Blue"}${m.member}`, guid: String(1000 + k * 10 + (s === "a" ? 0 : 3) + i) }));
    const rosters = { a: names("a"), b: names("b") };
    const p = 1 / (1 + 10 ** ((b.strength - a.strength) / 400));
    const rounds: ArenaMatch["rounds"] = [];
    let at = startedAt + 11 * MIN;
    const tracedRounds: TracedRound[] = [];
    const format = { ...ARENA_FORMAT, ...(twist.former === true ? { rounds: 3 } : {}) };
    const arenas = twist.traced?.maps ?? drawArenas(ARENA_MAP_IDS, format.rounds, rand);
    for (let r = 1; r <= format.rounds; r++) {
      const t = twist.rounds?.find((x) => x.round === r);
      if (twist.void?.reason === "provider-refusal" && r > 1) break;
      if (twist.playing === true && r > 2) break;
      const minutes = t?.end === "cap" ? 5 : twist.playing === true ? 2 : 0.6 + 2.5 * rand();
      const colour: Record<ArenaMatchSide, ArenaColour> = rand() < 0.5 ? { a: "gold", b: "green" } : { a: "green", b: "gold" };
      const winner: ArenaMatchSide = t?.serverSays ?? (twist.sweep === true || rand() < p ? "a" : "b");
      const map = { id: arenas[r - 1]!, name: TILED_MAPS[arenas[r - 1]!]! };
      const stopped = t?.end !== undefined && t.end !== null && t.end !== "cap";
      const scoreboard = (["a", "b"] as const).flatMap((s) =>
        rosters[s].map((c) => ({
          guid: c.guid,
          name: c.character,
          colour: colour[s],
          killingBlows: s === winner && c.member === "rogue" ? 2 : s === winner && c.member === "mage" ? 1 : 0,
          damage: c.role === "healer" ? 900 : Math.round((s === winner ? 26_000 : 17_000) * (0.7 + 0.6 * rand())),
          healing: c.role === "healer" ? Math.round(31_000 * (0.6 + 0.8 * rand())) : 0,
        })),
      );
      const reading = (s: ArenaMatchSide): ArenaReading | null =>
        stopped || (t?.onlyRead !== undefined && t.onlyRead !== s)
          ? null
          : { colour: colour[s], winner: t?.disagree === true && s === "b" ? null : colour[winner], map, scoreboard: t?.onlyRead !== undefined ? scoreboard.filter((x) => x.colour === colour[s]) : scoreboard };
      rounds.push(roundOf(r, { a: reading("a"), b: reading("b") }, { enteredAt: stopped ? null : at - MIN, startedAt: stopped ? null : at, endedAt: stopped ? null : Math.round(at + minutes * MIN) }, t?.end ?? null));
      tracedRounds.push({ map: map.id, from: at, to: Math.round(at + minutes * MIN), first: colour.a === "gold" ? "a" : "b", winner: t?.end === "cap" ? null : winner });
      at = Math.round(at + (minutes + 3) * MIN);
      if (t?.disagree === true) break;
    }
    if (twist.playing === true) at = o.now;
    const sides = {} as ArenaMatch["sides"];
    for (const [s, e] of [["a", a], ["b", b]] as const) {
      const runId = `${id}-${e.name.slice(FX_ARENA_SENTINEL.length + 1)}`;
      sides[s] = { runId, entrant: e.name, model: e.model, platform: "openrouter", tuple: await writeRun(runId, e, startedAt, (at - startedAt) / MIN, twist.playing), roster: rosters[s] };
    }
    if (twist.traced !== undefined) {
      const { leaves } = twist.traced;
      await writeArenaSessions(runsDir, { rosters, runIds: { a: sides.a.runId, b: sides.b.runId }, startedAt, endedAt: at, rounds: tracedRounds, ...(leaves !== undefined ? { leaves } : {}) });
    }
    const row = {
      v: ARENA_MATCH_VERSION,
      id,
      episode: twist.former === true ? "arena" : ARENA_EPISODE_ID,
      startedAt,
      endedAt: at,
      format,
      ...(twist.former === true ? {} : { arenas }),
      staging: null,
      sides,
      rounds,
      void: twist.void ?? null,
    } satisfies ArenaMatch;
    if (twist.playing === true) {
      writeArenaState(runsDir, { ...row, rounds: rounds.slice(0, 1), void: { reason: "harness-fault", side: null, detail: "the match's job was gone before it ended" } });
      // Its beat, for as long as anything reads the fixture.
      utimesSync(join(runsDir, arenaStateFile(id)), new Date(o.now + 24 * 60 * MIN), new Date(o.now + 24 * 60 * MIN));
      for (const s of ["a", "b"] as const) {
        const side: ArenaSideState = {
          seq: 3,
          at: o.now,
          members: rosters[s].map((c) => ({ character: c.character, online: true, phase: "in_progress", stuck: null })),
          rounds: rounds.map((x, i) => ({ round: x.round, enteredAt: x.enteredAt, openedAt: x.startedAt, endedAt: i === 0 ? x.endedAt : null, colour: x.start![s], map: x.map, reading: i === 0 ? x.readings[s] : null })),
        };
        writeFileSync(join(runsDir, sides[s].runId, ARENA_SIDE_FILE), `${JSON.stringify(side)}\n`);
      }
      return id;
    }
    writeArenaMatch(runsDir, row);
    out.matchIds.push(id);
    return id;
  };

  await play(APART[0]!, APART[1]!);
  const played = POOL.slice(0, -1);
  const [aurora, borealis, cirrus, dune, ember, fjord, glade] = played as [Entrant, Entrant, Entrant, Entrant, Entrant, Entrant, Entrant];
  for (const [i, a] of played.entries()) {
    for (const b of played.slice(i + 1)) {
      if (a === aurora) await play(a, b, { sweep: true });
      else if (a === borealis && b === cirrus) {
        // Refused, then replayed; the replay has a capped round the server named a winner in.
        await play(a, b, { void: { reason: "provider-refusal", side: "b", detail: "429 from the provider" } });
        await play(a, b, { rounds: [{ round: 2, end: "cap", serverSays: "b" }] });
      } else if (a === dune && b === ember) await play(a, b, { rounds: [{ round: 1, serverSays: "b" }, { round: 2, end: { stopped: "a" } }, { round: 3, end: { stopped: "a" } }, { round: 4, end: { stopped: "a" } }, { round: 5, end: { stopped: "a" } }] });
      else if (a === cirrus && b === dune) out.replayable.full = await play(a, b, { traced: { maps: [562, 617, 618, 572, 559], leaves: "Redpriest" }, rounds: [{ round: 1, end: "cap" }, { round: 2, serverSays: "a" }, { round: 3, serverSays: "b", onlyRead: "b" }] });
      else if (a === fjord && b === glade) out.replayable.voided = await play(a, b, { traced: { maps: [559, 572, 617, 562, 618] }, rounds: [{ round: 3, disagree: true }], void: { reason: "harness-fault", side: null, detail: "round 3: the two sides read different results" } });
      else await play(a, b);
    }
  }
  await play(borealis, dune, { former: true });
  out.replayable.playing = await play(aurora, glade, { traced: { maps: [572, 559, 618, 562, 617] }, playing: true });
  return out;
}
