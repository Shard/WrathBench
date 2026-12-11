/**
 * A fan-out run directory (`<run>/sessions/<Character>/`, one session record
 * per character, no `session/`), written with the stack's own `SessionWriter`
 * from readings, for the tests of what the readers make of one. The
 * trajectory is the frozen v1 run's, renamed; the roster holds a token no
 * reader may ever serve (`FANOUT_ROSTER_TOKEN`).
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionWriter, type SessionCharacter } from "@wrathbench/mcp/record";
import { recordDrain, traceOfReading, type TraceReading } from "./v1-session";
import { V1P1_RUN, V1P1_SRC } from "./v1p1";

export const FANOUT_RUN = "fanout-probe";
/** In `roster.json` only: a body that carries it read a file nothing may read. */
export const FANOUT_ROSTER_TOKEN = "fanout-roster-token-0f0f0f0f0f0f";

interface FanoutCharacter {
  name: string;
  guid: string;
  readings: TraceReading[];
  /** Lines the character said, each a trace `state` row's `chat` event: `[ts, kind, text]`. */
  chat?: [number, "say" | "party" | "raid" | "yell" | "whisper" | "emote", string][];
}

export const FANOUT_CHARACTERS: FanoutCharacter[] = [
  { name: "Bravo", guid: "902", readings: [{ ts: 1762000300000, level: 3, xp: 120, map: 0, x: -9450, y: 70, z: 57, money: 40 }] },
  { name: "Alfa", guid: "901", readings: [{ ts: 1762000200000, level: 5, xp: 900, map: 0, x: -9460, y: 60, z: 57, money: 250 }] },
];

/**
 * Write a fan-out run under `runsDir/<runId>/`. `closed` closes every
 * character's session, as a finished run's are; `episode` stamps its launch
 * config with an episode id, which it has none of by default, and `driver`
 * replaces the frozen run's `stub`, which a public handle withholds anyway.
 * `tokens` gives each character its own roster token, by name, in the shape
 * the runner writes (`writeRoster`); without it the roster is the older shape
 * with one token for all. `live` leaves the frozen trajectory's termination
 * out, so the run reads as still going.
 */
export async function writeFanoutRun(
  runsDir: string,
  o: { runId?: string; characters?: FanoutCharacter[]; closed?: boolean; episode?: string; driver?: string; tokens?: Record<string, string>; live?: boolean } = {},
): Promise<string> {
  const runId = o.runId ?? FANOUT_RUN;
  const characters = o.characters ?? FANOUT_CHARACTERS;
  const dir = join(runsDir, runId);
  mkdirSync(dir, { recursive: true });
  const meta = JSON.parse(readFileSync(join(V1P1_SRC, "meta.json"), "utf8")) as { runId: string; config: Record<string, unknown> };
  meta.runId = runId;
  meta.config = {
    ...meta.config,
    runId,
    character: characters[0]?.name,
    account: "FANA",
    fanout: { characters: characters.length, accounts: characters.map((_, i) => `FAN${String.fromCharCode(65 + i)}`) },
    ...(o.episode === undefined ? {} : { episode: o.episode }),
    ...(o.driver === undefined ? {} : { driver: o.driver }),
  };
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta, null, 2));
  const trajectory = readFileSync(join(V1P1_SRC, "trajectory.jsonl"), "utf8").replaceAll(V1P1_RUN, runId);
  const lines = o.live === true ? trajectory.split("\n").filter((l) => !l.includes('"t":"termination"')).join("\n") : trajectory;
  writeFileSync(join(dir, "trajectory.jsonl"), lines);
  const roster =
    o.tokens === undefined
      ? { characters: characters.map((c) => ({ character: c.name, token: FANOUT_ROSTER_TOKEN })) }
      : characters.map((c, i) => ({ character: c.name, account: `FAN${String.fromCharCode(65 + i)}`, token: o.tokens![c.name] ?? FANOUT_ROSTER_TOKEN, in: false }));
  writeFileSync(join(dir, "roster.json"), JSON.stringify(roster), { mode: 0o600 });
  for (const [i, c] of characters.entries()) {
    const clock = { now: c.readings[0]?.ts ?? Date.now() };
    const character: SessionCharacter = { guid: c.guid, name: c.name, race: 1, class: 1 };
    const writer = new SessionWriter({ dir: join(dir, "sessions", c.name), id: `fa0f0f0f0f0f0f0${i}`, stack: { version: "0.0.0-test" }, now: () => clock.now, log: () => {} });
    writer.open();
    for (const r of c.readings) {
      clock.now = r.ts;
      const t = traceOfReading(r);
      writer.ingest(recordDrain({ trace: t.trace, dict: t.dict, character }));
    }
    for (const [ts, kind, text] of c.chat ?? []) {
      clock.now = ts;
      writer.ingest(recordDrain({ trace: [{ ts, kind: "state", data: { chat: [[kind, text]] } }], character }));
    }
    if (o.closed === true) await writer.close();
  }
  return dir;
}
