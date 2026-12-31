/**
 * A group's attempt as one thing, read together for the party page and the
 * group replay: a party of a run a member (docs/proposals/GROUP-PLAY.md §1), a
 * raid one agent drives, or a mix of the two. Each comes to the same list of
 * seats (`Seat`), a character and the run that drives it, and one view is
 * built from that (`viewOfSeats`).
 *
 * A raid's or a mix's seats are the viewer's own route's
 * (`/api/attempt/<id>`, private); what follows is a party's.
 *
 * Membership is the run's own stamp, `meta.config.party` (`runner/src/party.ts`),
 * as every row carries it (`ResultRun.party`): the party id is the attempt's
 * run-id stem, and runs group by that id, never by parsing a run id. The
 * member order and roles are the stamp's too, the leader first.
 *
 * Built in the browser from what both builds already serve, the way the
 * character page is (docs/PUBLIC-DASHBOARD.md, "The character page over a
 * bucket"): the unfiltered results listing names the members, and each
 * member's run detail carries its own records (`RunDetailResponse.party`, the
 * deaths and the level timeline). So the private viewer and the public bucket
 * run this one derivation, and there is no party route to keep in step.
 */

import type { Client, ResultRun, RunDetailResponse, TrackResponse } from "../api/client";
import type { AttemptResponse, AttemptSeatView, PartyInstanceMark, PartyMemberRefView, PartyWhereView, SeatRecordView } from "@viewer/api-types";
import { statusOf, type RunStatus } from "./runs";

/**
 * The bosses the members' run details say were killed (`RunDetailResponse.bosses`),
 * by creature entry: the viewer's boss rule, rank 3 or a dungeon's boss in
 * the registry (`runner/dungeons/`), so a party in any registered instance
 * has its own. Every creature in a five-man instance is rank 1, so the
 * entry, not the rank, says which is a boss. Ids only: the name a page shows
 * is the one the member's client was told.
 */
export function bossEntriesOf(details: Iterable<RunDetailResponse | null>): Set<number> {
  const out = new Set<number>();
  for (const d of details) for (const b of d?.bosses ?? []) if (b.entry !== null) out.add(b.entry);
  return out;
}

/**
 * The terminations that say a run reached its definition's end —
 * `END_REASONS` in `runner/src/end-conditions.ts`, spelled out because the
 * alias does not reach `runner/src` (dashboard/test/party.test.ts pins the
 * two). A party whose member ends on one ends the rest on the same reason.
 */
export const END_REASONS: ReadonlySet<string> = new Set(["level-target", "kill-target", "quest-target", "area-target", "spell-target", "taxi-target", "reach-target", "match-over"]);

/** A party's colours: one per member slot, as `--member-<n>` tokens and `member-<n>` classes; a ten-player raid's ten each its own. */
export const MEMBER_SLOTS = 10;

/** An arena match's seats are numbered past any party's, a side apart, and coloured from the side's own family. */
const MATCH_SEATS = 1000;
const SIDE_SEATS = 100;
export const SIDE_SLOTS = 3;

/** A match character's place, as `memberClass` colours it: its side, then its place in the side's roster. */
export function seatIndex(side: "a" | "b", slot: number): number {
  return MATCH_SEATS + (side === "a" ? 0 : SIDE_SEATS) + slot;
}

/** The seat a member index is, or null for a party's or a fan-out run's member. */
export function seatOf(index: number): { side: "a" | "b"; slot: number } | null {
  if (index < MATCH_SEATS) return null;
  const at = index - MATCH_SEATS;
  return { side: at < SIDE_SEATS ? "a" : "b", slot: at % SIDE_SEATS };
}

/** Every class `memberClass` gives, for a page that reads the colours up front. */
export function memberClasses(): string[] {
  return [
    ...Array.from({ length: MEMBER_SLOTS }, (_, i) => memberClass(i)),
    ...(["a", "b"] as const).flatMap((s) => Array.from({ length: SIDE_SLOTS }, (_, i) => memberClass(seatIndex(s, i)))),
  ];
}

export function matchReplayHref(id: string): string {
  return `/map?match=${encodeURIComponent(id)}`;
}

/** The class that colours a member's swatch, by its place in the party (0 is the leader). */
export function memberClass(index: number): string {
  const seat = seatOf(index);
  if (seat !== null) return `side-${seat.side}-${(seat.slot % SIDE_SLOTS) + 1}`;
  return `member-${(((index % MEMBER_SLOTS) + MEMBER_SLOTS) % MEMBER_SLOTS) + 1}`;
}

/** The CSS custom property a member's canvas colour is read from. */
export function memberToken(index: number): string {
  return `--${memberClass(index)}`;
}

export function partyHref(id: string): string {
  return `/party/${encodeURIComponent(id)}`;
}

/** What a group of `size` is called: the game's own two words. */
export function groupWord(size: number): "party" | "raid" {
  return size > 5 ? "raid" : "party";
}

/** A member's own page: its run's, opened on the character where the run drives several. */
export function memberHref(m: Pick<PartyMember, "runId" | "trackId" | "character">): string {
  return `/run/${encodeURIComponent(m.runId)}${m.trackId === m.runId ? "" : `?character=${encodeURIComponent(m.character)}`}`;
}

export function partyReplayHref(id: string): string {
  return `/map?party=${encodeURIComponent(id)}`;
}

/** `?party=` as one id, or undefined: a repeated or empty param is no party. */
export function partyParam(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** A row's place in its party, for ordering: the stamp's index, then the member id. */
function slotOf(r: Pick<ResultRun, "party">): number {
  return r.party?.index ?? Number.MAX_SAFE_INTEGER;
}

/** The rows of one party, in member order. */
function partyRowsOf(runs: readonly ResultRun[], id: string): ResultRun[] {
  return runs
    .filter((r) => r.party?.id === id)
    .sort((a, b) => slotOf(a) - slotOf(b) || a.party!.member.localeCompare(b.party!.member));
}

/**
 * A sorted listing with each party's rows brought together where its first
 * row stands, in member order — so a sort that puts five members started a
 * second apart in any order still reads as one block. Every other row keeps
 * its place, and nothing is added or dropped.
 */
export function groupParties<T extends Pick<ResultRun, "runId" | "party">>(rows: readonly T[]): T[] {
  const byParty = new Map<string, T[]>();
  for (const r of rows) {
    if (r.party === undefined) continue;
    const list = byParty.get(r.party.id);
    if (list === undefined) byParty.set(r.party.id, [r]);
    else list.push(r);
  }
  const placed = new Set<string>();
  const out: T[] = [];
  for (const r of rows) {
    if (r.party === undefined) {
      out.push(r);
      continue;
    }
    if (placed.has(r.party.id)) continue;
    placed.add(r.party.id);
    const members = byParty.get(r.party.id)!;
    out.push(...[...members].sort((a, b) => slotOf(a) - slotOf(b) || a.party!.member.localeCompare(b.party!.member)));
  }
  return out;
}

/** One member of the party as the page shows it. */
export interface PartyMember {
  member: string;
  role: string;
  runId: string;
  /** What its track is asked by: the run's id, or `<run-id>~<Character>` where the run drives several. */
  trackId: string;
  /** Why its seat is not filled, on an attempt whose seats are checked (`AttemptSeatView.problem`). */
  problem: AttemptSeatView["problem"] | null;
  character: string;
  /** Its place in the stamp's member order, the leader at 0; the colour slot. */
  index: number;
  /** The member's row, or null when the listing holds none (a launch that never wrote one). */
  row: ResultRun | null;
  status: RunStatus | null;
  level: number | null;
  xp: number | null;
  deaths: number | null;
  where: PartyWhereView | null;
  terminationReason: string | null;
  terminationDetail: string | null;
}

/** One line of the merged timeline. */
export type PartyEvent =
  | { kind: "death"; ts: number; member: string; map: number | null }
  | { kind: "enter" | "leave"; ts: number; member: string; map: number; from: number }
  | { kind: "kill"; ts: number; member: string | null; entry: number | null; name: string | null; boss: boolean; seenBy: string[] }
  | { kind: "level"; ts: number; member: string; level: number }
  | { kind: "chat"; ts: number; member: string; text: string }
  | { kind: "left"; ts: number; member: string }
  /** A run ending: its member's, or no one's where it drives several. */
  | { kind: "end"; ts: number; member: string | null; reason: string };

export type PartyEventKind = PartyEvent["kind"];

/** The party at the moment it was read. */
export interface PartyView {
  id: string;
  size: number;
  members: PartyMember[];
  /** The models that drive it, each once, in member order. */
  models: (string | null)[];
  harness: ResultRun["harness"];
  harnessVersion: string | null;
  campaign: string | null;
  cell: string | null;
  arm: string | null;
  campaignVersion: number | null;
  startedAt: number | null;
  /** The last member's end; null while any member is unterminated. */
  endedAt: number | null;
  /** Live while any member is; paused when one is and none is live; ended otherwise. */
  status: RunStatus;
  /**
   * How the attempt ended or paused: the first reason that is not the
   * party's own (`party-ended`, `party-paused`), and the member it was only
   * when exactly one member's was (else null: they all stopped that way).
   * Null while the party plays.
   */
  endedBy: { member: string | null; reason: string; detail: string | null } | null;
  /** The attempt ended on its definition's end (`END_REASONS`): the measurement it was launched for was taken. */
  reached: boolean;
  /** The bosses killed, by entry, in kill order (`bossEntriesOf`). */
  bosses: { entry: number; name: string | null; ts: number }[];
  events: PartyEvent[];
}

/** The member list: a member's own stamp where a detail carries one, else the rows'. */
function refsOf(rows: readonly ResultRun[], details: readonly (RunDetailResponse | null)[]): PartyMemberRefView[] {
  for (const d of details) if (d?.party !== undefined && d.party.members.length > 0) return d.party.members;
  return rows.map((r) => ({ member: r.party!.member, role: r.party!.role ?? "", runId: r.runId, character: "" }));
}

/**
 * The kills, one per victim: every member in range is told of the same kill,
 * so the victim guid is the key. The entry and the name are whichever member's
 * unit cache knew them; the killer is the member who landed the blow when one
 * of the five says it did.
 */
function mergedKills(parts: readonly { member: string; record: SeatRecordView }[], bosses: ReadonlySet<number>): Extract<PartyEvent, { kind: "kill" }>[] {
  const byVictim = new Map<string, Extract<PartyEvent, { kind: "kill" }>>();
  for (const { member, record } of parts) {
    for (const k of record.kills) {
      const have = byVictim.get(k.victimGuid);
      if (have === undefined) {
        byVictim.set(k.victimGuid, {
          kind: "kill",
          ts: k.ts,
          member: k.self ? member : null,
          entry: k.entry,
          name: k.name,
          boss: k.entry !== null && bosses.has(k.entry),
          seenBy: [member],
        });
        continue;
      }
      have.ts = Math.min(have.ts, k.ts);
      if (k.self) have.member = member;
      have.entry ??= k.entry;
      have.name ??= k.name;
      have.boss = have.entry !== null && bosses.has(have.entry);
      if (!have.seenBy.includes(member)) have.seenBy.push(member);
    }
  }
  return [...byVictim.values()];
}

/**
 * The map a member stood on at `ts`, by its instance transfers (oldest first):
 * the last transfer's destination, or before the first one the map it left.
 * Null for a member that made none.
 */
function mapAt(instances: readonly PartyInstanceMark[], ts: number): number | null {
  let map: number | null = instances[0]?.from ?? null;
  for (const i of instances) {
    if (i.ts > ts) break;
    map = i.map;
  }
  return map;
}

/**
 * The party from its rows (the unfiltered listing's, any order) and each
 * member's detail, keyed by run id; a member whose detail failed reads from
 * its row alone. Null when the listing holds no row of the party.
 */
export function partyViewOf(id: string, rows: readonly ResultRun[], details: ReadonlyMap<string, RunDetailResponse | null>): PartyView | null {
  const mine = partyRowsOf(rows, id);
  if (mine.length === 0) return null;
  const rowOf = new Map(mine.map((r) => [r.runId, r]));
  const seats = refsOf(mine, [...details.values()]).map((ref): Seat => {
    const row = rowOf.get(ref.runId) ?? null;
    const d = details.get(ref.runId) ?? null;
    return {
      ...ref,
      character: ref.character !== "" ? ref.character : (d?.run.character ?? ""),
      trackId: ref.runId,
      problem: null,
      row,
      level: d?.run.level ?? row?.maxLevel ?? null,
      xp: d?.run.xp ?? row?.xp ?? null,
      deaths: d?.deaths?.deaths ?? null,
      terminationDetail: d?.run.terminationDetail ?? null,
      levels: (d?.leveling?.marks ?? []).flatMap((l) => (l.from !== null && l.to > l.from ? [{ ts: l.ts, to: l.to }] : [])),
      record: d?.party ?? null,
    };
  });
  return viewOfSeats(id, mine[0]!.party!.size, seats, bossEntriesOf(details.values()));
}

/** A raid's or a mixed attempt's view: its seats as the viewer read them, each with its run's row. Null when the listing holds none of its runs. */
export function attemptViewOf(a: AttemptResponse, rows: readonly ResultRun[]): PartyView | null {
  const rowOf = new Map(rows.map((r) => [r.runId, r]));
  const seats = a.seats.map((s): Seat => ({ ...s, problem: s.problem ?? null, row: rowOf.get(s.runId) ?? null, deaths: s.problem === undefined ? s.record.deaths.length : null }));
  return seats.every((s) => s.row === null) ? null : viewOfSeats(a.id, seats.length, seats, new Set(a.bosses));
}

/** One seat, whichever way its attempt was read: the character, the run that drives it, and what the character recorded. */
interface Seat extends PartyMemberRefView, Pick<PartyMember, "trackId" | "problem" | "row" | "level" | "xp" | "deaths" | "terminationDetail"> {
  levels: readonly { ts: number; to: number }[];
  /** Null where nothing of it was served. */
  record: SeatRecordView | null;
}

function viewOfSeats(id: string, size: number, seats: readonly Seat[], bosses: ReadonlySet<number>): PartyView {
  /*
   * A place a member was never served a name for may be one another member
   * was: the zone and area names are the client's for an id, the same on all
   * five, so the party's own readings fill each other's gaps.
   */
  const zoneNames = new Map<number, string>();
  const areaNames = new Map<number, string>();
  for (const s of seats) {
    const w = s.record?.where;
    if (w == null) continue;
    if (w.zone !== null && w.zoneName !== null) zoneNames.set(w.zone, w.zoneName);
    if (w.area !== null && w.areaName !== null) areaNames.set(w.area, w.areaName);
  }
  const named = (w: PartyWhereView | null | undefined): PartyWhereView | null =>
    w == null
      ? null
      : {
          ...w,
          zoneName: w.zoneName ?? (w.zone === null ? null : (zoneNames.get(w.zone) ?? null)),
          areaName: w.areaName ?? (w.area === null ? null : (areaNames.get(w.area) ?? null)),
        };
  const members = seats.map(({ levels: _levels, record, ...s }, index): PartyMember => ({
    ...s,
    index,
    status: s.row === null ? null : statusOf(s.row),
    where: named(record?.where),
    terminationReason: s.row?.terminationReason ?? null,
  }));
  /** The attempt's runs, each once: a run that drives several seats ends once and is one model. */
  const runs = [...new Map(seats.flatMap((s) => (s.row === null ? [] : [[s.runId, s.row] as const]))).values()];

  const events: PartyEvent[] = [];
  const parts: { member: string; record: SeatRecordView }[] = [];
  for (const { member, levels, record } of seats) {
    for (const l of levels) events.push({ kind: "level", ts: l.ts, member, level: l.to });
    if (record === null) continue;
    parts.push({ member, record });
    // Its death times, on the map its own transfers put it on then.
    for (const ts of record.deaths) events.push({ kind: "death", ts, member, map: mapAt(record.instances, ts) });
    for (const i of record.instances) {
      events.push({ kind: i.event === "entered" ? "enter" : "leave", ts: i.ts, member, map: i.event === "entered" ? i.map : i.from, from: i.from });
    }
    for (const c of record.chat) events.push({ kind: "chat", ts: c.ts, member, text: c.text });
    for (const g of record.groups) if (g.event === "left") events.push({ kind: "left", ts: g.ts, member });
  }
  for (const r of runs) {
    if (r.endedAt == null || r.terminationReason === null) continue;
    const drives = seats.filter((s) => s.runId === r.runId);
    events.push({ kind: "end", ts: r.endedAt, member: drives.length === 1 ? drives[0]!.member : null, reason: r.terminationReason });
  }
  const kills = mergedKills(parts, bosses);
  events.push(...kills);
  // Oldest first; a tie keeps member order, so one instant reads leader first.
  const order = new Map(members.map((m) => [m.member, m.index]));
  events.sort((a, b) => a.ts - b.ts || (order.get(a.member ?? "") ?? 99) - (order.get(b.member ?? "") ?? 99));

  const lead = runs[0]!;
  const statuses = members.map((m) => m.status);
  const status: RunStatus = statuses.includes("live")
    ? "live"
    : statuses.includes("stalled")
      ? "stalled"
      : statuses.includes("paused")
        ? "paused"
        : "ended";
  const starts = runs.map((r) => r.startedAt).filter((t): t is number => t !== null);
  const ends = runs.map((r) => r.endedAt ?? null);
  /*
   * A member is named only where the record says one member's own verdict
   * ended the rest: exactly one terminated (or paused) on a reason that is
   * not the party's. Five stopped the same way at once (an operator's stop)
   * is the reason alone, with nobody to blame.
   */
  // A member ended on the reason another member's run reached carries that
  // member's name as its detail (`<member>: <reason>`, infra/party-fate.ts):
  // the party's end, not its own verdict.
  const inherited = (m: PartyMember): boolean =>
    m.terminationReason === "party-ended" ||
    members.some((o) => o.member !== m.member && m.terminationDetail === `${o.member}: ${m.terminationReason}`);
  const own = members.filter((m) => m.terminationReason !== null && !inherited(m));
  const pausedOwn = members.filter((m) => m.row?.pauseReason != null && m.row.pauseReason !== "party-paused");
  const verdictOf = (list: PartyMember[], reasonOf: (m: PartyMember) => string, detailOf: (m: PartyMember) => string | null): PartyView["endedBy"] => {
    if (list.length === 0) return null;
    const first = [...list].sort((a, b) => (a.row?.endedAt ?? Infinity) - (b.row?.endedAt ?? Infinity))[0]!;
    return { member: list.length === 1 ? first.member : null, reason: reasonOf(first), detail: detailOf(first) };
  };
  const endedBy =
    status === "live"
      ? null
      : (verdictOf(own, (m) => m.terminationReason!, (m) => m.terminationDetail) ??
        verdictOf(pausedOwn, (m) => m.row!.pauseReason!, () => null));
  return {
    id,
    size,
    members,
    models: [...new Set(runs.map((r) => r.model))],
    harness: lead.harness,
    harnessVersion: lead.harnessVersion,
    campaign: lead.campaign,
    cell: lead.cell,
    arm: lead.arm ?? null,
    campaignVersion: lead.campaignVersion ?? null,
    startedAt: starts.length === 0 ? null : Math.min(...starts),
    endedAt: status === "live" || ends.some((e) => e === null) ? null : Math.max(...(ends as number[])),
    status,
    endedBy,
    reached: status === "ended" && endedBy !== null && END_REASONS.has(endedBy.reason),
    bosses: kills
      .filter((k) => k.boss)
      .sort((a, b) => a.ts - b.ts)
      .map((k) => ({ entry: k.entry!, name: k.name, ts: k.ts })),
    events,
  };
}

/**
 * Whether the party page has anything still moving: the party is live. A party
 * the listing does not hold (`null`) has nothing to watch either, until one
 * appears, which the idle period covers.
 */
export function partyIsLive(view: PartyView | null): boolean {
  return view !== null && view.status === "live";
}

/**
 * Fetch and assemble one party: the unfiltered listing for its members, then
 * each member's detail. A member's detail that fails leaves that member to its
 * row; a party the listing does not hold is a 404 from the caller's view.
 */
export async function loadParty(client: Pick<Client, "results" | "run" | "attempt">, id: string): Promise<PartyView | null> {
  const listing = await client.results("all", true, "all");
  const rows = partyRowsOf(listing.runs, id);
  if (rows.length === 0) {
    const attempt = await client.attempt(id);
    return attempt === null ? null : attemptViewOf(attempt, listing.runs);
  }
  const details = new Map<string, RunDetailResponse | null>();
  await Promise.all(
    rows.map(async (r) => {
      details.set(r.runId, await client.run(r.runId).catch(() => null));
    }),
  );
  // A member the listing has no row for is named by the others' stamps; fetch it too.
  const named = refsOf(rows, [...details.values()]).map((m) => m.runId).filter((runId) => !details.has(runId));
  await Promise.all(
    named.map(async (runId) => {
      details.set(runId, await client.run(runId).catch(() => null));
    }),
  );
  return partyViewOf(id, listing.runs, details);
}

/**
 * What a party's transport steps and scrubs over: every member's 60 s points
 * on one clock, under the party's own key, so the play bar, the step keys and
 * the cursor memory treat the attempt as the one replay it is. No pip is
 * drawn from it; each member's own track places that member.
 */
export function groupTrack(id: string, tracks: readonly TrackResponse[]): TrackResponse {
  const first = tracks[0];
  return {
    runId: `party:${id}`,
    characterName: null,
    model: first?.model ?? null,
    harnessVersion: first?.harnessVersion ?? null,
    points: tracks.flatMap((t) => t.points).sort((a, b) => a.ts - b.ts),
  };
}

/** A group's replay, a party's or a raid's: what the map draws, lists and links to. */
export interface GroupReplay {
  id: string;
  word: "party" | "raid";
  /** Its page: the party page, or its run's where the build has no more of it (`/api/attempt` is private). */
  href: string;
  /** In member order. A member whose track failed is left out. */
  tracks: readonly TrackResponse[];
  /** Each track's place in the group, which is its colour. */
  index: ReadonlyMap<string, number>;
  /** The class of each member whose own row says it, by track. */
  classes: ReadonlyMap<string, number>;
  /** What the transport steps over and the cursor is remembered under. */
  play: TrackResponse;
}

type TrackClient = Pick<Client, "track" | "attempt">;

async function tracksOf(client: TrackClient, id: string, ids: readonly string[]): Promise<TrackResponse[]> {
  const got = await Promise.all(ids.map((t) => client.track(t).catch(() => null)));
  const tracks = got.filter((t) => t !== null);
  if (tracks.length === 0) throw new Error(`no member of ${id} has a track`);
  return tracks;
}

/** `/map?party=<id>`: whatever `loadParty` names, each member's track at once. */
export async function loadGroupReplay(client: TrackClient & Pick<Client, "results" | "run">, id: string): Promise<GroupReplay> {
  const view = await loadParty(client, id);
  if (view === null) throw new Error(`no such party: ${id}`);
  const tracks = await tracksOf(client, id, view.members.map((m) => m.trackId));
  return {
    id,
    word: groupWord(view.size),
    href: partyHref(id),
    tracks,
    index: new Map(view.members.map((m) => [m.trackId, m.index])),
    classes: new Map(view.members.flatMap((m) => (m.trackId === m.runId && typeof m.row?.class === "number" ? [[m.trackId, m.row.class] as const] : []))),
    play: groupTrack(id, tracks),
  };
}

/**
 * `/map?run=<id>` of a run that drives several characters, off the list its
 * own track carries, so the public site has it too. The seats' order, and so
 * the colours, are the party page's where the viewer serves them. The cursor
 * is remembered as the run's.
 */
export async function groupReplayOfRun(client: TrackClient, id: string, characters: readonly { id: string }[]): Promise<GroupReplay> {
  const [attempt, got] = await Promise.all([client.attempt(id).catch(() => null), tracksOf(client, id, characters.map((c) => c.id))]);
  const order = attempt?.seats.map((s) => s.trackId) ?? characters.map((c) => c.id);
  const place = (t: TrackResponse): number => (order.includes(t.runId) ? order.indexOf(t.runId) : order.length);
  const tracks = [...got].sort((a, b) => place(a) - place(b));
  return {
    id,
    word: groupWord(characters.length),
    href: attempt === null ? `/run/${encodeURIComponent(id)}` : partyHref(id),
    tracks,
    index: new Map(order.map((t, i) => [t, i])),
    classes: new Map(),
    play: { ...groupTrack(id, tracks), runId: id },
  };
}

/**
 * Where a member last was, as one label: the map, then the zone and the area
 * where the client was served a name for them and it says something the one
 * before it did not. The ids are `whereIds`, for the hover.
 */
export function whereLabel(w: PartyWhereView | null, mapName: (map: number) => string): string {
  if (w === null) return "—";
  const parts = [w.map === null ? null : mapName(w.map), w.zoneName, w.areaName].filter((p): p is string => p !== null && p !== "");
  const out: string[] = [];
  for (const p of parts) if (out[out.length - 1] !== p) out.push(p);
  return out.length === 0 ? "—" : out.join(" · ");
}

export function whereIds(w: PartyWhereView): string {
  return `map ${w.map ?? "—"} · zone ${w.zone ?? "—"} · area ${w.area ?? "—"}`;
}

/** The member a timeline line belongs to, by id. */
export function memberOf(view: Pick<PartyView, "members">, member: string | null): PartyMember | undefined {
  return member === null ? undefined : view.members.find((m) => m.member === member);
}
