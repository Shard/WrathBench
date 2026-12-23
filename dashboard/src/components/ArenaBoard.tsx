/**
 * The arena tab of the ladder page: each table's rating with its interval,
 * the head-to-head grid and the matches behind them, then the pool the
 * operator entered and what it still owes. The viewer derives and orders all
 * of it (`viewer/arena.ts`); the wording is `lib/arena.ts`'s.
 *
 * Private: the ladder page loads this lazily and only in the private build
 * against a private viewer, so the public bundle has no chunk of it, and the
 * snapshot client refuses its one read.
 */

import { A } from "@solidjs/router";
import { For, Show, createMemo, createSignal } from "solid-js";
import type { ArenaLadderView, ArenaMatchView, ArenaResponse, ArenaRowView } from "@viewer/api-types-arena";
import { api } from "../api/client";
import {
  costText,
  costTitle,
  gridCell,
  intervalText,
  ladderTitle,
  matchBadge,
  nameOf,
  opensSet,
  ratingHint,
  ratingText,
  ratingTitle,
  recordText,
  roundMark,
  roundTitle,
} from "../lib/arena";
import { displayError } from "../lib/errors";
import { effortLabel, fmtWhen, modelDisplay, stamp, titleOf, windowNote } from "../lib/format";
import { matchReplayHref } from "../lib/party";
import { poll } from "../lib/poll";
import { HarnessTag } from "./HarnessTag";
import { InfoHint } from "./InfoHint";
import { ModelIcon } from "./ModelIcon";
import { useSeriesFilter } from "./SeriesSelect";

const POLL_MS = 30_000;

export default function ArenaBoard() {
  const feed = poll(() => api.arena(), POLL_MS);
  const body = (): ArenaResponse | undefined => feed.latest;
  // The shell's harness series: a table is one series', so the filter keeps or drops it whole.
  const series = useSeriesFilter(() => (body()?.ladders ?? []).map((l) => ({ ...l, harnessSeries: l.series })));
  return (
    <>
      <Show when={feed.error !== undefined}>
        <div class="banner bad">{displayError(feed.error)}</div>
      </Show>
      <Show when={body()} fallback={<p class="dim loading-chart">loading…</p>}>
        {(b) => (
          <>
            <Show when={series.kept().length === 0}>
              <p class="dim">no arena matches</p>
            </Show>
            <For each={series.kept()}>{(l) => <Table ladder={l} body={b()} titled={series.kept().length > 1} />}</For>
            <Pool body={b()} />
          </>
        )}
      </Show>
    </>
  );
}

function Table(props: { ladder: ArenaLadderView; body: ArenaResponse; titled: boolean }) {
  const rows = (): ArenaRowView[] => props.ladder.rows;
  const [hovered, setHovered] = createSignal<string | null>(null);
  const byKey = createMemo(() => new Map(rows().map((r) => [r.key, r])));
  return (
    <>
      <Show when={props.titled}>
        <h2 class="section">{ladderTitle(props.ladder)}</h2>
      </Show>
      <div class="scroller">
        <table>
          <thead>
            <tr>
              <th class="right" title="the entrant's number in the head-to-head grid">#</th>
              <th>model</th>
              <th class="right">
                rating
                <InfoHint label="rating" text={ratingHint(props.body)} />
              </th>
              <th title="half the rating's 95% interval">interval</th>
              <th class="right" title="counted matches: won–drawn–lost">matches</th>
              <th class="right" title="rounds of the counted matches: won–drawn–lost">rounds</th>
              <th class="right" title="opponents met in a counted match">met</th>
              <th class="right" title="pairs of the pool it still owes a match">owed</th>
              <th class="right" title="its own side's cost, a counted match">cost</th>
              <th>harness</th>
            </tr>
          </thead>
          <tbody>
            <For each={rows()}>
              {(row, i) => (
                <>
                  <Show when={opensSet(rows(), i())}>
                    <tr>
                      <td colSpan={10} class="dim" title="No chain of matches joins these to the entrants above, so their ratings are centred apart and the two sets do not compare.">
                        not connected to those above
                      </td>
                    </tr>
                  </Show>
                  <tr
                    classList={{ hovered: hovered() === row.key }}
                    tabindex="0"
                    onMouseEnter={() => setHovered(row.key)}
                    onMouseLeave={() => setHovered(null)}
                    onFocus={() => setHovered(row.key)}
                    onBlur={() => setHovered(null)}
                  >
                    <td class="right mono dim">{i() + 1}</td>
                    <td>
                      <ModelIcon model={row.model} />
                      <span title={titleOf(row.model, windowNote(row.compactWindow))}>{modelDisplay(row.model)}</span>
                      <Show when={effortLabel(row.effort)}>{(e) => <span class="dim"> · {e()}</span>}</Show>
                    </td>
                    <td class={row.rating === null ? "right mono dim" : "right mono"} title={ratingTitle(row)}>
                      {ratingText(row)}
                    </td>
                    <td class="mono dim" title={ratingTitle(row)}>
                      {intervalText(row)}
                      <Show when={row.rating !== null && row.provisional}>
                        {" "}
                        <span class="badge" title={`fewer than ${props.body.provisionalBelow} counted matches`}>
                          provisional
                        </span>
                      </Show>
                    </td>
                    <td class="right mono">{recordText(row.matches)}</td>
                    <td class="right mono">{recordText(row.rounds)}</td>
                    <td class="right mono dim">{row.met}</td>
                    <td class="right mono dim" title={row.owed === null ? "not in the pool, or a table of an earlier format" : undefined}>
                      {row.owed ?? "—"}
                    </td>
                    <td class="right mono" title={costTitle(row)}>
                      {costText(row)}
                    </td>
                    <td>
                      <Show when={row.harness} fallback={<span class="dim">—</span>}>
                        {(h) => <HarnessTag harness={h()} />}
                      </Show>
                    </td>
                  </tr>
                </>
              )}
            </For>
          </tbody>
        </table>
      </div>

      <h2 class="section">
        head to head
        <InfoHint label="head to head" text="Each row's rounds against each column, won–drawn–lost, shaded by who won the match. The columns are numbered as the rows are." />
      </h2>
      <div class="scroller">
        <table>
          <thead>
            <tr>
              <th class="right">#</th>
              <th>model</th>
              <For each={rows()}>
                {(col, i) => (
                  <th class="right" title={nameOf(col)}>
                    {i() + 1}
                  </th>
                )}
              </For>
            </tr>
          </thead>
          <tbody>
            <For each={rows()}>
              {(row, i) => (
                <tr classList={{ hovered: hovered() === row.key }} onMouseEnter={() => setHovered(row.key)} onMouseLeave={() => setHovered(null)}>
                  <td class="right mono dim">{i() + 1}</td>
                  <td title={row.model}>{nameOf(row)}</td>
                  <For each={rows()}>
                    {(col) => {
                      const c = gridCell(row, col);
                      return (
                        <td class={`right mono ${c.cls}`} title={c.title}>
                          {c.text}
                        </td>
                      );
                    }}
                  </For>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>

      <Matches matches={props.ladder.matches} byKey={byKey()} size={props.body.format?.size ?? null} />
    </>
  );
}

function Matches(props: { matches: ArenaMatchView[]; byKey: ReadonlyMap<string, ArenaRowView>; size: number | null }) {
  const name = (key: string): string => {
    const row = props.byKey.get(key);
    return row === undefined ? "?" : nameOf(row);
  };
  /** One side, linked to its run; the winner in full colour, the rest as they are. */
  const Side = (p: { side: { key: string; runId: string }; won: boolean }) => (
    <A href={`/run/${encodeURIComponent(p.side.runId)}`} title={p.side.runId}>
      <span class={p.won ? "ok" : ""}>{name(p.side.key)}</span>
    </A>
  );
  return (
    <Show when={props.matches.length > 0}>
      <h2 class="section">matches</h2>
      <div class="scroller">
        <table>
          <thead>
            <tr>
              <th>when</th>
              <th>side a</th>
              <th title="each round from side a's end: won, drawn or lost; * a capped round, a side that stopped or was not brought in, or a scoreboard read from one side only; ? no result">rounds</th>
              <th>side b</th>
              <th />
              <th />
            </tr>
          </thead>
          <tbody>
            <For each={props.matches}>
              {(m) => (
                <tr>
                  <td class="dim" title={stamp(m.startedAt)}>
                    {fmtWhen(m.startedAt)}
                  </td>
                  <td>
                    <Side side={m.a} won={m.result === "a"} />
                  </td>
                  <td class="mono">
                    <For each={m.rounds}>
                      {(r) => (
                        <span class={m.result === null ? "dim" : roundMark(r).cls} title={roundTitle(r, name(m.a.key), name(m.b.key), props.size)}>
                          {roundMark(r).text}{" "}
                        </span>
                      )}
                    </For>
                  </td>
                  <td>
                    <Side side={m.b} won={m.result === "b"} />
                  </td>
                  <td>
                    <Show when={m.rounds.some((r) => r.startedAt !== null)}>
                      <A href={matchReplayHref(m.id)} title={m.id}>
                        replay
                      </A>
                    </Show>
                  </td>
                  <td>
                    <Show when={matchBadge(m, name(m.a.key), name(m.b.key))}>
                      {(b) => (
                        <span class={b().cls} title={b().title}>
                          {b().text}
                        </span>
                      )}
                    </Show>
                  </td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
    </Show>
  );
}

/** What the operator entered, and what it owes. */
function Pool(props: { body: ArenaResponse }) {
  const p = (): ArenaResponse["pool"] => props.body.pool;
  return (
    <>
      <h2 class="section">
        pool
        <InfoHint label="pool" text="The entrants the operator named in the config store's arena row. Every unique pair owes one match, or as many as the row's matchesPerPair says. A void match, one played before the row's countFrom, or one of an earlier format, fills nothing, and nothing is played past what is owed." />
      </h2>
      <dl class="tuple">
        <dt>entrants</dt>
        <dd>{p().entrants.length === 0 ? "none" : p().entrants.join(", ")}</dd>
        <dt>played</dt>
        <dd class="mono">
          {p().wanted - p().owed.length} of {p().wanted} matches
        </dd>
        <Show when={p().owed.length > 0}>
          <dt>owed</dt>
          <dd class="dim">{p().owed.map((o) => `${o.a} v ${o.b}`).join(", ")}</dd>
        </Show>
        <For each={p().refused}>
          {(r) => (
            <>
              <dt>refused</dt>
              <dd class="err">
                {r.entrant}: {r.reason}
              </dd>
            </>
          )}
        </For>
        <For each={props.body.refused}>
          {(r) => (
            <>
              <dt>unread</dt>
              <dd class="err">
                {r.file}: {r.reason}
              </dd>
            </>
          )}
        </For>
      </dl>
    </>
  );
}
