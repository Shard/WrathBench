/**
 * `bun wb inspect audit` end to end but for the container: the host side reads
 * the token from meta.json (or a smoke's fingerprints from the smoke-session
 * ledger) and hands it on stdin to the committed perl reducer, run here over a
 * fixture audit directory that holds files of both namings, by fingerprint and,
 * from before fingerprints, by token. The token and the file names never reach
 * what is printed.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tokenFingerprint, tokenTag } from "@wrathbench/mcp/module-auth";
import { absence, type AuditArgs, fanoutStdin, parseArgs, rosterOf, run, runStdin, scrubAudit, smokeStdin } from "./inspect-audit";
import { SMOKE_SESSIONS_NAME, smokeFingerprints, smokeSessionsFile, smokeSubToken, smokeToken } from "./smoke/lib/session";
import { tempDirs } from "./temp-dirs";

const tmp = tempDirs();
const TOKEN = "c0ffee".repeat(10) + "abcd";
const OTHER = "beef".repeat(16);
const RUN = "run-audited";
// The smokes' tokens as the smokes spell them (infra/smoke/lib/session.ts).
const SMOKE_A = smokeToken("edge-drop", { id: "0f1e2d3c-4b5a-4968-8776-655443322110" });
const SMOKE_B = smokeSubToken(SMOKE_A, "create");
const GROUP_A = smokeToken("group", { role: "a", id: "b2c3d4e5-0000-4000-8000-0000000000aa" });
const GROUP_B = smokeToken("group", { role: "b", id: "b2c3d4e5-0000-4000-8000-0000000000bb" });
// A fan-out run's characters' tokens (its roster.json) and its meta.json's, which names no session.
const FANOUT = "run-fanout";
const ALFA = "a1fa".repeat(16);
const BRAVO = "b2a0".repeat(16);
const CHARLIE = "c4a3".repeat(16);
const DECOY = "dec0".repeat(16);
const DAY1 = Date.UTC(2030, 0, 1, 23, 59, 0);
const DAY2 = Date.UTC(2030, 0, 2, 0, 1, 0);
const hasPerl = Bun.which("perl") !== null;

// The module's naming: a file by the token's fingerprint, a record's session by its tag.
const fp = (token: string): string => tokenFingerprint(token);
function action(ts: number, token: string, payload: object): string {
  return JSON.stringify({ ts, session: tokenTag(token), kind: "action", payload });
}
function event(ts: number, token: string, seq: number, opcode: string, data: object): string {
  return JSON.stringify({ ts, session: tokenTag(token), kind: "event", payload: { seq, opcode, opcodeId: 65281, ts, data } });
}
// From before fingerprints: the file and the session field were the token.
function legacyAction(ts: number, token: string, payload: object): string {
  return JSON.stringify({ ts, session: token, kind: "action", payload });
}
function legacyEvent(ts: number, token: string, seq: number, opcode: string, data: object): string {
  return JSON.stringify({ ts, session: token, kind: "event", payload: { seq, opcode, opcodeId: 65281, ts, data } });
}
/** A smoke-session ledger line, as smokeToken writes it. */
const ledger = (smoke: string, token: string): string => JSON.stringify({ ts: DAY2, smoke, fingerprint: fp(token) });

function fixture(): { runsDir: string; auditDir: string } {
  const root = tmp("inspect-audit-");
  const runsDir = join(root, "runs");
  const auditDir = join(root, "audit");
  mkdirSync(join(runsDir, RUN), { recursive: true });
  mkdirSync(auditDir, { recursive: true });
  writeFileSync(join(runsDir, RUN, "meta.json"), JSON.stringify({ runId: RUN, config: { token: TOKEN, model: "test/model" } }));
  // A run across the upgrade: the undated file from before day files and a
  // day named by the token, then a day named by its fingerprint.
  writeFileSync(join(auditDir, `${TOKEN}.jsonl`), `${legacyAction(DAY1 - 60_000, TOKEN, { op: "move_to", x: 1, y: 2, z: 3 })}\n`);
  const day1 = [
    legacyAction(DAY1, TOKEN, { op: "move_to", x: 1, y: 2, z: 3 }),
    legacyAction(DAY1 + 1, TOKEN, { op: "move_path", moveId: 7, status: "ok", pointCount: 2 }),
    legacyEvent(DAY1 + 500, TOKEN, 1, "WB_MOVE_RESULT", { moveId: 7, status: "target_off_mesh", nearest: null, note: `echo ${TOKEN}` }),
  ];
  writeFileSync(join(auditDir, `${TOKEN}.2030-01-01.jsonl`), `${day1.join("\n")}\n`);
  const day2 = [
    action(DAY2, TOKEN, { op: "move_to", x: 4, y: 5, z: 6 }),
    event(DAY2 + 400, TOKEN, 2, "WB_MOVE_RESULT", { moveId: 8, status: "arrived", pos: { x: 4, y: 5, z: 6 } }),
    event(DAY2 + 900, TOKEN, 3, "SMSG_UPDATE_OBJECT", { blocks: 1, filler: "u".repeat(50_000) }),
    event(DAY2 + 1000, TOKEN, 4, "WB_MOVE_RESULT", { moveId: 9, status: "arrived", pos: { x: 7, y: 8, z: 9 } }),
  ];
  writeFileSync(join(auditDir, `${fp(TOKEN)}.2030-01-02.jsonl`), `${day2.join("\n")}\n`);
  // Another session's files: never counted, never read into what is printed.
  writeFileSync(join(auditDir, `${fp(OTHER)}.2030-01-02.jsonl`), `${action(DAY2, OTHER, { op: "move_to", x: 0, y: 0, z: 0 })}\n`);
  writeFileSync(join(auditDir, `${OTHER}.2030-01-01.jsonl`), `${legacyAction(DAY1, OTHER, { op: "move_to", x: 0, y: 0, z: 0 })}\n`);
  // A smoke's two sessions (its fixture create, then its run), interleaved in
  // time: the run's file named by its token, from before fingerprints, and the
  // create's by fingerprint.
  writeFileSync(
    join(auditDir, `${SMOKE_A}.2030-01-02.jsonl`),
    `${legacyAction(DAY2 + 10, SMOKE_A, { op: "move_edge_drop", moveId: 1, taken: false, reason: "no_edge" })}\n${legacyAction(DAY2 + 30, SMOKE_A, { op: "move_edge_drop", moveId: 3, taken: true, note: SMOKE_A })}\n`,
  );
  writeFileSync(join(auditDir, `${fp(SMOKE_B)}.2030-01-02.jsonl`), `${action(DAY2 + 20, SMOKE_B, { op: "move_edge_drop", moveId: 2, taken: false, reason: "climb" })}\n`);
  // A party smoke's session whose record names its sibling session's token.
  writeFileSync(join(auditDir, `${fp(GROUP_A)}.2030-01-02.jsonl`), `${action(DAY2, GROUP_A, { op: "party_invite", peer: GROUP_B, note: `echo ${GROUP_A}` })}\n`);
  writeFileSync(join(auditDir, `${fp(GROUP_B)}.2030-01-02.jsonl`), `${action(DAY2, GROUP_B, { op: "party_invite", peer: GROUP_A })}\n`);
  // What smokeToken and smokeSubToken recorded, as they record it on the runs
  // volume (under bun test they record nothing, so it is written here), with a
  // duplicate line and a torn one.
  const lines = [
    ledger("edge-drop", SMOKE_B),
    ledger("edge-drop", SMOKE_B),
    ledger("group-a", GROUP_A),
    ledger("group-b", GROUP_B),
    '{"ts":1,"smoke":"edge-dr',
  ];
  writeFileSync(join(runsDir, SMOKE_SESSIONS_NAME), `${lines.join("\n")}\n`);
  // A fan-out run: meta.json's token names no session (it has a file of its
  // own here, as if some other session had it, which is never read), and each
  // character's is in roster.json, as runner/src/fanout-run.ts writes it. Two
  // characters wrote, interleaved in time; Charlie never did.
  mkdirSync(join(runsDir, FANOUT), { recursive: true });
  writeFileSync(join(runsDir, FANOUT, "meta.json"), JSON.stringify({ runId: FANOUT, startedAt: DAY2, config: { token: DECOY, model: "test/model", fanout: { count: 3 } } }));
  const roster = [
    { character: "Alfa", account: "WBACCTALFA", token: ALFA, in: true },
    { character: "Bravo", account: "WBACCTBRAVO", token: BRAVO, in: true },
    { character: "Charlie", account: "WBACCTCHARLIE", token: CHARLIE, in: false },
  ];
  writeFileSync(join(runsDir, FANOUT, "roster.json"), `${JSON.stringify(roster, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(
    join(auditDir, `${fp(ALFA)}.2030-01-02.jsonl`),
    [action(DAY2 + 100, ALFA, { op: "move_to", x: 1, y: 1, z: 1 }), event(DAY2 + 300, ALFA, 1, "WB_MOVE_RESULT", { moveId: 1, status: "arrived" })].join("\n") + "\n",
  );
  writeFileSync(
    join(auditDir, `${fp(BRAVO)}.2030-01-02.jsonl`),
    [action(DAY2 + 200, BRAVO, { op: "party_invite", peer: ALFA, note: `echo ${BRAVO}` }), event(DAY2 + 400, BRAVO, 1, "WB_MOVE_RESULT", { moveId: 2, status: "target_off_mesh" })].join("\n") + "\n",
  );
  writeFileSync(join(auditDir, `${fp(DECOY)}.2030-01-02.jsonl`), `${action(DAY2 + 250, DECOY, { op: "decoy_op", note: "DECOYMARK" })}\n`);
  // A fan-out run whose roster is gone: its meta.json's token is no session's.
  mkdirSync(join(runsDir, `${FANOUT}-lost`), { recursive: true });
  writeFileSync(join(runsDir, `${FANOUT}-lost`, "meta.json"), JSON.stringify({ runId: `${FANOUT}-lost`, startedAt: DAY2, config: { token: DECOY, fanout: { count: 3 } } }));
  return { runsDir, auditDir };
}

async function inspect(argv: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { out: (l) => out.push(l), err: (l) => err.push(l), env: {} }, DAY2 + 60_000);
  return { code, out, err };
}

const F = fixture();
const offline = ["--audit-dir", F.auditDir, "--runs-dir", F.runsDir];

describe.skipIf(!hasPerl)("the reducer, over a fixture audit directory", () => {
  test("counts every record of the run's own files per kind, op or opcode, and status", async () => {
    const r = await inspect([RUN, ...offline]);
    expect(r.code).toBe(0);
    expect(r.out[0]).toContain("3 file(s)");
    expect(r.out[0]).toContain("8 records");
    const row = (re: RegExp): string | undefined => r.out.find((l) => re.test(l));
    expect(row(/^\s+3\s+action\s+move_to\s+-$/)).toBeDefined();
    expect(row(/^\s+2\s+event\s+WB_MOVE_RESULT\s+arrived$/)).toBeDefined();
    expect(row(/^\s+1\s+event\s+WB_MOVE_RESULT\s+target_off_mesh$/)).toBeDefined();
    expect(row(/^\s+1\s+action\s+move_path\s+ok$/)).toBeDefined();
  });

  test("--op and --status give the newest matching records, struck and capped", async () => {
    const r = await inspect([RUN, ...offline, "--op", "WB_MOVE_RESULT", "--last", "2"]);
    expect(r.code).toBe(0);
    expect(r.out[0]).toContain("3 record(s) match op WB_MOVE_RESULT");
    expect(r.out.length).toBe(3);
    expect(r.out[1]).toContain("moveId\":8");
    expect(r.out[2]).toContain("moveId\":9");
    const one = await inspect([RUN, ...offline, "--op", "WB_MOVE_RESULT", "--status", "target_off_mesh", "--width", "400"]);
    expect(one.out.length).toBe(2);
    expect(one.out[1]).toContain("[redacted]");
    const big = await inspect([RUN, ...offline, "--op", "SMSG_UPDATE_OBJECT"]);
    for (const l of big.out) expect(l.length).toBeLessThanOrEqual(200);
  });

  test("never prints the token or a file name, in any mode", async () => {
    for (const extra of [[], ["--op", "WB_MOVE_RESULT"], ["--op", "move_to", "--last", "50"], ["--op", "WB_MOVE_RESULT", "--status", "target_off_mesh"], ["--summary", "--op", "move_to"]]) {
      const r = await inspect([RUN, ...offline, ...extra]);
      const all = [...r.out, ...r.err].join("\n");
      expect(all).not.toContain(TOKEN);
      expect(all).not.toContain(TOKEN.slice(0, 24));
      expect(all).not.toContain(OTHER);
      expect(all).not.toContain(".jsonl");
    }
  });

  test("--smoke reads every session a smoke named, newest last across them, every token struck", async () => {
    const r = await inspect(["--smoke", "edge-drop", ...offline, "--op", "move_edge_drop", "--last", "2", "--width", "400"]);
    expect(r.code).toBe(0);
    expect(r.out[0]).toContain("audit smoke-edge-drop");
    expect(r.out[0]).toContain("3 record(s) match op move_edge_drop, of 3 in 2 file(s)");
    expect(r.out.length).toBe(3);
    expect(r.out[1]).toContain('"moveId":2');
    expect(r.out[1]).toContain('"reason":"climb"');
    expect(r.out[2]).toContain('"moveId":3');
    const all = [...r.out, ...r.err].join("\n");
    expect(all).not.toContain("0f1e2d3c");
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(".jsonl");
    // Another smoke's name reads none of these.
    const none = await inspect(["--smoke", "steep-replan", ...offline]);
    expect(none.out[0]).toContain("0 file(s)");
  });

  test("--smoke strikes every smoke token in a record, a sibling session's included", async () => {
    const r = await inspect(["--smoke", "group-a", ...offline, "--op", "party_invite", "--width", "400"]);
    expect(r.code).toBe(0);
    expect(r.out[0]).toContain("audit smoke-group-a");
    expect(r.out[0]).toContain("1 record(s) match op party_invite, of 1 in 1 file(s)");
    const all = [...r.out, ...r.err].join("\n");
    expect(all).not.toContain("b2c3d4e5");
    expect(all).not.toContain(GROUP_B);
    expect(r.out[1]).toContain('"peer":"[redacted]"');
    const summary = await inspect(["--smoke", "group-b", ...offline]);
    expect(summary.out[0]).toContain("audit smoke-group-b");
    expect(summary.out.join("\n")).not.toContain("b2c3d4e5");
  });

  test("a fan-out run reads every character's sessions from its roster, a line each, and tells a character that never wrote", async () => {
    const r = await inspect([FANOUT, ...offline]);
    expect(r.code).toBe(0);
    expect(r.out[0]).toContain(`audit ${FANOUT} (3 characters)`);
    expect(r.out[0]).toContain("2 file(s)");
    expect(r.out[0]).toContain("4 records");
    expect(r.out.find((l) => /^\s+Alfa\s+1 file\(s\)/.test(l))).toBeDefined();
    expect(r.out.find((l) => /^\s+Bravo\s+1 file\(s\)/.test(l))).toBeDefined();
    // The directory still holds a day from before the run began, so Charlie's were never written.
    expect(r.out.find((l) => /^\s+Charlie\s+no files: never written: .*2030-01-01, before 2030-01-02/.test(l))).toBeDefined();
    expect(r.out.find((l) => /^\s+1\s+event\s+WB_MOVE_RESULT\s+target_off_mesh$/.test(l))).toBeDefined();
    expect(r.out.join("\n")).not.toContain("decoy_op");
  });

  test("a fan-out run's records name their character, in time order across them", async () => {
    const r = await inspect([FANOUT, ...offline, "--op", "move_to,party_invite,WB_MOVE_RESULT", "--width", "400"]);
    expect(r.code).toBe(0);
    expect(r.out[0]).toContain("4 record(s) match");
    const records = r.out.filter((l) => /^\d\d-\d\d /.test(l));
    expect(records.map((l) => l.split(/\s{2,}/)[1])).toEqual(["Alfa", "Bravo", "Alfa", "Bravo"]);
    expect(records[1]).toContain('"peer":"[redacted]"');
    // In records mode only the character with no files gets a line.
    expect(r.out.filter((l) => /^\s+(Alfa|Bravo|Charlie)\s/.test(l))).toEqual([expect.stringMatching(/^\s+Charlie\s+no files: never written/)]);
  });

  test("<run-id>~<Name> and --character narrow to one character; a sibling's token in its records is struck", async () => {
    for (const argv of [[`${FANOUT}~Bravo`], [FANOUT, "--character", "Bravo"]]) {
      const r = await inspect([...argv, ...offline, "--op", "party_invite", "--width", "400"]);
      expect(r.code).toBe(0);
      expect(r.out[0]).toContain(`audit ${FANOUT}~Bravo:`);
      expect(r.out[0]).toContain("1 record(s) match op party_invite, of 2 in 1 file(s)");
      expect(r.out[1]).toContain('"peer":"[redacted]"');
      expect(r.out[1]).toContain('"note":"echo [redacted]"');
    }
    const charlie = await inspect([`${FANOUT}~Charlie`, ...offline]);
    expect(charlie.out[0]).toContain("0 file(s)");
    expect(charlie.out[1]).toMatch(/no audit files for this character's session: never written/);
    const unknown = await inspect([`${FANOUT}~Delta`, ...offline]);
    expect(unknown.code).toBe(1);
    expect(unknown.err.join("\n")).toContain("names Alfa, Bravo, Charlie");
    const both = await inspect([`${FANOUT}~Alfa`, "--character", "Bravo", ...offline]);
    expect(both.code).toBe(2);
    const single = await inspect([`${RUN}~Alfa`, ...offline]);
    expect(single.code).toBe(1);
    expect(single.err.join("\n")).toContain("no session token found for this character");
    const lost = await inspect([`${FANOUT}-lost`, ...offline]);
    expect(lost.code).toBe(1);
    expect(lost.err.join("\n")).toContain("no session token found for this run: it is a fan-out run");
    expect(lost.err.join("\n")).not.toContain(DECOY.slice(0, 24));
  });

  test("a fan-out run never prints a token, a fingerprint, an account or a file name, in any mode", async () => {
    const modes = [[FANOUT], [`${FANOUT}~Alfa`], [`${FANOUT}~Charlie`], [FANOUT, "--op", "party_invite", "--width", "2000"], [FANOUT, "--op", "WB_MOVE_RESULT", "--last", "50"], [FANOUT, "--summary", "--op", "move_to"], [`${FANOUT}~Delta`]];
    for (const extra of modes) {
      const r = await inspect([...extra, ...offline]);
      const all = [...r.out, ...r.err].join("\n");
      for (const t of [ALFA, BRAVO, CHARLIE, DECOY]) {
        expect(all).not.toContain(t.slice(0, 24));
        expect(all).not.toContain(fp(t));
      }
      expect(all).not.toContain("WBACCT");
      expect(all).not.toContain("DECOYMARK");
      expect(all).not.toContain(".jsonl");
    }
  });
});

describe("why a session has no files", () => {
  const base = parseArgs([RUN], 0) as AuditArgs;
  const day = (d: number): number => Date.UTC(2030, 0, d, 12);
  test("never written only when the directory still holds a day from before the run began", () => {
    expect(absence(base, "2030-01-01", { startedAt: day(3), endedAt: null })).toStartWith("never written:");
    expect(absence(base, "2030-01-03", { startedAt: day(3), endedAt: null })).not.toContain("never written:");
  });
  test("deleted by retention only when the run ended before the oldest day left", () => {
    expect(absence(base, "2030-01-05", { startedAt: day(1), endedAt: day(3) })).toStartWith("not present: deleted by retention");
    // Still going, or ended on or after it: nothing is proven.
    const open = absence(base, "2030-01-05", { startedAt: day(1), endedAt: null });
    expect(open).toContain("or it never wrote");
    expect(open).toContain("this run began 2030-01-01");
    expect(absence(base, "2030-01-05", { startedAt: day(1), endedAt: day(6) })).toContain("or it never wrote");
    expect(absence(base, null, { startedAt: day(1), endedAt: day(3) })).toContain("or never written");
  });
});

describe("the smoke-session ledger", () => {
  test("under bun test nothing is recorded, and the checkout's ledger never holds this file's tokens", () => {
    expect(process.env["NODE_ENV"]).toBe("test");
    expect(smokeSessionsFile()).toBeUndefined();
    expect(smokeSessionsFile({})).toEndWith(join("data", "runs", SMOKE_SESSIONS_NAME));
    const checkout = join(import.meta.dir, "..", "data", "runs", SMOKE_SESSIONS_NAME);
    const text = existsSync(checkout) ? readFileSync(checkout, "utf8") : "";
    for (const t of [SMOKE_A, SMOKE_B, GROUP_A, GROUP_B]) expect(text).not.toContain(fp(t));
  });

  test("smokeToken and smokeSubToken record the smoke's name and the fingerprint, never the token", () => {
    const file = join(tmp("smoke-ledger-"), SMOKE_SESSIONS_NAME);
    const before = process.env["WRATHBENCH_SMOKE_SESSIONS"];
    process.env["WRATHBENCH_SMOKE_SESSIONS"] = file;
    try {
      const a = smokeToken("swim", { role: "deep", suffix: "create" });
      const b = smokeSubToken(a, "del0");
      const elsewhere = smokeSubToken("run-token-not-minted-here-0000000000", "x");
      const text = readFileSync(file, "utf8");
      expect(text).not.toContain(a);
      expect(smokeFingerprints(text, "swim-deep")).toEqual([fp(a), fp(b)]);
      expect(text).not.toContain(fp(elsewhere));
      expect(a).toMatch(/^smoke-swim-deep-[0-9a-f]{8}-[0-9a-f-]+-create$/);
    } finally {
      if (before === undefined) delete process.env["WRATHBENCH_SMOKE_SESSIONS"];
      else process.env["WRATHBENCH_SMOKE_SESSIONS"] = before;
    }
  });
});

describe("the host side", () => {
  test("the token reaches the reducer on stdin only: its argv is the mode and filters", () => {
    const src = readFileSync(join(import.meta.dir, "inspect-audit.ts"), "utf8");
    expect(src).toContain("stdin: new TextEncoder().encode(`${stdin.join(\"\\n\")}\\n`)");
    // What goes on stdin: the token to strike and for its older files, then its fingerprint.
    expect(runStdin(TOKEN)).toEqual([`T ${TOKEN}`, `F ${TOKEN}`, `F ${tokenFingerprint(TOKEN)}`]);
    expect(smokeStdin("edge-drop", `${ledger("edge-drop", SMOKE_B)}\n${ledger("swim", SMOKE_A)}\n`)).toEqual(["M", "P smoke-edge-drop-", `F ${fp(SMOKE_B)}`]);
    // A fan-out read: every token to strike, the read characters' fingerprints in order.
    expect(fanoutStdin([{ token: BRAVO }], [ALFA, BRAVO])).toEqual(["M", `T ${ALFA}`, `T ${BRAVO}`, `F ${fp(BRAVO)}`]);
    expect(rosterOf(JSON.stringify([{ character: "Alfa", account: "x", token: ALFA }, { character: "../x", token: BRAVO }, { character: "Bravo", token: "" }]))).toEqual([{ character: "Alfa", token: ALFA }]);
    expect(rosterOf("{")).toEqual([]);
    const code = readFileSync(join(import.meta.dir, "inspect-audit.pl"), "utf8")
      .split("\n")
      .filter((l) => !/^\s*#/.test(l))
      .join("\n");
    expect(code).toContain("while (my $l = <STDIN>)");
    // No child process, so no command line that could carry a file name.
    expect(/\b(system|exec|qx|fork)\b|`|open\([^)]*\|/.test(code)).toBe(false);
  });

  test("scrubbing strikes the token and any session field", () => {
    const line = `{"ts":1,"session":"${OTHER}","kind":"event","payload":{"x":"${TOKEN}"}}`;
    const s = scrubAudit(line, TOKEN);
    expect(s).not.toContain(TOKEN);
    expect(s).not.toContain(OTHER);
  });

  test("arguments: a filter is a bare name, a run id stays in the runs directory, a smoke name is one", () => {
    expect(parseArgs([RUN, "--op", "move_to,face"], 0)).toMatchObject({ op: "move_to,face", summary: false });
    expect("error" in parseArgs([RUN, "--op", "a;b"], 0)).toBe(true);
    expect("error" in parseArgs(["../x"], 0)).toBe(true);
    expect(parseArgs(["--smoke", "edge-drop"], 0)).toMatchObject({ smoke: "edge-drop", runId: "smoke-edge-drop" });
    expect("error" in parseArgs(["--smoke", "Edge-1"], 0)).toBe(true);
  });
});
