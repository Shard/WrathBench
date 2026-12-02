import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { CLASS_IDS, SETTING_DEFAULTS, SETTING_ROWS, classToken, readSettings, setSetting, settings } from "../src/lib/settings";

/*
 * `localStorage` is a browser global this process does not have: each test
 * installs the one it needs and the original (absent) one is put back after,
 * because the suite shares one global scope across files.
 */
const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

function install(storage: unknown): void {
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
}

function memoryStorage(): Storage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => void map.delete(k),
    setItem: (k: string, v: string) => void map.set(k, String(v)),
  };
}

function throwingStorage(): Storage {
  const no = (): never => {
    throw new DOMException("blocked", "SecurityError");
  };
  return { length: 0, clear: no, getItem: no, key: no, removeItem: no, setItem: no };
}

beforeEach(() => install(memoryStorage()));
afterEach(() => {
  // Back to the defaults for whoever reads the signal next, then the global as it was.
  install(memoryStorage());
  for (const k of Object.keys(SETTING_DEFAULTS) as (keyof typeof SETTING_DEFAULTS)[]) setSetting(k, SETTING_DEFAULTS[k]);
  if (had === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
  else Object.defineProperty(globalThis, "localStorage", had);
});

describe("settings", () => {
  test("the defaults: true positions, green health, close pins shrunk", () => {
    expect(SETTING_DEFAULTS).toEqual({ spreadPins: false, classHealth: false, shrinkClose: true });
    expect(readSettings()).toEqual(SETTING_DEFAULTS);
  });

  test("the panel lists exactly the three settings, once each", () => {
    expect(SETTING_ROWS.map((r): string => r.key).sort()).toEqual(Object.keys(SETTING_DEFAULTS).sort());
    for (const r of SETTING_ROWS) expect(r.label.length).toBeGreaterThan(0);
  });

  test("a change applies at once and is read back from storage", () => {
    setSetting("spreadPins", true);
    setSetting("shrinkClose", false);
    expect(settings()).toEqual({ spreadPins: true, classHealth: false, shrinkClose: false });
    expect(readSettings()).toEqual({ spreadPins: true, classHealth: false, shrinkClose: false });
    setSetting("classHealth", true);
    expect(readSettings().classHealth).toBe(true);
  });

  test("blocked storage: every read is the default, and a change still applies for the page", () => {
    install(throwingStorage());
    expect(readSettings()).toEqual(SETTING_DEFAULTS);
    expect(() => setSetting("classHealth", true)).not.toThrow();
    expect(settings().classHealth).toBe(true);
    expect(readSettings().classHealth).toBe(false);
  });

  test("no storage at all reads as the defaults", () => {
    delete (globalThis as { localStorage?: unknown }).localStorage;
    expect(readSettings()).toEqual(SETTING_DEFAULTS);
    expect(() => setSetting("spreadPins", true)).not.toThrow();
  });

  test("a class colour token for each playable class, and none for anything else", () => {
    expect(CLASS_IDS.map((id) => classToken(id))).toEqual(CLASS_IDS.map((id) => `--class-${id}`));
    for (const c of [null, undefined, 0, 10, 12]) expect(classToken(c)).toBeNull();
  });
});
