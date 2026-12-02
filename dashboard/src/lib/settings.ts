/**
 * The viewer's own settings: a handful of rendering choices behind the gear in
 * the top bar (`components/SettingsButton.tsx`), remembered in this browser and
 * nowhere else.
 *
 * Client-side by design. Nothing here reaches the viewer, the publisher or
 * another reader: how one person likes the map drawn is not a fact about a
 * run. Each setting is one boolean under its own `localStorage` key through
 * `prefs.ts`, so blocked storage costs only the memory of a choice — the
 * toggle still works for the life of the page — and one module-level signal
 * carries the current values, so a flip applies live to every page reading it.
 */

import { createSignal } from "solid-js";
import { readBoolPref, writeBoolPref } from "./prefs";

export interface Settings {
  /** Inside an instance, fan pins standing on one spot out round it (`spreadStacked`). */
  spreadPins: boolean;
  /** Health bars and the map's health rings in the character's class colour rather than green. */
  classHealth: boolean;
  /** Pins close together on screen drawn smaller, down to `PIN_SCALE_MIN` (`proximityScales`). */
  shrinkClose: boolean;
}

export type SettingKey = keyof Settings;

/**
 * The defaults. Pins at their true positions unless the reader asks for the
 * fan-out; the client's own green for health; close pins shrunk.
 */
export const SETTING_DEFAULTS: Readonly<Settings> = { spreadPins: false, classHealth: false, shrinkClose: true };

const STORAGE_KEYS: Readonly<Record<SettingKey, string>> = {
  spreadPins: "wb.settings.spreadPins",
  classHealth: "wb.settings.classHealth",
  shrinkClose: "wb.settings.shrinkClose",
};

/** The panel's rows, in order: a short label, and what it does on hover. */
export const SETTING_ROWS: readonly { key: SettingKey; label: string; title: string }[] = [
  {
    key: "spreadPins",
    label: "spread overlapping pins",
    title: "Inside an instance, characters standing on one spot are fanned out round it, each tied to where it really stands by a line. Off, every pin is drawn at its true position.",
  },
  {
    key: "shrinkClose",
    label: "shrink pins close together",
    title: "Pins near each other on screen are drawn smaller the closer they are, down to half size.",
  },
  {
    key: "classHealth",
    label: "class colour health bars",
    title: "The sidebar's health bar and the map's health rings take the character's class colour instead of green.",
  },
];

/** The playable classes' ids in 3.3.5a (10 is unused), each with a `--class-<id>` token in `styles.css`. */
export const CLASS_IDS: readonly number[] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 11];

/** The custom property a class's colour is read from, or null for no class or one we have no colour for. */
export function classToken(cls: number | null | undefined): string | null {
  return typeof cls === "number" && CLASS_IDS.includes(cls) ? `--class-${cls}` : null;
}

/** Every setting as stored, each falling back to its default where nothing (or no storage) answers. */
export function readSettings(): Settings {
  return {
    spreadPins: readBoolPref(STORAGE_KEYS.spreadPins, SETTING_DEFAULTS.spreadPins),
    classHealth: readBoolPref(STORAGE_KEYS.classHealth, SETTING_DEFAULTS.classHealth),
    shrinkClose: readBoolPref(STORAGE_KEYS.shrinkClose, SETTING_DEFAULTS.shrinkClose),
  };
}

const [current, setCurrent] = createSignal<Settings>(readSettings());

/** The current settings, reactively. */
export const settings = current;

/** Change one setting: applied at once, and remembered where storage allows. */
export function setSetting(key: SettingKey, value: boolean): void {
  setCurrent({ ...current(), [key]: value });
  writeBoolPref(STORAGE_KEYS[key], value);
}
