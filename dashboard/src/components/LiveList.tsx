/*
 * The map sidebar with nothing selected: every live run, one row each,
 * and a click on a row is a click on its pip plus a camera move to it
 * (`MapPage`'s `focusOn`). A fan-out run (one agent driving a party or a
 * raid) is one row for all its characters (`liveGroups`): how many, the
 * model and its lead's level, and a click picks the lead, whose sheet lists
 * the others.
 *
 * A row is a button, so the list is reachable by keyboard the way the canvas
 * is not. The rows are keyed by run id over `liveListOrder`, and the order is
 * kept equal while it says the same thing: the feed hands back fresh objects
 * on every poll, and rows rebuilt under the pointer every five seconds would
 * swallow a click landing on a node being replaced.
 *
 * A party's replay uses the same list as its legend (`member`): the rows in
 * the party's member order, each swatch the member's own colour, where the
 * member is in place of the model it shares with the other four, and the
 * member the map follows marked. So does a fan-out run's, live or replayed:
 * there every character is its own row.
 */

import type { AgentPosition } from "@viewer/api-types";
import { For, Show, createMemo } from "solid-js";
import { modelDisplay } from "../lib/format";
import { liveGroups } from "../lib/livegroups";
import { colorOf, mapName, pipName } from "../lib/mapview";
import { memberClass } from "../lib/party";
import { ModelIcon } from "./ModelIcon";

interface LiveListProps {
  rows: readonly AgentPosition[];
  onPick: (runId: string) => void;
  /** A party's members: each row's place in the party, which orders the rows and colours the swatch. */
  member?: (runId: string) => number | undefined;
  /** In place of the model, where the row's character is. */
  place?: (p: AgentPosition) => string;
  /** The row the map follows. */
  selectedId?: string | null;
}

/** One row: a character, or a fan-out run's characters together under its run id. */
interface Row {
  id: string;
  lead: AgentPosition;
  /** How many characters the row stands for: 1 for a character's own. */
  seats: number;
}

export function LiveList(props: LiveListProps) {
  const rows = createMemo<Row[]>(() => {
    const by = props.member;
    if (by === undefined) return liveGroups(props.rows).map((g) => ({ id: g.seats.length === 1 ? g.lead.runId : g.runId, lead: g.lead, seats: g.seats.length }));
    return [...props.rows].sort((a, b) => (by(a.runId) ?? 99) - (by(b.runId) ?? 99)).map((p) => ({ id: p.runId, lead: p, seats: 1 }));
  });
  const ids = createMemo(
    () => rows().map((r) => r.id),
    [],
    { equals: (a, b) => a.join("\n") === b.join("\n") },
  );
  const byId = createMemo(() => new Map(rows().map((r) => [r.id, r])));
  return (
    <Show when={ids().length > 0}>
      <ul class="inv-list live-list">
        <For each={ids()}>
          {(id) => (
            <Show when={byId().get(id)}>
              {(r) => (
                <li>
                  <button
                    type="button"
                    class={props.selectedId === id ? "live-row on" : "live-row"}
                    title={rowTitle(r().lead, r().seats)}
                    onClick={() => props.onPick(r().lead.runId)}
                  >
                    {props.member === undefined ? (
                      <span class="swatch" style={{ background: colorOf(id) }} />
                    ) : (
                      <span class={`swatch ${memberClass(props.member(id) ?? 0)}`} />
                    )}
                    <span class="live-name" title={id}>
                      {r().seats > 1 ? `${r().seats} characters` : pipName(r().lead)}
                    </span>
                    <Show
                      when={props.place}
                      fallback={
                        /* With no name yet, `pipName` is the model already; the logo alone says it again. */
                        <span class="live-model dim" title={r().lead.model ?? ""}>
                          <ModelIcon model={r().lead.model} />
                          <Show when={(r().seats > 1 || (r().lead.character !== null && r().lead.character !== "")) && r().lead.model !== null}>
                            {modelDisplay(r().lead.model!)}
                          </Show>
                        </span>
                      }
                    >
                      {(place) => <span class="live-model dim">{place()(r().lead)}</span>}
                    </Show>
                    <span class="inv-list-count" title="level">
                      {r().lead.level === null ? "—" : `L${r().lead.level}`}
                    </span>
                  </button>
                </li>
              )}
            </Show>
          )}
        </For>
      </ul>
    </Show>
  );
}

/**
 * A row's hover: where the character is (the zone its newest log entry
 * recorded, else the continent) and that entry's text. Neither fits a row
 * beside the name and the model at the sidebar's width, and the chips over
 * the map already count who is on which continent. A fan-out run's row says
 * whose that is: its lead's, the character a click picks.
 */
function rowTitle(p: AgentPosition, seats: number): string {
  const place = p.status?.zone ?? mapName(p.map);
  const text = p.status?.text ?? "";
  const where = text === "" ? place : `${place} — ${text}`;
  return seats > 1 ? `one agent, ${seats} characters; ${pipName(p)}: ${where}` : where;
}
