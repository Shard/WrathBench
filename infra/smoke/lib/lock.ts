/**
 * The locked-door smoke's verdicts (infra/smoke/locked-door.ts), kept apart
 * so they are checked without a live stack: what a lock's refusal must carry
 * (wrath-mcp/module/PROTOCOL.md, `409 locked`; the SDK's `interact` and
 * `castSpell` on it), and whether a door held its state over a watch.
 *
 * Results are read as plain data, so this holds whichever SDK the checkout
 * pins: one before the lock check reads every field as missing.
 */

/** What the door's lock takes, as the client's Lock.dbc row says and the module's `409 locked` body repeats. */
export type LockWant = { entry: number; keys: readonly number[]; lockpick?: number };

/** The fields of `interact`'s answer this reads. */
export type InteractAnswer = { ok?: unknown; status?: unknown; entry?: unknown; keys?: unknown; lockpick?: unknown; hint?: unknown; action?: unknown; key?: unknown };

export type LockVerdict = { ok: true } | { ok: false; problems: string[] };

const verdict = (problems: string[]): LockVerdict => (problems.length === 0 ? { ok: true } : { ok: false, problems });

/**
 * The sentence's shape, never its names: it says the object is locked,
 * names each key by item id and the lockpicking skill when the lock has
 * them, and ends saying nothing was sent. With no key carried it says so.
 */
export function hintProblems(hint: string, want: LockWant, carried: boolean): string[] {
  const problems: string[] = [];
  if (!hint.includes(" is locked")) problems.push(`the hint does not say the object is locked: ${hint}`);
  for (const k of want.keys) if (!hint.includes(`item ${k}`)) problems.push(`the hint does not name key item ${k}: ${hint}`);
  if (want.lockpick !== undefined && !hint.includes(`lockpicking ${want.lockpick}`)) problems.push(`the hint does not name lockpicking ${want.lockpick}: ${hint}`);
  if (want.keys.length > 0 && !carried && !hint.includes("which you do not carry")) problems.push(`the hint does not say the key is not carried: ${hint}`);
  if (!hint.endsWith("nothing was sent.")) problems.push(`the hint does not end saying nothing was sent: ${hint}`);
  return problems;
}

/** A keyless `interact` on a locked door: `locked`, the door's entry and what its lock takes, and the hint. */
export function judgeLockedInteract(r: InteractAnswer, want: LockWant): LockVerdict {
  const problems: string[] = [];
  if (r.ok !== false || r.status !== "locked") {
    problems.push(`answered ${String(r.status ?? (r.ok === true ? "ok" : "?"))}${r.action ? ` (${String(r.action)})` : ""}, want locked (anything else means a use was sent)`);
    return verdict(problems);
  }
  if (r.entry !== want.entry) problems.push(`entry ${String(r.entry)}, want ${want.entry}`);
  const keys = Array.isArray(r.keys) ? r.keys : undefined;
  if (!keys || keys.length !== want.keys.length || want.keys.some((k) => !keys.includes(k))) problems.push(`keys ${JSON.stringify(r.keys)}, want ${JSON.stringify(want.keys)}`);
  if (r.lockpick !== want.lockpick) problems.push(`lockpick ${String(r.lockpick)}, want ${String(want.lockpick)}`);
  if (typeof r.hint !== "string") problems.push("no hint");
  else problems.push(...hintProblems(r.hint, want, false));
  return verdict(problems);
}

/** An open-hand Opening spell cast at a door flagged locked: rejected as `castSpell locked`, the lock's hint after it. */
export function judgeLockedCast(thrown: unknown, want: LockWant): LockVerdict {
  if (thrown === undefined) return verdict(["the cast was not refused: the SDK sent it"]);
  const message = thrown instanceof Error ? thrown.message : String(thrown);
  const marker = "castSpell locked: ";
  const at = message.indexOf(marker);
  if (at < 0) return verdict([`refused, but not as locked: ${message}`]);
  return verdict(hintProblems(message.slice(at + marker.length), want, false));
}

/** A carried key's `interact`: the key's use sent at the door, `key` naming the key. */
export function judgeKeyInteract(r: InteractAnswer, key: number): LockVerdict {
  const problems: string[] = [];
  if (r.ok !== true) problems.push(`answered ${String(r.status ?? "?")}${typeof r.hint === "string" ? `: ${r.hint}` : ""}, want the key used`);
  else {
    if (r.action !== "use_item") problems.push(`action ${String(r.action)}, want use_item (the key at the door)`);
    if (r.key !== key) problems.push(`key ${String(r.key)}, want ${key}`);
  }
  return verdict(problems);
}

/** `GO_STATE_ACTIVE`, an open door; `GO_STATE_READY`, a shut one (the core's `GOState`). */
export const GO_STATE_OPEN = 0;
export const GO_STATE_SHUT = 1;

/** One reading of the door's `goState` over a watch, ms from its start; undefined when the door was not in view. */
export type DoorSample = { at: number; state: number | undefined };

/** Whether a watch saw the door shut throughout: every reading present and shut. */
export function heldShut(samples: readonly DoorSample[]): LockVerdict {
  if (samples.length === 0) return verdict(["no readings"]);
  const problems: string[] = [];
  const missing = samples.filter((s) => s.state === undefined).length;
  if (missing === samples.length) problems.push("the door was never in view");
  const open = samples.find((s) => s.state !== undefined && s.state !== GO_STATE_SHUT);
  if (open) problems.push(`the door read ${open.state} ${(open.at / 1000).toFixed(1)}s into the watch`);
  return verdict(problems);
}
