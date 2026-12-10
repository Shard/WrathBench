# collector

The service that tails the recorded runs under `data/runs/` into ClickHouse,
or into one sqlite file where a deployment chooses that instead ("The sqlite
store", below).
It exists for the viewer (`viewer/`), which can then answer a question
about a thousand runs with one query instead of a thousand file opens, and for
`bun wb inspect` (`infra/inspect-run.ts`), which reads a run from it rather
than walk a live run's files. It runs as a container beside the fleet,
in both the compose quickstart and the Helm chart, and nothing else in the
system depends on it: the runner does not know it exists, a viewer with no
ClickHouse builds the same rows in memory, and inspect with none reads the
files and says so. It imports the runner's readers (`runner/src/`) and never
the viewer's (`infra/viewer-boundary.test.ts`).

The store is **derived and disposable**. The files under `data/runs/` are the
evidence record and the only write path; nothing here ever writes to them.
Drop the ClickHouse database, delete `data/collector/collector.sqlite`, run `--replay`,
and everything comes back.

It holds no copy of a run's module session token. `meta.json` keeps the token,
because `--resume` reads it back, and nothing else the runner writes now
carries it. Runs recorded by an older build do, though: in their `meta`
records, in a 0.5 `run.sqlite`'s `config_json`, and wherever a snippet logged a
module reply that echoed it. As a backstop for those, the collector strikes
the run's token by value from every text it copies (each trajectory and
`episodic.jsonl` line before it is read, `meta_json`, `config_json`;
`runner/src/session-token.ts`) and copies everything else byte for byte. A
`--replay` therefore cleans a store an older collector filled, once the merge
has dropped the superseded rows (`OPTIMIZE TABLE … FINAL` forces it).

## Running it

```sh
bun collector/src/main.ts                  # the service: poll forever
bun collector/src/main.ts --replay --once  # the backfill
bun collector/src/main.ts --apply-schema   # create the tables, exit
```

Configuration is environment only:

| variable | default | what it is |
| --- | --- | --- |
| `CLICKHOUSE_URL` | `http://127.0.0.1:8123` | the HTTP interface |
| `CLICKHOUSE_USER` / `CLICKHOUSE_PASSWORD` | `default` / empty | credentials |
| `CLICKHOUSE_DATABASE` | `wrathbench` | must match `schema.sql` |
| `WRATHBENCH_STORE_DB` | unset | the sqlite store's file instead of ClickHouse; refused beside a `CLICKHOUSE_URL` |
| `WRATHBENCH_STORE_TEE_DB` | unset | a sqlite store file filled beside ClickHouse ("The tee"); refused beside `WRATHBENCH_STORE_DB` |
| `WRATHBENCH_DATA` | `data` | the data directory |
| `WRATHBENCH_RUNS_DIR` | `<data>/runs` | the tree to watch |
| `WRATHBENCH_SESSION_STORE` | unset | a standalone wrath-mcp's session store, read beside the runs |
| `WRATHBENCH_COLLECTOR_DB` | `<data>/collector.sqlite` | per-file offsets |
| `WRATHBENCH_COLLECTOR_POLL_MS` | `5000` | how often to re-stat the tree |
| `WRATHBENCH_COLLECTOR_BATCH_ROWS` | `2000` | flush a table's batch at this many rows |
| `WRATHBENCH_COLLECTOR_BATCH_BYTES` | `8388608` | ...or this many bytes of JSON |

## How it reads

Polling, not inotify: the runs tree is a network-backed volume shared by five
pods, and file-system events over such a mount are the kind of thing that works
on a laptop and quietly stops on a cluster. A `stat` of a thousand directories
is milliseconds either way.

Each source has its own resume rule, because each changes differently:

| source | shape | resume |
| --- | --- | --- |
| `trajectory.jsonl` | append-only | byte offset + next line ordinal |
| `episodic.jsonl` | append-only | byte offset + next line ordinal |
| `session/trace` (v1) | append-only segments | folded in memory per run; the samples added, the trace's shape and the fold's revision (`TRACE_SAMPLES_DERIVATION`) kept in the offsets, so a restart skips an unchanged trace and adds only past what was added; a new revision re-adds every series once |
| `session/events` (v1) | append-only segments | stream cursor (segment, offset) + row ordinal |
| `session/calls` (v1) | append-only segments | stream cursor (segment, offset) + move ordinal |
| `run.sqlite` `state` (0.5) | append-only | sqlite rowid watermark |
| `run.sqlite` `move` (0.5) | append-only | sqlite rowid watermark |
| `run.sqlite` `run` (0.5) | mutated in place | `(size, mtime)` signature |
| `meta.json` | rewritten | `(size, mtime)` signature |

A v1 run (`session/session.json`) has no `run.sqlite`. Its `states` are the
samples `runner/src/trace-samples.ts` folds from its trace (the scorer's
reading, docs/METHODOLOGY.md "Scoring"), keyed by each sample's ordinal in
that fold, which the same trace always reproduces; its `milestones` are its
`events` stream's rows as the milestone records they stand for, keyed by a
negative `line_no` so they never meet a trajectory line's; its `moves` are its
`calls` stream's move rows, the target by its client-cache name as a 0.5
`move` row had it, keyed by their ordinal among them; its row is
meta.json's (`runner/src/run-reader.ts`). Its trajectory's `milestone`
records, which only the first v1 builds wrote, are not read.

A fan-out run, one agent driving several characters, has a session record per
character (`sessions/<Character>/`) and none of its own. Each character's
record is read as a v1 run's is, and its `states`, `milestones` and `moves`
rows carry the character's session id, `<run-id>~<Character>`, as their
`run_id`: the id the viewer serves the character under. A session's ordinals
restart at one, so under the run's own id two characters' rows would land on
each other's keys; under their own they cannot, and no table needs a new
column or key, so a deployed store takes them as it is. `~` never occurs in a
run id, so `splitByChar('~', run_id)` gives the run and the character. The
run's own id keeps its `runs` and `run_totals` rows and its trajectory's
lines, and no state, milestone or move row. A single-character run's rows are
the bytes they were.

A bare session, one a standalone wrath-mcp recorded into the store
`WRATHBENCH_SESSION_STORE` names (`runner/src/session-store.ts`), has no run
around it. It is read as a v1 run's record is, under its viewer id (`mcp-` and
16 hex, never the directory's name, which is the token's fingerprint): its
row from `session.json` (start, end, character; model and driver empty), its
liveness from `live.json`'s mtime in `trajectory_mtime`, and its states,
milestones and moves from its streams. It has no trajectory, so no turns,
events or `run_totals`, and with no totals no `RunFact`: the scheduler never
counts one. The rows fit the existing tables; no schema changed. A run
directory with the same id wins, and a record whose character never entered
the world is not read.

Those live in `data/collector/collector.sqlite` (`WRATHBENCH_COLLECTOR_DB`, as
both the chart and compose set it), which is the only thing this service
owns on disk and is as disposable as the store itself.

Not tailed, on purpose:

- the trace's rows themselves (`session/trace`): a ~1 Hz position feed per
  live character, folded into samples (above) and never stored row by row,
  so it never arrives here as tens of thousands of lines a day. The viewer
  reads it from the files. (A 0.5 run's trace is the `trace` table of its
  `run.sqlite`, which is not tailed either.)
- a v1 run's tool calls, results, action log and served batches
  (`session/calls`, all but its moves): the trajectory already holds the
  calls and results as the model saw them, and the run page's feed reads the
  rest from the files (`viewer/record-feed.ts`).
- the nearby ring (`session/nearby/`): the units around a live character for
  the live map, about 15 minutes of segments that the stack unlinks as they
  age and removes when the session closes.
  It is not history, so nothing here may keep it; the scan's fixed file list
  never names it. (The public site's copy is live only too: a window in
  `nearby.json`, rewritten every pass.)

A run id is not unique on disk: `runs/<id>/` and `runs/archive/<id>/` can both
exist and hold different runs, where an attempt was archived and a later launch
reused the id. Every key here — the offsets, the signatures, every table's
`ORDER BY` — is the run id alone, so the pass ingests one directory per id and
the non-archived one wins, the copy the viewer serves. The collision is logged
once; the files are left where they are.

A trajectory is never loaded whole — the largest in the corpus is 669 MB. The
tailer slides a window and holds at most one line across chunks; a live
run's half-written last line is left unread, so a committed offset is always
past a newline. Batches flush on rows **or** bytes, whichever trips first,
because one line of this corpus can be megabytes on its own.

ClickHouse being down is a wait, never a loss: `insert` retries with capped
backoff, and an offset is committed only after the sink has acknowledged the
rows. The worst a night of downtime costs is a store that is behind.

`--replay` is the same pass with the offsets cleared. One code path, on
purpose: the backfill and the recovery path *are* the steady-state path, so
there is no rarely-exercised branch to be wrong.

## The tables

`schema.sql` carries the full commentary; this is the map.

| table | one row is | key |
| --- | --- | --- |
| `runs` | a run: its row (meta.json's, or a 0.5 `run.sqlite`'s) merged with `meta.json` | `run_id` |
| `states` | one state sample: a 0.5 run's 60-second row, a v1 run's trace sample (a fan-out character's under its session id) | `(run_id, ts, seq)` |
| `moves` | one movement dispatch or verdict | `(run_id, ts, seq)` |
| `milestones` | one milestone, typed: a 0.5 trajectory line, a v1 `events` row — ad-hoc analysis only | `(run_id, line_no)` |
| `turns` | one turn-shaped trajectory line, with `messages` (empty on a slim fixed-loop request) | `(run_id, line_no)` |
| `events` | every other trajectory line | `(run_id, line_no)` |
| `episodic` | one `episodic.jsonl` entry — ad-hoc analysis only | `(run_id, line_no)` |
| `run_totals` | the per-run derivations, as JSON | `run_id` |

`milestones` and `episodic` have no reader in this repository: they are
written so an operator can query them, and the viewer's in-memory store drops
them on arrival along with `turns` and `events`.

Three things about that list are worth knowing before writing a query.

**Everything is `ReplacingMergeTree` on a key replay reproduces exactly.** A
trajectory line's key is its *ordinal in the file*, never `(run_id, turn)`: one
turn writes several lines and most record kinds carry no `turn` at all, so
keying on the turn would collapse a turn's lines into one. Merges are
asynchronous, so a query that needs exact counts says `FINAL`.

**`raw` holds the whole line on every trajectory row.** The typed columns are a
convenience; nothing is lost when a record kind grows a field this schema does
not name. That is what lets the schema stay small without the store becoming
lossy — and what lets `events` accept a kind nobody has written yet.

**`run_totals` is JSON on purpose.** Everything the viewer derives falls in two
classes. Pure aggregates — token sums, response counts, first and last
timestamp — are SQL over `turns`. The rest are ordering-sensitive state
machines: active segments and playtime, the zone and death timelines, tokens
per second over reply spans. Reimplementing those in SQL would mean two
implementations that can disagree about a published number, so the collector
runs *the viewer's own code* (`runner/src/run-totals.ts`, `runner/src/models.ts`)
as it tails and stores the answer. Same code, same bytes, by construction.
A change to that code that gives the same bytes a different answer raises
`RUN_TOTALS_DERIVATION` in `run-totals.ts`, which is part of the totals signature,
so every run is re-derived once on the next pass.

**The token columns of `turns` are each line's `usage` as written.** One
corpus shape reads wrong there: a codex `response` written before the driver
logged per-turn deltas (no `usageCumulative` beside its `usage`) carries the
CLI thread's running total, so summing `input_tokens` over such a run counts
every earlier turn again on every turn. `run_totals` carries the per-turn
figure the viewer derives for those records (`runner/src/codex-usage.ts`);
query that, not a SQL sum, for a codex run's tokens.

Archived runs are ingested too, flagged `archived = 1`. The viewer hides them
and the fleet scheduler must see them; that filter belongs in the query, not in
what gets stored.

## The sqlite store

A deployment that wants no ClickHouse sets `WRATHBENCH_STORE_DB` to a file
path (and no `CLICKHOUSE_URL`): the collector then writes that one
`bun:sqlite` file (`src/sqlite-store.ts`) and every reader — the viewer, the
publisher, the snapshot renderer, `bun wb inspect` — reads it by the same
rule (`derivedStoreOf`; inspect keeps a pinned copy). ClickHouse stays the
default; the chart's `sqliteStore.enabled` and `infra/compose.sqlite.yml`
switch a deployment over (docs/RUNBOOK.md, "Choosing the derived store").

It holds what the readers read and nothing else: `runs`, `run_totals`,
`states` and `moves`, on the same natural keys, so `INSERT OR REPLACE` makes
a replay idempotent as `ReplacingMergeTree` does. `turns`, `events`,
`milestones` and `episodic` are not kept: the trajectory stays the record in
its file and inspect reads it there, and there is no SQL over every
trajectory's text. Kept at insert time, so every read is a key lookup or a
range on a primary key: each series' newest readings (`latest`), its row
counts and newest `ingested_at` (`series`, what a replay's memo is keyed on),
and the inventory split out of `states` and zstd'd (`state_items`). Its
offsets are in the same file, so the file is the whole of the collector's
state, and a layout version in `PRAGMA user_version` makes a build refuse a
file another one laid out rather than read missing columns.

The constraints, plainly:

- **One writer.** A lease row in the file names the collector that writes it,
  with a heartbeat renewed by every batch and every 15 s. A second collector
  service stands by until the lease is released (a clean exit gives it up) or
  two minutes stale; a one-shot `--once` refuses. A writer that lost its
  lease commits nothing more and exits.
- **Readers on the same host's filesystem.** WAL keeps readers and the writer
  out of each other's way through shared memory beside the file, so every
  process that opens it must be on one kernel: one node in the cluster (the
  data volume is RWO, and every pod that mounts it is already on its node),
  one machine under compose. Never NFS, never an RWX volume. Every reader's
  mount is writable, because a read-only handle on a WAL file still creates
  and maps its `-shm`.
- **Synchronous reads.** `bun:sqlite` holds the reader's event loop for a
  query's length (viewer/README.md says which reads are long).

- **Not ready until filled.** The collector marks the file once its first
  pass over the runs is done (`markFilled`). Until then — a new deployment
  on the store, or a rebuild — every reader treats it as not ready
  (`StoreNotReady`): the viewer errors as for an unreachable ClickHouse, the
  publisher skips its pass, inspect reads the files. A store still filling
  holds only what the pass has reached, and none of them may present that as
  the corpus.

It keeps no trajectory text, so the collector does not tail trajectories or
episodic logs for it at all (`Sink.keeps`): its pass reads each run's
`meta.json`, its session record or `run.sqlite`, and the trajectory only
through the totals scanner. That is most of why its replay is several times
faster than ClickHouse's.

Rebuilding is the same as for ClickHouse, with one file in place of a
database: stop the collector, delete the file with its `-wal` and `-shm`
(and its `<file>.objects/` directory, below), start it again; its first pass is the
replay. Readers reopen the new file by themselves.

### Sealed series

The file is the small cross-run index the listings read; one run's heavy
series leave it once the run is done (`src/sealed.ts`). Sealing is a switch of
its own, `WRATHBENCH_STORE_SEAL` (`1` or `0`; the chart's `sqliteStore.seal`):
unset, the store seals and the tee does not, so turning the tee on writes no
objects onto the volume the live runs write for a file only the comparison
reads. A writer that does not seal still reads and restores what an earlier
one sealed. After a pass, its
rows committed and the file marked filled, the collector seals each series (a
run, or a fan-out character) whose run has ended or paused and whose run
heartbeat and own newest row have both been quiet for ten minutes: its
inventory history and its moves, each as the rows the per-run reads return,
one object per kind, written through `BodyStore` (`src/body-store.ts`),
streamed back and checked before the seal is recorded. In the same
transaction its `state_items` and `moves` rows are deleted and their pages
given back to the file (`auto_vacuum = INCREMENTAL`); its `states` rows stay,
because every listing reads them across the corpus. The track and the
character page read a sealed series' objects in place of its tables
(`viewer/sqlite-store.ts`), the same rows and so the same bytes.

| object | key | holds |
| --- | --- | --- |
| inventory | `sealed/<store id>/v<layout>/<series id>/items.zst` | its `stateItemRows` (`ts`, `seq`, the inventory JSON) |
| moves | `sealed/<store id>/v<layout>/<series id>/moves.zst` | its `moveRows` |

An object is a run of frames, each a page of 2,000 rows as newline-separated
JSON, zstd-compressed, behind its 4-byte big-endian length: sealing reads a
page and writes a frame, reading decodes a frame at a time, so neither holds
a series as text or as bytes, only its rows, as the table read does.
`series.objects` records each object's key, size, row count and sha256, which
every read checks. A kind the series had no rows of has no object. The
`<store id>` is the file's own, made when the file is (`store.store_id`), so
two files given one objects location never write each other's keys.

**What can go wrong, and what it costs.** Each is one series, never a pass:

- An object missing, short or not the one sealed (`SealedSeriesUnreadable`)
  fails that series' track and character page, never with an empty series,
  which would send the viewer to the files. If a write comes for that series
  (it resumed), the series is dropped from the file and its offsets
  forgotten, and the next pass reads it again from its run's files
  (`SeriesRebuilding`, one log line).
- An objects store that does not answer (`ObjectStoreUnavailable`: every
  bucket request has a 30-second timeout of its own, each part of an upload
  included; an upload streams one 8 MiB part at a time, signed here rather
  than through Bun's writer, which neither streams nor aborts, and is aborted
  on any failure) fails the same pages. A write to such a
  series waits for the next pass; sealing stops for the pass at the first
  such failure and is tried again five minutes on.
- A seal that fails for its own reasons backs that series off, 15 minutes
  doubling to a day, recorded in the file before the attempt (so a seal that
  crashes the process is not retried on every start).
- At most eight seals a pass, none begun two seconds into it: sealing a
  backlog (a new file's, after a rebuild) is spread over passes and never
  holds ingestion for long. A one-shot pass (`--once`) seals nothing; the
  service's passes do.
- Any other failure reading one run is that run's: logged, its buffered rows
  dropped, its folds forgotten, and held until something of it moves (its
  files' sizes and times, its heartbeat) or, if nothing does, 30 seconds
  doubling to half an hour with each failure in a row: a cold run is not refolded from its start every five seconds, nor a
  restore from a bucket that does not answer retried at its timeout every
  pass. Any change to the run clears the hold at once, so a live run, whose
  heartbeat moves every few seconds, is read on the very next pass after its
  cause clears, as before; a read that succeeds clears it too. This runs on
  every lane, ClickHouse's included. The runs after it in the pass are read
  as usual.

**Pruning.** Nothing deletes an object as it goes: a rebuilt file, a series
read again from its files, a seal that lost its race to a new row each leave
objects no seal names. At every start of the service (`src/prune.ts`), holding
the lease and beating it, and before any seal of its own, the writer deletes
them: every key of its own store id that no `series.objects` names, and every
key of a store id it itself recorded having replaced (`prior_stores`: a tee
file another layout wrote, deleted and filled again). Nothing else, wherever
the objects are: another store id's keys are never even listed, so two store
files sharing a directory or a bucket never touch each other's, and a store
file deleted by hand leaves its `sealed/<store id>/` prefix for the operator
to remove. A store id is exactly 16 hex characters wherever it is read or
written (`isStoreId`), and a key or prefix with an empty, `.` or `..` segment
is refused by both backends, so no id can widen a prefix to `sealed/`; a file
holding an id that is not one refuses to prune, in one log line. The lease is
renewed before every 100 deletions, and a lease lost stops the prune there.
At most 5,000 deletions or a minute a start, the rest left for the next, one
log line (`collector: pruned N sealed objects no seal refers to …`); a
failure is logged and costs space, never the lane.

**A run that never ends.** A paused run is sealed like an ended one: a paused
freeplay character is the largest series there is, and it spends its pauses
as objects. Its first write after it resumes brings the rows back into the
tables from the objects, clears the seal and lands on the series as it was;
its next pause seals it again. That restore is the one path every write to a
sealed series takes (a resumed run, a fold revision that re-adds every
sample, a replay), so the never-ending case costs no rule of its own. A live
run's series, and a run that stopped without a verdict (an owner killed),
stay in the tables.

Where the objects live is one rule, shared by the collector, the viewer and
(by a pinned copy) inspect (`objectsStoreFor`):

| `WRATHBENCH_STORE_OBJECTS` | objects in |
| --- | --- |
| unset | `<file>.objects/` beside the store's file (`store.sqlite.objects/`), named after it so no two files in one directory share one: the same volume and mount every reader already has |
| a path | that directory, which may not lie inside the runs tree |
| `s3://<bucket>/<prefix>` | that bucket, through Bun's built-in S3 client, at `WRATHBENCH_OBJECTS_S3_ENDPOINT` with `WRATHBENCH_OBJECTS_S3_REGION` (default `us-east-1`) and `WRATHBENCH_OBJECTS_S3_ACCESS_KEY_ID` / `WRATHBENCH_OBJECTS_S3_SECRET_ACCESS_KEY`; path-style unless `WRATHBENCH_OBJECTS_S3_VIRTUAL_HOST=1`, when the endpoint is the bucket's own host |

The bucket's settings have names of their own and every one is passed to the
client, because Bun's client otherwise falls back to `S3_*` and `AWS_*`,
which on the publisher's pod are the public site's bucket; a missing one is
refused. Bun's client also sends `S3_SESSION_TOKEN` or `AWS_SESSION_TOKEN`
from the environment to any endpoint it is given, so with a bucket named,
either one being set is refused. A bucket is optional and nothing deploys one;
a credential is never logged (the store's label and identity carry the
bucket, prefix and endpoint, any user or password in the endpoint struck).

The file records which objects store its seals went to (`store.objects`, its
backend and location), and a writer or reader configured for another one is
refused (`ObjectsElsewhere`) rather than read every sealed series as gone.
Moving them is a rebuild of the store, or the objects copied to the new place
first and `WRATHBENCH_STORE_OBJECTS_MOVED=1` on the collector once to record
it. A writer with no objects store at all is refused on a file that has
sealed series, whose writes would land past the seals.

The offsets say what was added, not what the store still holds. A restart
skips a v1 trace it has read whole (its mark: the samples added, the trace's
shape and the fold's revision), and a read that stopped at a segment it could
not open leaves no mark, so the next pass reads it again. Rows a store lost
while its offsets survived are not refilled by a restart: on ClickHouse a
purge needs `--replay`, or the offsets file deleted.

## The tee

`WRATHBENCH_STORE_TEE_DB` beside ClickHouse (the chart's
`sqliteStore.tee`) has one collector process feed both: ClickHouse as
always, and the sqlite file at that path as the sqlite store would have it,
so the two can be compared route by route (`bun wb store compare`,
`infra/store-compare.ts`) before any reader moves. Readers never see the
variable: `derivedStoreOf` reads `WRATHBENCH_STORE_DB` alone, so the viewer,
the publisher and inspect stay on ClickHouse.

It is two lanes in one process, not one sink with two ends:

- **Each store keeps its own offsets.** ClickHouse's stay in
  `WRATHBENCH_COLLECTOR_DB`; the file's are in the file. One shared offset
  could not be right for both: a file added beside a ClickHouse long caught
  up must be filled from the first byte of every run, and a store that missed
  a write could never be refilled without replaying the other. So each lane
  is exactly as correct as it would be alone, and the cost is that a run's
  new bytes are read once per lane (on the sqlite lane, without the
  trajectory text).
- **The sqlite lane runs in a worker thread** (`tee.ts`, `tee-worker.ts`,
  the lane itself `sqlite-lane.ts`, the same code a deployment on the store
  runs). Its synchronous work, a long trace's fold or a write transaction,
  holds that thread and never the ClickHouse lane's event loop.
- **Its failures are its own.** Anything that ends it (a throw, its thread
  dying, its file refusing to open or carrying another layout, its lease
  taken by another collector) is one line, `collector (sqlite tee): stopped
  (…); ClickHouse carries on; starting it again in Ns`, and a restart after a
  backoff (15 s doubling to five minutes; a lost lease goes back to standing
  by). It resumes from the offsets in its file. The only things the lanes
  share are the process's memory and CPU.
- **ClickHouse's failures are visible as before** (`clickhouse unavailable,
  retrying`) and park only ClickHouse's lane; the tee carries on.
- **The lease is the file's**, as for any writer: a tee standing by while
  another collector holds the file says so, and a `--once` tee beside one is
  refused, which fails the run (exit 1) after ClickHouse's pass is done.

`--once` and `--replay` apply to both lanes; a lane restarted after a failure
never replays again. `--apply-schema` is ClickHouse's alone, and the tee
starts before it, so a ClickHouse that is not there at boot parks only its own
lane. A tee file another build laid out is deleted and filled again rather
than refused (`rebuildOtherLayout`): nothing reads it but the comparison, and a
release that changes the layout would otherwise leave the tee refused on every
start. Only a file that carries the store's own tables, and whose writer lease
is free (taken first), is deleted; any other file is refused, and a tee path
that is the offsets file or the config store is refused at startup. The
store's own file is never deleted that way. If the tee's thread has to be
ended because it did not stop in its grace, its lease is given up from the
main thread, with one try that waits at most 50 ms: a thread killed
mid-transaction can leave the file locked by this same process, and a busy
wait there would stall ClickHouse's lane; locked, the lease lapses by itself
and a line says so. The tee seals nothing unless `WRATHBENCH_STORE_SEAL=1`
("Sealed series"). The chart names
the same file `sqliteStore.enabled` reads, so turning the store on after the
comparison keeps what the tee filled: same layout, same offsets.

## Replay memory

A pass holds one run's work at a time, and within a run never a whole stream:

- a v1 trace is folded a segment at a time (`foldSessionSamples`), its
  samples batched as they come, and the fold kept between passes only while
  the trace is still being written;
- the `calls` and `events` streams are tailed a segment at a time
  (`tailBySegment`);
- a 0.5 `run.sqlite`'s `state` and `move` rows are copied in pages of
  `COPY_PAGE_ROWS`;
- a run whose trajectory is already quiet past `SCANNER_QUIET_MS` keeps no
  totals scanner after its derivation, so a replay does not hold every run's
  for ten minutes.

Folding a long character's whole trace at once had held all of its rows and
samples: about 2.6 GB of peak RSS for a 240,000-sample synthetic character,
against about 0.2 GB a segment at a time. The peak now follows the largest
single run, not the size of the tree: replaying one 669 MB trajectory alone
peaks at about 0.56 GB on ClickHouse's lane and 0.25 GB on the sqlite lane,
and a replay of 605 runs that include it, 0.67 GB and 0.39 GB. The two lanes
of a tee replay together peaked at 0.85-0.9 GB, inside the chart's 2 Gi.

The tee lane is bounded on its own as well, because its memory is the
ClickHouse lane's: its batches are held to `TEE_BATCH` (500 rows, 2 MB,
against 2,000 rows and 8 MB), and its worker thread runs with a heap that
collects sooner (`smol`). Over the same 605 runs from an empty ClickHouse and
no tee file, the whole process's peak went from 538 MB to 488 MB with these;
`sqliteStore.teeMemoryLimit` raises the collector's limit for a trial
(docs/RUNBOOK.md, "A side-by-side trial on a real deployment").

## The memory budget

ClickHouse ships sized for a dedicated box and does not shrink to fit. It reads
the container's cgroup limit for exactly one setting — `max_server_memory_usage`,
at 0.9 of it — and every cache and thread pool keeps its default whatever the
limit is: a 5 GiB mark cache, a 5 GiB primary-index cache, a 5 GiB
index-mark cache, an 8 GiB uncompressed cache, 16 background merge threads,
`max_threads` auto(16) and no per-query memory cap at all. Against the 1.8 GiB
tracker a 2 GiB container gets, that is not a budget: two concurrent viewer
queries over `turns` (15.7 GiB uncompressed, 715 MiB on disk) were enough to
take the server down with `Code: 241 (total) memory limit exceeded`.

`infra/clickhouse/` is the fix, and it is the same files under both
deployments — compose bind-mounts them, the Helm chart carries a verbatim inline
copy in its ConfigMap, and `infra/clickhouse.test.ts` fails if the two drift.
`config.d/memory.xml` hard-bounds the caches, the background pools, merge memory
and concurrent queries (not 32 of them: the publisher's eight-wide snapshot walk
alone holds ~50 queries in flight, and 32 refused every pass), and
`users.d/wrathbench-profile.xml` bounds each query's threads, memory and run
time; each value's reason sits beside it in the file. The per-query bounds are
on the **`default` profile** — not on a named user, because the app user is
created from `CLICKHOUSE_USER` by the image's entrypoint at first boot and
inherits that profile.

`config.d/logging.xml` is the second half, and it bounds what there is to
merge rather than what a merge may spend. The image ships trace-level logging
and five unbounded system log tables, and in ten days on the cluster they grew
past the corpus: `text_log` 42.7M rows / 10 GiB uncompressed, `trace_log` 46M
rows / 18 GiB, `processors_profile_log` 3.3 GiB, `query_log` 2.3 GiB, against
`turns` at 15.7 GiB for every trajectory ever run. Worse than the size, the
merges kept dying: `system.metric_log` is 1,435 columns wide and flushes a part
every 7.5 seconds, which gave it 8,595 parts, and merging them climbed past
3 GiB and hit the 3.6 GiB total limit every few seconds — each retry spiking the
tracker and killing whatever query was in flight. So the file turns the logging
down, keeps the log tables worth having behind a TTL, and turns the rest off;
each table's reason sits beside it in the file.

**Both halves of that file only take on a table that does not exist yet.** A TTL
in config is applied at table creation, and `remove` does not delete a table
already on disk — so **restart the server with the drop-in in place first, and
only then** drop the affected system tables once (a `DROP` issued before the new
config is live just gets the table recreated with the old definition)
(`DROP TABLE system.text_log`, and the same for `query_log`, `part_log`,
`trace_log`, `processors_profile_log`, `metric_log` and
`asynchronous_metric_log`); the server recreates the kept ones from the config
and leaves the removed ones gone. `TRUNCATE TABLE` is the emergency relief when
a merge is actively killing queries — it frees the space and stops the merge
immediately — but it does not change the table, so the drop is still owed.

The numbers do not sum to the limit and are not meant to: the query cap times
the per-query limit is far more than the container has. What each one buys is a bound where
there was none, so no single cache, merge or query can reach the ceiling on its
own, and `max_server_memory_usage` stays the backstop rather than the first
thing hit. **On a bigger box, raise
the container limit first** — that alone moves the backstop — then the mark and
primary-index caches, then `background_pool_size`, then the profile's
`max_threads`. Raising the caches without raising the limit is how this started.

## Tests

`bun run test collector/` from the repository root. Fixture-based and green
from a bare clone: the tests build small synthetic run directories in a temp
dir and insert into a memory sink, so nothing under `data/` and no ClickHouse
is needed.
