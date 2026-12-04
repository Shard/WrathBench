/**
 * The locked-door smoke's verdicts (infra/smoke/lib/lock.ts), against
 * hand-written answers: the shape a lock's refusal carries
 * (wrath-mcp/module/PROTOCOL.md, `409 locked`), and the failures a stack
 * before the lock check would show. Names and ids are invented.
 */
import { describe, expect, test } from "bun:test";
import { heldShut, judgeKeyInteract, judgeLockedCast, judgeLockedInteract } from "./smoke/lib/lock";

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

describe("judgeKeyInteract", () => {
  test("the key used at the door: passes", () => {
    expect(judgeKeyInteract({ ok: true, action: "use_item", key: 55601 }, 55601)).toEqual({ ok: true });
  });

  test("locked with the key carried, or a plain use, fails", () => {
    expect(judgeKeyInteract(refused, 55601).ok).toBe(false);
    expect(judgeKeyInteract({ ok: true, action: "interact" }, 55601)).toEqual({
      ok: false,
      problems: ["action interact, want use_item (the key at the door)", "key undefined, want 55601"],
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
