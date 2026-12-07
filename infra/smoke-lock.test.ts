/**
 * The locked-door smoke's verdicts (infra/smoke/lib/lock.ts), against
 * hand-written answers: the shape a lock's refusal carries
 * (wrath-mcp/module/PROTOCOL.md, `409 locked`), and the failures a stack
 * before the lock check would show. Names and ids are invented.
 */
import { describe, expect, test } from "bun:test";
import { heldShut, judgeAlreadyOpen, judgeKeyInteract, judgeKeyring, judgeLockedCast, judgeLockedInteract } from "./smoke/lib/lock";

const want = { entry: 40124, keys: [55601], lockpick: 175 };
const hint = '"Vault Door" is locked: it opens only to its key, item 55601, which you do not carry, or to lockpicking 175 (Pick Lock cast at it); nothing was sent.';
const refused = { ok: false, status: "locked", entry: 40124, keys: [55601], lockpick: 175, hint };

describe("judgeLockedInteract", () => {
  test("locked, the lock's needs and the hint: passes", () => {
    expect(judgeLockedInteract(refused, want)).toEqual({ ok: true });
  });

  test("a plain use sent (the bypass) fails, saying so", () => {
    expect(judgeLockedInteract({ ok: true, action: "interact" }, want)).toEqual({
      ok: false,
      problems: ["answered ok (interact), want locked (anything else means a use was sent)"],
    });
  });

  test("wrong needs and a hint missing its parts are each named", () => {
    const v = judgeLockedInteract({ ...refused, keys: [], lockpick: undefined, hint: '"Vault Door" is locked.' }, want);
    expect(!v.ok && v.problems).toEqual([
      "keys [], want [55601]",
      "lockpick undefined, want 175",
      'the hint does not name key item 55601: "Vault Door" is locked.',
      'the hint does not name lockpicking 175: "Vault Door" is locked.',
      'the hint does not say the key is not carried: "Vault Door" is locked.',
      'the hint does not end saying nothing was sent: "Vault Door" is locked.',
    ]);
  });

  test("a lock with no key or lockpicking needs only the locked sentence", () => {
    const none = { entry: 9, keys: [] };
    const h = '"Vault Door" is locked, and no key or lockpicking opens it: something in the world does; nothing was sent.';
    expect(judgeLockedInteract({ ok: false, status: "locked", entry: 9, keys: [], hint: h }, none)).toEqual({ ok: true });
  });
});

describe("judgeLockedCast", () => {
  test("castSpell locked with the hint: passes", () => {
    expect(judgeLockedCast(new Error(`castSpell locked: ${hint}`), want)).toEqual({ ok: true });
  });

  test("a cast that went out fails", () => {
    expect(judgeLockedCast(undefined, want)).toEqual({ ok: false, problems: ["the cast was not refused: the SDK sent it"] });
  });

  test("a refusal for another reason fails, quoting it", () => {
    expect(judgeLockedCast(new Error("castSpell out_of_range"), want)).toEqual({ ok: false, problems: ["refused, but not as locked: castSpell out_of_range"] });
  });
});

const openNote = '"Vault Door" is open now; it closes again on its own after a few seconds, so go through at once';
const alreadyOpen = {
  ok: false,
  status: "cast_failed",
  spellId: 4343,
  result: 6,
  reason: "already_open",
  hint: '"Vault Key" (spell 4343) did not open "Vault Door": it is open already (already_open); go through before it closes again',
};

describe("judgeKeyInteract", () => {
  test("the key used at the door, answered with the door open: passes", () => {
    expect(judgeKeyInteract({ ok: true, action: "use_item", key: 55601, open: true, note: openNote }, 55601)).toEqual({ ok: true });
  });

  test("an answer at the cast's start, with no open, fails saying so", () => {
    expect(judgeKeyInteract({ ok: true, action: "use_item", key: 55601 }, 55601)).toEqual({
      ok: false,
      problems: ["no open: the call answered before the key's cast ended"],
    });
  });

  test("the cast went off but the door reads shut fails, quoting the note", () => {
    const note = 'the cast went off, but "Vault Door" still shows closed';
    expect(judgeKeyInteract({ ok: true, action: "use_item", key: 55601, open: false, note }, 55601)).toEqual({
      ok: false,
      problems: [`open false, want true once the key's cast went off: ${note}`],
    });
  });

  test("an interrupted cast or already_open fails, quoting the reason and hint", () => {
    const hint = '"Vault Key" (spell 4343) did not open "Vault Door": the 5s cast was interrupted because you moved during it; stand still until the call returns';
    expect(judgeKeyInteract({ ok: false, status: "cast_failed", reason: "interrupted", hint }, 55601)).toEqual({
      ok: false,
      problems: [`answered cast_failed (interrupted): ${hint}, want the key used and the door open`],
    });
    expect(judgeKeyInteract(alreadyOpen, 55601).ok).toBe(false);
  });

  test("locked with the key carried, or a plain use, fails", () => {
    expect(judgeKeyInteract(refused, 55601).ok).toBe(false);
    expect(judgeKeyInteract({ ok: true, action: "interact" }, 55601)).toEqual({
      ok: false,
      problems: ["action interact, want use_item (the key at the door)", "key undefined, want 55601", "no open: the call answered before the key's cast ended"],
    });
  });
});

describe("judgeAlreadyOpen", () => {
  test("cast_failed already_open with a hint: passes", () => {
    expect(judgeAlreadyOpen(alreadyOpen)).toEqual({ ok: true });
  });

  test("a second open, or another failure, fails naming it", () => {
    expect(judgeAlreadyOpen({ ok: true, action: "use_item", key: 55601, open: true, note: openNote })).toEqual({
      ok: false,
      problems: ["answered ok, open true, want cast_failed already_open"],
    });
    expect(judgeAlreadyOpen({ ok: false, status: "cast_failed", reason: "interrupted", hint: "x" })).toEqual({
      ok: false,
      problems: ["answered cast_failed (interrupted), want cast_failed already_open"],
    });
  });
});

describe("judgeKeyring", () => {
  const items = [{ bag: 255, slot: 23, itemId: 6948 }];
  test("the key on the keyring and not among the items: passes", () => {
    expect(judgeKeyring({ items, keyring: [{ bag: 255, slot: 86, itemId: 55601 }] }, 55601)).toEqual({ ok: true });
  });

  test("an SDK with no keyring, a key missing from it, at the wrong slot or also in the items, fails", () => {
    expect(judgeKeyring({ items }, 55601)).toEqual({ ok: false, problems: ["state.bag() has no keyring"] });
    expect(judgeKeyring({ items, keyring: [] }, 55601)).toEqual({ ok: false, problems: ["key 55601 is not on the keyring: []"] });
    expect(judgeKeyring({ items, keyring: [{ bag: 255, slot: 30, itemId: 55601 }] }, 55601)).toEqual({
      ok: false,
      problems: ["key 55601 at bag 255 slot 30, want bag 255, a keyring slot 86-117"],
    });
    expect(judgeKeyring({ items: [...items, { bag: 255, slot: 24, itemId: 55601 }], keyring: [{ bag: 255, slot: 90, itemId: 55601 }] }, 55601)).toEqual({
      ok: false,
      problems: ["key 55601 is also among the bag items"],
    });
  });
});

describe("heldShut", () => {
  test("shut throughout passes; a gap in view is tolerated", () => {
    expect(heldShut([{ at: 0, state: 1 }, { at: 250, state: undefined }, { at: 500, state: 1 }])).toEqual({ ok: true });
  });

  test("an opening, or a door never in view, fails", () => {
    expect(heldShut([{ at: 0, state: 1 }, { at: 1500, state: 0 }])).toEqual({ ok: false, problems: ["the door read 0 1.5s into the watch"] });
    expect(heldShut([{ at: 0, state: undefined }])).toEqual({ ok: false, problems: ["the door was never in view"] });
    expect(heldShut([])).toEqual({ ok: false, problems: ["no readings"] });
  });
});
