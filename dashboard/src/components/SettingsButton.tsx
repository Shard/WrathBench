/**
 * The gear beside the status badge, and the reader's settings behind it
 * (`lib/settings.ts`): a few rendering choices, kept in this browser and
 * applied as they are flipped.
 *
 * The badge's own disclosure, so it behaves as the badge does: a real button
 * (Enter and Space for free), closed by Escape — which hands focus back to
 * the gear — by a press outside, and by navigation. The panel follows the
 * button in the document, so Tab walks from the gear into its toggles.
 * Drawn on every build and every deployment: unlike the badge it reports on
 * nothing, so no group switches it off.
 */

import { For, Show, createEffect, createSignal, onCleanup } from "solid-js";
import { useLocation } from "@solidjs/router";
import { SETTING_ROWS, setSetting, settings } from "../lib/settings";

export function SettingsButton() {
  const location = useLocation();
  const [open, setOpen] = createSignal(false);
  let root: HTMLDivElement | undefined;
  let button: HTMLButtonElement | undefined;

  // A touch too: the map takes its touches for itself, and a tap on it sends no mousedown.
  const onDocDown = (e: Event): void => {
    if (root !== undefined && !root.contains(e.target as Node)) setOpen(false);
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== "Escape") return;
    setOpen(false);
    button?.focus();
  };
  createEffect(() => {
    if (!open()) return;
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("touchstart", onDocDown, { passive: true });
    document.addEventListener("keydown", onKey);
    onCleanup(() => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("touchstart", onDocDown);
      document.removeEventListener("keydown", onKey);
    });
  });
  createEffect(() => {
    location.pathname;
    setOpen(false);
  });

  return (
    <div class="status" ref={root}>
      <button
        type="button"
        class="status-badge"
        ref={button}
        aria-haspopup="dialog"
        aria-expanded={open()}
        aria-controls="settings-popout"
        aria-label="settings"
        title="settings"
        onClick={() => setOpen(!open())}
      >
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <path
            fill="currentColor"
            fill-rule="evenodd"
            d="M13.36 6.37L15.45 6.52L15.45 9.48L13.36 9.63L12.94 10.64L14.32 12.22L12.22 14.32L10.64 12.94L9.63 13.36L9.48 15.45L6.52 15.45L6.37 13.36L5.36 12.94L3.78 14.32L1.68 12.22L3.06 10.64L2.64 9.63L0.55 9.48L0.55 6.52L2.64 6.37L3.06 5.36L1.68 3.78L3.78 1.68L5.36 3.06L6.37 2.64L6.52 0.55L9.48 0.55L9.63 2.64L10.64 3.06L12.22 1.68L14.32 3.78L12.94 5.36ZM10.4 8a2.4 2.4 0 1 0 -4.8 0a2.4 2.4 0 1 0 4.8 0Z"
          />
        </svg>
      </button>
      <Show when={open()}>
        <div id="settings-popout" class="status-popout settings-popout" role="dialog" aria-labelledby="settings-title">
          <h2 id="settings-title" class="section">
            Settings
          </h2>
          <For each={SETTING_ROWS}>
            {(row) => (
              <label class="filter check" title={row.title}>
                <input type="checkbox" checked={settings()[row.key]} onChange={(e) => setSetting(row.key, e.currentTarget.checked)} />
                <span>{row.label}</span>
              </label>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
