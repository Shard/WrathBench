# Public dashboard hosting

How the public site is hosted, and why. The app is at
`https://wrathbench.shard.page`, the data at
`https://wrathbench-data.shard.page`, and no Worker sits in the read path. The
Cloudflare setup is `infra/cloudflare/README.md`; the published JSON snapshots
this describes are the public face of what `docs/ARCHITECTURE.md`
("Persistence") records. GitHub issue #10 is the standing public-hosting
checklist; `docs/DATA-AND-LEGAL.md` remains the binding constraint set.

## Goal and constraints

The runs stay on the operator's hardware. The public
site is **push-based**: the lab pushes derived data outward on a timer, and no
public request ever reaches it — so a traffic spike, however large, is
Cloudflare's problem and not the lab's. Freshness of a few minutes is
acceptable; the cadence is 5 minutes, for the write-cost
reason in "Cost" below. (The harness's own
floor is finer than either: state samples land every 60s and the fleet
heartbeat every 30–60s, so even a 60s push loses almost nothing the private
dashboard actually has). Budget: Cloudflare free tier, with at most a small
paid step.

Push-out has a second benefit worth stating: the module hardening (shared
secret on the module port, token-to-character binding, snippet filesystem
sandboxing) gates any *inbound* public exposure of the control surface. A publisher that
only makes outbound S3 PUTs exposes nothing inbound, so the public dashboard
does not wait on it. The private viewer keeps its loopback/LAN posture
unchanged.

## The live viewer is not a public service

Public delivery is **static snapshots only**. `viewer` — the live
viewer, on loopback or an explicitly opted-in LAN — is private and
operator-only, and running it Internet-facing is unsupported: it reads the runs
directory, tails live trajectories, holds an SSE connection open per watcher,
and answers `/api/info` about the operator's own machine. Nothing about it is
designed to survive a public request rate, and no gate in this repo fronts it.

`WRATHBENCH_VIEWER_PUBLIC=1` is not a way to publish it. What that flag means
(GitHub issue #30) is: every JSON body the handle emits
crosses the same projection the snapshot publishes through, and the routes with
no projected form — raw lines, minimap tiles, and the SSE tail — answer `403
withheld in public mode`. That makes the flag a *boundary* rather than a set of
routes an operator has to remember, which is what the snapshot renderer needs
from it, since the renderer calls the same handle in-process. It is not a
hardening measure, and it does not make the viewer safe to expose. The same
applies to the cluster deployment: the public surface is the
static artifact bucket and the SPA in front of it, never a viewer, module or
MCP Service or Ingress.

## The architecture

Three pieces: a publisher on the lab, an R2 bucket as the data plane, and the
existing SPA built in a snapshot mode as the app plane. No Worker, no D1, no
KV, no Durable Object sits in the read path — every public read is a static
asset or an edge-cached object, which is what makes the cost ~$0 and the
hug-of-death survivable by construction.

### The publisher (lab side)

A Bun process (`viewer/snapshot.ts` for rendering,
`infra/publish-dashboard.ts` for the CLI, following the existing seam: render
logic lives with the viewer's readers, operational CLIs live in `infra/`). It
calls the viewer's `createApi` handler in-process — the handler is already "a
handler you can call directly", split out of `serve.ts` for exactly this — so
the public snapshot can never drift from what the private viewer computes.
On each pass it applies a public projection (below), diffs against what it
last uploaded, and PUTs changed artifacts to R2 with `Bun.S3Client` (a Bun
built-in; no rclone, no wrangler in the data path). Cadence: one pass every
five minutes (`WRATHBENCH_PUBLISH_INTERVAL_MS`, which the chart and compose
set; the script alone defaults to one minute), aggregate and per-run
artifacts only when their inputs change.
Runs as one long-lived loop (a k8s Deployment or a compose service beside the
fleet) rather than a CronJob, because change detection wants the same
persistent mtime/size memoisation the viewer already uses; a `--once` mode
covers backfill and smoke tests. The per-run half of a pass is rendered and
uploaded in batches of `WRATHBENCH_PUBLISH_BATCH` runs rather than
built whole and then pushed, and each batch's runs are then released from the
viewer handle, so what a pass holds does not grow with the runs tree; the
ordering below is unaffected, because those batches are the run wave and the
manifest is still written after all of them. That, with the trajectory scanners
reading in windows rather than whole files, is what puts a pass over a
1,016-run tree at 0.78 GB peak RSS rather than 4.4 GB. Credentials are one R2
key pair scoped to the one bucket, held only by the publisher.

The bucket is R2 here, and any S3-compatible one by configuration; a
deployment may also hold the public view back by a delay, publish only the
runs that have not ended, or publish nothing (`docs/RUNBOOK.md`, "Where it
publishes, and how"). A delay holds back exactly the keys a reader can reach
without the manifest: the three mutable files and the trace windows, whose
keys are their windows. Content-addressed objects go up at once because
nothing names them until the held manifest does, and the prune keeps whatever
a held pass names. Every default is the design above, unchanged.

A finished run is not rendered again once it has gone cold. That means all
its files have been still for 15 minutes (`COLD_MS`), past the live window,
the trace's settling and the collector's catch-up. A pass skips it, pointing
its row at the keys it rendered to last time, when three things hold: its
files' sizes and mtimes are unchanged, its listing row as the viewer served it
(not the few fields `runs.json` publishes of it) is unchanged, and so are
the rows of every attempt in its character. The bucket must also still hold
every object the row names, by the engine's record. A failed PUT or a pruned
version therefore puts the run back in the render. A skipped row's keys go
to the engine as `reused`, which registers them with the flip exactly as if
they had streamed: the version may have been written by a pass that failed
before its flip, and only the keep window keeps the prune off it. A key the
engine does not hold stops the flip.

A run whose new version trips the publisher's secret scan is held back
rather than holding up the site. The engine scans a streamed run's new
objects before writing any of them. On a finding it writes none of that
version (objects, trace windows or clips) and tells the renderer through the
sink, which points the run's row at the version the bucket already holds, or
at nothing for a run never published. The rest of the pass flips. The run is
re-rendered and re-scanned every pass while its data trips the scan, and no
PUT is spent on it. A finding anywhere else (an aggregate, `live.json`) still
stops the flip, as does an aggregate that names a held-back version.

Some inputs the fingerprint cannot see:

- code: the projection, the redaction and scrub lists, the codec and
  `model-cost`;
- the model catalogue's prices (`infra/model-catalogue.json`), read once at
  start and rewritten in part by `bun wb data prices`;
- a store row the listing row does not reflect;
- lineage as the viewer's own listing sees it.

A restart covers code and prices, since a new process remembers nothing and
renders everything once. Every run is also rendered in full at least every six
hours (`WRATHBENCH_PUBLISH_FULL_RENDER_MS`), which bounds the rest. The keys are
content-addressed, so a full render that finds nothing changed uploads nothing.

The skip was added because rendering cold runs was most of a pass. On the
fleet a pass took about 120 s. Nearly all of that was the per-run phase over
some 580 runs: about 5,000 store queries returning about 600 MB, and about
16 GB of trajectory reads, since a streamed pass releases each run's entry
index. Almost every run landed on keys the bucket already held.

Minimap tiles are published by a second, separate script
(`infra/publish-tiles.ts`). It is never part of a
snapshot pass: the loop above uploads JSON only, and the tiles are
uploaded by an explicit operator run. It writes them into the same bucket,
keyed by the path the viewer already serves so the SPA asks for one URL in
either shape. The zoomed-out levels baked from them (`minimap/README.md`) go
up the same way under the same prefix (`tiles/<map>/minimap/<z>/…`), so the
cache rule, the CORS policy and `robots.txt` cover them with no change. The
painted art layer (`tiles/<map>/art/<z>/…`) goes up in the same pass, under
the same exception (`docs/DATA-AND-LEGAL.md`), with its own browser TTL
because it is re-baked in place. Skip
by content hash, held in `tiles/manifest.json` in the bucket and written after
the objects it names, so a re-run with nothing re-extracted uploads nothing.
A published tile is world-readable, cacheable and indexable: there is no
authentication, no header the publisher can send, and the app's `robots.txt`
covers the app hostname only. What that leaves open is a crawler directive with
no bearing on what the site shows (`infra/cloudflare/README.md`, "Open, and the
operator's"). The tiles are cached by a `/tiles/*` zone rule at a 1-day TTL,
short because a re-extraction reuses the keys rather than addressing them by
content. Once published, the art layer, re-baked at the same keys while its
look is tuned, has a rule of its own with a browser TTL of minutes; a re-bake
is purged by prefix, and the publisher names which maps' art it changed. The build flag that points the map at them, and why it is a flag of
its own, is `dashboard/README.md`'s.

### Bucket layout, atomicity, freshness

```
/v1/manifest.json                    mutable   max-age=30   { gen, artifacts: {name: key}, generatedAt }
/v1/live.json                        mutable   max-age=30   fleet + positions fast lane, trace tails, names nearby.json
/v1/nearby.json                      mutable   max-age=30   the units around each live run, read only by the zoomed-in map
/v1/snap/<ver>/runs.json …           immutable max-age=1y   one aggregate, at its own content version
/v1/run/<id>/<ver>/detail.json …     immutable max-age=1y   per-run detail and track
/v1/run/<id>/trace/<t0>.json         immutable max-age=1y   one closed five-minute trace window
/v1/run/<id>/<ver>/characters/<Name>/track.json  a published fan-out run's character's track
/v1/run/<id>~<Name>/trace/<t0>.json  immutable max-age=1y   that character's closed window
/v1/run/<id>/clip/<name>-<h>.mp4|jpg immutable max-age=1y   a camera video part or its poster, <h> its own hash
```

Everything except the three mutable files is immutable and addressed by its own
content version; the social card (`v1/og.png`) and the hostname's `robots.txt`
are mutable too, but written apart from the snapshot (below). The manifest is the index: `artifacts` maps an aggregate name
to its bucket key, the way a run row's `snapshot` pointers do, so a reader
follows keys and never reconstructs one. `gen` rides along as the manifest's
own identity — the hash of the name/version pairs — and addresses nothing; it
is what tells the publisher whether the flip is worth a PUT.

Upload order is per-run → aggregates → manifest last, so a reader can never
observe a torn generation: an old manifest points at a complete old set, the
new one at a complete new set. `live.json` and `nearby.json` sit deliberately
outside the generation chain — for the fleet pips, freshness beats consistency. Superseded
versions are pruned after a few cycles; deletes are free. An aggregate keeps its
last five versions. A run keeps two while it is changing, so a reader still on
the previous manifest finds what that manifest names, and one once the previous
flip already named its current version. A finished run therefore holds only its
current objects, and a run re-keyed by a change to what its key covers (the
track, below) is down to the new set two passes later.

Each aggregate carries its own content version rather than one hash over the
whole set (GitHub issue #38), so a pass rewrites only what moved. Under a
single hash a live run taking a turn moved `runs.json`, `results.json`, every
`ladder-*.json` and `models.json`, and the pass rewrote all ten aggregates
under a fresh prefix — three of seven compared were byte-identical.
`playtimeMs` is zeroed alongside `now` when a payload is hashed for
addressing, for the same reason: it advances with the wall clock on every pass
of a live run, so hashing it made a run's detail and every aggregate carrying
the figure churn on passes where nothing had happened. The cost is that a
change to `playtimeMs` alone — the live figure between turns, or a level mark
revised by a pause recorded after the fact — publishes on the next real change
rather than immediately.

**The manifest is a contract, so publisher and reader move together.** A
reader that knows `artifacts` falls back to the one-prefix layout when it meets
a manifest without it, but a reader that does not know `artifacts` reads `gen`
and derives a key no longer written. So the dashboard deploys first and the
publisher second; between the two the site is correct on both shapes.

Worst-case staleness is push cadence + edge TTL, about six minutes at the
five-minute cadence. If that ever matters, a cache-purge API call on the
mutable URLs after each push tightens it to the push cadence.

### Trace segments

A run the trace recorder drove has positions at about 1 Hz and the unit state
beside them, packed one segment per run per UTC-aligned five-minute window
(`@wrathbench/inspector/codec/trace`, in the stack, is the codec and the format). That is what lets the
map play a character back as movement rather than a pip that jumps once a pass.
Since the character sheet joined it, a segment also says what the character
had at any moment in the window: money, equipment, worn bags, what it carried,
durability, the quest log's counters, reputation, skills and turn-ins, whole
in the keyframe and as patches after it, with the names of the items it
references. Since the map's chat bubbles, it also carries the lines the
character said, kind and text (below, "The trace ships the character's own
chat").
A segment is published once, when its window closes, at
`v1/run/<id>/trace/<t0>.json`, and is immutable like the content-addressed
objects but addressed by its window: a closed window never changes. Closed
means a minute (`SETTLE_MS`) past its end, so a row the recorder drains late
still lands in it. A row that arrived after the PUT would be gone for a year
at the edge.

- **Listed, never guessed.** The run's `track.json` gains `trace: {segMs,
  segs}`, the windows as runs of `[firstT0, count]`, and each live position in
  `live.json` gains `trace: {segMs, recent, tail}`: the last three closed
  windows, and the tail, everything since, inline. A reader fetches only a
  window one of those lists. The edge caches a 404 for a day, so asking for one
  speculatively would hide it after it lands.
- **Before what lists it.** Segments go up in the run wave, before the
  aggregates and the mutable files. A failed one fails the pass, so no
  `live.json` and no manifest naming it is written. The renderer also cuts
  `live.json`'s `recent` to the windows a published track lists, so the
  property does not rest on timing.
- **Rendered once.** The state file records each run's published windows as
  the same packed runs (`traceSegs`), not as a hash per key. A pass asks the
  viewer only for windows it does not hold, so a week-long run's two thousand
  segments are neither re-read nor re-encoded. Throwing the state file away
  costs one re-upload of every segment, the same repair as for every other key.
- **Never pruned.** No version supersedes a window, so none is surplus. They
  accumulate. The one exception is a run that is never published: its windows
  are withdrawn ("Runs that are never published"). A level-43 character with full bags, measured on its real
  windows: about 13 KB a public segment raw (3 KB gzip) before the sheet and
  about 19 KB (6 KB gzip) with it, so roughly 160 MB per character-month of
  continuous play against R2's 10 GB free storage. A level-7 character's are
  about 5 KB (2 KB gzip). The sheet adds no PUT: it rides the segment.
- **The sheet went out before a page reads it** (operator, 2026-10-18), the
  one exception to "What is published" below. A window that closed without it
  could never gain it, so a later reader would have nothing to play back. The
  map's sidebar now reads its money, equipment, carried items, durability,
  quest log and turn-ins, and counts the worn bags, the keyring and the
  currency tokens toward a quest's items (the bag grid shows neither of the
  last two, as the 60 s reading does not); reputation and skills still wait
  on a page.
- **Runs before the recorder** have no trace. Their tracks carry no
  `trace` field, so their bytes and keys are what they were, and nothing is
  backfilled.
- **A published segment cannot be corrected in place.** A content-addressed
  run object moves to a new key when its projection changes. A segment's key
  is its window, so a change to the codec or to `projectTraceSegment` reaches
  only windows that close after it ships. Two things hold the old ones: the
  edge caches them for a year, and `traceSegs` keeps them from being PUT again.
  Correcting published windows takes three things together: a new key prefix
  the reader moves to (`trace2/`), a cleared `traceSegs`, and a purge of the
  old prefix. A change to the content boundary is therefore one to settle
  before segments go out, not after.

One trace-specific cache fact: segments sit under `/v1/run/`, so the zone's
immutable rule and its rate limit (60 requests per 10 seconds per IP) cover
them. A replay asks for one segment per five minutes of play, so even 60×
playback is about one request every five seconds. A player should prefetch
around the cursor, not a whole run.

The reader is the inspector's trace player (`@wrathbench/inspector/views/traceplayer`), and it is written to that
budget. The live map fetches only for the runs drawn on the continent on
screen: the window under the playhead, and the next listed one in the last
minute before the playhead reaches it, with at most four requests in flight
for the page. A replay fetches the cursor's window and prefetches the next
listed one about five wall seconds ahead, and only at 60× or slower; faster,
it plays the track's 60 s points. Either way a `t0` is requested only once a
list named it. The public live map runs about nine minutes behind real time,
because a `live.json` lands about every seven: the delay is the publish
period plus the two 30 s caches, a poll and a margin, with the period learned
from the `generatedAt`s the page sees (`dashboard/README.md`, "The map's
player"). That is the price of movement rather than a jump per pass.

### The units around a live run

The live map draws the creatures around each live character under its pip,
and the public site draws them too, live only. Each pass reads every run the
position feed flags `nearby` (its ring is being written) and carries that
run's window in `v1/nearby.json`, under `nearby` by run id. `live.json` names
the object (`nearbyKey`) and keeps a position's flag only where the object
holds its window.

- **An object of its own, read only by the map** (operator, 2026-10-24). The
  windows rode inline in `live.json` until they were 93% of it: 946 KB raw
  and 142–174 KB compressed, against 14 KB without them, in a file every
  page's shell fetches while only the zoomed-in map draws a unit. Fleet and
  positions stay together in `live.json`, so the pips and the fleet table
  still cannot show two moments. The map asks for `nearby.json` only for a
  position flagged `nearby`, through the same 30 s memo and edge TTL as
  `live.json`.
- **Named, never guessed, and deploy-order safe.** A reader asks for the
  object only once a `live.json` names it, so a site deployed ahead of its
  publisher never requests a key that is not there yet, which an edge would
  then hold as a 404. A `live.json` without `nearbyKey`, written by a
  publisher from before the split, still carries the windows inline, and the
  reader takes them from there. A publisher deployed ahead of its site leaves
  the old site's map without units until the site ships, and nothing errors.
  So the site ships first and the publisher second, as for the manifest.
- **Before what names it.** The publisher writes `nearby.json` before
  `live.json` and both before the manifest. The mutable wave halts on a
  failure, so a pass whose `nearby.json` did not land writes no `live.json`
  flagging its windows either.
- **Live only, by construction.** A window is the last `PUBLIC_NEARBY_SPAN_MS`
  (twelve minutes) of the ring, the next pass overwrites it, and a run that
  stops being live leaves the feed and takes its window with it; a ring that
  goes on a pause or a stop is gone from the next pass. The object is written
  every pass, empty when no run has units, because it is world-readable
  whether or not anything names it. Nothing else in the bucket names a unit:
  no segment, no track, nothing in a replay. The edge holds the object for
  30 s, so nothing outlives the live window there either.
- **Twelve minutes, because of the live clock.** The public map plays about
  nine minutes behind the newest `live.json`, and from one pass to the next
  its playhead reaches about nine minutes behind the pass in hand at the
  nominal cadence and eleven with passes ten minutes apart. Twelve covers both
  (`viewer/public-keys.ts`; `dashboard/test/nearbyplayer.test.ts` runs the
  clock against it). A slower publisher leaves the layer empty for part of a
  cycle rather than showing old units. The window is read straight after the
  feed, at the top of the pass, so it reaches as far back as the playhead.
- **One projection.** `projectLiveNearby` keeps the flagged runs, passes each
  window through `projectNearby` (the private viewer's public mode, unchanged)
  and cuts it to the span, so the bucket's verifier re-projects it like any
  other body, and checks independently that it is live (`live-only`) and
  holds no player, pet or withheld key. The verifier holds a window to the
  flags of a `live.json` from the same pass only, since its two GETs can
  straddle a publish.
- **The cost** is one PUT per pass while any run has units. An empty object
  carries no clock, so its bytes do not move between idle passes and the
  publisher spends nothing on it. A real ring measured 13–25 KB gzipped per
  character per five-minute private window, so a twelve-minute window is
  roughly 30–60 KB gzipped per live character per pass (a busy town can be
  more), less what the projection drops (other players, their pets, subnames,
  guids and the 3D fields; on the render rig's fixture the public window is
  about 70% of the private one). Only a reader zoomed in on a live character
  fetches it.
- **The zone needs it in its mutable cache rule.** Bun's S3 writer sends no
  `Cache-Control`, so an object no rule names is not cached at the edge, and
  every read of it is a billed read against the bucket
  (`infra/cloudflare/README.md`, step 4, rule 1).

### Camera replays

A run a camera followed (`docs/DATA-AND-LEGAL.md`) carries one video: H.264
in parts of at most six hours of play, each with a poster, plus its chapters,
the model's words and a time map in `clips.json` (version 2). The site shows
it as one player on the run page, beside the replay on the map, and a few
seconds of a recent run's video on the home page, from objects in the same
bucket as everything else.

- **One player over the parts.** The run page plays the parts back to back
  as one video with no bar of its own: the page's timeline is its scrubber
  (`dashboard/README.md`, "The timeline"), a seek lands in the right part,
  and the caption under it follows the playhead. The chapters as a list are a
  pane further down the sidebar, under the milestones and closed until
  opened: the levels and boss kills, each a seek on the timeline. On the map's replay of one run
  the same player sits in the sidebar on the map's clock, both ways: while the
  video plays it moves the map's playhead, otherwise the playhead seeks the
  video to the frame at or before it, and starting either stops the other
  (`dashboard/src/lib/video-sync.ts`). A party's or a fan-out's replay has no
  video.
- **Their own objects, not inlined.** A part's video and poster each go up as
  the file itself at `v1/run/<id>/clip/<name>-<h>.mp4` (or `.jpg`), where
  `<name>` is `part-<n>` and `<h>` the first twelve hex of the file's SHA-256
  (`clipMediaKey`). The run's `clips.json` names them, sits with its other
  objects under the run's content version (`snapshot.clips` on its row), and
  joins the version's hash only on a run that has a video.
- **Closed parts keep their keys.** A part closes when the next frame would
  take it past six hours of play, and is never encoded again, so its bytes,
  hash and key never move; only the open, newest part is re-encoded, at most
  hourly while the run plays, and goes up at a new key. A key the engine's
  state holds is never written again, so a re-publish uploads nothing new but
  the open part. The engine keeps a slot's last two files while it is
  changing and only the current one once a second flip names it
  (`clipVersions`, the `settleRun` rule), then prunes the rest. A withdrawn
  run takes its video with it.
- **Streamed, hashed once.** The renderer hashes each file once per process
  (by size, mtime and inode) and hands the engine its path, never its bytes;
  the upload streams it, and refuses a file whose size or mtime moved since it
  was hashed, so no key ever holds other bytes than its name says. A part is
  not run through the secret scan: it is video or JPEG, and the text that goes
  with it is in `clips.json`, which is scanned.
- **Under `/v1/run/`, so the zone's rules cover it.** Bun cannot send
  `Cache-Control`; the `/v1/run/*` cache rule is what makes a part an edge
  hit, and its rate limit (60 requests per 10 s per IP) counts each range
  request a video makes. The player loads metadata only until it is played,
  asks for the current part's poster only, and fetches the next part's head
  ahead of a boundary and its whole file only in the last seconds before it.
- **Cold runs.** `camera/clips.json` is one of a run's watched files, so a
  video the sweep assembles after the run went cold publishes on the next
  pass, not six hours later.
- **The home page's excerpt** is `highlight.json`, an aggregate in the
  manifest only while some published run has a video: the part and the
  seconds into it around the newest chapter of any published run (by the run
  time the time map gives it), with its run, model and chapter. It names the
  part's own key, so it is no separate file. A tree without a camera
  publishes the set it always did.
- **Either deploy order is safe.** A site from before reads a version-2 list
  as a run without clips, and this site reads the absence of `snapshot.clips`
  and `highlight.json` the same way.

### Data plane: R2 behind a custom domain with a cache rule

R2 has free egress and a free tier (10 GB stored, 10M reads, 1M writes per
month) that covers this corpus many times over: a few hundred runs today, and only
projected JSON is ever uploaded — a fraction of the ~3 MB/run the private
trajectories weigh. Two setup facts carry all the operational risk:

- The CDN cache only fronts a bucket through a **custom domain**; the
  `r2.dev` URL is uncached, and the bucket's Public Development URL stays
  disabled: it would be a second, un-ruled address for the objects the cache
  rules exist to sit in front of.
- Cloudflare does **not cache JSON by default**. An explicit cache rule on
  the data hostname, setting the edge and browser TTL by path, is required:
  the objects carry no `cache-control`, which Bun's S3 writer cannot send. Forgetting
  the rule is the one real misconfiguration cost: every request becomes a
  billed read against the bucket (~$7/month at 30M requests/month, versus ~$0
  with the rule).

### App plane: the SPA on Workers Static Assets

The built dashboard deploys as a Workers Static Assets project (`wrangler
deploy`, SPA not-found handling for the client router) on
`wrathbench.shard.page`, a Custom Domain the deploy itself creates and owns;
`workers_dev` is off, so the site has exactly one origin and the card's
absolute `og:image` cannot point at a second one. Static asset requests
are free and unlimited on the free plan, and with no fetch handler there is no
Worker invocation anywhere in the read path. Workers Static Assets rather
than Pages: Pages still works but Cloudflare's own guidance points new
projects at Workers, which has feature parity and is where the limits get
raised.

### Dashboard: a snapshot client behind the existing seam

`dashboard/src/api/client.ts` already defines the one `Client` interface every
page consumes, with injectable `fetch` and `base`. A `snapshot-client.ts`
implements the same interface over the bucket. Internal memoisation is what
leaves `poll.ts` and every page's stated interval untouched — ticks between
snapshot refreshes resolve from memory. The three mutable objects are held for
the 30 s the edge holds them. Everything else never changes under its key, so
it is held by key, a newer version of the same aggregate or run file taking
the older one's place, under a bound on how many are held: a tick that finds
the manifest unchanged re-reads nothing else. `poll.ts` itself fetches nothing
while the tab is hidden. `raw()` rejects with the same 403
semantics the viewer's public mode already answers, which the pages already
handle; SSE is guarded off. Selection is a Vite build-time env, so one build
flag produces the public bundle and the private build keeps its same-origin,
CORS-free posture (the bucket carries the project's first and only CORS
policy, scoped to the app hostname).

The public site includes the live fleet and map: pips and
fleet state at the push cadence, the units around each live character, and the
map over real minimap tiles. Where a tile comes from is
`dashboard/src/lib/tiles.ts` and nowhere else — the data hostname in the public
build, same-origin in the private viewer — so the two shapes share one path and
neither is special-cased. Replaying a freeplay character end to end works there too: the
track carries its character — the identity, the place in the
chain and the run ids either side — so the play bar's previous/next attempt
links need no second request, which is what makes them work over static
snapshot objects at all. The published `track.json` is content-addressed
with its `detail.json`, entries and scratchpad under one version, and a new
attempt changes that detail's `character`, so the key rotates and the neighbours
never go stale. Two clock fixes keep the
staleness story honest, and both are improvements for the private dashboard
too:

- Fleet-heartbeat staleness must be computed against the response's own
  `now`, not the browser clock — otherwise a healthy snapshot pushed a
  cadence ago trips the fleet-dead threshold in
  `dashboard/src/lib/fleet.ts`. This is what makes a slower cadence safe: the
  age is frozen at render time rather than growing while a reader waits. The
  map's pip dimming reads the same way, through `positionAgeMs`
  (`@wrathbench/inspector/views/feedclock`).
- A shell banner in snapshot mode states the data's age from the
  artifact's `generatedAt`, and warns when the publisher has evidently stopped
  pushing. Three clocks exist (the supervisor's heartbeat, the push, the edge
  TTL) and the UI must not conflate them.

### The character page over a bucket

`/character/<id>` is the one page assembled in the browser rather
than published as an artifact of its own, and that is deliberate: every part of
it is already in the bucket. The chain and its totals come off `results.json`
through the same `characterViewOf` the viewer serves `/api/character/<id>`
from, and the curve comes from each attempt's already-published `track.json`.
One derivation, two transports — the rule the whole snapshot client is written
to — so the publisher did not change and no new object was added.

Three consequences worth stating rather than discovering:

- The walk runs against the **unfiltered** results, never a tier or series
  view. A character is durable across tiers, one begun before characters
  stopped carrying across series may span two, and resolving it against a
  filtered set would silently shorten its history instead of saying it is
  short. The ladder's freeplay tab, by contrast, applies the series like every
  tab (operator, 2026-11-15).
- An attempt the snapshot published no track for contributes nothing to the
  curve and does not fail the page. The attempt list still names it.
- The page costs one extra object per attempt on first open, fetched six at a
  time and then held by the client's keyed cache, and cached by the CDN. The
  zone's rate limit on `/v1/run/` (60 requests per 10 s per IP) counts them,
  so a character of more than about fifty attempts opened cold would trip it
  whatever the fetch order; the longest so far has 45.

The party page (`/party/<id>`) and the group replay (`/map?party=<id>`) are
assembled the same way and for the same reason: the members off the
unfiltered `results.json` by their party stamp, then each member's
`detail.json` for its own records and its `track.json` for the replay
(`dashboard/src/lib/party.ts`). No party object is published and the
publisher did not change; a member whose detail is missing reads from its row.
A fan-out run has no party page here: its seats are a private route's
(`/api/attempt/<id>`), and its replay's heading links to its run instead.

## The content boundary

The projection is the legal boundary in code, and it is an **allowlist by
construction**: fresh objects naming every emitted field, never
delete-fields-from-a-copy — `EntrySummary` has an open index signature, so a
copy-and-delete projection is not statically bounded. The rules, mapped to
`docs/DATA-AND-LEGAL.md`:

- **Never**: wiki content (a `search_reference` tool result is replaced whole),
  raw trajectory lines (the unprojected record: run config, message arrays,
  every packet), and any local path or host fact. Raw lines are withheld by
  `WRATHBENCH_VIEWER_PUBLIC=1` and the publisher never renders them.
- **Minimap tiles**: shown on the public map, uploaded by the
  explicit `infra/publish-tiles.ts` step above and never by a
  snapshot pass. Independent of that: no snapshot
  *artifact* may name a tile (`viewer/test/snapshot.test.ts` pins it).
- **Entries: names and ids stay, game prose goes** (docs/DATA-AND-LEGAL.md,
  "Trajectory logs"). One window per run is published —
  the feed's tail, `entries.json` beside `detail.json` — after `projectEntry`
  (an allowlist per entry type) and `redactGameProse`
  (`viewer/redact-prose.ts`), which replaces the prose fields enumerated
  from `wrath-mcp/sdk/src/protocol.ts` and the SDK's own types wherever a decoded
  payload appears in a tool result — as JSON, or as the sandbox renders a
  snippet's value and its console objects (`Bun.inspect`, read in place) —
  and the gossip option text the SDK quotes in its own hints and errors.
  Quest titles, item, NPC, zone and spell names and
  every id remain. The run's `scratchpad.json` ships whole beside it, and
  the run page shows it as plain text, never parsed as markup (a page reads
  only the key its listing row names, so a run with no pad requests nothing).
  **Residual, stated plainly**: model-authored text — turn text, snippet
  code, the scratchpad, the episodic status, the chat lines a trace carries,
  the words of console lines,
  objects the model rebuilt under keys of its own, and any tool result the
  model formatted as plain prose — is published as written and is not
  filtered; it may quote game prose. A change to the redaction needs no
  re-key of its own: the run's key hashes the projected window, so exactly
  the runs whose window the change alters move to a new key, and their old
  objects are pruned on the pass after. No "load earlier"
  and no live tail publicly: the window advances with the detail poll.
- **The run's session token, never**: runs recorded while the module still
  echoed it in its action replies carry it wherever a snippet logged one, in
  the model-authored text above. As a backstop for those, the public
  boundary strikes it by value, after projection (`publicText`,
  `viewer/api.ts`), from every body that carries a run's text: the
  run's own detail, entries, track and scratchpad, its trace windows and the
  trace index's tail, each position's episodic status and trace tail on the
  live map (`live.json`), and a character's attempts. A run's tokens are
  meta.json's and, on a fan-out run, every character's in its `roster.json`
  (`strikableSessionTokens`), which is read for this alone and never served,
  copied or logged: so every one of them is struck from the run's own bodies
  and from each of its characters', whichever character's text carries it.
  The publisher's scan also matches every one of them by value
  (`runTokenSecrets`), so a body the strike missed is held back. The
  aggregates carry no model-written text. A token too short to be a secret
  (a run from before token hardening used its run id) is left alone.
- **Paths**: a container-internal prefix is made repo-relative — every
  exported projector's output crosses `scrubPathsValue`
  (`viewer/scrub-paths.ts`); the model's text is otherwise as written, and every other absolute path stays "Never".
- **The action log ships** in the window: an `actions` record's notes are
  rebuilt field by field (`projectActionNotes`), their `args` against the
  body fields `ActionRequest` declares, and the client-cache `names` they
  carry pass like the others; a `say` text or raw payload in `args` is
  model-authored, the residual above.
- **Names pass**: `items[].name` and a track inventory's item names
  (`inv.items`), a move's `target`, a position's episodic
  `status` (text and zone name) and `terminationDetail`.
- **Still projected out**: the operator `objective`, `apiBase`, `pauseReason`
  free text (a fixed `"paused"` token stays), model last-error message text,
  the fleet config-rejection error and preflight tails, wiki bundle source
  (on a run row and inside an entry's restamped comparability tuple alike),
  and every local filesystem path and pid.
- **Character names are shown**. The runner
  generates them at character creation, so they are not game text; the
  `characterLabel` race/class pair, resolved from ids by our own tables, is
  shown beside them.
- **The safe core ships, less what no page reads** ("What is published", below):
  the `ResultRun` layer is ids, numbers and model identifiers — levels, XP,
  areas and achievements as ids, taxi facts, costs, tokens.
- **A run's boss kills ship** on its `detail.json`, for the timeline's
  chapters: each one's time and creature entry, and no name. Only a run that
  has one carries the field, so no other run is re-keyed by it. The kills of a
  party member's block already carried the same times and entries.
- **A character's part in the boss fights ships** (operator, 2026-12-11) on
  its `track.json` as `fight`, for the replay's boss bar and the timeline's
  pulls and wipes, numbers only (`projectFight`): each reading of a boss of
  the dungeon registry, as `[time, entry, health %]`, with the map and
  whole-yard place it stood at where the record has it (the replay's boss
  pin), read while it was the character's target or in its client's view; the
  times the character went down or into combat, as the two bits of the
  trace's public `dead`/`ghost` and `combat`; and the times and entries of
  the boss kills it was told of. The trace's `target` and the events'
  `health` rows stay withheld; this is one reading derived from them at the
  source, and a creature that is no registered boss never reaches it. The
  entry is the one a boss kill already ships, the health and place what the
  public nearby layer already draws a unit by. Only a character that met a
  boss or entered an instance carries the field, so no other track is
  re-keyed by it; a 0.5 run's own track carries none on the public site,
  whose read would walk a whole freeplay trace each full render for a record
  with no in-view readings.
- **Deaths are public** (operator, 2026-10-18), everywhere a page shows them.
  A run's death count, its releases and resurrects and each death's turn and
  time ship on its `detail.json` (`projectDeaths`; the time since 2026-11-16,
  for the timeline's ticks, re-keying each run with a death once; a death
  site's position and zone stay off, as no page reads them), and a character's total on its card; the
  death, release and resurrect milestones were already in the entries window.
  Every run is re-keyed once by it, as it was for the travel marks.
- **A track's travel marks ship.** The replay draws flights in their own
  colour and leaves a gap at a teleport from the track's `travel` list, read
  off the trajectory at request time (`classifySegments`, `@wrathbench/inspector/views/replay`). Its
  flight takeoffs and landings, its hearthstone uses and its graveyard
  releases ship as kinds and timestamps, facts the safe core, the action log
  and the deaths already carry. The track is hashed into the run's key with
  the rest, so a replay published before the marks existed is re-keyed once and
  draws them: the old URL is cached for a year and cannot be corrected in
  place. That re-uploads every object of every run once, and the old set is
  pruned as above.

- **The trace ships positions and the unit frame, deaths included, not
  targets.** A segment (`projectTraceSegment`) keeps positions, cuts,
  flights, health and power, level and XP, aura spell ids with stacks and
  expiry, the combat, mounted, taxi, dead, ghost and resting flags, and a
  cast's spell, so a death reads as it happened: health at 0, the ghost, the
  Ghost aura on the corpse run and Resurrection Sickness after a spirit
  healer. Withheld: aura flags, and the `target`, which names another unit,
  and a player target with its health is another player's whereabouts. A
  window published before deaths were public is immutable and carries no
  `dead` or `ghost` and blank gauges while the character was down; the
  projector passes such a window back unchanged, so the bucket's verifier
  still reads it as a fixed point. The `tail` in `live.json` crosses the
  same projector.
- **The trace ships the character's own chat** (operator, 2026-10-20). The
  site publishes everything the character says: say, party, raid, yell, emote,
  and the text of the whispers it sends. Own chat is model-authored text, on
  the same footing as `say` in the action log (the residual above), and from
  deploy on the closed trace windows carry it, immutable for a year at the
  edge and never pruned like every window. A `chat` event is one line as the
  server echoed it back to the character: its kind and its text, clipped to
  255 characters. Never the whisper's recipient, which is not recorded, nor a
  guid or a name, nor a line someone else said, so a party's lines are each
  published once, under the member who said them. Every line crosses three
  strikes: the run's registered secrets when it is written (the session
  writer's scrub),
  any credential's shape masked in the projection (`maskCredentialShapes`, so
  the publisher's scan cannot refuse an immutable window on every pass), and
  the session token by value at the route (`publicText`). The text is not run
  through `redactGameProse`, as the action log's `say` is not. The action log
  was not the source: it carries only `say`'s text in the clear (party, yell
  and whisper go out as raw hex), it clips at 200 characters, and publicly
  only its tail window ships, so a replay could not have read it. A window
  that closed before this shipped says nothing, which the map reads as no
  line said.
- **The units around a live character ship, live only.** Creatures only, by
  `projectNearby`: no other player, no unit another player owns, charms or
  drives, and none while it targets another player or their pet. Each keeps
  its guid, entry id, name, creature type, level, health, the dead flag, its
  service roles and quest marker, and whether it targets this character; the
  map colours by those packet fields and never by client data. Withheld: the
  subname, every other guid (a target, an owner, a charmer), the unit flags and
  the 3D fields, and the character's own guid and target. Only `nearby.json`
  carries them, overwritten every pass ("The units around a live run").
- **The trace's character sheet ships as numbers and item names**
  (operator, 2026-10-18). Money, equipment with its random property id, worn
  bags, carried items, durability (public with deaths), the quest log's ids,
  state and raw counters, visible reputation as faction id and standing,
  skills as id, value and maximum, and turn-ins by quest id. Each row is
  rebuilt as integers no wider than its kind, and only at a position a
  character carries: equipment (slots 0-18), the worn bags (19-22) and their
  contents, the backpack (bag 255, 23-38), the keyring (86-117) and the
  currency tokens (118-149), everywhere the server counts toward a quest's
  items. So the bank (39-73) and the vendor buyback slots (74-85) never pass,
  whoever wrote them. Beside them
  are two dictionaries for exactly the ids the segment references: an item's
  quality and template name (names are names; the random suffix stays a
  number), and a quest's required counts, numbers only. Withheld: the bank,
  the vendor buyback slots, item text of every kind (descriptions, readable text, enchant lines), any
  guid, an item's creator, and mail, trade and group, which the trace never
  records. Quest titles and objectives are not carried; the map's quest log
  links each quest id, and the reader's browser asks Wowhead for its name
  ("Third-party origins").

- **Camera video ships; frames never do.** A frame shows the game world
  only, with no interface, chat, game text or sound (`docs/DATA-AND-LEGAL.md`).
  The still frames under a run's `camera/frames/` are never published, and a
  public handle serves none of them. Only the parts `camera/clips.json` names
  are published, and only their `clips/` files. Live viewing is a private
  viewer's alone (operator, 2026-11-15): it shows a live run's newest frame on
  the run page and in the map's sidebar, and nothing on the public site acts as
  a live view of the world (`viewer/README.md`, "The live still").
  `projectClips` rebuilds the list field by field: each part's moment and
  length, and its video and poster as this part's bucket key and nothing
  else, up to the first part that does not read; each chapter's time, part,
  kind, detail and caption, and each caption cue, that fall on those parts;
  and the time map's points. The captions are the model's own words as the
  director quoted them, never burned into the picture, and are published like
  the rest of the model's text (the residual above): credential shapes
  masked, the container prefix made relative, the session token struck, one
  line. A run that is never published publishes no part and no list, and
  `highlight.json` picks only among the published runs. No run today has its
  model text withheld while its run is published, so there is no case in
  which a published video loses only its captions.

The projection gets the heaviest testing in the tree: fixture responses
with poisoned fields (including keys smuggled through open signatures),
asserted against the exact allowlisted key set, fixture-based and green from
a bare clone like everything else.

### Runs that are never published

A run whose driver is not a model — the scripted stub, the scripted reference —
is never published (operator, 2026-10-20). The reference plays a private
program (docs/RUNBOOK.md, "The scripted reference run"), and every snippet it
sends carries that program's text, so its entries and trace windows would
publish the program itself. The rule is the scheduler's (`isNotAModelRun`, by
driver or by stamp), not a list of names.

A fan-out run, one agent driving several characters, is withheld the same
way: a probe's has no public form, since its run is no one character and its
game side is per character. The exception is a one-agent eval with a board:
a run stamped `deadmines-solo` is published with its table, the ladder's
Deadmines tab (operator delegated, 2026-11-15), and so is one stamped
`onyxia-solo` or `naxxramas-solo`, the raid evals' tabs (operator,
2026-12-07: the call another one-agent id needed, made for the raids), by
those ids and no other (`isWithheldFanoutRun`, which reads
`BOARD_EPISODE_IDS`). What it publishes is the run's own: its row, its
detail, entries, scratchpad and a track with no points, and its characters'
replays (operator, 2026-12-09), the Deadmines eval's and the raids' alike. The run's
track lists the characters (`fanout`: each one's session id
`<run-id>~<Character>` and name); each character's track sits beside it under
the run's version (`fanoutTrackKey`, `v1/run/<id>/<ver>/characters/<Name>/track.json`),
and its closed windows under its own id (`v1/run/<id>~<Name>/trace/<t0>.json`).
A public handle answers a character's `/track`, `/trace` and `/trace/<t0>` for
such a run only, through the projections a run's own replay crosses, with
every one of the run's tokens struck, its characters' included (above); for
every other fan-out run it answers none. It fails closed: a character whose
own token the run's `roster.json` does not hold at a strikable length (no
roster, one that does not read, or a token under the floor) is neither listed
nor served nor published, while the run's own page still is
(`hasStrikableRosterToken`). A character's track carries its `fight`, as
every track does (above), so the raid's replay has its boss bar and its
pulls and wipes (operator, 2026-12-11). While such a run is live its
characters are on the public live map too (operator, 2026-12-11: live raids
on the public map): each one's position in `live.json` under its session id,
as a run's own is, its `recent` windows cut to the ones its published track
lists, and kept only where its run is published and its roster token
strikable, the same test its replay routes make. The map draws them as one
party. Unlike a run's own position, a character's carries no `tail`: the
public map plays a publish cadence and the edge cache behind `generatedAt`,
further back than an open window reaches, so no tail is ever at its
playhead, and a raid's ten in a fight measured some 700 KB of `live.json`
(a copy of an ended Onyxia attempt, mid-pull), most of a file every reader
polls. Nothing
else of a character's is published: not its record, its events or calls, its
session, and the
run's detail carries neither the `fanout` list nor `fanoutLead`, so the run
page names no character: its level is the lead's and its race and class the
launch's first character's. The accounts in `meta.json` and `roster.json`
reach nothing, and neither do the tokens: a character's record has its own
token struck by its writer (`wrath-mcp/docs/SESSION-FORMAT.md`), and every
token of the run is struck at the boundary and matched by the scan, whoever's
text carries it.

A character's windows are many (a ten-character six-hour raid is some 65 MB
of them), so a pass renders at most `FANOUT_SEGMENT_BYTES` of a run's, oldest
first across its characters, and at most `FANOUT_PASS_BYTES` across all such
runs, shared out before the pass renders to the runs not yet whole, newest
ended first. Each character's published track lists only the windows the
bucket holds or that pass writes; a window or a character's track that is
missing or does not read is left out of that pass and tried again, and never
costs the run its page. Such a run fills in over a few passes and is not
skipped as cold until it is whole. The publisher
keeps a character's windows as its run's: a secret-scan hit in one holds the
whole run back, and a withdrawn run takes its characters' windows with it
(`classifyPath`, `planWithdraw`).

- **At the source.** A public handle (`createApi` with `publicMode`) leaves
  such a run out of every listing (`runRows`, `resultRuns`), keeps a position
  only for a run its listing holds (a fan-out character's by its run's id), drops it from the fleet's rows, and
  answers every `/api/run/<id>/…` route for it, trace windows and nearby ring
  included, with a 404. So `runs.json`, `results.json`, the ladders, the
  character pages, `live.json` and the social card never name one. The private
  viewer is unchanged.
- **Except the reference line, as numbers.** Each ladder carries
  `scriptedReference`: tier, series, route, level and xp, with no run id
  ("The scripted reference line").
- **Withdrawn, not just left out.** The renderer gets the withheld ids
  in-process (`ApiHandle.unpublishedRuns`; there is no route) and hands them
  to the engine as `withdrawn`. After the flip that no longer names them, the
  engine deletes every object and trace window its state remembers for those
  runs and forgets their versions and windows (`planWithdraw`). A delete that
  fails is retried from `pendingDeletes`, like a prune's. Pruning alone would
  never reach them, because a run's current version stays in its keep window
  until a newer one arrives and trace windows are never pruned. Only an
  explicit list is withdrawn. "Whatever this pass did not render" is never
  deleted, because one empty listing would otherwise clear the bucket.
- **The edge still holds what it served.** `/v1/run/` is cached for a year at
  the edge, so a withdrawn object that was ever fetched outlives its deletion
  there until it is purged by URL.
- **Checked.** `infra/publish-accept.ts` raises `unpublished-run` for any
  published row or object whose driver or stamp is not a model's, and for
  every object that names such a run's id. The reference line has neither, so
  it passes. The fan-out rule has no such check, since nothing published says
  a withheld run was fan-out: `infra/dungeons-public.test.ts` holds it, over a
  publisher pass that site verify also reads clean, characters' tracks and
  newest windows included.

### What is published

The bucket holds what the public dashboard reads and nothing else (operator,
2026-10-18). A field no page reads is bytes in the bucket and a place for
something that should never have left to ride out: a session token reached the
run feed inside a field nobody was looking at. Redacting a field that is
published for no reason is the wrong cure, so the projectors name the fields
the pages read, and the shared types (`api-types.ts`) may declare more than a
snapshot carries.

Chosen by an audit of every published object against the dashboard's source
(property reads through `dashboard/src`, `lib/`, the snapshot client and the
`@viewer` modules it imports), checked in a browser with each fetched body
wrapped in a read-recording proxy, and read one more time for anything the
proxy cannot see (hover content, popovers, branches no fixture reaches). What a
pass leaves out, and who reads what is left:

- **`runs.json` is the fleet table's figures and the pointers.** Each row is
  `FleetRunFacts` — level, xp, tokens, speed, the provider's cost figure
  (with the list-price estimate where the provider reported none), playtime,
  the episode budget and the served model — plus `snapshot`, which the
  snapshot client follows. The fleet table itself reads the same shape off
  `live.json` (`fleet.runFacts`, for the runs it rows, and `fleet.runCount`),
  so it no longer fetches this file; `fleetRows` is typed against
  `FleetRunFacts`, so the compiler says it reads nothing else. Every other listing field is on
  `results.json` or the run's own `detail.json`, where the page that shows it
  reads it. This was two megabytes that move on every pass with a live run.
- **A run's `detail.json` states are the chart's three fields** (`ts`,
  `level`, `xp`, typed as `ChartSample`), and its cost is `actual` and
  `expected`, not a third copy of `expected` beside them. The row drops
  `objective` and `apiBase` (always null), the file's `mtime` and `bytes`, and
  `raceName`/`className`, which `characterLabel` already says. The run's whole
  quest count is the server's sum across restarts, applied before the
  projection, so the per-sample count is not needed to total it.
- **Entries lose the raw line's byte range** (`start`, `end`, which only the
  private viewer's raw links use), a request's `adapter`, `systemChars` and
  `usage`, a response's `outChars` and `usage`, an events batch's `ambient` and
  `folded`, and **a snippet call's copy of its code**: `run_snippet`'s only
  argument is the code, the runner writes it again as the next record, and the
  page prints that one (`lib/feedgroup.ts` pairs them by adjacency, turn and
  call index). The copy is dropped only where that pairing holds in the window
  as published, with equal text, which is also what keeps the projection a
  fixed point of itself. About a sixth of an entries window was this copy.
  The page draws that window as the private one does, in two tiers
  (`dashboard/README.md`, "The run page"): decisions as cards, the actions
  between them folded to a line of counts, every fold opening on what the
  window already holds. A `move` entry carries the `callTs` and `routine` an
  action log does, which is how a call's own moves stay on its card; both are
  a timestamp and a flag already published on `actions`.
- **Cost figures carry no per-component `breakdown`** anywhere. A result row's
  figures carry what the ladder, the runs table and the character page read
  (the actual figure's note for a tooltip, `basis`, `usd`, `asIfMetered`, the
  backfill mark; the estimate's `basis`, `usd`, `asIfMetered` and `asOf`,
  whose month a listing names); the price row and the estimate's note are on a
  single run's page. A model's run list carries `actual` and the same listed
  estimate, which its column prints where there is no actual. A dungeon board
  row's best attempt carries one number, `costUsd`: its runs' costs as the ladder reads each
  (`viewer/run-cost.ts`), summed, and null when any run has none. A board
  carries its dungeon's bosses, each an entry the dungeon registry knows
  (`runner/dungeons/`) with the registry's short name, never a name from the
  body, so the page names the route without a list of its own.
- **A result row** also leaves out `platform`, `cliVersion`, `promptHash`,
  `serverBuild`, `wikiCoords`, `wiki` and `raceName`/`className`: the run page
  reads the first six off the run's own row and tuple. It carries
  `milestoneAt`, and a character view's attempts carry it too, beside the
  view's `episode`: where on the run's clock the freeplay milestones were first
  shown (two instants and an active time per mark, and whether the run recorded
  what each reads; no id, no name), which the freeplay tab and the character
  page place the rungs with (operator, 2026-11-15).
- **Models** leave out, per run, the version and series, the character's ids,
  the served model and the start time, and per tier `otherSeries`,
  `countedLevel`, `lastEnded`, `lastReason` and the run ids; the roster table
  prints the counts and the target, and the run list is its own.
  `deadmines-solo` rides on a model row like any id (operator delegated,
  2026-11-15), and so do the raid evals: in `eligible`, `perEpisode` and the schedulable line, what it
  still waits on included, and `episodes.json` lists it for the About page.
  The five-agent `deadmines` is on neither, since it runs only as a probe
  campaign for now and has no table (operator, 2026-11-15;
  `isUnpublishedEpisode`). `earnedDeadmines` is not published: no page reads
  it.
- **A move's `z`** (on the live feed and in a track): the map marks a
  destination on the plane.

**The camera label ships** on a run's `detail.json` as `camera: true`, only
when a camera followed the run, and the run page shows it small beside the
platform and harness. It is a label and no part of the condition, so no ladder
or result row carries it.

**A party member's stamp and records ship.** The runs table groups a party's
rows and the party page finds its members by the stamp on a result row and a
run's row (`party`: the attempt's id, the member, its role, its place and the
party's size; ids and harness words). A member's `detail.json` carries its
`party` block: the member list with no account, the map transfers into and out
of an instance, the kills (victim guid, creature entry, and the name the
member's client was answered, a name as an NPC's always is), the group
changes, the time of each of its deaths (deaths are public, above), where it last was (map,
zone and area ids and their served names), and its own party chat lines,
which its trace windows already publish as the map's bubbles, masked for
credential shapes as there. A campaign square of a party definition lists its
attempts' ids beside its run ids (`parties`).
`viewer/test/public-projection.test.ts` pins each field. A member run's
objects re-key once for it.

`viewer/test/public-projection.test.ts` pins each of these and scans the
dashboard's source for the unambiguous names, so a page that starts to read one
fails there until the projection carries it again. Nothing about a trace
segment, a run's character, the leaderboards' numbers or anything the model sees
changed. The run objects are content-addressed, so shipping this re-keys every
run's objects once (a full re-upload; the old set is pruned as usual), and a
site still on the previous dashboard build reads the trimmed bodies unchanged,
because the build reads none of what was left out.

Published and unread, left as they were because each is stated as public above
or is the operator's to decide: the `campaignVersion` and `arm` stamps on a
result row and a run's row (for matching a run to its campaign pane), and a
nearby unit's `entry` and `ctype` in `nearby.json` (entry ids are public, and
both are in the key set `projectNearby` already gives the viewer's public
mode; the map's layer reads neither).

**The map's quest count is the run's.** A live position's `questsCompleted` in
`live.json`, and each point's in a track, is summed across the counter's
restarts as the run's detail is (`viewer/README.md`): the recorded count
is its process's own and reads zero again after every resume, which a freeplay
character goes through most days. A track's points carried null before, so the
replay's sidebar read "—". Every run that recorded a count changes its track's
bytes, so the release re-keys those runs once, all four objects (the old set is
pruned as usual), and a run from before the column keeps its key. The shape is
unchanged, so a site on any build reads the new numbers.

**A track's inventory is patches** (`inv`, `@wrathbench/inspector/codec/inventory`): each
change as the slots that moved, where the track used to carry the whole
inventory on every point it changed on. That took a level-43 character's track
from 30.3 MB to 5.7 MB, and a live run's track is re-uploaded on every pass.
Unlike the trim above, an older dashboard cannot read the new shape, so the
dashboard reads both and, as with the manifest, the site deploys first and the
publisher second. A run's objects share one version, so the release re-keys
every run that recorded an inventory once, all four of its objects (a full
re-upload of those runs; the old set is pruned as usual), and a run that
recorded none keeps its key.

**A live position carries no inventory.** The map's sidebar reads what a live
character wears and carries off the trace's character sheet at the playhead,
and the position's newest reading beside it ran the publish delay ahead of the
pip; it was also most of `live.json` (about 7 KB of 17 KB with one live
character). A live character the sheet cannot answer for — a run recorded
before the sheet, or the stretch after a sandbox restart before its own create
block — shows no inventory rather than one from minutes ahead. The run row's
newest reading (`items` on the row in `detail.json`, the run page's
"carrying") is unchanged. This shipped only once the site read the sheet and the publisher
wrote it; a site on an older build shows "—" for the live inventory until it
reloads.

**With nothing selected, the map's sidebar lists the live characters** from
the fields `live.json` already carries (name, model, level; the zone and the
newest log line on hover), and the map shows every live character whatever
its harness series, with no series selector on that page. The list publishes
nothing new; its order and its click are in `dashboard/README.md`, "The live
list".

**What a character says shows over its pip** for 30 s of the playhead's
time: the replay's cursor, and live the delayed playhead the pips are placed
by, so a line appears when the pip reaches the moment it was said, not when
the feed brought it in. A replay keeps it up for at least about 4 s of the
reader's own time at the speed it plays, 4 minutes of the run at 60x
(operator, 2026-10-20); it is still measured on the cursor, so a scrub shows
what playing there would. A character's newest three lines stack, newest
lowest; a line over 80 characters is cut with an ellipsis, and its title
holds the kind and the whole line. Stacks that would overlap (a party
standing together) are lifted one above another, and clear of every
character's pip, each with a leader down to its own. A kind other than say
is marked by a colour on the bubble's left edge. A replay faster than 60x
plays the track's 60 s points rather than the trace, so it shows no bubbles.
The bubbles read the trace's `chat` events (above) and nothing else.

## What the ladder shows

A row is one model under one condition (operator, 2026-11-14): the series,
episode, harness, effort, wiki, compaction window, loop and `yield`, and what
is being tested (its subject kind, a local build's serving, an external
agent's declared name and version), and never the prompt hash, which every in-series prompt patch moves, nor the requested
routing: a model's runs on any provider are one row (operator, 2026-11-16).
The key is `conditionKey` in `viewer/condition.ts`, read off the stamped
tuple, with an absent field read as its default, so a run stamped before a
field existed is the snippet loop with nothing to state. A table row, a
scatter point, a mean line and the shared highlight are all keyed on that
entry, so no two conditions ever pool. The public row carries the condition's
loop, `yield`, whether the run's routing was pinned, its wiki, its subject
kind, a local build's serving (weights, quantisation, runtime) and an external
agent's name and version, with the id renumbered per artifact (`c1`, `c2`, …). Every condition is its own row
(operator, 2026-11-16): nothing picks one condition of a model over another,
and a `?conditions=all` link from when a filter did opens the default view.

Each row's headline numbers are still maxima over a model's counted runs, and
the page is plain about that. Beside them it shows the spread those runs
already paid for: for the best level, the median and range across the counted
runs that recorded one. A scored row carries no milestone rung; the rungs are
freeplay achievements, shown per character on the freeplay tab with the
playtime each was reached at (operator, 2026-11-15).

### The controls

- **condition** chips, shown only when the tier holds more than one chart
  group. Conditions that differ in the loop or in the wiki never share a
  chart: METHODOLOGY makes the wiki and the loop keys of the tuple, and calls
  effort and the window comparable rows, so those, the harness tag and
  `yield` (which follows the harness) share one. Routing is not a boundary
  (operator, 2026-11-16): an OpenCode Go run sits on its loop's chart in the
  same model's row. The default is the group with the most entries, and
  `?group=` picks another (`chartGroups` in
  `dashboard/src/lib/ladderfilter.ts`); an older `-unpinned` id, such as
  `snippet-unpinned`, opens its loop's chart.

Three of the four dropdowns are off the page. Race and class
asked a question an eval episode cannot answer differently — every scored run
is the same baseline character — and the harness select was the shell's
series selector spelled a second time. The tier and axes chips and the pareto
front are unchanged. The axes chips are cost, tokens and tool calls, each
against xp; turns × xp is withdrawn (operator, 2026-11-16), because a turn is
not one unit across drivers (a claude-code turn is one CLI session), and a
`?view=turns-xp` link opens cost × xp. The Deadmines tab has the same row of
axes chips on the same `?view=`, in the board's own terms (`dungeonViews` in
`dashboard/src/lib/dungeons.ts`): time × bosses, the default; cost × bosses;
and cost × time, which plots only the cleared attempts. An attempt is cleared
when it killed all seven bosses on the route to VanCleef and ended on his
kill; Cookie is the optional extra the table shows in a column of its own
(operator, 2026-11-20). The raid tabs read the same way over their own
routes, except Onyxia's: its board ranks an attempt that did not kill her by
the lowest health any member's client read her at, and with one boss its
bosses count is only a kill or not, so its chips are cost × health, the
default, and cost × time for the kills. On cost × health a kill sits at 0%,
below every attempt that did not kill, and an attempt no client read her in
sits in a "no read" row above 100%, never at 0 or 100; the table's bosses
column is headed `health` there and reads the same. Each point is
still the row's best attempt as the board chose it, and
its cost is the ladder's reading of each of the attempt's runs, summed. The
tab shows none of the tier's other controls, the Pareto toggle included: a
board row is one attempt rather than a mean over an entry's runs, and its
chart already names the fronts. What else is above a tier's chart:

- **company** and **family** filters. Company is the model catalogue's own
  company for the model's family (`infra/model-catalogue.json`); family is the
  model *line* and is **derived from the slug** rather than looked up, because
  the catalogue's families are vendor-wide ("Claude" covers sonnet, opus, haiku and fable) and
  filtering by one would be filtering by company twice. Both option lists are
  derived from the rows on screen, so neither can go stale, and both ride in the
  URL so a reading of a slice can be linked.
- a **weights** filter, `open`, `closed` or `unknown`, in the same panel and
  the same URL (`?weights=open`). It is looked up, not derived: the catalogue
  records it model by model (`weights` in `infra/model-catalogue.json`),
  because it is a fact about one checkpoint — Gemma is open where Gemini is
  closed, and gpt-oss where GPT-6 is not. An id the catalogue does not list is
  `unknown` rather than given its family's majority answer (Anthropic, which
  publishes no weights at all, is the one family that answers for every id),
  and `unknown` is a bucket a reader can tick like the other two. Like company
  it is read in the browser from the bundled catalogue, so the published
  artifacts carry nothing new and a catalogue edit reaches the site with the
  next dashboard build.
- **exclude free**, the per-viewer preference it has always been — a standing
  opinion about what counts as evidence, not a slice of the field.
- **representative efforts**, **on by default**. For a model with several effort entries it shows only the efforts on
  **that model's own cost-against-xp Pareto front**: an effort that earned less
  XP *and* cost more than another effort of the same model is a knob setting,
  not a result. A model with one entry is untouched, ties are kept, and nothing
  is ever compared across models. The rule is `representativeEfforts` in
  `dashboard/src/lib/ladderfilter.ts`, pure and unit-tested, applied at the
  page so the chart and the table cannot disagree; the axes are fixed at cost
  and XP rather than following the axes chips, or the set on screen would mean
  something different on every view. On the data measured it hides
  five of twenty-eight entries at e90 and one of eight at e360. It judges
  one chart at a time, and compares every entry of a model on it, so of two
  conditions of a model one can be hidden when the other beats it on both.
- **current models**, **on by default** (operator, 2026-10-24). Within each model
  line (the family filter's `lineOf`, read off the id the provider served, so
  the CLI alias `sonnet` counts as the Sonnet it ran) only the newest model is
  shown: one Haiku, one Sonnet, one Opus, one Fable rather than every release
  the fleet has run. The one exception is an entry on the **whole field's**
  cost-against-xp Pareto front, which stays however old its model is: an
  older model nothing beats on both axes is still an answer. The axes are fixed
  at cost and XP for the reason the effort rule's are, and the front is taken
  on the set the other filters leave, before either rule. The efforts of a kept
  model are still the effort rule's to judge, and unlike that rule this one
  does remove table rows, since it hides every entry of a model. "Newest" is
  the version the id is spelled with (`claude-opus-4-8` is 4.8, `gpt-6.1-sol`
  6.1, `deepseek-v4-flash-0731` 4, a date suffix or a size never counting),
  because the catalogue records no release dates and the ids already carry
  the order; two spellings the catalogue knows as one model are one model,
  and both stay. A line where some id carries no version (a platform alias such as
  `deepseek-flash`, a stealth name) is ordered by each model's first run in
  the field instead. The rule is `currentModels` in
  `dashboard/src/lib/ladderfilter.ts`, pure and unit-tested, applied at the page beside
  the effort rule. On the data measured, with free models excluded, it hides 24 of 57 entries at
  e90 and 7 of 20 at e360; with the effort rule, 27 and 8.

### The series selector

The shell's one series control (docs/ARCHITECTURE.md, "The harness series is
one shell-wide filter") defaults to `latest`, which follows the newest series.
At a minor bump the operator can hold the default back: while the config
store's `site.previewSeries` names a series (operator, 2026-11-15), `latest`
is the newest series other than that one, and it is offered as `preview
(1.0)` right after `latest (0.5)`, in place of its plain number. A visitor
keeps seeing the established series by default while the new one fills up,
and anyone can look at it. The rule is `defaultSeries` in
`dashboard/src/lib/harness.ts`. It governs every place `latest` did: the
selector on the ladder and the runs page, the homepage's fixed e90 ladder,
the social card the publisher draws, and the about page's status line.

- The preview option's value is the series itself, so `?series=1.0` and a
  remembered choice mean 1.0 before and after the flip, and one value never
  sits on two options. It is offered only once the series has runs; until
  then choosing it would show `latest` anyway. If the preview series is the
  only one with runs, `latest` is that series too, so the default never
  selects nothing.
- It reaches the site the way the series list does: on `/api/info` and the
  snapshot's `info.json` (`previewSeries`, absent when unset, so a deployment
  without it publishes the bytes it did). A viewer that predates the field
  reads as unset.
- Display only. The scheduler still counts the series the fleet runs, the
  publisher still publishes every run, and the models page, which is the
  scheduler's verdict computed server-side, shows the deployed series as it
  always has.
- Set it with `bun wb config set site '{"previewSeries":"1.0"}'`. To flip,
  run `bun wb config delete site`. Both take effect within a minute on the
  private viewer and on the next publisher pass, with nothing released
  (docs/RUNBOOK.md, "Config reference").

### Labels and the hover card

On the scatter, only the entries on the Pareto front of the axes in view
carry a standing label (operator, 2026-10-24); every other point is its logo
puck alone, and its label appears while it is pointed at, on the chart or in
the table. Forty labelled points with their leader lines were the noise. A
hover-only label is placed after the standing ones and against them, so
showing it moves nothing.

Pointing at a point, or at a line or its puck on the lines chart, opens a small
card for that entry instead of the browser's plain hover text
(`components/EntryCard.tsx`): the model and its logo, harness and effort, the
mean xp as the level badge and xp bar the table uses, mean gold and quests as
the table draws them, then how many runs the means rest on, the mean cost
with its basis, the mean active playtime and any axis in view the card does not
already show. It sits inside the visible part of the chart beside the point,
flipping away from an edge (`cardPlacement`, `@wrathbench/inspector/views/popover`), and never
takes the pointer, so the mark under it is still the link. On a touch screen
the first tap opens the card, a second follows the link, and a tap elsewhere
closes it.

### No explanatory prose on the page

Every derived view here has a paragraph's worth of "and here is what that
actually means" behind it, and none of it is printed under the chart or the
table. A reader who already knows would read past three sentences every visit;
a reader who does not would be reading an essay where they wanted a number. The
page shows the heading, the control labels and the axes; the sentences are one
hover away, on a small "i" beside the heading (`components/InfoHint.tsx`), and
at length in this document. The same goes for a line counting what the header's
series selector filtered out — the selector is labelled and explains itself.

The run page's cards follow the same rule. Each one shows its value and a
short line, such as "estimated · 5 turns · 12 tok/s" or "actual · expected $4.00
(YYYY-MM)". How a figure was counted or priced is behind an "i" beside the
card's label.

The rule is scoped to the derived views. Home and the about page carry the
site's intro copy: a reader arriving cold needs to be told what this is before
any number means anything.

### The human reference

`dashboard/src/lib/reference.ts` holds two references the ladder does not draw:
an **empirical ceiling** derived at read time from the scored runs of the
selected series on the tier in view, and a **human speedrun band** stated per
tier — roughly level 9–10 by ninety minutes, level 18–19 by six hours.

The figures come from speedrun.com's Wrath of the Lich King Classic Archive
board, which carries a single entry in each of those categories: **1–10 in 1:31
on an Orc Hunter**, and **1–20 in 7:02:39**, both confirmed in a browser. The
e90 band is labelled "one Wrath entry, bracketed by Classic Era
and Cataclysm Classic"; the e360 band is "interpolated from one Wrath 1–20
entry", because a 1–20 run is not linear in level. The Classic Era and
Cataclysm Classic records sit either side as context, because they run
different XP rates than 3.3.5a.

Neither mark is a score, neither enters the row order, and neither is on the
page: the rail that carried them was hard to read, and one entry per category
is not enough data to earn the space. It returns if and when there are several
runs to state a distribution from. Nothing else reads the figures. The rail
itself came back for the scripted reference line, below.

### The scripted reference line (operator, 2026-10-19)

**Public as numbers only** (operator, 2026-10-20). The run itself is never
published ("Runs that are never published"). Each `ladder-<tier>.json`
carries `scriptedReference` instead: one line per series, newest first, each
holding the tier, series, route, level and xp of the newest finished reference
run. The public build draws from that, without a link. The private viewer
reads the run and links it.

Under the ladder table, on the rail the withdrawn references used, the ladder
draws one labelled line: the level the **scripted reference run** of the tier
and series in view reached at the clock's end. That run is a TypeScript
program played through `run_snippet` against the SDK, under the models'
sandbox, session, contracts and snippet timeout (docs/EPISODES.md, "The
scripted reference run"). It is the ceiling on what this series' surface lets
a player do. A human speedrun says nothing about that, which is why this line
and not the band is the one drawn.

- **It is never a row.** The run's result reads `unscored (scripted
  reference)`, so `scored()` keeps it out of the table, the chart and the row
  order, whatever level it reached.
- **Which run.** `scriptedReference` in `dashboard/src/lib/reference.ts` picks
  the newest finished run with driver `reference`, episode in view and a level
  reading. It is taken from the series-filtered set, before the reader's
  filters: "exclude free" would otherwise hide it, since the reference bills
  nothing, and a line that moved when a box was ticked would make its own
  label false. A live run is still climbing and draws nothing.
- **What the page shows.** The legend item is the level, and the label
  `scripted reference, <tier>, harness <series>`. The hover carries the route
  and the xp. On the private viewer only, the level links to the run and the
  hover names it. Nothing else is printed: the rest
  is here, per "No explanatory prose on the page" above.
- **No line** before a series' reference run has finished, on a tier it was
  not run on, and on freeplay.

## The runs table

`/runs` is every recorded run, a hundred rows to a page (operator,
2026-10-24). The page is cut last: the series selector, the URL's filters and
the sort run over the whole set first, so page 1 of a sort is that sort's true
top and the counts in the lines above the table are the whole set's. The page
is a URL param beside the sort and the filters (`?page=`, spelled by
`runsHref` in `dashboard/src/lib/runs.ts`), so a paged view can be handed on
and a run page's "runs" crumb comes back to it. A new sort, filter or series
starts again at page 1. Data never moves the reader: a poll keeps the page
named in the URL, and a page past the end of a shrunken set shows the last one
without the URL being rewritten. The pager is labels only, previous, the ends,
the current page and its neighbours, next.

Why it pages: at about 1,600 rows the whole table was drawn on every first
render, every sort and every poll that changed one run — one to three seconds
of main thread each — and the public header's one-second "data as of" clock
repainted all of it. Paged, each of those is bounded by a hundred rows rather
than by the record, and a poll redraws only the rows whose run changed.

## The social card

A link to the site pasted into Discord, Slack or anywhere else reading Open
Graph tags should unfurl with a title, a sentence, and a picture. Two facts
about crawlers decide the whole shape of it: they fetch the HTML with **no
JavaScript**, and they reject SVG. So the tags are in the static
`dashboard/index.html` and the picture is a PNG the snapshot publisher
re-renders every pass — the live chart cannot be either.

- **The picture** is `dashboard/src/lib/og.ts`, a pure string builder over the
  same derivation the homepage's scatter uses, so it cannot show a shape the
  page does not. It has an explicit dark ground because a card is composited on
  someone else's chrome. Colours
  are literal hex and the font stack is the site's own monospace face — resvg
  has no cascade, so a `var()` would paint nothing, and a card in a different
  face than the page it links to reads as someone else's card.

  Text is rationed rather than banned. Discord renders
  the card about 400 px wide inline, so nothing is set below 21 units — about
  7 px there — and only four things are set at all: the wordmark, the corner
  cue, the chart's identity in the top right, and one name above each frontier
  entry. The identity is `XP.caption` and `COST.caption` out of
  `dashboard/src/lib/axes.ts` verbatim, over the tier's length, so the card
  cannot drift from the chart it is a picture of. The names are
  `modelDisplay`'s, the front's only: the step line is the claim the card
  makes, and a name on a dominated point spends a glyph on a point nobody is
  being asked to read. Where two names would collide, `keepLabels` drops one
  rather than drawing them over each other — a card is a picture nobody proofreads before it is unfurled.

- **The render** is `infra/og-render.ts`: the drawing, the logos read off disk
  (the dashboard fetches them as one sprite, a Vite asset a Bun script has no
  URL for), and a font probe. `@resvg/resvg-js` (MPL-2.0) rasterises, Bun
  having no rasteriser and the host's Chromium not being a pinned build
  dependency. The probe is load-bearing: resvg resolves a family through the
  host's font database and draws **nothing at all** when it matches none, with
  no error and no fallback box, so a render on a fontless host would produce a
  plausible card with its wordmark, its captions and every model name silently
  missing. `renderOgPng` refuses to return bytes unless a probe glyph draws,
  and the publisher's image carries `fonts-dejavu-core` for it
  (`infra/docker/runner.Dockerfile`).

- **Who renders it, and when.** The **publisher** does, every pass: after
  `infra/publish-dashboard.ts` has published a snapshot it renders the card
  from that pass's own `ladder-e90.json` and PUTs it to `v1/og.png` in the
  bucket, so the picture and the published numbers are the same data by
  construction. It is a PUT of its own rather than one of the engine's
  artifacts — `SnapshotArtifact` is a JSON body at a content-addressed key, and
  widening it to carry bytes at a mutable key would reach into `needsPut`,
  `classifyPath`, the pruning window and `infra/publish-accept.ts` for one
  image; `infra/publish-tiles.ts` is the precedent. The stamp is remembered in
  memory, so an unchanged card costs no PUT and a restart costs one, and a
  failure there never fails a pass: the JSON is the site. `v1/og.png` is
  mutable in the same sense `v1/manifest.json` is and wants the same short edge
  TTL from the zone's cache rules.

  `infra/render-og.ts` is the ship-time half — it writes the static asset the
  app origin serves, and seeds `v1/og.png` so a first ship does not point at an
  object no publisher has written yet. It seeds only an absent object (a HEAD
  first): the ship renders from the shipping machine's runs tree, which need
  not be the fleet's, and since the publisher PUTs only when its own render
  changes, a stale card written over the publisher's would stand until the
  ladder next moved.

- **The tags** are injected into `index.html` by a Vite `transformIndexHtml`
  hook over `dashboard/src/lib/og-tags.ts`. `og:image` must be absolute, so
  they exist only in a build told its origin: `WRATHBENCH_PUBLIC_ORIGIN` is the
  page the card links back to, `WRATHBENCH_SNAPSHOT_BASE` is the hostname the
  picture is served from (the same data hostname the SPA reads its JSON from),
  and the render's hash becomes `VITE_WRATHBENCH_OG_STAMP`, appended as `?v=`.
  A build that names no snapshot base falls back to the app origin's own
  `/og.png` — the private build's branch, not the public site's, since
  `deploy-dashboard.sh` hard-fails on an empty `WRATHBENCH_SNAPSHOT_BASE`; on
  the public site `dashboard/public/og.png` therefore ships unreferenced, as
  the thing a redirect or a rolled-back tag could still land on. The private
  viewer build names no origin at all and carries no image tags, rather than a
  relative URL no crawler could resolve.

  **The URL is still ship-stamped, and that is structural.** A crawler caches a
  card by URL and offers no purge, so the URL has to change when the picture
  does — but these tags live in a static `index.html` served with no Worker in
  the read path (`dashboard/wrangler.jsonc` forecloses one on purpose), so
  nothing short of a deploy can rewrite them. What the publisher buys is that
  any *fresh* scrape gets the current ladder; a crawler already holding a card
  keeps it until the next ship moves `?v=`. The only between-ship lever is a
  short edge and browser TTL on `v1/og.png` in the zone's cache rules, and
  Bun's S3 writer cannot send `Cache-Control` (see `infra/publish-dashboard.ts`),
  so that rule is the whole of it. **It is a required step, not a refinement:**
  `v1/og.png` matches none of the existing rules (30s on the mutable JSON
  paths, a year on `v1/snap/*` and `v1/run/*`, a day on `tiles/`), so it falls to the zone default
  for a PNG with no origin header, which is `max-age=86400` — measured against
  a `tiles/` object on the same hostname. Until a rule names it, the card at
  the edge is up to a day old rather than up to a pass old.

The unfurl itself is the last check in `infra/cloudflare/README.md`.

## Rejected alternatives

- **Cloudflare Tunnel / pull-through cache to the viewer** — the origin is
  the lab, so a cache-miss storm or one wrong header is inbound public load
  on the operator's lab; it also drags the module hardening into scope. Fails the premise.
- **D1 as the public store** — free tier hard-fails (errors, not throttling)
  at 5M rows read/day, exactly the hug-of-death moment; on paid, every read
  still invokes a billed Worker; read replication is still beta and its
  sessions API is Worker-binding-only.
- **Durable Objects** — a single-location, duration-billed actor is the
  opposite of reads-at-the-edge; the worst shape for a spike.
- **KV as primary** — propagation is "up to 60 seconds or more", consuming
  the entire freshness budget before the push cadence spends a cent of it;
  the free tier's 1,000 writes/day sits under a 1-minute cadence's
  1,440 (at the 5-minute cadence that particular clause does not bite,
  but the others do); and reads bill per key unless fronted by the cache — at
  which point R2 does the same job with explicit TTLs.
- **Pages** — no advantage over Workers Static Assets for this shape, and
  the limits work (100k files, etc.) lands on Workers first.
- **SQLite served over HTTP range requests (sqlite-wasm-http on R2), Turso
  embedded replicas, Parquet + DuckDB, ClickHouse** — real options for a
  later stage, in that order of nearness, and the bucket layout above is
  deliberately compatible with adding a `runs.sqlite` artifact next to the
  JSON. Not first: the range-request VFS is experimental with a
  cache-invalidation-per-push gotcha, Turso's embedded replicas want a
  long-lived process with local disk (a VPS shape, not an edge one), and
  the public site needs no live aggregates: ClickHouse is the operator's
  derived store (`docs/ARCHITECTURE.md`, "The derived store"), and the site
  is served from JSON snapshots.

## Cost

Numbers verified against the Cloudflare docs source (the
`cloudflare-docs` repo, which is what renders on the docs site). Modeling a
viral week at 1M requests/day:

| design | viral week | sustained 30M req/month |
|---|---|---|
| Static assets + R2 behind cache rule (this design) | ~$0 | ~$0 |
| Same, cache rule forgotten | $0 (inside free reads) | ~$7 |
| Worker + KV or D1 in the read path (paid) | $5 | ~$11–21 |
| Worker + anything on the free plan | fails (100k req/day cap) | fails |

The pattern: the dominant cost in any dynamic design is Workers request
billing, not the datastore — so the two designs that keep Workers out of the
read path both land at ~$0, and the real risk on the free plan is cliffs
(hard daily caps), not bills. Workers Paid at $5/month is cliff insurance,
needed only if a Worker ever enters the path.

One SKU clarification, because it changes what the budget buys: the $20/month
"Pro" plan is a **zone** plan — WAF, page rules, image optimization — and
includes none of Workers, KV, D1 or R2. It is not the SKU this design needs.
The plan ladder that matters here is Workers Free (sufficient) → Workers Paid
($5, optional insurance).

### The write side, measured

The table above prices **reads** — the spike this design exists to survive. The
**writes** are the side with a live-fleet-shaped cost.

Measured against a real fleet under a single `gen` hash over every aggregate, a
steady pass was **24 PUTs + ~4 DELETEs**: the ten snapshot aggregates,
`manifest.json`, `live.json`, and a detail/track pair per live run (six, at the
time). The count was near-constant whatever the cadence, because one live run
taking a turn changed `runs.json`, `results.json`, `ladder-*.json` and
`models.json`, and that rewrote all ten under a fresh prefix. Those are real
data changes — token counts, turns, levels, cost basis — not clock artifacts,
so normalizing timestamps alone would not have removed them.

Per-aggregate versions take the aggregate half of that down to
the ones that actually moved — three of seven compared on that pass were
byte-identical — and zeroing `playtimeMs` when hashing removes the passes where
a live run's clock alone had advanced; on that ratio a steady pass should land
around twenty. The floor is the point: an **idle**
fleet costs one `live.json` PUT per pass at any cadence (~9k/month at 300s);
an empty `nearby.json` carries no clock, so its bytes do not move and it costs
none.

A publisher rolled back to the single-hash scheme wants the state file deleted.
It reads `state.gens` as generation stamps, finds hashes that were
never path segments, and plans every aggregate as surplus — self-healing, but
it churns a pass. The state file is a cache the operator may throw away, which
is the documented repair for exactly this.

| cadence | class-A ops/month | against the 1M free tier |
|---|---|---|
| 60s | ~1.21M | over, about $0.94/month |
| 300s (current) | ~242k | ~24% |

The entire write cost is live runs, and the two levers on it are the cadence
and per-aggregate addressing.

A steady pass was estimated at 14 PUTs and about 90k class-A ops a month.
Measured with five characters live (three probes, two freeplay), it is
nearer three times that: 35 passes in about 3.2 hours, one every 5.5 minutes
or so, averaged 39 PUTs, which is about 300k a month, roughly 30% of the free
tier. Live characters are what move it: each one's aggregates change every
pass, and trace segments add one PUT per live character per closed window.
That segment count does not depend on the cadence: a window closes every
five minutes, whenever the pass that uploads it runs. A character live around
the clock adds 288 a day, about **8.6k a month**, from its segments alone.
The tail costs nothing extra: it rides inside the `live.json` PUT already
made, and the window list inside a `track.json` a live run rewrites every
pass anyway. The units around the live characters are one
`nearby.json` PUT per pass while any has units, about 9k a month at most.

Unverified at research time (primary pages blocked from the research
environment; confirm before relying on them): the exact Pro-plan feature
list (the Workers-exclusion is corroborated across sources), Turso plan
quotas, Cache Reserve pricing, and whether a Workers deploy rate limit would
constrain a redeploy-per-minute pattern (moot here — data moves through R2,
not redeploys).

## Crawlers

The site is a static projection, so what a crawler may read is decided by the
content boundary above, not by a directive. What the crawler posture decides is
*volume*: the headline material is meant to be found, the transcripts are not
meant to be bulk-pulled.

- The app hostname's `robots.txt` (`dashboard/public/robots.txt`) allows
  everything; it exists so link previews unfurl.
- The data hostname's `robots.txt` (`infra/robots.ts`, PUT by the publisher at
  start-up) disallows `/v1/run/` for every agent and allows the rest. Its content-signal
  line states the terms for what is allowed: search and live answers yes,
  training no.
- A zone rate limit on `/v1/run/` at the data hostname is the enforcement for agents
  that do not read the file. A reader paging through runs stays well under it
  (`infra/cloudflare/README.md`, step 4b).

Not done, deliberately: blocking by bot class, and charging crawlers for the
transcripts through Cloudflare's pay-per-crawl. The first is the next step if
the limit proves insufficient; the second is the intended shape for the
transcripts once that feature is generally available, and is the reason they
are disallowed rather than served with terms attached.

## Third-party origins

A run page and the map sidebar draw item icons and tooltips, and the way they
do it is a link to `https://www.wowhead.com/wotlk/item=<entry>` decorated in
the reader's browser by Wowhead's public tooltip script. Where the trace's sheet
says an item has a random property, the link carries it as `?rand=<id>`
(negative for a random suffix), which the script reads off the link and asks
its tooltip service for, so the tooltip names the roll; the number is the one
the sheet already publishes. The sidebar's unit
frame draws a traced character's buffs and the spell it is casting the same
way, as links to `https://www.wowhead.com/wotlk/spell=<id>`: the trace carries
the spell id and nothing else. The sidebar's quest log links each quest in it
to `https://www.wowhead.com/wotlk/quest=<id>`, and that link alone asks the
script to rename it (`data-wh-rename-link`), so the row shows the quest's
title; the trace records no title and nothing publishes one, so where the
script is blocked the row reads `quest <id>`. The panel is portalled and
exists only while it is open, so its quest links are fetched for only then:
one tooltip request per quest the first time, none on opening it again in
the same page load. So a visitor to those
two pages fetches `https://wow.zamimg.com/js/tooltips.js` and, per item,
spell or quest, icon art from `wow.zamimg.com` (none for a quest) and tooltip
JSON from `nether.wowhead.com`. Those are
the only third-party origins the application asks for, alongside the
Cloudflare Web Analytics script (`static.cloudflareinsights.com`) — cookieless,
and appended at startup by `dashboard/src/main.tsx` on the public build only,
so the same bundle served by the private viewer reports nothing, and only when
the build carries a token (`VITE_CF_ANALYTICS_TOKEN`, which the deploy feeds
from `WRATHBENCH_CF_ANALYTICS_TOKEN` in `.env`). The tooltip script is injected at runtime by
`@wrathbench/inspector/views/wowhead` rather than sitting in `index.html`, so a page
with no items asks for nothing. The reason for the
arrangement is the red line in `docs/DATA-AND-LEGAL.md`: we extract and serve
no item art — we publish the `item_template.entry` the server already gave us
and let somebody else's service supply the picture. A reader who blocks either
host loses the icons and keeps the panel: every cell falls back to the item's
name.
