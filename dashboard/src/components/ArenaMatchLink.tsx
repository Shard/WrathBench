/**
 * A run page's way to the arena match the run was a side of. Private, and
 * loaded lazily only there, like the board (`ArenaBoard.tsx`): most fan-out
 * runs are no match's, and those draw nothing.
 */

import { A } from "@solidjs/router";
import { Show, createResource } from "solid-js";
import { api } from "../api/client";
import { logError } from "../lib/errors";
import { matchOfRun } from "../lib/match";
import { matchReplayHref } from "../lib/party";

export default function ArenaMatchLink(props: { runId: string }) {
  const [match] = createResource(
    () => props.runId,
    (runId) =>
      api.arena().then(
        (body) => matchOfRun(body, runId),
        (e: unknown) => {
          logError("arena match", e);
          return null;
        },
      ),
  );
  return (
    <Show when={match()}>
      {(id) => (
        <A class="btn" href={matchReplayHref(id())} title="both sides of the arena match on one clock">
          match replay
        </A>
      )}
    </Show>
  );
}
