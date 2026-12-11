/**
 * A pinned start, held in the sandbox child: a run whose race and class are
 * the episode's refuses a createSession that names another pair, before
 * anything is sent.
 *
 * The rule is the benchmark's, not the stack's: the SDK creates any valid
 * pair it is given, and a run whose model created the wrong start went on
 * as a run on that start. The runner's tools never see the call, which a
 * snippet or a routine makes inside the child on the seat's client, so the
 * guard is installed there by the runner's child extension
 * (`child-extension.ts`), from a file the runner's host writes into the
 * child's mirror (`host.ts`) only for a run that has a pin and no character
 * yet. Without the file nothing is wrapped.
 *
 * What it refuses is narrow, so a compliant run never meets it: a race or a
 * class that is a valid id and differs from the pin (a value that is no id is
 * left to the SDK's own refusal). A call that matches, a call
 * that names neither (a login of an existing character), and every call once
 * the seat has been in the world go through as they always have. The
 * refusal's code is `pinned_start`; the runner adds the pin's sentence to a
 * snippet result that carries it (`pinnedStartNote`, `run.ts`).
 */

/** The file in the child's mirror, beside this module, that carries the pin: `{ "race": n, "class": n }`. */
export const PINNED_START_FILE = "pinned-start.json";

/** The code a refused createSession's error opens with, which the runner's result note looks for. */
export const PINNED_START_FAILURE = /\bpinned_start\b/;

export interface PinnedStart {
  race: number;
  class: number;
}

/** The pin out of the file's text, or undefined when it is not one. */
export function parsePinnedStart(text: string): PinnedStart | undefined {
  try {
    const v = JSON.parse(text) as { race?: unknown; class?: unknown };
    return Number.isInteger(v.race) && Number.isInteger(v.class) ? { race: v.race as number, class: v.class as number } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The refusal for a createSession request on a pinned run, or undefined when
 * it goes through: only a race or class that is a valid id (an integer in
 * 1-11) and is not the pin's. Anything else that is not an id (`"1"`,
 * `"human"`, `null`, 0) goes on to the SDK's own `invalid_race` /
 * `invalid_class`, which says the type is wrong rather than the value.
 */
export function pinnedStartRefusal(pin: PinnedStart, request: unknown): string | undefined {
  const r = (typeof request === "object" && request !== null ? request : {}) as { race?: unknown; class?: unknown };
  const isId = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 11;
  // A given value that is no id at all is the SDK's to refuse, whatever the other one is.
  if ((r.race !== undefined && !isId(r.race)) || (r.class !== undefined && !isId(r.class))) return undefined;
  const off = (given: unknown, pinned: number): boolean => isId(given) && given !== pinned;
  if (!off(r.race, pin.race) && !off(r.class, pin.class)) return undefined;
  const given = [r.race !== undefined ? `race ${String(r.race)}` : null, r.class !== undefined ? `class ${String(r.class)}` : null].filter((s) => s !== null).join(", ");
  return `pinned_start: this run's start is race ${pin.race}, class ${pin.class}, and createSession was given ${given}; no character was created`;
}

/**
 * Wrap `client.createSession` on this one client so a request off the pin is
 * refused before anything is sent. The guard stands down for good once a
 * createSession has gone through or the client has a character in the world:
 * from then on every call is today's.
 */
export function guardCreateSession(
  client: { createSession: (request: never) => Promise<unknown>; state: { self: { guid?: unknown } } },
  pin: PinnedStart,
): void {
  const original = client.createSession.bind(client) as (request: unknown) => Promise<unknown>;
  let armed = true;
  const guarded = async (request: unknown): Promise<unknown> => {
    if (armed && client.state.self.guid !== undefined && client.state.self.guid !== null) armed = false;
    const refused = armed ? pinnedStartRefusal(pin, request) : undefined;
    if (refused !== undefined) throw new Error(refused);
    const res = await original(request);
    armed = false;
    return res;
  };
  Object.defineProperty(client, "createSession", { value: guarded, writable: true, configurable: true, enumerable: false });
}
