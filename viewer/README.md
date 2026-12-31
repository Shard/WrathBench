# Run viewer

The read-only HTTP API over recorded runs, and the process that hosts the
dashboard. It reads `data/runs/` (and the collector's derived store, ClickHouse
or its sqlite file, when there is one) and answers the dashboard's questions: which runs are live, what
a run did and spent, where every character is. It exists so an operator can
watch a run and see where it is stuck without tailing 3 MB of JSONL by hand.
The UI is `dashboard/`; the public site is a static snapshot rendered through
this same code (`docs/PUBLIC-DASHBOARD.md`), never this process on the open
internet.

The first sections say how to run it and what it refuses to serve. The rest
records, route by route, how each figure is derived, for anyone who has to
read or change one.

## Running

On Kubernetes the viewer is the `wrathbench-viewer` Deployment behind the
cluster's own Ingress; its code is baked into the runner image and Flux
owns the tag, so it comes back on its own and new viewer code needs a new tag
rather than a restart: a full release, or a viewer release
(`bun wb release viewer`, docs/RUNBOOK.md "A viewer release"), which moves the
viewer, the publisher and the collector to their own tag with the fleet left
running. While the viewer's build is not the fleet's, admin writes are held
(`write-hold.ts`). `bun wb server restart-viewer`
(`infra/viewer-restart.sh`) rollout-restarts that Deployment and checks
`/api/info` on `$WRATHBENCH_VIEWER_URL` — it kicks a wedged process, it does not
deploy anything. Its readiness probe reads `/api/ready`, which answers on
every handle and reads nothing, so a hung or unreachable game module never
takes the viewer out of its Service (`/api/info` waits up to two seconds on the
module's `/health`).

Anywhere else — the single-machine compose stack, a bare clone, or development
on the pages — it is one process you start and stop yourself:

```
bun viewer/serve.ts        # from the repo root
```

Then open http://127.0.0.1:8090. A bare clone works: an absent runs directory
is created empty, and every page serves its labelled empty state.

- `WRATHBENCH_VIEWER_PORT` overrides the port (default 8090).
- `WRATHBENCH_RUNS_DIR` overrides the runs directory (default `data/runs`).
- `WRATHBENCH_SESSION_STORE`, an absolute directory, is a session store a
  standalone wrath-mcp records into (`--record-dir`): its sessions list and
  open as runs beside the runs directory's, each under an id of its own
  (`mcp-` and 16 hex, `runner/src/session-store.ts`) and never under its
  directory's name, the token's fingerprint. A run directory of the same
  name wins, and a record whose character never entered the world is not
  listed. A session reads as `ended` at the close its `session.json` records,
  and as `abandoned` at its last heartbeat once `live.json` has been quiet for
  the live window (`closeBareSession` in `runner/src/run-list.ts`), so its run page stops at
  that end like any finished run's. With no trajectory, its feed's tool-call
  cards are its record's `call` and `result` rows, each drawn where it
  returned (`pairStoreCalls` in `record-feed.ts`); a call still running is
  not in the feed until it returns. Refused with `WRATHBENCH_VIEWER_PUBLIC=1`, and a public handle
  withholds every such session. `infra/README.md`, "Viewer only", runs the
  viewer this way and nothing else.
- `WRATHBENCH_MINIMAP_DIR` overrides the tile root (default `data/minimap`).
- `WRATHBENCH_DASHBOARD_DIR` overrides where the built SPA is looked for
  (default `dashboard/dist`).
- `WRATHBENCH_VIEWER_PUBLIC=1` serves every JSON body through the public
  projection (`public-projection.ts`, and the game-prose redactor
  `redact-prose.ts` on `/entries`), and withholds the routes with no projected
  form: raw entries, minimap tiles and the SSE tail. It is what the snapshot
  renderer runs its in-process handle as; it is **not** a way to expose the
  viewer publicly (`docs/PUBLIC-DASHBOARD.md`, "The live viewer is not a public
  service").
- `WRATHBENCH_VIEWER_TILES_PUBLIC=1` serves minimap tiles in public mode
  anyway. Off by default, and a no-op on its own.
- `WRATHBENCH_VIEWER_ALLOWED_HOSTS` lists, comma-separated, the host names
  the viewer answers to beyond `localhost` and IP addresses (ports ignored).
  Unset, it is the host of `WRATHBENCH_VIEWER_URL` when that is set, and
  nothing else. Every other `Host` gets a 421 ("Host allowlist" below). On the
  cluster the chart renders it from `viewer.ingress.host` and
  `ingress.extraHosts`, so changing those values is the whole of a rename; a
  viewer reached by any other name — another alias, a hand-run process behind
  your own proxy — needs that name added here, or its pages answer 421.
- `WRATHBENCH_GROUPS` lists the deployment's groups that are on
  (`groups.ts`: `runner`, `evals`, `viewer`, comma-separated); unset is all
  three. An off group's routes answer the 404 any unknown path gets: runner's
  `/api/fleet`, `/api/models` and `/api/tools`, evals' `/api/ladder`,
  `/api/campaigns`, `/api/episodes`, `/api/dungeons`, the module ladder's
  `/api/modules` and the arena ladder's `/api/arena` (both private whatever
  the groups say). `/api/results` is the
  viewer's (the runs page reads it); with evals off it defaults to every
  episode and serves no ladder condition. `/api/info` names the groups when one is off, the public
  projection keeps them, and the dashboard drops those pages. A viewer told the
  viewer group is off refuses to start.
- The config store's `site` block (docs/RUNBOOK.md, "Config reference") is
  read on each `/api/info`: `name`, `theme`, `home` and `about` ride under
  `site`, only when one is set, so a deployment without them serves the body
  it did. `about` is markdown rendered here (`site-info.ts`) with raw HTML
  shown as text, images dropped to their alt text and links kept only to
  http(s), mailto, `/…` and `#…`; the public projection copies the four
  field by field.
- `WRATHBENCH_ADMIN=1` is the admin switch: it mounts the config API and
  `/api/admin` ("Endpoints"), the only routes that write or say anything about
  credentials. Unset, this process has no write route at all. Refused together
  with `WRATHBENCH_VIEWER_PUBLIC=1`. With it, `WRATHBENCH_MODEL_KEYS` (the env
  var names the model pods carry), `WRATHBENCH_PUBLISHER` and the publisher's
  non-secret settings, and `WRATHBENCH_PUBLISH_STATE` feed `/api/admin`; the
  chart sets them. `WRATHBENCH_STORE_KEY`, from the env Secret and optional,
  lets the admin pages seal a secret into the config store
  (`runner/src/store-secrets.ts`); without it setting one is refused with the
  reason.
- `CLICKHOUSE_URL`, with `CLICKHOUSE_USER` / `CLICKHOUSE_PASSWORD` /
  `CLICKHOUSE_DATABASE`, point the listing routes at the derived store
  (`clickhouse.ts`; what it is and how it is filled are docs/ARCHITECTURE.md
  and `collector/README.md`). `WRATHBENCH_STORE_DB` points them at the
  collector's sqlite file instead (`sqlite-store.ts`), the single-node
  alternative: read-only, opened once the file exists and reopened when it
  is replaced. Until the collector has finished its first pass over the file
  the store is not ready, and the viewer answers as it does when ClickHouse
  does not answer, never with the short listings of a store still filling and
  never by falling back to memory; a rebuilt file needs no restart. Both set is refused at startup. Neither, the viewer
  builds the same rows in memory by running the collector's own ingestion
  over the runs directory — the same code, so a row means the same thing,
  but it does once per start what the store does once, ever. That is a
  quickstart, not a deployment. Which one is in use is printed in the
  startup line, and `storeFor` in `clickhouse.ts` is the one rule, the
  collector's (`derivedStoreOf`).

## This directory is the API; the UI is the dashboard

The UI is a SolidJS SPA in `dashboard/`, and this directory is
the API it reads plus the static host that serves it. Build it with
`bun run --cwd dashboard build`; the viewer picks it up from `dashboard/dist`
with no further configuration.

There is no fallback UI: with no build on disk every page route
answers with a plain-text notice naming the build command, and `/api` keeps
serving throughout. The dashboard's own rules are in `dashboard/README.md`;
what follows is what the server decides before the UI sees it.

The viewer imports from `runner/src/`, and nothing there or in the collector
imports from here (`infra/viewer-boundary.test.ts`), so what both read lives
on the runner's side: the run listing (`runner/src/run-list.ts`), a
trajectory's totals (`runner/src/run-totals.ts`) and their types
(`runner/src/run-types.ts`, re-exported by `api-types.ts`).

## Loopback only

The viewer binds 127.0.0.1. Trajectories contain game-derived text — quest text,
NPC and item names — and per `docs/DATA-AND-LEGAL.md` none of it leaves this
machine. Setting `WRATHBENCH_VIEWER_HOST` to anything else is a startup failure
that prints why, unless `WRATHBENCH_VIEWER_LAN=1` explicitly opts a trusted
private network in. That opt-in is for a LAN, not the internet: it lets someone
on the same network read pages, and reaches nothing else — the module stays
loopback regardless. Public hosting is the published snapshot, not this
(`docs/PUBLIC-DASHBOARD.md`, "The live viewer is not a public service").

Opting in takes two steps, and the second is the one that gets forgotten:

```
WRATHBENCH_VIEWER_LAN=1 \
  WRATHBENCH_MODULE_URL=http://<worldserver container ip>:8086 \
  bun viewer/serve.ts            # now binds 0.0.0.0:8090; the roster comes from data/config.sqlite

# and the host firewall, scoped to the LAN — NOT a bare --add-port, which
# would open 8090 to every network in the zone:
sudo firewall-cmd --permanent --zone=public --add-rich-rule=\
  'rule family="ipv4" source address="<your-lan>/24" port port="8090" protocol="tcp" accept'
sudo firewall-cmd --reload
```

`--permanent` matters: a runtime-only rule is lost on the next reload or reboot.
Note that `curl http://<lan-ip>:8090` **from the host itself** succeeds even
with the port firewalled — that traffic is delivered over `lo` and never crosses the zone — so
verify from another machine, or the check proves nothing.

It also only ever reads. A v1 run has no database: its row is meta.json's and
its game side its session record, read through the stack's reader
(`runner/src/run-reader.ts`) and the inspector's (`runs-source.ts`). A 0.5 run's `run.sqlite` is
opened readonly, so an old run directory never gains a schema it did not have.
The runs directory is still mounted writable: a read-only handle on a WAL-mode
file (a 0.5 run whose writer died) creates and maps its `-wal` and `-shm`
beside it, never writing the database itself (`runner/src/rundb.ts`).

### Host allowlist

There is no login, by the operator's choice: the network the viewer is served
on is private. What a private network does not stop is DNS rebinding — a web
page a LAN browser opens re-points its own name at the viewer's address, and
the browser then counts the viewer as that page's origin, so the page can read
every route and its writes pass the write guard. The browser still sends the
page's own name in `Host`, so `host-guard.ts` answers a request addressed to
any name but the viewer's own with a 421 Misdirected Request — the request
reached a server that does not answer for that name, which is not the write
guard's 403 — before any route runs, on every path and every method. The names
it accepts:

- `localhost`, always — what local development, a `kubectl port-forward` and
  the operator's curl use;
- any IP address, always. A browser sends an IP `Host` only when the page's
  own origin is that address, which an attacker cannot serve, so it costs no
  protection; and it is what a Kubernetes probe sends (the pod IP) and what a
  LAN browser pointed at `http://<lan-ip>:8090` sends;
- the names in `WRATHBENCH_VIEWER_ALLOWED_HOSTS`, else the host of
  `WRATHBENCH_VIEWER_URL`.

Only `Host` is read, never `X-Forwarded-Host`, which a rebinding page could set
itself; the proxy in front of the viewer must pass the browser's `Host` through
(Traefik does by default). An in-cluster client reaching the viewer by its
Service name is refused like any other unlisted name. A name in the list that
is not a host is a startup failure. A handle no network reaches — the snapshot renderer's, a test's — has
no allowlist and no check; only `serve.ts` binds a port, and it always passes
one.

## The run listing

`/api/runs` lists every directory under `data/runs`, newest first.

Playtime (`playtimeMs`, on the listing rows and on `/api/run/<id>`) is *active*
time, not the span the trajectory covers: a segment opens at the `meta` record
and at each `resume`, and closes at each `pause` or `termination`, with an open
segment running to now for a live run and to its last entry otherwise. A run
that a rate limit paused and `--resume` picked up hours later would otherwise
read as having played through the gap. It is computed here, once, so the fleet
table and the run page cannot disagree. Note that this is not the
`episode-limit` watchdog's clock, which is per-process uptime since the current
resume and so never sees paused time.

Those segments are the run's **sessions** (`runner/src/sessions.ts`, the one definition the
run totals, the viewer and the dashboard share). A run is one session or more:
a paused freeplay run is resumed in place by the fleet, however much later, so
one run id can hold two sessions days apart. `/api/run/<id>` serves them as
`sessions`, the results rows and a character's attempts carry them too, and
every chart that plots samples against time plots them on the session clock —
the active time before each sample, the same `activeMsUntil` a level mark's
`playtimeMs` is — so a pause is closed and marked rather than drawn as days of
flat line. A boundary is a recorded mark, never a gap between samples.

The quest count is the one recorded figure a resume restarts. `quests_completed`
on a state sample is the running process's own count, so it reads zero again
after a resume and after a sandbox restart inside a session, and the newest
sample says nothing about the run. Within a process it only grows, so the
run's count is summed across every drop (`questsAcrossRestarts`, a lower bound
by whatever a stretch completed after its last sample) everywhere a reader is
shown it: `/api/run/<id>` and the results rows, the map feed (each live run's
counts read off its samples), and the
replay track, whose every point carries the run's count up to it from the same
fold (`questTally`), so the end of a replay reads what the run page does. Only
the fleet listing's row is the newest sample, which on a resumed run is the
count since the resume; `bun wb inspect run` prints each stretch.

On a 0.5 run the trace's `qdone` turn-ins do not feed that count: they are
the server's receipts and exact where the 60 s fold is a lower bound, so
mixing them in would make the map disagree with the results page. On a v1 run
they are the count: its samples are folded from the trace
(`runner/src/trace-samples.ts`), and a sample's count is the run's running
total of them, which the same fold sums to itself. The quest log panel shows
them, as turn-ins since its window began.

Tokens per second (`tps`, on the listing rows and on `/api/run/<id>`) is output
tokens over the wall time of the model's REPLIES, never over the run's elapsed
time, most of which the harness spends driving the game. A span opens at a
record that hands the model something to answer — the `request` on the fixed
loop, the `snippet_result` or `tool_result` the CLI was waiting on under
claude-code — and closes at the last `response` before the next such record.
Replies rather than turns because a turn is not the same unit under the two
drivers: one claude-code run on disk is one `request` and 2,833 `response`
records, so timing "a turn" there would time the whole six-hour episode. Ambient records (`state`, `milestone`, `claude_system`, and a v1 run's session record rows merged into the feed) are ignored
rather than treated as boundaries — they are written by timers while the model
is mid-reply, and one restarting the clock reads as a speed the model never had.
A span still in flight, and one a `pause`/`resume`/`termination` landed inside,
count for nothing. Two figures ride together: the whole run, and the last ten
replies, each summed as Σ tokens ÷ Σ seconds rather than averaged over replies.
Tokens are provider-reported where any record of the span reported usage and
`chars ÷ 4` only where none did — the claude-code driver's last envelope carries
the running total for the whole reply, so estimating the earlier ones alongside
it would count their text twice. `tokenTotals` reads the same spans
(`replySpans`), so the run's completion total and its rate can never disagree
about what one reply produced.

The claude-code driver is the exception on the OUTPUT side. Its `response`
envelopes carry the API's `message_start` usage, whose
`output_tokens` is the snapshot taken before the reply exists — one to
thirty-odd tokens, never the finished count — while its input figures are
right. Summing them read ~300× low (508 responses summing to 671 output tokens
on a run whose 23 `claude_result` records report 207,062). The driver now
replaces that snapshot with the message's finished count where the CLI streams
it (`completion_final`, read as `usage.final`), but a run recorded before that,
or a message cut off mid-stream, has only the snapshot. So where a turn has a
`claude_result`, the viewer takes that turn's output from it and ignores the
responses' own, and the turn becomes the measured unit for `tps`: the result's
`output_tokens` over the SUM of that turn's span clocks, each timed by the rule
above (so a stretch across a pause drops out). The clock stays model time, which
keeps the figure comparable to the fixed loop's request-to-response; the CLI's
own `duration_api_ms`, then `duration_ms`, stand in only for a turn with no
measurable span at all. `duration_ms` is not the default denominator on purpose:
on the haiku run it sums to 5,283,659 ms of a 5,400,000 ms episode,
which is the run's elapsed clock with every MCP round trip in it.

The result's `iterations` array is documented as one
entry per API call but holds only the last call on every CLI version logged so
far, so the per-reply path is gated on the entries summing to the turn total —
true on a one-call turn, declined on everything else. A turn with no result (in
flight, or cut short by a watchdog) keeps its responses' figures, which are all
anyone has for it: finished counts where the driver recorded them, snapshots
elsewhere.

A run where NONE of the turns produced a result — 21 of the 29 claude-code runs
on disk, because a watchdog kill was the normal ending, and every freeplay run
while it lasts — has a completion total resting on its responses alone. Where
its snapshot-only replies outnumber its finished-count ones, `tokenTotals`
reports `source: "snapshot"` for it rather than `"reported"`. It is neither an
estimate nor a measurement: provider-reported and known to be far too low, so
the run page labels it and its rate as under-read. A majority and not "any",
because a run recorded across the driver's change holds both kinds and reads
`snapshot` until the finished counts outnumber the old replies; with no
finished-count reply it is the old rule exactly. A run that
resolved its turns and was cut off mid-flight on the last one stays `reported`;
labelling that `snapshot` over a handful of tokens would be the same mistake
pointing the other way.

The figure is comparable within a lane and roughly so between the drivers: a
claude-code turn is timed by its own spans, each of which runs from the result
the CLI was handed to the reply that came back and so carries the CLI round trip
as well as the generation, where a fixed loop span is request-to-response with no
such hop in it. Read it as "is this run
moving", never as a model's generation speed.


On a 0.5 run the `state` table gains signals over time and an old run directory
never gains them retroactively, so the viewer asks each database what columns it has before
selecting: `money` and `quests_completed` come back null where the schema
predates them. Zero is a real reading — a broke character has 0 copper — so only
a missing value is null, never a recorded zero. A run counts as **live** when it has no
termination reason *and* its `trajectory.jsonl` was appended to within the last
two minutes — "no termination reason" alone is not enough, because a killed
process never writes one.

Token totals are the collector's: it scans each trajectory incrementally into
`run_totals` (ClickHouse, the sqlite file, or the in-memory store without either), keeping a few
numbers rather than a summary per entry, and the viewer reads rows.

## A freeplay character is aggregated at read time

A durable freeplay character is one character across many attempts
(docs/RUNBOOK.md, "Freeplay characters are durable"), and every counter the
runner keeps is per *attempt*: `questsCompleted` is that attempt's count across
its own restarts (above), the tokens and the cost are that attempt's trajectory,
the playtime is that attempt's sessions. Answering "how many quests has this
character done" from one attempt would give the last attempt's tally, and a
reader would see the run one attempt at a time.

`/api/run/<id>` carries a `character` (`character.ts`) for a run with lineage: the
whole chain, oldest first, each attempt with its own figures, plus the totals
across them. **Nothing is written back.** What the runner records is the
model-visible surface and a methodology matter; an old run is read differently,
not relabelled — so the aggregation is the reader's and an attempt whose
`run.sqlite` predates a column simply contributes nothing to that sum.

What sums and what does not is the difference between a tally and a state:

- **Summed** — quests, xp earned, playtime, tokens, tool calls, snippets,
  replies, deaths, flights, spells learned, talent spends, trades. A sum over
  attempts where NONE recorded a kind is `null`, never 0; where some did, those
  are summed and the rest contribute nothing.
- **The furthest attempt's** — level (the highest any attempt observed; a
  character never de-levels), money, and `achievements`, which is already
  cumulative because the tap reports the character's whole backlog. Summing it
  would count every achievement once per continuation. `atLogin` on the spell
  facts is the same shape pointing the other way: it is the oldest served
  attempt's baseline, since attempt 2 logged in holding attempt 1's book.
- **Cost is two sums and a coverage.** A `CostFigure` carries a basis, a price
  id and a date, and a chain whose attempts were one provider-reported, one
  priced from the table and one neither has no honest single basis — so
  `CharacterCost` adds the dollars and states how many attempts each sum covers,
  keeping actual and expected apart as `CostView` does. `asIfMetered` rides
  along so a subscription character does not read as a bill, and
  `actualBackfilled` counts the attempts whose actual includes turns the CLI
  never reported a cost for (docs/COSTS.md), so the sum wears the same `*`.
- **Token source degrades to the weakest.** One `snapshot`-sourced attempt makes
  the character's total under-read, and labelling it `reported` because the other
  eleven were would hide the caveat the label exists to carry.

The chain is `lineage.ts`, shared with the dashboard over the `@viewer/*` alias,
so the ladder's row, the runs table's column and this aggregation cannot
disagree about which attempts belong to one character. The chain served is the
**forward** one — the deepest under the root — because a reader on attempt 11
wants to see 12. The gate is narrow: the block runs only for a run that is
freeplay or names a `continuedFrom`, so a scored run's page pays nothing for it,
and behind the gate it reads the same results listing the ladder does
(`resultRuns`, held for fifteen seconds and then served while the next one builds).

`characterViewOf` itself is **universal**: every run
the set holds gets a view, and a scored run's is a chain of one attempt. Null is
reserved for a run the set does not hold and for a stillborn launch. Aggregating
universally is not printing universally — a strip reading "attempt 1 of 1" is
noise standing where a fact should be, which is what `hasLineage` says — so the
two routes above embed the field only when the chain has more than one attempt,
and a reader who wants the degenerate view asks for it:

`GET /api/character/<id>` serves one character whole: the view, plus every
attempt's state samples laid end to end with the attempt each came from. That
pairing is the only thing that finds an attempt boundary — a relaunch can follow
a logout by a second — which is why it is on the wire rather than left to the
page; a resume inside an attempt comes off that attempt's `sessions` in the
view. The id may be any run in the chain, not only the head, and the series
reads the same store-then-record path `/api/run/<id>` reads its own states
through. Public mode serves it, projected by the run detail's own projectors
applied across the chain.

## A party member's records

A Deadmines party attempt is five runs, one per member, launched, stopped and
counted together (docs/proposals/GROUP-PLAY.md). Membership is the run's own
stamp, `meta.config.party`, read as recorded (`campaignFieldsOf`): every row
of a member carries `party: { id, member, size, role, index }`, where the id is
the attempt's run-id stem, the role is the member's and the index is its place
in the stamp's member order, the leader at 0. Nothing groups by parsing a run
id. A run from before `role` and `index` has neither.

`/api/run/<id>` of a member also carries `party` (`party-marks.ts`): the member
list off the stamp with each member's account left off, the `instance`, `kill`
and `group` milestones off the same incremental tail as the deaths, each
death's time (which the run page's public death sites leave off), the
member's own party chat off its trace (`readTraceChat`, the server's echo of
its lines, so five members' lists never repeat each other), and where it last
was, off its session record's `live.json` (a 0.5 run's newest state sample). A kill is named by the run's own client
cache (`client-cache.json`, the creature query the client was answered), and a
zone or area by the `WB_AREA` event the run was served for that id
(`areaNamesOf`); a run that was never told a name carries the id alone. A
party needs no route of its own: the dashboard builds the attempt from the listing and the
five details (`dashboard/src/lib/party.ts`), on the private viewer and the
public bucket alike.

## A raid's seats

`/api/attempt/<id>` (`api-attempt.ts`) is a group whose runs are not one a
member, as its seats: a fan-out run by its run id, or an attempt a record in
the runs directory names (`runner/src/attempt.ts`), so one agent's raid and a
mix of agents read alike. A seat carries what `party` carries of a member, off
its own character's session record, with the role its run's definition gives
the character, the id its track is asked by (`trackId`), and `problem` where
the run it names is not there, never played the character, or shares it with
another. Null for an id that is neither, a party's included.

It is private: kills, raid chat and places by character are more than the site
publishes of a fan-out run, so a public handle answers null before it reads
anything, the snapshot client asks the bucket for nothing, and a published
raid keeps its replay (below).

## A fan-out run's characters

A fan-out run is one agent driving several characters: one trajectory, and a
session record per character in `<run>/sessions/<Character>/` instead of a
`session/` (docs/ARCHITECTURE.md, "Persistence"). Each character is a session
of its own in `runs-source.ts`, under `<run-id>~<Character>`: `~` never
occurs in a run id, so the split is unambiguous, and it needs no escaping in
a URL path. A packed window of one carries that id as its `run`. A
single-character run's id stays its run id, byte for byte.

The run itself lists like any run, with its row off `meta.json` naming no
character (its launch names the first; none is the run's), and its level and
xp its lead character's: the highest level, the higher xp then the name
breaking a tie (`fanoutLead` in `runner/src/run-reader.ts`), read off the
store's rows under the characters' ids (`withFanoutLeads`) or off their
records, the same rule either way. Its money, quests and curve stay empty:
they are no one character's. Its `/api/run/<id>` adds `fanout: [{ id,
character }]`, the characters in name order, and `fanoutLead`, the name of the
character its level and xp are, fields no other run's detail carries; the run
page names the lead beside its xp bar, lists the characters, and shows the
picked one's character and events through the inspector's API.

A character's replay feed is `/api/run/<run-id>~<Character>/track`, `/trace`
and `/trace/<t0>`, read as a run's are off its own record and the store's rows
under its id, with the run's row answering the model, the harness and whether
the track can still change; it carries no travel marks, which are the one
trajectory's. The run's own `/track` has no points and adds the same `fanout`
list, and the map replays every character's track on one clock, as it does a
party's members. The live map's feed (`/api/positions`, `positions.ts`) has a
pip per character standing inside the window, under its session id, with its
own level, xp, money and gauges off its record; the agent's episodic line and
the nearby flag are left off, since the one names no character and no
`/nearby` route answers a character's id. Everything else that reads "the
run's session" (the trace, the nearby ring) answers empty for a fan-out run
rather than present one character as the run: the run's own id opens no
session. A
public handle withholds the run and its characters' ids whole, as it does a
run whose driver is not a model, and the publisher hands it back as withdrawn,
unless the run is an attempt of a one-agent eval with a board (`deadmines-solo`,
`onyxia-solo`, `naxxramas-solo`; `isWithheldFanoutRun`): those ids' runs are
published with their tables (operator delegated, 2026-11-15, for the first),
the run's own detail, track, entries and scratchpad, and each character's
replay feed (`/track` and its trace windows, operator 2026-12-09), which a
public handle answers for such a run's characters and no other's. The run's
track lists them (`fanout`); its detail carries neither that list nor
`fanoutLead`, and no character's session record is published; each
character's track carries its `fight` as numbers (`projectFight`, operator
2026-12-11), as every published track does.
`roster.json`, the characters' session tokens, is read for one thing: a public
body that names the run has every one of those tokens struck from it
(`publicText`, `strikableSessionTokens`). It is never served, copied or logged.

## Token accounting

The runner records a provider `usage` block on `response` entries whenever the
provider returns one, so those counts are measured. Cache figures a provider
never mentions come back null, never `0`: an OpenAI-compatible endpoint reports
cache reads as `cached_tokens` and says nothing at all about writes, and
"unknown" is not "none". **Runs recorded before usage logging landed report
estimates instead** — characters ÷ 4, flagged as estimated — and newer runs
carry provider-reported counts automatically; the viewer decides per run by
whether it finds any usage in the file. A turn's reported prompt size replaces
the estimate for that turn, so the two never double-count. The accounting is
`runner/src/run-totals.ts`, which the collector runs too.

The one exception is the claude-code harness (driver id `claude-code`, formerly
`claude-subscription`). Its
driver discarded the CLI's usage objects early on, and a characters ÷ 4
estimate over a session that reuses an enormous cached prefix is off by orders
of magnitude — so those runs report no usage rather than a number that would
mislead. Runs recorded after the fix carry real counts, cache writes included.

## Positions, the map feed, and tiles

`/api/positions` is the feed behind the map: for every run with no termination
reason, the newest `state` row that actually carried `map, x, y` — not simply
the newest row, since a level-only sample would otherwise blink an agent off the
map — dropped if that reading is more than ten minutes old. By design the
renderer consumes only that array and never touches the run store, which is what
lets a replay mode plug a trajectory reader into the same shape later. The
coordinate transform lives on its own in `worldmap.ts` with no imports,
for the same reason, and the dashboard imports it rather than copying it.
A position carries no inventory: the map's sidebar reads what a live character
wears and carries off the trace's character sheet, and the newest reading on
the feed ran the public delay ahead of the pip; the run row keeps it
(`/api/run/<id>`, the run page's "carrying").

The feed is polled every few seconds, so it opens as little as it can. Only
runs the store lists as unterminated, with a trajectory it last saw inside the
window (plus five minutes for the collector's lag), or a session record whose
`live.json` was rewritten inside it, are opened at all: the fleet's
hundred-odd paused runs were each an open a poll for nothing. A v1 run that is
opened has its `live.json` read for the position, its samples for the gauges
and the quest counts, its newest move and its row's reflection window; a 0.5
run has its `run.sqlite` opened once for the same. Its `episodic.jsonl` is
read from the end.

`/api/run/<id>/track` is the replay's feed: the positioned samples as points,
and what the character wore and carried along them as `inv`, a reading
wherever the stored inventory changed, written as the slots that moved since
the reading before. The codec and the format are the inspector's
(`@wrathbench/inspector/codec/inventory`), import-free so the dashboard folds
with the same code. The whole inventory on every changed
point was most of a long run's track (24.7 of a level-43 character's 30.3 MB,
re-uploaded by the publisher on every pass while the run was live), and the
patches say the same readings in 136 KB. It is built at read time from the
same samples, so nothing about what is recorded changed.

`/api/run/<id>` also carries `reflections`: the turns the run spent reflecting,
as half-open `[fromTurn, toTurn)` ranges off its `reflect_window` records, with
`toTurn` null when the window ran to the end of the run. Half-open because both
records are written at the top of a turn, before the model answers it, so the
close names the first turn spent acting again — `run-marks.ts` owns the reasoning.
It is served whole rather than derived by the reader, because the `open` that
starts a window routinely sits above whatever slice of entries the run page has
loaded. Turn indices carry nothing of the world, so they survive the public
projection.

Each position also carries what the character last *said* it was doing and
whether it is thinking rather than acting. `status` is the newest entry in the
run's `episodic.jsonl` — the model's text under the harness's own turn/level/zone
stamp — read as a file, because that log has no sqlite half and the viewer must
not create the directory a writer would. `reflecting` is the run's `reflectingSince`
being set (`meta.json` on a v1 run, the `run.reflecting_since` column on a 0.5
run): the trajectory keeps the window's transitions, the stamp keeps the
current answer, and a process boundary clears it, since a resumed run starts
with a fresh gate. Both publish: the entry is the model's own words under a
zone *name*, and names and model-authored text are published
(docs/DATA-AND-LEGAL.md, "Trajectory logs").

Tiles come from the minimap extraction in `minimap/`, which writes
`data/minimap/<mapId>/<row>_<col>.png`, and its bakes, which write the
zoomed-out levels as `data/minimap/<mapId>/minimap/<z>/<row>_<col>.png` and the
painted art layer as `data/minimap/<mapId>/art/<z>/<row>_<col>.png`, both for z
1..6. The transcode in `minimap/` derives the served tree from those masters
under `data/minimap/web/`: the natives as indexed PNG at the same names, the
pyramids as `<z>/<row>_<col>.webp`, and a per-map `index.json`.

`/tiles/` serves every shape from there under the same path, integers only
(and the layer from a fixed list). A served file that is missing, or older
than its master, is answered from the master and typed as what it is, so a
machine that never ran the transcode still draws every tile. A pyramid tile is
asked for as `.webp` only; its master's `.png` name is not a route.

The index is withheld (404) when it is older than any of its map's master
directories, so the page asks for every cell rather than trust a stale list.
Copying `data/minimap` to another machine wants mtimes kept (`tar`, `rsync -a`).

Tiles are cached for a year since they never change (public mode with `WRATHBENCH_VIEWER_TILES_PUBLIC=1` sends a
private one-hour cache instead — see "What it will not serve"). The art is the
exception: it is re-baked in place while its look is tuned, so it is sent
`no-cache` (`private` in public mode) with an ETag and Last-Modified, and an
unchanged tile is a 304; the index is sent the same way. Nothing extracted yet is a normal state, not an error: a missing tile
draws as a labelled grid square, so the map works on a machine that has never
run the extraction. The public site's tiles are a separate upload
(`docs/RUNBOOK.md`, "Public dashboard").

## The trace: positions second by second

A run's trace is positions at about 1 Hz and the unit state beside them
(health, power, auras, combat, a cast, a flight). The codec is the
inspector's (`@wrathbench/inspector/codec/trace`, in the stack) — one segment
per run per UTC-aligned five-minute window, columnar and delta-encoded, with
its format at the top of the file — and it imports nothing, so the
dashboard's player decodes with the same code. The inspector's readout
(`wrath-mcp/inspector/src/readout.ts`) is the reads, all ranges.

Where the rows come from is the run's **session**, opened through
`runs-source.ts`, WrathBench's implementation of the inspector's source
interface over two homes. A v1 run has a session record in `<run>/session/`,
written by the stack (`wrath-mcp/docs/SESSION-FORMAT.md`), read through the
inspector's own store reader under the run's id. A 0.5 run has none: its
trace and movement intentions are the `trace`, `trace_dict` and `move` tables
of its `run.sqlite` and its ring one-minute files in `<run>/nearby/`, and
`legacy05-source.ts` reads those with the 0.5 viewer's queries and hands them
on as the v1 record's rows. Nothing on disk is converted, and
`runner/test/legacy05-golden.test.ts` holds the API's answers over frozen 0.5
runs to what they were. The codecs and every route below are the same for
both.

The same rows carry the character sheet: money, equipment, worn bags, what is
carried, durability, the quest log's ids and counters, visible reputation,
skills and turn-ins, as numbers. What is carried is the backpack (bag 255,
slots 23-38), the worn bags' contents, the keyring (bag 255, 86-117) and the
currency tokens (bag 255, 118-149): everywhere the server counts toward a
quest's items. The bank (39-73) and the vendor buyback slots (74-85) are never
read. A segment states each part whole in its
keyframe and as patches after it (the rows that changed, and a key alone for
one that went), and `sheetAt` folds it at a playhead, apart from `stateAt` so
the unit frame's per-frame read never copies an inventory. The item names and
quest requirements travel as dictionary entries (once per record segment in a
session record, once per id in a 0.5 run's `trace_dict`); every read joins the
ones a segment references into its `items` and `qreq`. A segment from before the
sheet has none of its keys, which reads as "not recorded", never as empty
bags.

They also carry what the character said: each line the server echoed back as
its own (say, party, raid, yell, emote, and the sender's copy of a whisper),
kind and text, as a `chat` event the map's bubbles read. Like a turn-in it is
an event and never state, so no keyframe holds it.

- `/api/run/<id>/trace` is the index: `segs`, the closed windows that have
  rows as runs of `[firstT0, count]`, and `tail`, everything after them
  encoded so far. A window closes `SETTLE_MS` (a minute) after it ends, so a
  row the recorder drains late still lands in it; until then it is in the
  tail, which is why the tail spans two windows for that minute.
- `/api/run/<id>/trace/<t0>` is one window. A closed one never changes and is
  sent with a year's immutable cache; the open one is sent `no-store`; one
  with no rows is a 404.
- `/api/run/<id>/track` gains `trace: {segMs, segs}` and each live position on
  `/api/positions` gains `trace: {segMs, recent, tail}` — the last three closed
  windows and the tail, from one range read — so the live map and the replay
  read one shape, privately and publicly.

A run from before the recorder has no trace at all, and every one of these
answers as "no trace": an empty index, a 404, and no `trace` field at all, so
its track is the bytes it always was. The track's window list is memoised on
two numbers that move whenever the trace is written (the newest segment's
size and mtime, or a 0.5 run's database file's), which is what keeps the
publisher from opening every run on every pass. In public mode a segment crosses
`projectTraceSegment`: no `target`. Deaths are public, so `dead`, `ghost` and
the gauges at a corpse pass. The sheet passes as numbers with its items'
template names, and never the bank or the vendor buyback slots. Chat passes
as kind and text, a credential's shape masked, and a public trace body has the
run's session token struck like its other text.

## Nearby units: the live map's ring

A live run also keeps the units around its character — creatures, pets and
vehicles in view, where each is going, and the packet fields and query answers
the map colours and names them by — in the `nearby` stream of its session
record, `data/runs/<id>/session/nearby/`, a ring of five-minute segments
(`wrath-mcp/docs/SESSION-FORMAT.md`, "nearby"). A player is never in it. It
is live only: about 15 minutes, unlinked as it ages, removed when the session
closes (every pause, stop and exit), never in the trace, the trajectory or
the store, and never read by a replay. (A 0.5 run's ring was one-minute files
in `<run>/nearby/` and did hold players, which the codec still decodes.) The
codec is the inspector's (`@wrathbench/inspector/codec/nearby`) — one columnar
window, its format at the top of the file, import-free so the dashboard plays
it with the same code — and the inspector's readout the reads.

- `/api/run/<id>/nearby?span=<ms>` is the last `span` (default 60 s, at most
  the ring's 15 minutes) as one window: a keyframe at its start and every
  change after it, up to the newest row the child wrote, which is the data's
  horizon. Uncached, and an empty window rather than a 404 for a run with no
  ring. Files past the ring's reach are ignored whether or not the writer got
  to unlink them, so a run killed hard serves nothing stale.
- A live position on `/api/positions` gains `nearby: true` while its ring is
  being written (its newest file is under 30 s old), so the map asks only
  runs that have units to show.

In public mode the window crosses `projectNearby`: creatures only — no other
player, nothing another player owns, charms or drives, nothing while it
targets another player or their pet — with the state cut to entry, name, type,
level, health, dead, service roles, the quest marker and "targets this
character". The layer stays lit while the character is down. Creature
guids stay, so a unit two characters see draws once. The position feed's
`nearby` flag is projected too.

The public site gets the same window, live only. Each publisher pass reads
the last `PUBLIC_NEARBY_SPAN_MS` (twelve minutes: what the public map's
playhead, about nine minutes behind, needs until the next pass lands) of every
run the feed flags, straight after the feed, and `nearby.json` carries it by
run id (`projectLiveNearby`: through `projectNearby`, for flagged runs only,
cut to the span). `live.json` names that object and keeps the flag only where
the window is. Nothing else in the bucket names a unit, so the next pass after
a run's ring goes overwrites its window with nothing, and no history of
positions accumulates anywhere (docs/PUBLIC-DASHBOARD.md, "The units around a live
run").

## The timeline's marks

`timeline-marks.ts` is the one rule for what a run's timeline marks: a level
reached and a boss killed are chapters, a death is an event, and nothing else
is marked. The dashboard's bar, the chapter list and the camera all read it. A
run's detail carries what the bar needs: `leveling` and `deaths` as they were,
and `bosses`, the kills the server reported to the run whose victim is a boss
(creature rank 3, or a five-man dungeon's boss by entry, `isBossKill`), each
once, named from the run's own client cache. The field is there only where
there is one, so a run without keeps the body it had. In public mode a boss
is its time and entry and no name, and a death is its turn and its time
(`projectDeaths`).

## Camera replays

A camera may follow a run (`docs/DATA-AND-LEGAL.md`; the director that runs
it writes `camera/` in the run's directory). The viewer reads one file to find
the run's video, `camera/clips.json` (version 2), and serves three routes off
it (`camera.ts`):

- `/api/run/<id>/clips`: the video's parts in order, each with its moment,
  length, and `video` and `poster` named by the routes below; the chapters
  and caption cues on the whole timeline; and the time map between video time
  and run time (`video-time.ts`, which the pages convert with too). A run
  with no camera, or a list that does not read (a director mid-write, another
  run's id, not version 2), is a 404 in public mode and never a fault, so a
  publisher pass loses that run's video and nothing else; a private handle
  answers `null` instead, since the private pages ask on every run (a live
  run is labelled `camera` only after it is filmed) and a 404 is a console
  error on each. The parts end at the first that
  does not read or whose file is missing, so the timeline has no gaps, and a
  chapter, cue or time-map point past its end goes with them. A chapter is a
  level reached or a boss killed (`timeline-marks.ts`, the one rule the
  dashboard's timeline and the camera read too): a list cut before that rule
  also names turn-ins, zones and deaths, and those are not served.
- `/api/run/<id>/clip/<name>.mp4` and `.jpg`: a part's video and poster.
  Single byte ranges are honoured (206, `Content-Range`, 416 past the end;
  several ranges get the whole file), because a video seeks with them and
  Safari plays nothing without them. Validators are size and mtime, revalidated
  every time, since the open part is re-encoded under its name.
- `/api/highlight`: the home page's excerpt, a few seconds into one part
  around the newest chapter of any listed run (by the run time the time map
  gives it; a run's last seconds when no run has a chapter), on a 15 s window.

What is served is only what the list names, and only `clips/<file>` with a
plain file name: no clip route reaches the frames under `camera/frames/`, by
name or by any path. Every step is checked with `lstat`, so a symbolic link
anywhere on the way (the run, `camera/`, `clips/`, the list, the file) is a
404 rather than a file outside the run. A run's detail carries `camera: true`
when its meta.json does: a label, read off the file, and no part of the
listing or the condition.

In public mode the list crosses `projectClips`: the parts and their moments
pass, and every caption and chapter detail gets the strikes model text gets
(credential shapes masked, the container prefix made relative, the session
token struck by value at the route), clipped to one line. The media routes
serve in public mode too, since the snapshot publishes the same files, and a
run that is never published is a 404 on all three like on every other per-run
route.

### The live still

While a run plays, the camera writes stills to `camera/frames/<seq>.jpg`, the
seq zero-padded to six digits (`frames/000042.jpg`, `infra/camera/layout.ts`),
and a line each to `camera/frames.jsonl`. A private handle serves the newest one, for
the run page's live block and the map sidebar (`camera-live.ts`):

- `/api/run/<id>/camera/latest`: `{runId, seq, t}`, or `null` when the run
  has no frame (asked on every live run's page, filmed or not).
- `/api/run/<id>/camera/latest.jpg`: that frame, with `x-camera-seq` and
  `x-camera-time`. Any query string is ignored; the page adds `?seq=` so the
  browser sees a new picture, which may be a frame newer than the `t` it read.

Both answer `Cache-Control: no-store`; the picture is a 404 when there is no
frame. Only the last 16 KiB of the index is read, since it grows by a line
every few seconds for the whole run. The newest line that reads (one cut short
mid-write does not) names the frame, by `seq` alone, and the file's name is
made from it the way the camera makes it; a line's `file` must be that frame's
own or the line is skipped. When that line's frame is not on disk, the line
before it is used.
The checks are the clips' (`lstat` at each step, and opening without following
a link), and no other frame is reachable.

Live viewing is the private viewer's alone (operator, 2026-11-15). A public
handle has neither route, a 404 before anything is read. The publisher never
requests them and publishes no frame. The public build's client never asks for
a frame.

## How it handles big files

`request` entries embed the model's message array (the whole of it on an older
or CLI-scaffold record, the fresh user message on a fixed-loop slim one) and
`events_served` entries embed packets — every one the window fetched on an
older record, the ones the model was shown plus a `folded` count on a newer
one — so nothing ships the raw file to the browser. One `TrajectoryTail` per run scans the JSONL forward from wherever it
stopped, splitting on bytes (0x0A can never occur inside a UTF-8 sequence, so a
write that lands mid-character is safe) and keeping only a small summary plus
the byte range of each line. Big fields collapse to counts; the full JSON of any
single entry is re-read from disk on demand behind a click. The SSE tail
heartbeats once a second, so a quiet run can be told from a dead connection.

`/entries` serves one window: the tail by default, the entries from `?from=`,
or, with `?at=<epoch ms>`, the window that holds that moment (`entriesWindowAt`:
the last entry at or before it a quarter of the way in, clamped to the run),
which is how the run page's timeline jumps the feed to a time it has not
loaded.

Every reader of a run shares its one tail, so each SSE stream keeps its own
cursor into the tail's entries and sends whatever lies past it after any
scan, whoever ran it: a second tab, the run page's own poll or `/entries`
can no longer consume a batch an open stream then never sends. A truncated or
rotated file restarts every cursor from the top. Where a cursor starts is the
client's: the run page reads `/entries` before it opens the stream, so it
passes `?from=` (the first entry index it does not hold) and gets whatever was
written in between before going live. Each frame that moves the cursor carries
it as the SSE `id`, and the server prefers `Last-Event-ID` to `from`, so the
browser's own reconnect resumes with no gap and no replay. No start is the
tail's end; a start past it (a rebuilt file) is 0. The run page's tokens, cost,
coverage, speed and segments are accumulated by the tail as it indexes (the
token and speed derivations are held until it grows), so a warm poll and N
open streams cost one derivation per batch rather than a walk over every
entry each.

A v1 run's trajectory is the model side only, so its tail also follows the
run's session record (`record-feed.ts`): the `events` stream's milestones and
turn-ins and the `calls` stream's action log, movement intentions and served
event batches, each restated in the trajectory record shape the feed has
always drawn, given the turn in flight by timestamp, and merged into the
entries by time. A movement intention says whose it is as an action log does
(`callTs`, the call's dispatch stamp, and `routine`), which is how the run
page keeps a call's own moves on its card. Such an entry has no byte range in the trajectory: it keeps
a locator into its segment instead, and `raw` reads it again from there. What
the first v1 builds still mirrored into their trajectory (milestones,
turn-ins, actions, moves, tool-served batches) is skipped, so nothing shows
twice.

A tail keeps its newest `ENTRY_RETAIN` entries (twice the page's window)
summarised whole, and each older trajectory line as a skeleton: its index,
kind, time, turn and byte range. A page or stream batch that reaches back
past them (`window`) summarises those lines again off the file, which gives
the entry it always gave, since a summary is its line's alone. Kept whole, a
long freeplay run's index was every summary at once, over a gigabyte of live
objects for a 544 MB trajectory, and the public publisher built it while
rendering that run's track. A tail is still the heaviest per-run thing the
viewer holds, so they are evicted:
after ten idle minutes, or once the tails nobody is streaming index more than
a GiB of trajectory between them (least recently used first). A tail with an
open stream is never evicted. An evicted run costs its next visit a re-read.

## Caching and compression

What the viewer keeps between requests is either short, or keyed on what it
was built from:

- **Corpus-wide store reads** (`runRows`, `totalsRows`, the latest readings,
  the liveness listing, the facts) and the fleet roster are shared for three
  seconds (`sharedStore` in `shared-store.ts`): every route and tab inside the window
  gets the one read in flight. A write through the config API drops the
  roster at once.
- **The listing build** behind results, ladders, models and characters keeps
  its own fifteen-second window, stamped when the build settles. Past it, the
  listing held is served at once and one build runs behind it for every
  caller (`allResultRuns`): the ladder polls every thirty seconds, and a
  whole-corpus build on the one event loop used to hold every request behind
  it for about a second. A row so served is at most one build older. A listing
  older than a minute (`RESULT_RUNS_STALE_MS`) is not served: the caller
  waits, as the first request after a start does, so an idle viewer's next
  visit starts on a fresh one. A publisher pass drops the held listing at its
  start (`staleListing`), so it renders off one built for it. A build that
  fails replaces nothing, and one that has not settled in fifteen seconds
  (`RESULT_RUNS_BUILD_MS`, as long as the old window waited on a hung build)
  is given up on: the next caller starts another, and the late one never
  replaces a listing built after it.
- **`/api/fleet` reads no corpus-wide table but the liveness listing.** It is
  polled every five seconds by every open tab (the status badge), so the
  figures its table rows show (`runFacts`: level, xp, tokens, speed, actual
  cost, playtime, episode clock, served model) are point reads of just those
  runs — each job's run and the paused run on each idle account
  (`fleetRunIds`) — built by the listing's own `listRowOf` and shared over
  the same three seconds for the same set of runs, and its
  `runCount` is the liveness listing it already read. Those cells used to cost
  the page the whole `/api/runs` (2.4 MB) a minute.
- **A replay's body** (`/api/run/<id>/track`, a fan-out character's too) is
  kept as served, under a key that names everything it was built from
  (`trackBody` in `api-run.ts`): the store's stamp of the run's `states` and
  `moves` rows (`seriesStamp`: row counts and newest `ingested_at`, one small
  query), and the body without its points, inventory and moves, which carries
  the rest. The same key returns the same bytes; any write the collector makes
  to the run moves the stamp and the next request rebuilds. A paused freeplay
  character's 29 MB track is built once instead of on every visit. A settled
  run (terminated, its files quiet for five minutes) keys on `settled`, as it
  always has, and a body built while any of the run's series was empty in the
  store (so read off the files, which may gain rows before the store does) is
  served and not kept: a live run with no moves or no inventory is rebuilt
  each time, as before. A public handle (the publisher's,
  which releases each run once rendered) keeps settled runs' bodies only. The
  last twenty bodies are kept (`TRACK_MEMO_RUNS`, two raids' characters),
  within 256 MiB (`TRACK_MEMO_BYTES`), least recently used first, and a body
  goes with its run's tail and on `release`. A settled run's track is
  answered with a weak ETag and `no-cache`, so a revisit is a 304. Not
  `immutable`: the body also names the character's next attempt, which
  appears when a continuation starts. The boss-fight part of a track
  (`fight-read.ts`) is kept the same way, under the stamps of the two session
  streams it reads, for the last forty sessions; a live session also keeps
  each stream's fold over its closed segments, so a moved stamp reads only
  the open segment and any new one, not a multi-day trace again.

Every API response carries a `Server-Timing` header (`server-timing.ts`): the
request's total, the time it waited on store reads (summed, so parallel reads
can exceed the total) with their count, and the encoding's. A listing served
while its next build runs shows no store time.

On the sqlite store every read is synchronous, so it holds the event loop
while it runs. All but two are key lookups or reads of a table of one row per
run, well under a millisecond. The two that are not: the corpus-wide series
read behind the results and ladder build (`stateRowsByRun`, every listed
run's samples; 430 ms for 400,000 synthetic samples on a workstation, where
ClickHouse's answer to it is parsed as JSON on the same loop), and one long
run's series on its own page (`stateRows`, about 10 ms per 20,000 samples).
A finished run's inventory history and moves are not in the file but in its
sealed objects (`collector/README.md`, "Sealed series"): streamed and decoded
a frame at a time and each frame a line at a time (no frame-sized string),
its size and sha256 checked, on the event loop as any store read is. It never
forces a collection, which would stall the loop for most of a second on a
large heap; it yields one timer turn every 2 MB decoded instead, which lets
the engine collect and other requests run. On a synthetic character with
204,000 inventory samples and 240,000 moves, reading both peaked at 372 MB off
the objects against 424 MB off the tables (medians of five), and its 151 MB
track took within 2% of the tables' time; on a lighter one (34,000 and
120,000), 143 MB against 148 MB. A sealed object that
cannot be read, or an objects store that does not answer, fails that run's
track and character page, as an unreachable store does, and nothing else; the
publisher keeps that run's last published version.

The listing's order and the map's do not rest on the store's: runs that
started in the same millisecond are listed by run id (byte order). That tie
was unpinned before, left to whichever order a store read in; only tied rows
can have moved. `test/viewer-sqlite-store.test.ts` serves the listing, map
and run routes off the in-memory store, the same read in reverse and the
sqlite file, and requires the same bytes from each; its ClickHouse leg runs
`clickhouseStore`'s parsing over a stand-in that answers each query from the
in-memory store, so it does not run the SQL itself.

JSON bodies over 8 KB are compressed — brotli at quality 4 where the client
accepts it, gzip otherwise — with `Vary: Accept-Encoding` on every JSON body.
Listing bodies shrink 8–17× (`/api/runs` 2.4 MB to ~200 KB). The SSE tail,
tiles, the SPA's files and plain text are never read or encoded. A caller that
sends no `Accept-Encoding` — the snapshot publisher, the render rig, a test —
gets plain bodies.

The listing routes and the map read the store's latest readings without
`items` (`latestReadings`): the inventory column is nearly all of the states
table and no listing row shows one, so a private `/api/runs` row carries
`items: null`. A run's own page reads its inventory off `latestState`.

A request's counts (`messageCount`, `systemChars`, `promptChars`) come off its
message array on a full record and off the fields the writer stored on a slim
one, so a file that switches shape at a resume reads as one run. The raw view
of a slim request is what the model saw, not the slim line: the window's
records are read back (a walk to the response of `window.fromTurn`, no
further), the system text is found by its hash, and the request is rebuilt
through the replay's own code (`runner/src/request-record.ts`) and served with
`messages` and a `rebuilt` verdict — `{ verified: true }` only when it hashes
to the bytes that were sent, otherwise the error. Raw entries stay withheld in
public mode, and the public projection publishes the same request fields for
either shape and none of the slim record's own.

## Endpoints

Everything under `/api` is read-only with one exception: the config API and
the admin routes below, which are the only write surface the viewer has and are
mounted only with the admin switch on, never in public mode. Everywhere else no route accepts a body, every database is opened
readonly, and the runs directory is only ever listed and read. The routes and
their response shapes are `api.ts`, the route modules it mounts
(`api-results.ts` the results and ladder builder, `api-run.ts` a run's own,
and, imported only with their group or switch on, `api-fleet.ts` the
runner's, `api-evals.ts` the evals', `api-modules.ts` the module ladder's,
`api-arena.ts` the arena ladder's,
`config-api.ts` and `admin-api.ts` the admin switch's; over the tail cache
`api-tails.ts` and the shared `api-context.ts`), and `api-types.ts` with a
file of each group's own beside it (`api-types-runner.ts`,
`api-types-evals.ts`, `api-types-modules.ts`, `api-types-arena.ts`,
`api-types-admin.ts`, along
the same seams); anything that is not a route is the
built SPA, or the not-built notice when there is none.

### The module ladder (private)

`/api/modules` and `/api/modules/<id>@<hash12>` (`api-modules.ts`) are the
evals group's and exist only on a private handle: a public one answers both
with the 403 every withheld route gives, before reading anything, the
dashboard's snapshot client refuses both, and the publisher renders neither,
because modules, their statuses and their scores are private
(`runner/src/module-store.ts`). The first is every suite row in the config
store with its champion and each module's status, reason, lineage and screen,
`bun wb inspect modules --json`'s own readout of the suite (`readSuiteTable`
and `modulesJson` in `infra/inspect-modules.ts`: one derivation, not a second),
each module's held-out lift per subject, the scheduler's tally of its squares,
and the research loop's policy, the caps holding a subject today and the
fleet's proposal records where they are beside the runs (on the cluster they
are on the fleet pod's mount only, and the route says so). The second is one
module: its manifest facts, its files by path and size, its lineage and
children, and per suite each scenario's cells against control, its parent and
itself alone, with the runs behind them. A suite's reading reads every
counted run, so it is held a minute per suite; the rows are read fresh. A
module's file text is in neither: it is the config API's
(`GET /api/config/module-defs/<ref>`), behind the admin switch.

### The arena ladder (private)

`/api/arena` (`api-arena.ts`, derived in `arena.ts`) is the evals group's and
withheld from a public handle as the module ladder is, and the publisher renders
nothing of it. A match's two runs are withheld by the rule for any fan-out run
whose episode id has no dungeon board (`isWithheldFanoutRun`), so an arena id
stays out of that list. It reads three things: the match rows beside the runs
(`arena-match-<id>.json`, one file a match, written once;
`runner/src/arena-match.ts`), the runs' own records for what each side cost,
and the config store's `arena` row for the pool and what it owes
(`runner/src/arena-pool.ts`): a match on any series fills its pair, one of an
earlier format (another episode id, with a table of its own) does not, so the
series a table shows and what the pool still owes are two questions. A row holds the signals, never a rating: each
round's scoreboard as each side read it, the winner the server named, and the
harness's own ruling beside it with its reason, keyed by entrant, because the
server deals the gold and green rooms anew each round.

The match replay (`/map?match=<id>`, dashboard/README.md) has no route of its
own: a round's map id and times and each side's run and characters are in this
body, and the six tracks are the runs' own, so all of it is withheld where these are.

`playing` is the matches being played, for that replay alone: they are on no
table and in no count. Each comes off the state file its job keeps
(`arena-state-<id>.json`, `infra/arena-record.ts`), which is written once both
runs are up and holds only the rounds already ruled, so the round being fought
is read from what the two runs say of it (`arena-side.json`). A state file that
is stale, does not read, or whose match has its row is passed over in silence:
the supervisor settles it, and this route only looks.

A table is one series of one episode id under conditions that may share a
chart (`condition.ts`). A void match is listed and counts nowhere. So is one
whose two sides are one entrant, whose conditions share no table, or whose
clock was overridden, with why.

The rating (`arena-rating.ts`, versioned) is Bradley-Terry on Elo's scale, a
200-point lead being 76% of the points, centred on 1500 within each set of
entrants some chain of matches connects. Two sets do not compare, and an
entrant with no counted match has no rating. Each match enters as one result,
its share of its rounds with a draw as half. The rounds of a match are
the same two programs minutes apart, and how alike they come out cannot be
measured at one match a pair. Counting them as five results claims a
precision that fails when they are alike; counting one does not. The prior is
normal, 600 points wide: it keeps an entrant that won everything finite.

`infra/arena-rating-sim.ts` draws pools of known strengths, plays every pair
once and counts how often the 95% interval holds the truth. Over 1000 pools a case, with
strengths spread 200 points (one standard deviation) and rounds half dependent:

| entrants | matches each | coverage | interval | pairs in the right order | pairs told apart |
| --- | --- | --- | --- | --- | --- |
| 4 | 3 | 99.9% | ± 368 | 81% | 0% |
| 8 | 7 | 99.9% | ± 283 | 86% | 1% |
| 12 | 11 | 99.9% | ± 235 | 89% | 7% |

Over spreads of 100 to 400 points and rounds from independent to fully
dependent, coverage is never under 97.5%, nor under 95.1% for a pool's best and
worst entrants. So one match a pair orders a field far better than it separates
two of its members. A rating is provisional under 7 matches, the first count at
which a newcomer's interval comes within about 300 points either way (± 296 at
seven; ± 442 at three): at one match a pair, a pool of 8 is the smallest that
leaves it.

### The inspector's API

`/api/inspector` is wrath-inspector's own API (`wrath-mcp/inspector/README.md`,
"The API"), mounted over the runs through `runs-source.ts`: `/sessions` lists
every run with a v1 session record, under its run id, and each fan-out
character under `<run-id>~<Character>` with the run id as its `group`, and
`/sessions/<id>/…` reads one, its streams by range, its tail over SSE and
its packed trace and nearby windows. A 0.5 run is not listed, because it has
no `session.json`, and still opens through the adapter. It serves the record
as it is, unprojected, but for `session.json`'s `id`, which reads as the
session's id here (the run id, or a fan-out character's `<run-id>~<Character>`):
the record's own is the session token's fingerprint, the name of the module's
audit files, which nothing the viewer serves may carry. Unprojected,
a public handle withholds every path of it with a 403, as it does the raw
lines and the run's tail. The run page's session
events read it.

### The config API (the admin switch)

The fleet config is the sqlite store `docs/RUNBOOK.md`, "Where the config
lives", describes (`runner/src/config-store.ts`); an edit here is live one tick
later with no restart. The UI over these endpoints is the dashboard's `/admin`
page (`dashboard/src/pages/Config.tsx`, with its sections in `ConfigAdmin.tsx`;
`/config` redirects there). Its nav link appears only on a private build served
by a viewer with the admin switch on, which is the same condition these routes
are mounted under.

A write needs a store, and only a seed creates one (`bun wb config seed`), with
one exception: on a deployment with no runner group, which has no roster to
seed, the first `PUT` or `PATCH` of `site` creates it, validated as any write
is. With the runner on, a store holding only a site would refuse a plain seed
and stop reading as empty to the supervisor, so there the first write stays the
seed's.

A *key* is a row: `roster/<name>`, `campaigns/<name>`, `credentials/<id>`,
`queue/<n>`, or one of the singletons `_notes`, `preflight`, `accounts`,
`policy`, `site`. Published campaign
definitions (`campaign-defs/<id>@<version>`) are rows too, listed and readable
here, but every write route refuses them with a 400: only
`runner/src/campaign-publish.ts` writes one, once.

| path | what |
| --- | --- |
| `GET /api/config` | the whole config as one document (the shape `infra/fleet.example.json` shows), plus `keys`, `version` (moves on every accepted write) and whether the store has been seeded |
| `GET /api/config/<key>` | one row's document |
| `PUT /api/config/<key>` | replace one row |
| `PATCH /api/config/<key>` | shallow-merge into one row |
| `DELETE /api/config/<key>` | remove one row |
| `GET /api/config/audit?limit=` | the change history, newest first, with the before and after documents |
| `POST /api/config/export` | render the store to a config document, for reading or diffing against an earlier export (never for committing); returns `{ bytes, text }` and writes no file — a body naming a `path` is a 400 (the operator's CLI, `config-store.ts export [file]`, writes locally) |
| `GET /api/config/proposed` | the drafts (`drafts.ts`): pending ones newest first, the ignored apart, each with its slug-derived billing, catalogue price, routing and e90 estimate, plus the token profile the estimates were priced at |
| `POST /api/config/proposed/fetch` | one bounded read of the OpenRouter catalogue: proposes every tool-calling model the roster does not run and nobody ignored; 502 with the reason when the catalogue cannot be read |
| `POST /api/config/proposed/ignore`, `…/unignore` | `{ model }`: remember a draft as ignored, or put it back |
| `POST /api/config/proposed/promote` | `{ model, name, tier, race?, class? }`: write `roster/<name>` through `parseFleet` like any `PUT`, and drop the draft in the same transaction |

Drafts are `proposed/<model id>` rows of the same store that no config reader
sees (`config-store.ts`, "The draft key space"). Only a promotion is a config
write: it alone is validated, version-moving and recorded in the history. A
fetch or an ignore is bookkeeping on rows nothing schedules, so it leaves the
history alone; an ignore records when, and the actor (`viewer` from the page),
on the draft. Model ids travel in bodies, never in the path.

Every write renders the whole candidate config and runs it through
`parseFleet` — the same function the supervisor refuses a bad config
with — so a rejected edit is a 400 carrying that refusal word for word, and
nothing the app accepts can be rejected at the next tick. An accepted write
lands in `config_audit` with what is known without asking: when, the key, the
before and after, and the path it came by, `viewer` (the CLI's are `cli`).
Nothing asks who or why. An `x-wrathbench-note` header, if a client sends one,
is kept as the note, and an `x-wrathbench-actor` header replaces `viewer`; the
dashboard sends neither, and older rows keep the actor and note they were
written with. The viewer has no authentication of its own (loopback, or a trusted
LAN behind `WRATHBENCH_VIEWER_LAN`), so the admin switch on a handle that is
not public is the whole of the authorisation — which is why a handle without
it answers 404 rather than the 403 it gives for a withheld read route.

What stops a web page on another site from writing through a LAN browser is
`write-guard.ts`, in front of every route on a handle that is not public, admin switch or not: any method but
GET, HEAD and OPTIONS must be `Content-Type: application/json` (a cross-site
page can only send that after a CORS preflight, which the viewer never
grants), must not carry `Sec-Fetch-Site: cross-site`, and, when it carries an
`Origin`, must come from the viewer's own host — compared by host and port,
not scheme, because behind the TLS ingress the browser's origin is https and
the request the viewer sees is http. A refusal is a 415 or a 403 before any
route runs. The dashboard sends every write as JSON, bodyless ones included.
It is not authentication: a non-browser client is not what it guards. DNS
rebinding, where the attacking page shares the viewer's origin, is the Host
allowlist's to stop (above), and it runs first.

A roster write is also held to the provider tables (`runner/src/credential-slots.ts`,
`runner/src/providers.ts`): an entry naming a key (`apiKeyEnv`; a key is a
credential's), or a base no credential provider serves, is a 400 and nothing
is stored.

Two things the page has to work around, and they are properties of this API
rather than of the page. There is **no if-version and no conflict detection**:
`version` is the last audit id and a write carries no expectation of it, so the
page re-reads `/api/config` immediately before each write and refuses when the
version moved under it. And **PATCH cannot remove a key** — it is a shallow
merge, and JSON has no `undefined` — while an absent `routing`, `idle` or
`billing` is a distinct, deliberate state; so the page PATCHes a set and PUTs
the whole entry with the key omitted for a clear.

### The admin routes (the admin switch)

`GET /api/admin` (`admin-api.ts`) is what the admin page shows beside the
config they edit; any other method on it is a 405 that points at the config
API. It carries the groups; every credential the store holds, joined
by id to the supervisor's status off `fleet-state.json` (whether its variable
is set, sessions on its slots, what its budget has used, holds, its last
indicting failure) and its health (`health: { state, reason, since,
lastCheck }`, `windows`, `fix`; `runner/src/credential-health.ts`), derived
from the store's switch, `WRATHBENCH_MODEL_KEYS` and the supervisor's
published inputs (its structured `holds` and a reader's `lastRead`), and null
while no supervisor is up unless the store or the chart already says what is
wrong; the providers a credential may name; and how publishing is
set, with the publisher's last flip, held passes and secret-scan withholds off
its state file.

`wrathMcp` is the agent stack, in every deployment. `module` is the module's
`/health` (`module-health.ts`), the one cached read `/api/info`'s `worldserver`
also comes off, read with the port secret and passed on as an allowlist of
fields, each only when it has its type: `url` (the viewer's own route, its
userinfo stripped), `ok`, `worldLoaded`, `build`, `protocol`, `startedAtMs`,
`uptimeMs`, `sessions`, `leases` and the named `limits`; never the body, so
the drop census, the world load and anything a later module adds stay behind.
A 503 is read too, for a world that did not load whole. When there is no
answer, `moduleError` says why: `unset` (no `WRATHBENCH_MODULE_URL`, and
nothing at the loopback default), `unreachable`, or `refused` (a 401: the
viewer's secret is missing or wrong). `secret` names the variable the port
secret is read from and whether it is set, never its value. `store` is the
session store's sessions that reached the world, as the runs page lists them:
how many, how many are live (`ended` null and `live.json`'s heartbeat inside
the listing's live window), the stack each reports, and each live one by its
viewer id, character and stack; never a directory's name, a fingerprint, or
an `owner` or `group` label. Null when the viewer reads no store.

It says nothing a viewer cannot know. "Set" is a secret the config store
holds that opens with this viewer's key, else the supervisor's word, unknown
(null) while no supervisor is up or for a credential renamed since its last
tick; `stored` says the store holds one, never which value. A stored secret
sealed under another key reads as not set, with why. "In the chart" is
`WRATHBENCH_MODEL_KEYS`, which a stored secret makes moot. `storeKey` says
whether this viewer can seal one. A Codex home's `login` is the supervisor's
device login: requested, starting, waiting (the link and the one-time code),
ok or failed. Publishing is the chart's non-secret settings; the target is
named only where the chart sets it as plain values, never from the Secret.

Three writes beside it, recorded in the audit like the config API's and
behind the same write guard:

- `PUT /api/admin/secrets/<NAME>` with `{ "value": "…" }` stores a
  credential's secret sealed (AES-256-GCM under `WRATHBENCH_STORE_KEY`, the
  name bound in), recording `secrets/<NAME>` in the audit with an HMAC
  fingerprint and nothing else. `<NAME>` must be a variable a stored
  credential names, and a token's or a key's, never a Codex home's. The
  answer is `{ name, stored, version }`; no route ever serves the value or
  its ciphertext, and a refusal never quotes the value.
- `DELETE /api/admin/secrets/<NAME>` removes it; the environment's value
  stands again.
- `POST /api/admin/codex-login/<id>` asks the supervisor to run `codex login
  --device-auth` against a `chatgpt` credential's home
  (`runner/src/codex-login.ts`): refused with no supervisor up, or with one
  under way. The page polls `GET /api/admin` while it is.

### What it will not serve

The `meta` trajectory entry embeds the whole run config. The runner now keeps
the module bearer token out of it (meta.json is the token's one home, for
`--resume`), but every run recorded before that carries it, and the generic
summariser would otherwise copy it wholesale into both `/entries?from=0` and
`/raw/0`. Redaction is keyed on field name at any depth
and applied at the two places a raw record can reach a client (`summarize` and
`TrajectoryTail.raw`). Older runs also carry the token where the module echoed
it into an action reply a snippet logged, which a key rule cannot catch, so
the public boundary strikes it by value as a backstop (`publicText`): every
public body that carries a run's text names its runs to `pub`. The operator's
handle serves the record as the model saw it. `apiKeyEnv` is deliberately kept: it names an environment
variable, and the value of that variable is never written to the trajectory.

The strike only reaches a body that names its runs, and only the token. So
the publisher scans every body once more on its way to the bucket
(`SecretScanner`, `runner/src/secret-scan.ts`, called from
`infra/publish-core.ts`), and a body with a finding is not written. It looks
for every secret the publisher can name by value — the credentials in its own
environment, and each run's session token read fresh from the run's meta.json
every pass — and for credential shapes no one can name: provider key prefixes,
JWT and OAuth tokens, cloud access key ids, private-key headers, `Bearer`
credentials, and 32 or more hex characters right after a word like "token",
"secret" or "key". It fails closed the way a failed upload does: the other
objects still land. A run whose new version has a finding is held back whole,
its row left at the version the bucket already holds, and the pass still
flips; a finding in any other body (an aggregate, `live.json`) leaves the
manifest unflipped and the site on the last generation that passed. The pass's log line and the state file's `secretScan`
name each withheld object, the rule and the count, never the matched text;
the scan clears when a pass comes through clean. Known values are matched in
one rolling-hash pass whatever their number, and the shapes in one regular
expression pass. A full local render of 346 runs (1,288 objects, 46 MB)
scanned in about a second with no findings. A credential too weak to match
without hitting ordinary text (shorter than twenty characters and one
character class, such as a default password) is not matched by value, and the
publisher names it at startup.

`WRATHBENCH_VIEWER_PUBLIC=1` makes the whole handle a boundary rather than a
set of routes an operator has to remember (GitHub issue #30): every
`/api` body is emitted through `pub`, which projects it in public mode with the
same projector the snapshot uses, so a route added without one fails
`viewer/test/viewer-public-mode.test.ts` rather than shipping unprojected. The
three routes with no projected form are withheld outright — raw entries and
minimap tiles (the unprojected record, and Blizzard-derived bytes) and the SSE
tail, whose whole point is unprojected entries as they are appended; a public
reader's window is the snapshot's one published tail instead. `/scratchpad` is
the deliberate exception, served in public mode because the model's own notes
are published as written. It is opt-in-to-public, not opt-in-to-raw: the run
page depends on raw bodies, so a public deployment sets the flag rather than
the developer clearing it.

What a public entry carries (docs/DATA-AND-LEGAL.md, "Trajectory logs"):
names and ids stay, game prose goes. `projectEntry`
(`public-projection.ts`) is an allowlist per entry type; an unlisted type ships
as its skeleton. `redactGameProse`
(`redact-prose.ts`) then replaces the prose fields enumerated from
`wrath-mcp/sdk/src/protocol.ts` wherever a
decoded payload turns up in a tool result: an event batch, a JSON value, a
`recent_events` line, a string holding JSON one or two levels down; a cut
fragment is redacted from its first prose key to the end, and a
`search_reference` result (wiki text) goes whole. Model-authored text — turn
text, snippet code, the scratchpad, the episodic log, console lines and any
result the model formatted as plain prose — is published as written; it can
quote the world, and that residual is stated in `docs/PUBLIC-DASHBOARD.md`.

Tiles alone can be opted back in with `WRATHBENCH_VIEWER_TILES_PUBLIC=1`, for a
deployment whose operator has decided it may serve them. It settles nothing —
the flag exists so the decision can be *acted on*, not so it can be skipped —
and it is off unless deliberately set. It also only loosens public mode: on a
private viewer it does nothing, since tiles are served there regardless. What
changes when it is on: the route answers instead of 403, with a short private
cache (so turning the flag off is felt the same day) and `noindex`; a miss stays
an uncached 404 and no path lists a directory. The startup banner says which of the two public shapes
is running. The static public snapshot is untouched by all of this: the
renderer builds its own public handle without the flag and asks for no tile, so
no bucket key can be one (`viewer/test/snapshot.test.ts` pins it).

Tail and summariser logic is tested in `viewer/test/viewer-tail.test.ts`; the
coordinate transform, the position feed and tile path validation in
`viewer/test/viewer-map.test.ts`; the API surface, redaction and static hosting
in `viewer/test/viewer-api.test.ts`.
