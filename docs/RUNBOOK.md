# Runbook

How to run the harness day to day. Architecture is in `docs/ARCHITECTURE.md`;
what the agent may see and do is `wrath-mcp/docs/CONTRACTS.md`. Bringing the stack up on
a fresh machine is `infra/README.md`.

The fleet runs on Kubernetes from the Helm chart at `infra/chart/wrathbench`.
`infra/compose.yml` is the single-machine quickstart (`infra/README.md`, "Try
it on one machine"): the same services, brought up, used and brought down,
with no deploy window, update script or rollback. The release and update
procedures below are the cluster's.

The operator commands are `bun wb <group> <command>`, run from the repository
root (`infra/wb.ts`). `bun wb` lists them, and `bun wb <group>` shows the
script each one runs and where. A command that reads the data volume runs in
the runner pod, the rest run on your machine, and the arguments after the
command go to the script untouched. `bun wb --local …` targets the quickstart
stack instead, where a command has a compose form.

| To | Read |
| --- | --- |
| start, stop or watch the fleet | "Start it", "Watch it", "Stop it" |
| look at a run | "Inspect a run" |
| change what runs, or pause a character | "Steer it", "Config reference", "Strict keys, and how to pause a character" |
| add a model | "Adding a model" |
| ship code | "Deploy window" |
| restart the supervisor without a release | "Updating the live fleet" |
| deal with a run that stopped without a verdict | "Lapsed runs: paused, and stale" |
| see why a model is or is not scheduled | "The scheduling policy" |
| run a probe campaign | "Probe campaigns", "Run pods" |
| give each scored attempt a world of its own | "Worlds" |
| launch one episode by hand | "Ad-hoc launches", "The scripted reference run" |
| manage provider credentials, their slots and their budgets | "Credentials" |
| switch the runner, evals or viewer group off | "Groups" |
| edit the fleet from the browser | "The admin interface" |
| back up, move or restore a character | "Backing up and moving a character" |
| operate the public site | "Public dashboard" |

## Running the fleet as a service

The fleet supervisor (`infra/run-fleet.ts`) is a long-lived service: the
`wrathbench-fleet` Deployment on the cluster, the `fleet` service on the
quickstart stack, both from the runner image. It has no deadline and is
steered entirely through the config store, which it re-reads every 60 seconds
("Where the config lives"). The update verbs, `bun wb fleet
graceful|force|drain|resume|state` (`infra/fleet-update.sh`), speak only
kubectl.

### Start it

```
kubectl -n wrathbench scale deploy/wrathbench-fleet --replicas=1     # the cluster
docker compose -f infra/compose.yml up -d --no-deps fleet            # the quickstart
```

On the quickstart `--no-deps` is not optional: without it compose may decide
the worldserver is out of date and recreate it, dropping every live episode.
The service sits behind the `fleet` profile so that a bare `up -d` cannot start
a second supervisor against the same config.

### Watch it

```
bun wb fleet status                                     # read-only report
kubectl -n wrathbench logs -f deploy/wrathbench-fleet   # supervisor stdout
kubectl -n wrathbench exec deploy/wrathbench-runner -- tail -f data/runs/fleet-<job>-<stamp>.log   # one job's roster stdout
docker compose -f infra/compose.yml logs -f fleet       # supervisor stdout, quickstart
```

`bun wb fleet status` is the supervisor's `--status`, run in the runner pod
because it reads `data/runs/fleet-state.json` on the data volume. Liveness is
a heartbeat the supervisor refreshes each tick, so a supervisor gone for more
than three ticks reports `NOT RUNNING`. Finished runs get no rows there: the
run directories and `fleet-<stamp>.jsonl` are the record.

### Inspect a run

```
bun wb inspect live                                  # every run with a heartbeat, one line each
bun wb inspect run <run-id> [--since 2h] [--until 1h] # verdict, level, quests across restarts, counts, errors by class, model silences, marks, cost, sizes, trace
bun wb inspect trajectory <run-id> --errors --last 10
bun wb inspect trajectory <run-id> --since <iso> --next 20   # the first 20 after a moment
bun wb inspect tools <run-id> [--since 2h] [--until 1h]       # calls per tool, ok/error, reflect granted/refused, pad writers
bun wb inspect pad <run-id> [--since 2h]                       # pad size over time, writes, cap refusals, drops flagged
bun wb inspect pad <run-id> --at <iso>                         # the pad's text at a moment, rebuilt from the record
bun wb inspect stuck [<run-id>] [--window 2h] [--until 1h]     # no game progress over a window (a death loop included), and the failure signals in it
bun wb inspect session <run-id> [--stream calls] [--character Name] [--kind death,level] [--grep RE] [--last 20]   # a v1 run's record, a line per row
bun wb inspect session '<run-id>~Name'                         # one fan-out character, by the session id the viewer shows
bun wb inspect requests <run-id> [--at-level 5] [--at-minutes 60,90] [--json]   # per request, per wake or turn and per hour, model silences, cost, stall minutes
bun wb inspect messages <run-id> [--last 50] [--wakes] [--text]   # each turn's context message by part, in characters; --wakes prints the wake blocks, --text each message whole
bun wb inspect program <run-id> [--last 20] [--version N] [--diff-seed] [--full]   # the program workspace: files, versions with their loads, starts and errors, one version's source, the diff from its seed
bun wb inspect audit <run-id> [--op WB_MOVE_RESULT [--status S]] [--since 1h]
bun wb inspect audit <run-id> --summary --op move_path,WB_MOVE_RESULT   # move verdicts by op
bun wb inspect audit '<run-id>~Name' --op WB_MOVE_RESULT --last 20      # one fan-out character (or --character Name); without it, all of them
bun wb inspect audit --smoke edge-drop --op move_edge_drop --since 1h   # a smoke's sessions (from the smoke-session ledger)
bun wb inspect encounters <run-id> [--json] [--until T] # boss pulls as the run view derives them: kill, wipe or reset, lowest health, who went down; an encounter of several one row an attempt; party wipes no boss is named for (adds, trash); per dungeon, the route bosses done, the one it stopped on and the wipes, as the board reads them
bun wb inspect campaign <id>@<version> [--baseline control] [--within 10] [--runs] [--json]   # one probe campaign version whole: a row per cell × assignment × arm
bun wb inspect modules [--suite <id>@<version>] [--module <id>@<hash12>] [--runs] [--json]   # a module suite scored off its runs: per module and per scenario, against control
bun wb inspect publisher [<run-id>]                  # last flip, versions per run, the secret scan, last passes
```

All read-only and bounded: a trajectory line is never printed whole, only
capped fields of it, and the session token is struck from everything printed.
Every view that takes a run id takes a fan-out character's session id too
(`<run-id>~<Name>`): `session` and `audit` read that character alone, the
rest the run.
A run is live when its row has neither a termination nor a pause; one with
neither whose heartbeat is older than two minutes has lost its process and
reads `ownerless`.

`live`, `run`, `trajectory`, `tools`, `pad`, `stuck`, `session`, `requests`, `messages` and `program` are
`infra/inspect-run.ts` in the runner pod. Before a release ships a change to
it, the same file runs in the pod from stdin:
`kubectl -n wrathbench exec -i deploy/wrathbench-runner -- bun run - run <run-id> < infra/inspect-run.ts`.
`campaign` is `infra/inspect-campaign.ts` in the runner pod, which imports the
runner's campaign tally and so cannot run from stdin into an older image: copy
the runs out and run it here with `--runs-dir`.

All but `session` read a run's row, its state samples and its trajectory from
ClickHouse (the runner pod's `CLICKHOUSE_*`), never by walking a live 0.5
run's `run.sqlite`: a full read of one held it against the runner's writer
long enough to kill the run. The heartbeat, a few `meta.json` fields, file sizes,
`scratchpad.md`, the nearby ring and the trace stay on the files. Every view
carries a `source` line: `ClickHouse through <time>, 8s behind the file`,
flagged as the collector being behind or down past two minutes, or `the
files: <why>` when there is no `CLICKHOUSE_URL`, ClickHouse does not answer,
the run is not in it yet, or `--files` was given. The fallback reads
`trajectory.jsonl`, which a reader cannot lock. On the sqlite store
(`WRATHBENCH_STORE_DB`, "Choosing the derived store" below) the row and the
samples come from the file and the trajectory always from the files:
`source  the sqlite store for the row and samples; the trajectory from the
files`. A v1 run is read whole off
its files: its row is `meta.json`'s and its level, quests and samples are its
session record's, none of which a reader can hold. A fan-out run is read per
character, each off its own record in `sessions/<Character>/` (the store's
rows under `<run-id>~<Character>`): `run` prints a block per character, `live`
a line per character under the run's, and `session` reads them together, each
line naming its character. A v1 run's `marks` (deaths, levels gained, zones,
turn-ins) are its record's `events` rows, not trajectory records, and
`session` is the reader of its `events` and `calls` streams that `trajectory
--grep` was on 0.5. `run`'s `cost` line is the whole run's: the provider's
own charge where it reported one (OpenRouter's per response, the Claude Code
CLI's per session) and the tokens the responses reported; it prices nothing,
the list-price figure being the viewer's (`requests` prices a window's tokens
at the model catalogue's row), except on a paid OpenCode Go run, whose
`usage.cost` is the subscription's allowance and not its cost: there the line
leads with the tokens at list, as-if-metered. A 0.5 run's `run.sqlite`
is opened only when it has no fresh heartbeat, so a live one's row reads
`unread` and its level `not read`. Each query is `readonly=2`, capped at 60 s and 256 MiB, and
tagged `log_comment = 'wb inspect'`, so on a Code 241 `system.query_log` shows
whether inspect was in flight.

`audit` and `publisher` read where the data lives. The audit log's files are
named by the token's fingerprint, the first 16 hex characters of its SHA-256
(files from before stack 0.2.0 by the token itself), so `inspect audit` reads
the token from the run's `meta.json` and hands it and its fingerprint on
stdin to `infra/inspect-audit.pl` inside the worldserver container, which
reduces the files there and prints counts or struck records, never a file
name. A fan-out run's `config.token` names no session: each character has its
own, in the run directory's `roster.json`, so `audit` reads every character's
fingerprint from there and reduces their files together, a line per character
with its files and bytes, each record naming its character (`~Name` or
`--character Name` for one). Every byte of every character's files is read
inside the container (a ten-character raid of five hours is about 4.6 GB,
reduced in under a minute); only the counts, or `--last` records capped at four times `--width`, cross
`kubectl exec`, so narrow a long raid with `--since` or one character. A
session with no files is said to be never written only when the directory
still holds a day file from before the run began, and deleted by retention
only when the run ended before the oldest day file left, since retention
deletes oldest first; otherwise the line gives both dates and says it cannot
tell. A smoke has no run: every smoke names its sessions through `smokeToken`
(`infra/smoke/lib/session.ts`), which records each fingerprint under the
smoke's name in `data/runs/smoke-sessions.jsonl`, so `--smoke <name>` (or
`<name>-<role>`, like `group-a`) reads that smoke's sessions.

`stuck` is the detector for a run that keeps talking while its character goes
nowhere. It judges a trailing window (two hours by default, ending now, or at
an ended run's last record, or at `--until`) from the character's samples: any
rise in level, xp or quests, any change of money, items or map, or straying
more than 50 yards from where the window began is progress, and none of it is
`STUCK`. The window must be covered, or the verdict is `unjudged`, since
nothing recorded is not no progress; a young or just-resumed run is never
flagged. What covers it depends on the run:

- a 0.5 run sampled its state every minute (`state` rows), so its samples
  must be at most 15 minutes apart and reach both ends of the window;
- a v1 run's trace writes a change and nothing between, so a character
  standing still has no trace row for hours. Its window is covered by the
  record's other writes as well: the `calls` and `events` rows and
  `live.json`'s heartbeat. The reading it starts from is the newest sample
  before the window, so a level gained just inside it is still progress. A
  character standing still while its record is written reads `STUCK`; a gap
  of more than 15 minutes with nothing written at all reads `unjudged`;
- a fan-out run's characters are each judged so off their own records, and
  the run is `STUCK` only when every one is: one agent moving any of its
  characters is making progress.

A v1 window that is covered is also `STUCK` on a death loop: five or more
deaths in the window (`--deaths`, the record's `death` rows), whatever moved
and whatever xp or turn-ins came between them, which the evidence names
beside the deaths. A corpse run and a graveyard walk move the character, a
repair spends money and a loot changes the bags, so a character dying at the
same camp for an hour used to read as progressing; and counting only from the
last gain let a single kill between deaths hide a loop of nine deaths in three
hours. Fewer deaths are only said beside the evidence. The `requests` view's
stall minutes do not take this rule.

Only that verdict flags a run. Beside it, each marked tripped or not with its
count: the same error repeated (digits folded), the harness-delivered hint
tallies, `events_served` records carrying a `schemaError`, sandbox restarts,
and, as a labelled heuristic, responses that read as addressed to the
operator. With no run id it prints one line per run with a live owner. Every
threshold is a flag; the defaults are `STUCK_DEFAULTS` in
`infra/inspect-run.ts`. It reports and nothing more: no record is written and
nothing acts on the run. `bun wb fleet status` flags a live run with the same
verdict, by the same rule for each kind of run (`!! STUCK: …` on its account
row), from its newest samples (a v1 run's trace with its record's other
writes, folded on from the last poll; a 0.5 run's newest `run.sqlite` state
rows by rowid), a few milliseconds per live run. The flag is reported only:
the fleet never acts on it. The failure signals are `inspect stuck`'s alone.

`requests` is the per-request readout a probe campaign is measured by. Over
the run (or `--since`/`--until`) and up to each cut from its start
(`--at-level`: where the first character reached it; `--at-minutes`: active
minutes, paused spans left out), it prints requests, uncached and cached
input, output and reasoning per request, requests per wake (a run's `wake`
records, else its harness turns), wakes, levels and turn-ins per hour, the
provider's reported cost and the tokens priced at the model catalogue's row in
force at the start (`--price-at` re-prices at another day's), and stall
minutes: stretches longer than `--stall` (5m) with no progress by `stuck`'s
rule, never time the record does not cover, and on a fan-out run only while
every character stalls. Each driver's usage is read in its own shape and said
so: claude-code's requests are its CLI's model turns (`num_turns` on each
result), with each result's turns and output spread over the turn's messages
(a turn cut short counts a request per message and shows no output, never its
snapshots); codex's request is a whole CLI turn, a thread's running total
turned into what each turn added. `--json` prints the same as one
object for a script.

`campaign` reads a probe campaign version whole, so its result is one command
and not one `run` per run: a row per cell × assignment × arm, in the
definition's order, never sorted by a result. Which runs a row holds and
whether each counts is the scheduler's own reading (each run's fact, its
square's stamps and `campaignSquares`, a party's members as one attempt), so
counted, launched and owed agree with `--status` and the campaigns page, and a
run counts as reached as the page reads it: an end reason, or a level run at
the stop level. Every figure is over the counted attempts; live, paused and
uncounted runs are listed by verdict and in none. A row gives the end level
per character (level plus the fraction of the way to the next; a fan-out
run's or a party's characters each), the pass rate to the definition's end and
the median active minutes to it, cost and tokens per attempt (the figures
`run`'s `cost` line leads with, a party's members summed), snippet and tool
error rates pooled over its runs, and on seeded runs (`config.seed`) off the
record `program` reads: a routine started on the seed's own version within
`--within` active minutes, that version failing to load, and the saves that
changed a seed file. Each other arm is set against the baseline arm in the
same cell and assignment, or, where that assignment runs no baseline (an arm
no model drives), the cell's one baseline row, named (`--baseline`, `control`
when the definition has it): the difference of means with Welch's standard error and the difference
of pass rates, with n a side, the error undefined below two; nothing is
tested or starred. `--model`, `--cell` and `--arm` narrow it, `--runs` lists
the run ids behind each row and `--json` prints the aggregates as one object.
The definition and the row are the config store's; with none (a copy), the
checkout's `runner/campaigns/<id>@<version>.json`, and then nothing is known
to be owed. Each counted run is read once, from the store where `run` would
read it, else one pass over its trajectory, and only numbers are kept.

### Where the config lives

**The sqlite config store is the only fleet config.** It is operational
state, never committed to git: `config.sqlite` on the data volume, beside
`runs/` (`$WRATHBENCH_DATA/config.sqlite`, overridable with
`WRATHBENCH_CONFIG_DB`). On the cluster that is the `config` subPath of the
`wrathbench-data` PVC, mounted writable on the fleet, the runner, the viewer
and the publisher; under compose it is `data/config.sqlite` on the bind
mount.

The one config document in git is `infra/fleet.example.json`, the bootstrap:
a newcomer seeds the store from it once and gets a working board, with no
campaign or queue job that would run. Nothing else reads it. An export renders
the store to a document for reading or diffing, never for committing.

- The supervisor reads the store on boot, on every 60s re-read and in
  `--status`. The viewer's `/api/models`, `/api/campaigns` and `/api/config`
  and the publisher read the same store.
- An edit is live **one tick later**, with nothing restarted. A tick can
  land between two writes, so write a credential (`credentials/<id>`) before
  the roster entries that need it.
- Every write is validated against the whole config, refused with the
  sentence the supervisor would use, and recorded in the store's
  `config_audit` table with what is known without asking: when, the path it
  came by (`cli` or `viewer`), and the before and after documents. Nothing
  asks who or why; a `--note` on the CLI (or an `x-wrathbench-note` header on
  the API) is kept if given. Older rows keep the actor and note they were
  written with. That table is the history.
- An **empty** store (zero rows, or no file yet) is a legitimate state: the
  supervisor runs an empty board and names the seed command every tick,
  `/api/config` answers `seeded: false`, and the `/config` page shows the
  seed instruction. Nothing drains a live run because of it.
- A store that **cannot be opened** (locked past the busy timeout, corrupt, a
  permissions slip) is treated like a document that does not parse: the
  supervisor keeps its last good config, complains once and retries every
  tick, and `--status` leads with the `config REJECTED` banner. A transient
  read failure never reads as "every job vanished".

Edit it from the **viewer's `/admin` page**, the admin interface ("The admin
interface"): it and its API exist only on a viewer with the admin switch on,
which the chart leaves off (`admin.enabled`), and never on the public build.
The viewer has no login; it answers only to its own names, `localhost` and IP
addresses (`viewer/README.md`, "Host allowlist"). On the cluster its names are the chart's
`viewer.ingress.host` and `extraHosts`; elsewhere they are
`WRATHBENCH_VIEWER_ALLOWED_HOSTS`. Any other name gets a 421.

```
# the CLI — for a script, or a viewer that is not up
bun wb config seed                     # once, on a fresh deployment: infra/fleet.example.json (--force replaces)
bun wb config get roster/sonnet
bun wb config patch roster/sonnet '{"tier":"t2"}'
bun wb config audit 20
bun wb config credentials                            # the credentials, in preference order ("Credentials")
bun wb config credentials add claude-2 '{"provider":"claude","secretEnv":"CLAUDE_CODE_OAUTH_TOKEN_2","slots":1,"budget":{"kind":"usage"},"billing":"paid","enabled":true}'
bun wb config credentials edit claude-2 '{"slots":2}'
bun wb config credentials disable claude-2           # no new run takes it; live runs finish
bun wb config move-credential <run-id> claude-2 --pin # a paused run to another credential ("Moving a run to another credential")
bun wb config export > /tmp/fleet.json # to read or diff; never to commit
```

`bun wb config` runs `runner/src/config-store.ts` in the runner pod, where
the store is. A file argument is a path inside the pod, so an export goes to
stdout and is redirected on your side. The endpoints behind the page are the
same operations over HTTP (`viewer/README.md`).

### Steer it

Edit the config, on the `/admin` page (with the admin switch on) or with the CLI. Nothing to restart.
The unit you steer is the **job**: a roster entry (or a rotation of several),
an episode and a repeat count, on one account — pinned to it when the job
names an `account`, otherwise on whichever pool account is free, and on the
first credential that serves its model and has room ("Credentials").

- `"enabled": false` — the job **drains**: no signal while it has an episode in
  flight, SIGTERM at the next episode boundary. A pool job frees its account
  when the process exits; deleting a job from the queue drains it the same
  way. The drain is also written beside the job's log (`<jsonl>.drain`),
  which the roster checks before every launch, because it starts its next
  episode faster than the supervisor's once-a-tick look. Re-enabling the job
  before the boundary removes it.
- `"enabled": true`, or a brand-new job — spawned on the next tick (a pool job
  when an account is free) for what its `repeat` still owes. `enabled` belongs
  to a job; on a roster entry it is refused ("Strict keys, and how to pause a
  character").
- **`repeat: n` is a total, counted off the runs on disk.** A job's progress
  is the counted runs its ref already has on that episode in this harness
  series: the same runs the policy's tier target counts (`isCounted`, archive
  included), whoever launched them. A run that ended `manual`,
  `attempt-failed`, `stale`, `adapter-error`, on a harness error or with no
  model response does not count and is redone under a fresh run id; a run in
  flight does not count yet. A job whose count is met is **done**: it spawns
  nothing across restarts and releases, and `--status` shows `(3/3 counted) —
  done`. To get more runs, raise `repeat`; flipping the job off and on adds
  none.
- A job whose process exits while enabled is finished for the life of that
  supervisor, even if a copy did not count. A supervisor restart, flipping the
  job off and on, or raising its `repeat` above the one it was spawned with
  retries what it still owes, so a job that can never be satisfied (a dead
  endpoint) costs its remainder once per boot, flip or raise and never loops.
- A malformed edit is complained about and ignored; the last good config
  keeps running. `bun wb fleet dry-run` checks one first. The store validates
  every write, so a rejected config is rare: a shape the running code does
  not read, or a store it could not open.
- While the config is rejected, **every `enabled` flag in it is inert**,
  including a later edit disabling a job. `--status` leads with a REJECTED
  banner, which comes from the supervisor's own state file: trust it over your
  own reading of the store, because the supervisor's verdict is the one that
  decides what runs.

Two enabled jobs must not share an account, a pinned account may not be in the
pool, and the roster policy is enforced on every entry at every re-read. The
claude-code driver runs only Claude models and the codex driver none, which
refuses the file. A subscription family runs only through its subscription
where one is configured (enabled or not): Claude models (any `anthropic/...`
id, a bare `claude-*`, or a Claude Code alias such as `sonnet`; another
vendor's distill that names Claude is not one) only on the claude-code driver
while a `claude` credential exists, and ChatGPT models (`openai/gpt-*` or a
bare `gpt-*`; the open-weights `gpt-oss-*` are not) only on the codex driver
while a `chatgpt` one does. An entry that puts one on OpenRouter or another
endpoint, its own or any provider's in its `providers` list, is refused as the
entry, and a store write of one is refused outright, so it is written as that
subscription's entry instead. A deployment without the subscription may run
the family on an endpoint. The admin page's drafts never offer a model a
promotion could not write: no Claude model under a claude credential, and no
ChatGPT model under a chatgpt one.

Billing is derived, not policed, so no model id is refused for what it costs.
An entry the rules put on the wrong side (a stealth id quoted at zero with no
free suffix, say) states `billing: "free"` or `"paid"`, and its runs carry
that word to every reader. To the scheduler it says only which credential may
carry a run: on a metered provider a free credential carries only free models
and a paid one only paid ones, so a free tier's shared key and a paid key are
two credentials even when one secret serves both. OpenCode Go is a provider
of its own (`opencode-go`), apart from Zen on the same host.

#### Config reference

The shape below is what `infra/fleet.example.json` shows and what an export
renders; a store row is one piece of it (a singleton block, or one roster
entry, campaign or queue job). "Changing the config shape" is how a shape
change ships.

```
preflight   the gate ("The preflight gate"): enabled, account, smokes [{script (a smoke's name), account}], timeoutMs,
            deploySmokes (empty), deployTimeoutMs. Its accounts may not be in the
            pool or on a job.
accounts    { pool?: [...], max? }, or absent — the one account pool: every account a run that
            names none is drawn from, one live session each, at most `max` live at once
            (default: all). Absent, the generated pool POOL01 … POOLnn the chart sizes ("The
            account pool"); a listed pool replaces it, in preference order, and an empty list
            drains it. Never PROBE, never SMOKE*, never the gate's, and a POOLnn name is never
            listed or pinned: those are refused by name. `pinned` is derived from the jobs and
            refused if authored.
credentials id -> { provider, secretEnv, slots, budget?, billing, enabled }, in preference order
            ("Credentials"; `runner/src/credential-slots.ts`). The NAME of the env var holding each
            secret, never the secret, which is the Secret's or one sealed beside the config
            ("Secrets set from the browser"). A seeded store's examples are all disabled.
roster      name -> entry. The keys an entry may carry are `ROSTER_ENTRY_KEYS`
            (runner/src/roster-refusal.ts) and nothing else; anything else REFUSES the entry by
            name ("Strict keys").
            NO character name: the model names its own at createSession. `character` is REFUSED
            by name here (as it is in a campaign or a cell). `race` and `class` (client ids, 1-11)
            are the entry's FREEPLAY start: `e90` (Human Paladin) and `e360` (Dwarf Paladin)
            fix their own and ignore them, a probe takes its cell's, and `fleet status` and the
            dry run say so. `chooseStart: true`, never beside them, lets a freeplay run's model
            choose its race and class at createSession (operator, 2026-11-15). Never an
            account. Two scheduling axes
            (docs/METHODOLOGY.md, "The tier is the evidence budget"):
            `tier` — REQUIRED, and the only thing that sets a run count. t0 trial (e90 x1, the
              ladder is HELD and it never climbs on its own), t1 standard (e90 x3, climbs to t2 on
              one counted level-5 e90), t2 long (e90 x3 + e360 x1, climbs to t3 on one counted
              level-8 e360), t3 Deadmines (t2's runs and the Deadmines attempts, spent only once a
              counted e360 reaches level 8 — no tier opens those without it). Only a declared t1
              climbs: a declared t2 or t3 is a pin and stays put, so t2 buys the e360 and never
              the Deadmines (--status shows a climb as t1>t2 or t1>t3). The table is code
              (`TIER_TABLE`, runner/src/models.ts) — a bespoke volume is a NAMED tier added there,
              not a number edited into one entry. On EVERY entry.
            `objective` and `wikiCoords` — REFUSED. Steering is a campaign, which names this entry
              in an assignment and supplies its own task shape.
            `serving` — REQUIRED of a local entry (an openai base on the LAN, loopback or a host
              `localModelHosts` lists) and REFUSED on any other: `{ weights, quant, runtime }`,
              a key of the run's tuple (infra/README.md, "Local (self-hosted) models").
              `servingLabels` `{ machine, runtimeVersion }` ride beside it, labels only.
            `idle` — what it does beside its tier's runs. `none` (default, and what a paid model
              wants) or `unlimited` (one continuous freeplay session at a time, beside its scored
              runs whenever an account and a slot are left over, with no episode wall clock — the
              idle watchdog is what ends it). Flipping
              `unlimited` → `none` pauses the live session at once; flipping it back brings the
              same character back ("Freeplay characters are durable"). A `campaignOnly` entry's
              tier buys nothing, so `unlimited` on it is freeplay and nothing scored.
            `routing` — which backend behind OpenRouter may serve this entry. Three spellings:
              a provider name (`"Z.AI"`), a list in preference order (`["Z.AI", "Together"]`), or
              the object `{ order, sort, allowFallbacks, requireParameters }`. `sort`
              (price|throughput|latency) is an ALTERNATIVE to `order` and refused alongside it;
              `allowFallbacks` defaults to false, so a request a named provider cannot serve FAILS
              rather than moving to another machine. Absent means the model author's own provider,
              fallbacks off — `openai/...` pins OpenAI, `z-ai/...` pins Z.AI
              (`LAB_PROVIDERS`, runner/src/routing.ts). An author with no first-party endpoint on
              record pins nothing and still never falls back; name the provider here to pin it. An entry that declares an
              `effort` also requires the parameter by default, so a backend that would silently
              drop `reasoning_effort` is skipped rather than mislabelling the matrix cell.
              OpenRouter entries ONLY: on a claude-code/codex entry, or an apiBase that is not
              OpenRouter (Cerebras, LM Studio, OpenCode Zen or Go), `routing` takes the whole file
              down. The resolved routing is stamped into the run's comparability tuple and the provider that actually served it is recorded on
              the run (docs/METHODOLOGY.md, "Routing is pinned"); with fallbacks off the two
              agree, which is what makes a disagreement worth seeing. An OpenCode Go run cannot be
              pinned and stamps `{ via: "OpenCode Go", allowFallbacks: true }` ("Adding a
              model"). The field is absent, not null, on a run whose request has no routing to
              state (a CLI harness, Cerebras, LM Studio, OpenCode Zen).
            `wiki` — whether this entry's runs get the reference wiki at all. Default true; set
              `false` and the run has no `search_reference` tool, the prompt does not name one,
              and no bundle is opened. It is a capability switch declared on the run, not an arm bought out of the tier budget, so
              `wiki: false` is stamped into the comparability tuple as a KEY and those runs never
              share a chart with the runs that had it. `wikiCoords` alongside it is REFUSED:
              coordinates are a setting of a surface this entry does not have. A probe drops it
              with the other run dimensions — a campaign owns its own task shape.
            `compactWindow` — claude-code, codex and pi entries ONLY: the CLI's auto-compaction
              window, `"auto"` or 100k–1M tokens (`"100k"`, `"500k"`, `"1M"`). `"auto"` is the
              CLI's own window, which sits near the model's whole context (codex: 90% of the
              catalogue window). ABSENT is the driver's default: on claude-code 300k (operator,
              2026-11-10), on codex the CLI's `auto`. A fresh freeplay session and a campaign's
              square take the 300k now. A scored episode (e90, e360) takes it only from the
              series after 0.5 (`defaultCompactWindowScoredAfter`, runner/src/drivers.ts): in
              0.5 an entry with no window still launches its scored runs on `auto`, so its
              scored rows stay on one window and nothing is owed again. A claude-code entry that
              should stay on the CLI's window says `"auto"`. A STATED window at or above what the
              CLI would apply anyway (the
              model's context on claude-code, that 90% on codex) ends the run as `harness-error`
              after its first turn. The default never does: on a model whose context is 300k or
              less the CLI compacts at the model's own limit, the run plays on, is recorded at
              the 300k it was given, and its trajectory carries a note of the clamp. The default
              is not a resume's: a paused run keeps the window it recorded, and one
              that recorded none ran on `auto` and stays there; a freeplay character moves to
              300k at its next fresh session. Normalised on load (`"100K"` → `"100k"`, `"1000k"`
              → `"1M"`; `"auto"` → absent on codex and pi, kept on claude-code); on any other driver,
              or out of range, it takes the whole file down. A run dimension like `effort`
              (operator decisions 2026-10-09, and 2026-10-11 for codex): stamped into the tuple
              as a KEY — a defaulted run carries `300k` like a stated one, and a run with no
              window is an `auto` run whenever it was written — part of the run id when the
              entry states one, and part of what maps a run back to its entry: a stated window
              owns exactly its runs, so a copy of an entry that differs only in its window owns
              its own runs and its own tier budget, and an entry with none owns the runs it
              launched at its driver's default, the `auto` runs from before 2026-11-10 with the
              300k runs since. Its targets, its paused run and its character are therefore what
              they were, while results still group on the tuple: `auto` and `300k` runs of one
              entry are two rows, which in 0.5 only a freeplay character or a probe can show,
              since its scored runs all stay on `auto`. Pages show a run's window as a setting
              (the runs table's effort column, `max · 100k`, the run page's tuple, a tooltip on a
              model's name), never in a model's name (operator, 2026-11-16). Mechanics:
              runner/README.md, "The compaction window".
            `apiBase` — openai and pi entries: the endpoint (absent: OpenRouter). Its host is the
              entry's credential provider (`providerOfModel`, runner/src/credential-slots.ts): a host the
              provider table owns, over https, or a self-hosted host the deployment lists in
              `WRATHBENCH_LOCAL_MODEL_HOSTS` (chart: `localModelHosts`). Any other base REFUSES the
              entry by name, and run.ts refuses to start one. An entry never names a key: the key is
              its credential's, and a roster write carrying `apiKeyEnv` is a 400. A new provider is a
              row in the provider tables, not config.
            `credential` — optional: pin this entry's runs to one credential, by id. They take that
              one or wait for it, never another. Normally absent. A pin that cannot carry the entry
              (not configured, another provider's, the other billing side) refuses the entry by name.
            `providers` — optional: the providers one model may run on, in preference order, in
              place of the entry's own `apiBase`, `credential` and `routing` (which are refused
              beside it): `[{ "credential": "opencodego", "apiBase": "https://opencode.ai/inference/go/openai/v1" },
              { "credential": "openrouter-1", "model": "deepseek/deepseek-v4.1-flash", "routing": "GMICloud" }]`.
              Each names the credential that pays for it (required, once per list), and may state
              its `apiBase`, the `model` id that provider knows it by (absent: the entry's `model`)
              and, on OpenRouter, its `routing` (absent: the fleet's default). The entry's own
              `model`, `apiBase` and `routing` read as its first provider's. A launch takes the first
              provider whose credential is enabled, under its usage gate and with a slot, and runs
              as that provider; a run records the one it used (credential, base, the model id it
              reported, routing) as every run does. A paused run comes back only on the provider it
              started on: while that credential has no room it waits, as any paused run waits for
              its credential, and once the provider is dropped from the list the run is ended, as a
              run whose ref no longer names its model is; a freeplay character carries on in its
              next session. Targets and the freeplay character are the
              entry's, whichever provider ran it. Each provider is checked as the entry it launches
              as, and one that cannot be refuses the entry, named by its credential. The admin page
              shows the list read-only; edit it with `bun wb config set roster/<name>` (operator,
              2026-11-16).
            `campaignOnly` — `true` or absent. The entry is held from the scored lane, as a
              probe-only driver's entry is: its tier buys no scored run and a queue job naming it
              for a scored or freeplay episode is gated. A probe campaign may assign it, and
              `idle: "unlimited"` still gives it the policy's freeplay session — a freeplay
              character and no scored runs (operator, 2026-11-15); with `idle: "none"` it runs only
              as a campaign's assignment. For a harness variant that is an arm rather than a
              driver, so a probe of it needs no scored run first, and for a model that plays
              freeplay with no scored field. Its probe runs map back to it by name, so copies of
              one model never pool.
            `deadmines` — `true` or absent: opts the entry into the five-agent Deadmines
              episode, which its tier then buys as it buys the one-agent one (`t3`: three
              attempts each, opened by a counted level-8 e360; docs/EPISODES.md). Refused with
              `campaignOnly`. Still held until
              `policy.rehearsed` names `deadmines`, and behind the scored-episode hold.
            A t0 model that reaches level 5 KEEPS the witness (`t0*` in --status) without spending
            it: move it to t1 and it promotes at once on evidence it already has. Moving a model
            by hand is always allowed and never records a promotion — "promoted" is said only of
            a climb. A declared t2 with a counted level-8 e360 shows `t2*` the same way: it has
            earned the Deadmines, and moving it to t3 runs them.
policy      Only where runs execute. `maxSessions { <driver>: n }` — how many sessions of a driver
            one host carries at once, whichever credential pays (each CLI session is a process and a
            sandbox): the one cap that is not a credential's. Absent: none beyond the slots.
            Billing is derived per model (free slug / LAN apiBase / subscription CLI -> free, else
            paid); `roster.<name>.billing: "free"|"paid"` overrides it. To the scheduler, billing
            says only which credential may carry a run. Readers get their own verdict, where a
            subscription (claude-code, codex, OpenCode Go) is paid and only a literally free
            endpoint or local hardware is free (docs/METHODOLOGY.md); `fleet status` prints the
            scheduler's. An openai entry's override is also recorded on each run it launches:
            the ladders' "exclude free" follows it, and a recorded free needs no price.
            `routing` — the fleet-wide default for OpenRouter entries, same shape as an entry's.
            An entry that states its own keeps it WHOLE: the two are never merged. Absent means
            the built-in default (the model author's own provider, fallbacks off).
            `runPods` — `"off"` (default) or `"probes"`: every probing episode runs as its own
            pod on the arm's image ("Run pods"). While it is not `probes`, or off the cluster, an
            arm that pins an image or a command is a refused pair, never run on master.
            `worlds` — `"off"` (default) or `"evals"`: every fresh e90, e360, Deadmines or probing
            attempt plays on a world of its own ("Worlds"), and never on the shared one while it
            is on. A Deadmines attempt also draws its party from the eval pool, so with `off` it
            is held with the reason.
            `rehearsed` — what a program-loop rehearsal has cleared to score, the operator's word
            after reading it: a list of `"deadmines"` (the five-agent episode) and `"codex"`
            (codex rows on either Deadmines id). Absent or empty clears neither, and the policy
            holds those picks, saying why. Anything else is refused.
            `moduleResearch` — the module ladder's research loop ("Module research"): `enabled`
            (false; the admin "module autoresearch" button), `suite` (the suite row's bare id,
            `ml`; its version is the row's), `proposer` (a claude-code roster entry),
            `proposalsPerDay` 3, `inFlight` 1, `approve` `"auto"` or `"operator"`,
            `proposerUsdPerDay` 20, and the suite's run caps `localRunsPerDay` and `hostedUsdPerDay`,
            null (no cap) until set. Absent: the loop
            does nothing and no cap holds. A wrong value is refused, an unknown key ignored, and
            older code ignores the whole block, so it may be written before the release that reads
            it.
            `maxConcurrent`, `paid` and `subscriptions` are refused by name: their work is the
            credentials' ("Credentials").
site        { previewSeries?, name?, theme?, home?, about? } or absent: what the dashboard shows,
            never what the fleet does.
            `previewSeries` — a series (`"1.0"`) the site's series selector offers as
            `preview (1.0)` rather than as latest: while it is set, `latest` (the default on the
            ladder, the home ladder, the runs page and the social card) is the newest series OTHER
            than it, and a link to `?series=1.0` still shows it (operator, 2026-11-15). The viewer
            serves it on `/api/info` and the publisher on `info.json`, with no release: the private
            site follows within about a minute, the public one at the publisher's next pass.
            Older code refuses the key, so it is written after the release that carries it,
            and before a new series' first run if that series should open as the preview. Nothing schedules, counts or
            publishes differently. Set it with `bun wb config set site '{"previewSeries":"1.0"}'`;
            the flip is `bun wb config delete site`, after which `latest` follows the newest series
            again. The supervisor never parses the block, so a bad one cannot reject the fleet's
            config; the store refuses it at write instead (any other key, or a value that is not
            `major.minor`). Validated by `runner/src/site-settings.ts`, which a release must carry
            before the key can be written: older code refuses `site` as not a config key.
            The other four make a deployment its own with no code change, and are public by
            design (`/api/info`, `info.json`). Each is unset by `null` or by leaving it out.
            `name` — 1 to 40 characters, no control characters: the wordmark, the tab title and
            the social card's wordmark. The static `index.html` title and crawler tags stay
            "WrathBench" (build-time).
            `theme` — any of `accent`, `bg`, `fg`, `panel`, each `"#rrggbb"` for both schemes or
            `{ "dark": "#rrggbb", "light": "#rrggbb" }`. Setting `bg` or `fg` also moves the
            dim text, rules and map grid, which are mixed from the two.
            `home` — `"intro"` (the default), `"off"` (`/` opens the runs list) or a path in the
            site such as `"/runs"` or `"/ladder?episode=e90"`.
            `about` — markdown, at most 20000 characters, in place of the about page's text; the
            legal section stays beneath it and the Blizzard attribution footer is never
            configurable. Rendered by the viewer with raw HTML shown as text, images as their
            alt text, and links only to http(s), mailto, `/…` or `#…`. Set, the about page is
            there even with the evals group off.
            These four are refused by any code older than the release that carries them, and
            their presence makes that code refuse every config write and drop the whole block
            (`previewSeries` included) on read, so none is written before that release is out.
campaign-defs  published campaign definitions, `<id>@<version>` → { definition, hash, source,
            publishedAt }. Written ONLY by runner/src/campaign-publish.ts and never changed: `set`,
            `patch`, `delete`, the /admin page and a reseed all refuse the prefix, and a second
            publish with a different hash is refused ("Probe campaigns"). A seeded document may
            carry them only exactly as the store holds them (an export, restored), so a fresh
            store gets its definitions by publishing them, then seeding the rest.
campaigns   probe campaigns (docs/EPISODES.md, `probing`): the DYNAMIC half only —
            { <id>: { version, enabled, assignments [{ model: <roster name>, runsPerCell, arms? }],
            account?, accounts?, credential?, excludeUnhealthy?, concluded? } }, strict. The
            shape (cells, arms, start, leash, stop level, resume, attempt cap) is the published
            definition `<id>@<version>`; `version` is explicit, never "latest". A row the store
            will not write, or one naming a version nobody published, is refused by name on read,
            alone: everything else loads. Every run is an unscored `probing` episode.
            `account` — PINS the campaign, under the pinned-job account rules. Without it the
              policy schedules it between the evals and the idle work, on a model that owes no
              eval beyond the attempts in flight, as many squares at once as there is room for.
            `accounts` — a PARTY definition's pin, never `account`: one per member, member order,
              the leader first; any other count, a shared account or a clash refuses the whole
              pin. Its square launches one roster of all members together, after the stager,
              takes a slot per member on one credential, starts only when all fit, and
              resumes whole (docs/proposals/GROUP-PLAY.md; `infra/party-fate.ts`). Or
              `"evals"`: each attempt draws its members' accounts from the eval pool (`EVAL01`…,
              "The account pool") and plays on a world of its own, so party campaigns run side
              by side. Held, with the reason, while `policy.worlds` is off or the pool is short;
              a paused one resumes on the accounts it drew. A solo staged definition
              (`start.kit`, no party; docs/EPISODES.md) takes `"evals"` and nothing else:
              each attempt draws one account, which the stager stages its character on.
            `credential` — a PINNED campaign's credential, by id: every launch of the campaign
              takes it, overriding the assignments' own placement for those runs only. One that
              cannot carry every assignment refuses the campaign.
            `arms` (on an assignment) — the arm ids it sweeps; absent is every arm. An arm the
              definition lacks refuses the row.
            `excludeUnhealthy` — skips a retired or cooling model.
            `concluded` — a list of versions of this id the operator declares finished: each
              launches and resumes nothing, and the page shows it `complete*` with its counts
              as the runs made them.
            `modules` — the stored modules (`<id>@<hash12>`) an arm with `seed: "assigned"`
              runs, one square each ("Modules"); one not in `module-defs` refuses the row.
            Completion is DERIVED per (id, version, assignment, arm, cell, and the module on an
            assigned arm) against the counted probe runs on disk; set `enabled: false` when a
            sweep is done and its results stay visible. Progress is on the /campaigns page.
module-defs modules, `<id>@<hash12>` → { id, hash, files, memory?, entry?, parent?, routines?,
            provenance?, checks?, publishedAt }. Written ONLY by `bun wb modules publish` and never
            changed or deleted, as campaign-defs are; a reseed keeps them. Private: never projected,
            read on admin routes only ("Modules").
module-suites  module suites, `<suite>` → { version, enabled (default false), subjects
            [{ model, runsPerCell, arms? }], alone?: { model, runsPerCell, arms? }, modules
            [{ ref, status, reason?, addedAt }], champion }. Expands on read into one campaign per
            definition its suite file (`runner/module-suites/<suite>@<version>.json`) names, over
            its cells, measuring the modules whose status is screening, validating or promoted,
            and the champion. Refused by name, alone, when it does not read, names a module not
            in module-defs, or a definition a `campaigns` row already sweeps. Both module keys
            are unknown to code older than the release that carries them, which reads a store
            holding them as if they were absent and refuses to write them.
arena       the arena ladder's pool, { entrants: [<roster name>, …], matchesPerPair?, maps?,
            countFrom? }, set as one row (`bun wb config set arena '{"entrants":[…]}'`). Absent
            or empty = nobody:
            no tier, promotion or default enters a model. Every unique pair owes `matchesPerPair`
            matches (absent = 1) over every harness series, so an entrant added owes only its own
            pairs, one taken out keeps the matches it played, and a pool played out launches
            nothing until `matchesPerPair` is raised. A match of an earlier format (another
            episode id) fills nothing. `maps` is the arenas a match's rounds are drawn from,
            by map id (559, 562, 572, 617, 618; absent = all). `countFrom` (an ISO time in UTC)
            sets aside every match that began before it: still listed, rated nowhere, and its
            pair owes again; code older than the key refuses the whole row.
            A write naming an entry the roster lacks, or one twice, is refused; an entrant whose
            roster entry goes later is refused
            alone and shown on the private ladder's arena tab. A match takes six eval pool
            accounts, a world and a credential slot a side, so it needs `policy.worlds` on
            (docs/EPISODES.md, `arena-five`). Unknown to code older than the release that carries it,
            as the module keys are.
queue       jobs, in priority order (never `probing`, never a Deadmines id, which only a tier
            buys): { ref | [refs], episode e90|e360|freeplay,
            repeat n|"loop", enabled, account?, credential? } and nothing else ("Strict keys").
            With `account` the job is PINNED to it and never the policy's; without, it is a
            manual pool job that outranks the policy. The name is always `<first ref>-<episode>`
            (run ids `fleet-<name>-<model>[-<effort>][-<compactWindow>]-<stamp>`), one job per
            (ref, episode). A numeric `repeat` is a total of counted runs ("Steer it"). A pool
            job whose ref is not eligible for its EPISODE is skipped with the reason in
            --status; a pinned one waits the same way. A waiting manual job reserves the pool,
            and --status names the reservation. `credential` pins the job's runs to one.
```

#### Strict keys, and how to pause a character

A roster entry and a queue job each carry a declared set of keys
(`ROSTER_ENTRY_KEYS` and `QUEUE_JOB_KEYS` in `runner/src/roster-refusal.ts`)
and nothing else. A key outside the set refuses that entry or job by name:
the refusal line in `--status` says which key it was and what to write
instead, the rest of the config stays in effect, and a live run under the
refused entry or job is left alone and does not respawn. A shape error
rejects the whole config, and so do the keys a roster entry is refused by
name: `character`, `account`, `objective`, `wikiCoords`, `resume` and the
retired `tiers` and `runsPerEpisode`. Campaigns are strict through their own
schema.

**`enabled` is a queue job's word, not a roster entry's.** To pause a
character, set the entry's `idle: "none"`: the freeplay job stops being
generated, the paused run reads "not in config — resume by hand", and it
stays down until `idle: "unlimited"` comes back ("Freeplay characters are
durable"). To take a model out of scheduling, set its tier and idle to what
you want; a catalog entry has no on/off switch. A model its provider has
withdrawn is retired by itself ("The scheduling policy"); keep its entry, so
its runs keep their row on the models page.

A roster entry referenced by a pinned job is never policy-scheduled: the
account is spoken for. Nothing else takes an entry out of the policy; a
campaign borrows an entry without removing it from the schedule.

#### Adding a model

New OpenRouter models arrive as **drafts** from the `/admin` page. **fetch
new models** reads the public OpenRouter catalogue once, with no credential,
and proposes every tool-calling model the roster does not already run and
nobody has ignored, free and paid, newest first. A second fetch adds only
what is new, refreshes a pending draft's price, and never brings an ignored
model back. A model a promotion could not write is never offered: no Claude
model while a `claude` credential is configured, and no ChatGPT model while a
`chatgpt` one is. Add those as a claude-code or codex entry.

A draft is not config. It is a `proposed/<model id>` row in the store, which
`parseFleet` never reads, so nothing schedules it, and a fetch or an ignore
writes no line to the history. An ignore is remembered by model id and
survives a reseed; **un-ignore**, in the collapsed *ignored* list, undoes it.

Each draft carries an estimate of one `e90`: OpenRouter's list price applied
to the median counted `e90` of this series on the wrathbench harness
(docs/COSTS.md). With no counted `e90` to take a profile from there is no
estimate.

**promote** writes an ordinary roster entry, `{ model, tier }` plus `race`
and `class` (its freeplay start) when given, through the same validation and attributed write as
any roster edit. The tier has no default: promotion never picks one
(docs/METHODOLOGY.md, "The tier is the evidence budget"). The entry states no
`routing`, `billing` or `idle`, so each takes its default. A refusal (a name
or a model the roster already has, a claude id on the openai driver) is shown
on the row, and the draft stays.

Nothing calls the model first: whether a slug really answers a tool call is
what its `t0` trial finds out. A model OpenRouter's catalogue does not carry
(a claude-code or codex model, the LAN box, Cerebras, OpenCode Go) is added
with **add a roster entry**. The endpoints are in `viewer/README.md`.

An OpenCode Go model is an openai entry with `apiBase`
`https://opencode.ai/inference/go/openai/v1` (the older
`https://opencode.ai/zen/go/v1` is the same surface), carried by an
`opencode-go` credential on `OPENCODE_KEY`, under the id Go's own listing uses
(`https://opencode.ai/inference/go/v1/models`, no key needed). Go serves
every text model it lists over chat completions. The adapter identifies as
itself: its own user agent, `x-opencode-session` set to the run id, and never
the headers of OpenCode's own client. Go picks the backend and the request
cannot name one, so a Go run stamps unpinned routing, keyed apart in the
tuple from a pinned run of the same model, though the ladder shows both in one
row. Go records a model under its bare id (`deepseek-v4.1-flash`) where
OpenRouter prefixes the vendor (`deepseek/deepseek-v4.1-flash`); the two are
one model (`canonicalModelId`, infra/model-catalogue.ts; docs/METHODOLOGY.md,
"A model served by different providers is one model"), so a Go entry and an
OpenRouter entry of it fill one target ("The scheduling policy"). A `-free`
Go slug, like an OpenRouter `:free` id, stays a free model of its own. Go no longer names the backend in its response
headers, so the run records the slug only. A `-free` Go slug derives free and
runs on a free `opencode-go` credential; any other derives paid, runs on the
paid one with its usage budget, and is priced by an `opencode-go` endpoint
row on its catalogue entry, as an as-if-metered estimate (docs/COSTS.md, §1).
Each response reports its charge (`usage.cost`, zero inside the allowance,
which the viewer never reads as the run's cost) and where it was billed
(`usage.opencode.billing_source`): `balance` means Go's Extra Usage billed the
account past a spent allowance, which the run records and the fleet holds as
`overage` ("The usage window"). With Extra Usage off, a spent allowance
arrives as a 429 `GoUsageLimitError` instead, which pauses `quota-exhausted`.
An API key can expire: issue the fleet's with no expiry, and with permission
to read usage.

**A new model also needs a catalogue entry** in `infra/model-catalogue.json`,
the one place a model's static facts live (docs/ARCHITECTURE.md). The roster
entry says how a model is scheduled; the catalogue says what it is, and every
page, the ladder's filters, the cost figures and the Every Eval Ever export
read it from there. In a checkout:

1. Add the entry under the id the roster names, written lowercase and without
   `:free`: its `family` (an existing family's id, or a new family with its
   company, name, logo `icon` and globs — then `bun wb data logos`; `null`
   only while the developer is unrevealed), its `name`, its `weights`
   (`open` with the checkpoint's URL, `closed` with where the vendor says it is
   served only, else `unknown`) and its `source`. Other spellings of the same
   model go in `aliases`: a codex slug, a dated snapshot, a Zen `-free` id.
2. Price it. A paid OpenRouter, codex or OpenCode Go model: `bun wb data
   prices`, which writes the windows onto the entry (and reports any priced id
   the catalogue does not list); a Go model is priced from OpenCode's own
   listing once the roster puts it on Go's base. Where the config store or the
   runs are not on the machine, give them as files: `--fleet` a `bun wb config
   export` and `--runs` the viewer's `/api/runs` body, both read-only and
   never committed. A new Claude model: a dated, sourced `prices.anthropic`.
   Another non-OpenRouter paid provider: a dated, sourced `prices.endpoints`
   row under the provider's id in `providers` (add the provider, with its
   exact `apiBase`, if it is new). Free and local models need no price.
3. `bun wb data catalogue --format` validates the file and rewrites it in its
   one spelling (offline, prices untouched), which `bun run test` requires.
   Commit.

The catalogue ships in the image, so the entry reaches the viewer, the
scheduler's status line and the publisher with the next release, and the public
site with the next dashboard build. Until then `--status` lists every roster
entry the catalogue does not list, and every one with no price, saying which
fix it needs. `bun wb data catalogue` asks the same of the published
generation: it reads the public bucket and names every model id there with no
entry.

### Stop it

```
kubectl -n wrathbench scale deploy/wrathbench-fleet --replicas=0     # the cluster
docker compose -f infra/compose.yml stop fleet                       # the quickstart
```

A stop **pauses** the live runs. SIGTERM reaches the supervisor, which
SIGTERMs each job's roster, which SIGTERMs the runner; the runner pauses its
run as `operator-pause`: the episode clock stops (the minutes spent are
written to meta.json and the budget resumes from there), the request or tool
call in flight is abandoned, the game session is logged out so the account is
free, and the run is marked paused — not terminated, not counted, not a
ladder failure. The runner's own backstop is 60s, the roster's SIGKILL grace
90s, the pod's termination grace (compose's `stop_grace_period`) 180s, in
that order.

What the pause costs depends on the lane. A **scored** run is ended `manual`
on the next boot: the attempt is spent, the model is not blamed, and the
scheduler gives it a fresh attempt with a full clock. Freeplay, and a probe
campaign that asked to resume, come back where they left off. Starting the
fleet again resumes the paused runs before it launches anything fresh ("What
a restart does to paused runs"). Ctrl-C on a hand-started
`infra/run-episode.sh` ends the run as `manual`: SIGINT is the operator's
cut, SIGTERM is the supervisor's pause.

To stop launching *without* pausing what is running, use the pause switch
("Graceful"). The supervisor does not exit when it runs out of work: it idles
and waits for the config to give it something.

### Updating the live fleet

This is the cluster's procedure. A quickstart compose stack has no update path
beyond `up -d --build`, which recreates what changed under whatever is
running, and runs each episode from the bind-mounted checkout.

On the cluster the code is baked into the images, so the first question is
**what changed**:

| What you changed | How it lands |
| --- | --- |
| the config store (`/admin` page or `bun wb config`) | the **next tick** (60s). Hot-reloaded; every write is validated, and a config the running code refuses is complained about and ignored. |
| the wiki bundle | the next episode spawn: it is on the data volume. |
| any code: `runner/`, `wrath-mcp/sdk/`, `wrath-mcp/mcp/`, `infra/`, `wrath-mcp/module/`, `dashboard/` | a **release** (`bun wb release run`, "Deploy window"). A stack change in `wrath-mcp/` merges in wrath-mcp first and ships as a pointer bump here (`infra/PINS.md`). A run in flight keeps the code it started with. The release's pin rolls the viewer with the other Deployments; `bun wb server restart-viewer` only kicks a wedged one. |
| code only the viewer, the publisher or the collector needs: a dashboard page, a viewer route, the public projection | a **viewer release** (`bun wb release viewer`, "A viewer release"), with the fleet left running, when the range since the fleet's tag touches neither the chart, the config store nor the collector's schema. The fleet's code arrives with the next full release. |
| anything the supervisor reads only at start: its own code, its env, a credential's secret | a fleet pod restart. A release does one; the two recipes below do one without a release. |

`fleet-update.sh` does not build or pin an image: new code reaches the fleet
pod through a release, whose drain and resume phases are this script's.

The supervisor's date stamp (`fleet-<job>-<model>-<YYYYMMDD>`) is taken once at
start and fixed for the life of the process, so `--resume-roster` and the
loop's `-cN` numbering keep their meaning. A restart rolls it. Resumes do not
care: the run id is read off disk.

#### Graceful — nobody's run is interrupted

```
bun wb fleet graceful             # the whole thing
bun wb fleet graceful --dry-run   # the plan and every resolved value; safe while runs are live
bun wb fleet state                # the switch, the heartbeat, the live jobs
```

It sets the **pause switch**, waits for every run a recreate would *cost* to
end on its own clock, recreates the container on the new code, waits for the
new supervisor process to report (a changed `startedAt` in the state file),
and clears the switch. No attempt is spent
and nothing scored is signalled.

It does not wait for the runs that come back **where they left off**: the
freeplay character and a probe campaign with `resume: true`. The switch
SIGTERMs a freeplay session at once (it has no episode boundary to drain to),
and once such a job is `draining` the wait counts it as drained; the recreate
then lands on whatever parked run is still mid-episode. Each poll names both
halves: `waiting on:` for the runs holding the window and `counted drained:`
for the parked ones. Whether a job parks is the supervisor's own answer,
published per job row as `resumesInPlace` in `fleet-state.json`.

The switch is `data/runs/fleet-pause.json` (`{"paused": true, "why": "..."}`),
read every tick beside the config. While it is set the fleet launches
**nothing** — no queue job, no policy pick, no campaign cell, no resume of a
paused run — and every running job drains: SIGTERM only once its roster is
between episodes, as `"enabled": false` on one job does. It is a sidecar, not
a config key, so that it works while the config is rejected. `fleet-update.sh`
only writes and deletes that file, so it can be set by hand; `--status` leads
with a banner naming it, and distinguishes the switch on disk from the one the
supervisor has picked up.

Three costs, all printed by the script:

- The drain race: an episode spawned in the instant between the idle check
  and the SIGTERM is signalled, with run-roster's 90s grace. Worst case one
  just-started episode, never one mid-flight.
- A run already **paused by its provider** is not resumed while the switch is
  set. If the window outlasts that run's own episode budget it is swept as
  stale, and a stale *provider* pause is a **counted** failed attempt against
  the model (`runner/src/lapse.ts`). The script lists such runs before it
  waits; a long wait with one on the board is a reason to clear the switch and
  update later. Waiting is bounded (`--timeout`, default 8h), and a timeout
  leaves the switch set and kills nothing.
- A **parked** run is SIGTERMed by the recreate wherever it happens to be, as
  `force` would do it. It resumes on the same run id, account and character.

A **refused pin** (the `!` block in `--status`) is spared from draining, so
one that loops holds the window open until the timeout. Disable it in the
config, or use `force`.

"Quiet" is only claimed from a state file the script parsed, written by a
supervisor whose heartbeat is current; an unreadable file or a dead
supervisor's frozen rows keep it waiting.

Ctrl-C during the wait is safe: no scored run has been signalled, **the
switch stays set**, and the fleet schedules nothing until `bun wb fleet
resume`. The script says so on the way out.

#### Forceful — now, and it costs the live runs

```
bun wb fleet force                # asks for confirmation; --yes to skip
kubectl -n wrathbench rollout restart deployment/wrathbench-fleet   # the same thing by hand
```

The fleet pod stops inside its 180s termination grace, so every live run takes
the **pause** path ("Stop it") rather than being killed. What it costs:

- A scored run (`e90`/`e360`) is ended `manual` on the next boot: **the
  attempt is spent**, with whatever money or quota it had burned, and the
  scheduler gives the model a fresh attempt with a full clock. `manual` is in
  `NOT_THE_MODELS_FAULT`, so it is no cooling rung and never reaches a scored
  surface (docs/METHODOLOGY.md, "Episodes, lanes, and evidence").
- Freeplay, and a probe campaign with `resume: true`, come back where they
  left off on the same run id, account and character. An automatic resume
  restates the current leash rather than inheriting the stored one.
- A preflight smoke in flight dies with the container; the gate re-runs it.

If the switch is already set when `force` runs (an aborted `graceful`), force
clears it after the recreate, once the new supervisor has reported, and
names the `why` it found. A supervisor that does not come back leaves the
switch set. `drain` is the mode that leaves it set, and it stops the
container instead.

#### What a restart does to paused runs

On boot, before the queue or the policy spawns anything, the supervisor finds
every paused run whose model and episode are still in the config and maps it
back to its job (a pinned or queued job, else a synthetic policy job with the
attempt read off the run id). Scored runs are ended as failed attempts and
reattempted; freeplay and opted-in campaigns resume: the supervisor spawns
the job's roster with the paused run id first and `--resume-roster`, on the
**same account**, because the character lives there and a fresh launch on that
account would wipe it. `--resume` reattaches the trajectory and scratchpad,
recreates the game session with the same character, and continues the
episode budget. A CLI driver (claude-code, codex, pi) does not reattach the
CLI's own conversation, so such a run restarts with a fresh CLI session (the
same fixed prompt, the scratchpad, the resume notice every driver gets) and
is stamped `resumedFresh: true` in meta.json.

Only once every resume has its account does the pool fill. The same planner
runs every tick, so a run paused by its provider (`rate-limited`, `provider-unresponsive`,
`quota-exhausted`) is resumed once its cooling is over ("Lapsed runs: paused,
and stale"). A supervisor that boots with the pause switch set does none of
this until the switch is cleared.

### Lapsed runs: paused, and stale

A run that stops without a verdict is handled by its **lane**
(docs/METHODOLOGY.md, "Episodes, lanes, and evidence"). While a run is paused
its model is held: no second attempt starts for it, and a paused run counts
toward nothing until it ends.

A **scored** run (`e90`, `e360`), and a probe campaign that did not set
`resume: true`, does not resume. `--status` shows it on its account as a
failed attempt and lists it among the lapsed runs the supervisor ends on its
next tick: it writes the termination through the runner's own writer,
releases the session so the account and character go back, and the policy
schedules a fresh attempt on the tick after. A provider's refusal
(`attempt-failed`) is a rung of the model's cooling ladder, the same ladder a
launch with no response or an `adapter-error` climbs: consecutive ones cool
the model from 1m up to 6h and then retire it until `bun wb fleet clear-model
<name>`, and any run that is not one breaks the streak (operator,
2026-11-14). A fleet stop (`manual`) and an offline gap (`stale`) are no
rung. There used to be a second stop, three refusals on one (model, episode,
series) ever; it is folded into the ladder, and a provider that refuses
between good runs is bounded by its credential's budget instead. The roster's
own `tainted` in a job's defer sidecar is something else: one process giving
up on a spec whose launches keep failing, on the same rungs.

**Stale** runs are swept on boot and on every tick: any run with no
termination whose last activity (its pause mark, else its trajectory) is older
than its own episode budget — 12h for a run with no wall clock — is ended.
That is the half-day outage case. A freeplay session is never stale: it is
resumed under its own run id however long the gap. A run the fleet did not
launch (no `fleet-` prefix) is never ended by the supervisor: it is listed for
the operator.

A run with **no verdict at all** — no termination, no pause, no live process —
is a runner that was killed before it could write. On the lanes that resume,
the supervisor reads it as paused `offline` as of its last activity and
resumes it like an `operator-pause`, once the run provably has no owner. No
fresh session starts over it, and every other launch on its account keeps its
character.
The scored lanes are left to the
stale sweep: a lapsed `e90` is a failed attempt either way.

The sweep's wait is there because quiet is not death, but it also held a dead
run's accounts for hours, ten of them for a fan-out raid. So when the
supervisor can prove a scored run dead it does not wait: the run was
materialized in a roster this supervisor spawned, that roster exited 0 (it
does so only after awaiting every episode it launched) with no run pod of its
left (only a listing from the Kubernetes API rules one out), and the run has
no termination, no pause, a readable trajectory and the same proof of no owner
the resuming lanes wait for: a cold heartbeat, or with none the quiet its idle
watchdog permits. It writes the sweep's own verdict (`stale`, so the run
counts exactly as a swept one) through the same writer, releases the session,
and the accounts are free to that same tick's draws. Everything short of that
proof waits for the sweep as before: a supervisor restart (it forgets its
children), a run it did not spawn or a loop cycle the roster named itself, a
roster that exited non-zero or on a signal, a run pod the API cannot rule out,
a run on an account a live job holds, and the lanes that resume. A settle
whose termination cannot be written (a full volume) is tried once and said
once; its accounts stay held and the sweep ends the run.

The proof of "no owner" is the run's **heartbeat**: a runner rewrites
`heartbeat` in its run directory every twenty seconds and removes it on any
exit it gets to make, so a fresh one (under two minutes) means a process owns
the run, on this pod or any other. A quiet trajectory proves nothing, because
a run waiting on a slow provider writes nothing. `run.ts --resume` and the
roster both refuse a run with a fresh heartbeat (exit 75, nothing written, the
session not touched), so a resume by hand cannot land on a run the fleet is
playing, nor the reverse.

For the lanes that **do** resume (freeplay, and a campaign whose definition
says `resume`), `--status` shows the pause on its account and a `paused runs
not resumed` block with why:

- **not in config** — the model or episode is gone from the fleet config (or
  the pinned job is disabled, or on another account). Resume it by hand
  (`bun wb run episode --resume <run id>`, on its account; a codex run only
  through the fleet, on the cluster) or archive it.
- **cooling** — a pause on the roster's defer ladder (every reason but
  `operator-pause`, `offline`, `party-paused` and `subscription-budget`),
  indexed by the run's pause streak: its
  ladder pauses since its last segment that made a turn. The roster retries a
  mid-episode provider pause in place while its process lives; once it gives
  up and exits, the supervisor takes over on the longer ladder, resuming in
  place on the same run id. Past the ladder the run is listed, not hammered.
- **waiting** — its account is busy with another job or held by a
  hand-started run. A resume never moves to another account.

Some pauses wait for a known instant instead of climbing the ladder:

- A provider that said when its allowance resets (OpenRouter's free-tier
  daily limit names the next 00:00 UTC): the roster makes no in-place retry,
  the supervisor resumes the run at the reset, once, and the pause neither
  spends a rung nor counts toward the streak. Only a reset 10 minutes to 48
  hours out is honoured, so a per-minute window stays on the ladder.
  `--status` lists the run as `resuming at <time> (provider reset)`.
- A subscription credential's spent quota (codex, claude-code, an OpenCode Go
  allowance) waits for its usage window's reset the same way, up to seven
  days out, listed as `(usage window reset)`. A freeplay run its budget paused
  (`subscription-budget`) is on no ladder: it resumes once its window is back
  under the threshold ("Credentials", "The usage window").

Four pauses cool on the ladder but always come back, because the runner
releases the session and the roster advances, so the supervisor resumes the
run with a fresh sandbox and session:

- `observation-stalled`: the sandbox's event stream closed and the recorded
  state stopped moving.
- `auth-failed`: the credential refused — a Codex login that could not
  refresh, or any provider's 401 on an API key. It says nothing about the
  model. The run comes back once the operator has logged the credential in
  again or replaced the key; until then it climbs the ladder and is listed.
- `no-access`: a key the provider accepts but will not serve here — a 403 on
  an API key that is not a moderation refusal, such as an OpenCode Go
  workspace with no plan. The credential's too, and it comes back the same
  way once the key has access.
- `infrastructure-failed`: a CLI scaffold failing on its host, such as the
  codex CLI unable to write its thread under `CODEX_HOME` on a full volume. A
  volume the operator has freed is picked back up; one still full climbs the
  ladder until the run is listed. The CLI's own words are in the pause detail
  and the run's `codex_stderr` records; the model is never shown them.

### Freeplay characters are durable

A freeplay character — the one an `idle: "unlimited"` ref plays across its
sessions — is the operator's to disable and re-enable at will, and it
survives that.

The character's identity is the ref's latest freeplay run **of the
supervisor's harness series** that is not live and recorded an account and a
character, ended **or paused** (`charactersFrom`; matched on model + effort,
so a renamed ref keeps its character). Latest means newest **start**, so of
two paused runs of one character the one resumed is the head, whichever paused
last. What the supervisor does with it, per tick:

- **Disable** (`idle: "unlimited"` → `"none"`, or the fleet pause switch): the
  policy job is drained, and for this lane a drain is an immediate SIGTERM.
  The runner logs the character out and writes `operator-pause`; `--status`
  lists the run as `paused, not in config` while the ref stays `none`.
- **Re-enable**, however much later: the paused run is resumed in place: same
  run id, account, character, scratchpad. A freeplay pause never goes stale:
  while it sits it is listed by `--status`, the policy starts no fresh
  freeplay session for that ref, and it is never continued from. A pause the supervisor will not resume by itself (a provider pause
  past the defer ladder, a ref no longer in the unlimited lane) waits for the
  operator: resume it by hand, or end it.
- **After an ended session** (the watchdog, or the operator's kill): the next
  policy pick is a **continuation**: a new run id (`-a<n+1>`) launched with
  `--continue-from <predecessor>`. The runner refuses it unless the launch is
  `freeplay` and the predecessor is a freeplay run on the same account that
  named a character. Hygiene then keeps that character and clears the rest,
  the predecessor's `scratchpad.md` is copied in, race and class are the
  character's, and the model is told which run and character it continues.
  If the character is gone, or the predecessor is on disk nowhere, the run
  drops the lineage (`continue-dropped`), deletes the copied notes and starts
  fresh. An archived predecessor stays valid: `loadContinuation` reads it
  from `<runs>/archive/<id>`.
- **The account is the character's.** A freeplay pick prefers its character's
  account over the model's last run. If that account is busy, who holds it
  decides (`characterStanding`):
  - the ref's own session (live, or its resume reserving the account):
    nothing to plan;
  - a **bounded** run, another ref's or the ref's own (a scored episode, a
    probe, a hand-written job) ends at its episode boundary, so the pick is **held**, never started
    fresh elsewhere;
  - another ref's **unlimited session** has no boundary to wait for, so the
    pick starts **fresh on the free account it was offered**, lineage dropped:
    no `--continue-from`, and the drop is recorded on the new run, in the
    supervisor log and in `--status`. With no free account the ref gets no
    pick, and the supervisor says once why the next one will be fresh. The
    orphaned character stays protected while the fresh session is live; once
    that session ends having named a character it is the head, and the next
    fresh launch on the old account wipes the orphan in ordinary hygiene.

  Scored and probing picks take the accounts characters stand on last, so a
  character seldom waits out an episode.
- **One character per roster entry.** An `unlimited` ref has exactly one
  character, in one session at a time. That is what the character is, not a
  limit on the model: its scored runs, its probes and its siblings' sessions
  play beside it, and a paused session comes back while they do (operator,
  2026-12-22). Only another session of the same entry holds a resume, listed
  under "paused runs not resumed" with the run it waits for. Two refs of one
  model on two providers (`deepseek-v4.1-flash` on Go,
  `deepseek/deepseek-v4.1-flash` on OpenRouter) keep a character each, resumed
  on the credential its run recorded. The older ended sessions of a character
  are parked with `archive.ts --run-ids` ("Archiving runs"), which is a
  decision about listings and nothing else: the character is untouched and the
  scheduler still reads the archived runs. A scored run that paused is not
  coming back: it is ended as a failed attempt on the next tick.
- **A character does not carry across a harness series** (operator,
  2026-11-15). A run of another series is neither a head nor a predecessor,
  so a series' first session of a model starts fresh, with no
  `--continue-from`, on whatever pool account it is offered. A paused run of
  an older series is never resumed by this supervisor (listed while fresh, as
  every other series' pause is) and does not hold the fresh session. Its character, and the newest character of every roster
  entry in every older series, stays in the realm (`formerCharactersFrom`):
  kept by every fresh launch on its account, the entry's own included, and
  skipped by the name sweep.
- **Nothing else deletes it.** Every fresh launch on an account that holds
  a freeplay character it does not continue, the entry's own or another ref's
  or an older series' one, gets `--keep-characters`, so a scored run's hygiene leaves it standing (the model
  is told the name is taken), and the cross-account name sweep skips freeplay
  characters and the character of every run that has not ended.
- **Hygiene has a guard of its own.** Before deleting, the runner reads the
  run directories for the account (`characterOwners`) and never deletes a
  character whose newest run has no termination. A character above level 1
  that no *ended* run accounts for is kept too, unless the launch passes
  `--allow-character-delete` (the fleet never does). Both are logged and
  recorded in the trajectory. The guard reads `archive/` too, so archiving a
  run does **not** release its character. The release is a termination on the
  run's row: to end a run by hand, `kubectl -n wrathbench exec
  deploy/wrathbench-runner -- bun runner/src/classify.ts <run id> manual
  [note]`, which refuses a run with no termination and no pause (it may be
  live) unless `--force` comes first.

`--status` prints one row per `idle: "unlimited"` ref with its head and the
verdict above. Roster changes that compete for one account go in **one
write, owner first**: two edits in sequence let a second character elect the
account on the tick between them. A hand-written `freeplay` job on the same
ref is the operator's own experiment and never continues anything. To start a
character over deliberately, delete its character (`POST /character-delete`
on the module) before re-enabling: the continuation finds nothing and starts
fresh.

Scored episodes are untouched: `--continue-from` is refused on `e90`/`e360`,
their hygiene still clears everything but freeplay characters,
and a lapsed scored run is still a failed attempt.

### Backing up and moving a character

A freeplay character is two halves: its run directory and its rows in the
characters database. `export-character` writes both into one archive, and
`import-character` puts both back: to back a character up before risky
maintenance, move it to another host, or restore it after a database loss.
Both run in the runner pod:

```
bun wb accounts export-character <run-id> [file] [--no-trajectory]
bun wb accounts import-character <file> [--account NAME] [--note TEXT]
```

Both need SOAP, which only the chart's `staging` switch turns on ("Party
staging"): the game half is the core's own `.pdump write` and `.pdump load`,
sent as STAGER, which remaps item, mail and pet ids on load. Without SOAP
(the compose quickstart, or staging off) both commands refuse by name.

The archive goes in `data/characters/`, the runner pod's mount of the data
volume's `characters` subPath; a file named without a `/` is taken from
there, and the default name is `<run-id>-<UTC stamp>.tar.gz`. It holds
`manifest.json` (the run and character identity, the pause or verdict, the
builds, and the size and sha256 of every other member), `character.pdump`,
and `run/…`, the run directory without its heartbeat, `claude-config/backups/`,
`claude-mcp.json`, temp files and sqlite journals; each sqlite file is copied
with `VACUUM INTO`. `--no-trajectory` also leaves out `trajectory.jsonl`: a
small archive that can continue the character but no longer holds its record.

An archive never carries a credential. The session token is dropped from
meta.json (a resume mints a fresh one) and struck to `[redacted]` where older
records carry it. Anything else that reads as a credential, by value against
the runner pod's environment or by shape, refuses the export, naming the file
and the rule, never the value; so does a `.credentials.json` or `auth.json`
anywhere.

**Export refuses**, writing nothing:

- a run with a live owner, with no verdict, or archived;
- a run that has named no character;
- a character the database lacks, holds on another account, or has online.

**Import refuses**, loading and writing nothing:

- a run id that exists, under the runs directory or `archive/`;
- an account that does not exist (`bun wb accounts ensure` it first);
- a character name or guid that exists, a soft-deleted character's guid
  included;
- any member whose size or sha256 differs from the manifest, is missing, or
  is not listed in it.

An import never replaces anything. The imported run keeps its id and comes
back paused (or ended) exactly as it left; nothing resumes it but the
roster's `idle`. Each import is appended to `imports` in its meta.json, which
no public projection carries. With `--account`, the run's `config.account`
moves too, so that account has to be on the module's allowlist and in the
fleet's pool. The core keeps a dump's guid only when it is below the highest
it has handed out; if the guid moves, the import says so and records it, and
nothing reads the old one.

**Before risky maintenance**, back up every character that matters, with
each one paused:

```
bun wb config patch roster/sonnet '{"idle":"none"}'
bun wb inspect run <run-id>                       # wait for "paused: operator-pause"
bun wb accounts export-character <run-id>         # prints the archive's path
bun wb config patch roster/sonnet '{"idle":"unlimited"}'
```

The archive is on the same volume as the run. To survive the loss of that
volume, copy it off the cluster:

```
kubectl -n wrathbench exec deploy/wrathbench-runner -- cat data/characters/<file> > <file>
```

**Restoring** onto a host, or after a database loss:

1. Set the ref to `idle: "none"` first, so the run is not picked up the
   moment it lands.
2. Copy the archive in:

   ```
   kubectl -n wrathbench exec -i deploy/wrathbench-runner -- sh -c 'cat > data/characters/<file>' < <file>
   ```

3. Run `bun wb accounts import-character <file>`.
4. Set the ref back to `unlimited` when you want it played.

If the run directory survived the loss, move it aside (or archive it) first.
If the character survived, it is already restored.

**Moving a character to another account on the same host** is an export,
then removing the run directory and deleting the character, then an import
with `--account`. The removal is deliberately not part of either command.

### Node disk pressure

A node that runs out of root disk evicts pods with no grace period, so a live
episode dies without writing its pause record. The chart is built so that
WrathBench is neither the cause nor the first thing evicted:

- Every container requests `ephemeral-storage`. The kubelet evicts pods that
  exceed their request first, and a container with no request is in that
  group however little it writes. The request is a rank, not a budget:
  everything that is evidence is on the data PVC, which does not count.
- Every `emptyDir` carries a `sizeLimit`, far above the working set. It is a
  backstop against a runaway, not a quota to run near: exceeding one evicts
  the pod, which costs every run it was supervising.
- `priorityClassName` is the deploying cluster's to set; the chart creates no
  PriorityClass. Left empty, the field is omitted from every pod.

### Server log retention

The worldserver's own log goes to the console (`kubectl logs`). What it keeps
as files on the data PVC is `logs/Errors.log`, rewritten on every boot, and
the module's audit log, one JSONL per session and UTC day under
`logs/wrathbench` (`<fingerprint>.<YYYY-MM-DD>.jsonl`, the first 16 hex
characters of the token's SHA-256). The audit log is what grows, about 0.6 GB
a day per live freeplay stream, and it is kept for a window
(wrath-mcp/docs/CONTRACTS.md "Audit"): `worldserver.logRetention.days` in the
chart's values, default 3, `0` to disable. The `wrathbench-log-retention`
CronJob prunes it every hour (`schedule`) by age, so changing the window
never rolls the worldserver.

The pass never touches a file the server will still write to. A past day's
file is deleted once quiet for the window. Today's file, and an undated file
from before day files, is deleted only when it is quiet for the window *and*
older than the running server process (read from `GET /health`); one younger
than the process is emptied in place and deleted after the next restart. With
the module unreachable only past days are deleted. It logs counts and bytes,
never a name. A live stream therefore holds at most about `days + 1` days of
audit.

Age alone does not bound the directory. A raid of ten characters writes about
0.6 GB per character every three hours, all of it today's, so one long raid is
6 to 12 GB the age rules cannot touch, and a data volume that fills kills
every run appending to it: the trajectory write fails, the verdict write
fails after it, and the run is left with no verdict. So the directory also
has a byte budget, `worldserver.logRetention.maxGB` (default 50, `0` for
none). Over it, the pass deletes the oldest files it can prove closed until it
is under: a past day's file, whatever the window, and, with worlds per eval,
an ended world's. A world is marked ended only once its pod is gone and its
schema dropped; its record names its runs, each run's session record names
its session's fingerprint and its world, and a file of that fingerprint last
written by the world's end has no writer left. Without worlds per eval, a
file last written before the server started is closed too; with them that
rule is off, because a world's pod has a start of its own. A raid's files
therefore go within the hour of its world's end. The budget line says how
much it deleted and what is still over (open, or not proven closed). The dry
run cannot see the worlds, so its count leaves ended worlds out.

**When `fleet status` leads with `!! launches HELD: the data volume has …
free`**, the supervisor has found under 5 GiB free on the data volume and
starts nothing new, fresh or resumed. Live runs go on: a running scored job
drains to its episode boundary, as a credential budget drains one, and a
freeplay job is left alone. Launches start again on the first tick above it. Find what is filling it (`du -sh` of
`logs/wrathbench`, `runs`, `worlds` in a pod that mounts them), run the pass
now (`bun wb server log-retention --apply`), and if the audit is not the
cause, free space by hand. A run that died of a full volume reads ownerless
or lapsed; see "Lapsed runs".

```
bun wb server log-retention            # dry run inside the worldserver container: counts, bytes, and
                                       # how many candidates the server holds open
bun wb server log-retention --days 7   # the same for another window
bun wb server log-retention --apply    # a Job from the CronJob, now; waits and prints its log
```

To read one run's audit while it is kept, `bun wb inspect audit <run-id>`. To
keep one past the window, raise `days` in the deploying cluster's values, or
copy its day files out before the pass. They are named by the fingerprint of
`config.token` in the run's `meta.json` (on a fan-out run, of each
character's token in its `roster.json`); the fingerprint is no secret and may
go in argv, the token never does:

```
fp=$(kubectl -n wrathbench exec deploy/wrathbench-runner -- bun -p 'require("crypto").createHash("sha256").update(JSON.parse(require("fs").readFileSync("data/runs/<run-id>/meta.json","utf8")).config.token).digest("hex").slice(0,16)')
# a fan-out run's character <Name> instead:
fp=$(kubectl -n wrathbench exec deploy/wrathbench-runner -- bun -p 'require("crypto").createHash("sha256").update(JSON.parse(require("fs").readFileSync("data/runs/<run-id>/roster.json","utf8")).find((e) => e.character === "<Name>").token).digest("hex").slice(0,16)')
kubectl -n wrathbench exec deploy/wrathbench-worldserver -- sh -c 'cd /azerothcore/env/dist/logs/wrathbench && for f in "$1".????-??-??.jsonl; do [ -f "$f" ] && cat "$f"; done' sh "$fp" > <run-id>.audit.jsonl
```

The compose quickstart has no retention: its `data/logs` is a bind mount you
prune yourself.

### Deploy window

Every code change reaches the cluster in a release, and `infra/k8s-deploy.sh`
(`bun wb release deploy`) is the only deploy window. There is none for
compose: a quickstart stack takes a new worldserver with `docker compose
--env-file .env -f infra/compose.yml up -d --build`, which recreates it under
whatever is running and verifies nothing.

A stack change (module, SDK or MCP) ships the same way, as a pointer bump: it
merges in wrath-mcp, the commit that moves `wrath-mcp/` merges here
(`infra/PINS.md`), and the release built from that commit carries it. That
release is the only place a module change is verified, by the smoke suite
after the resume ("The lean path").

```
bun wb release build --push                    # every image, tagged `git describe` (infra/build-images.sh)
bun wb release run --dry-run                   # the plan and every resolved value
bun wb release run --pin-hook <your pin hook>  # the whole release, start to finish (infra/k8s-release.sh)
bun wb release run --from pin                  # restart at a phase
bun wb release deploy                          # the deploy window alone (infra/k8s-deploy.sh)
```

`infra/README.md`, "Releasing on Kubernetes", has the phases (build, drain,
pin, deploy, resume), the pin hook, and what the window refuses. `release run`
drains gracefully (`fleet drain`, "Graceful"), so no scored run is signalled.
`release deploy` on its own is the forceful path: its draining phase scales
the fleet to 0, so a live scored run spends its attempt ("Forceful"). Run `bun
wb fleet drain` before it to make it graceful; a window that succeeds clears
the switch itself. Keep the window to one operator: it holds no deploy lock.

#### The lean path

A window holds the fleet, so it carries nothing that does not have to be
there: drain, deploy, the launch gate (`preflight.smokes`), then the fleet
resumes at once. The drain is the one wait that may run long, because it lets
a scored run reach its own episode boundary. Beyond the drain and the rollout,
whatever runs while the fleet is held — the gate, and anything run by hand —
stays within about a minute in total.

**Module verification runs after the resume**, with the fleet live, on
accounts the fleet does not schedule: `bun wb smoke <name>` (`bun wb smoke`
lists them), or the regression suite in one command:

```
bun wb smoke suite [member …] | --list
```

It runs the game-surface smokes in `infra/smoke/lib/suite.ts` (kill-credit,
quest-accept-status, module-quest, module-navigation, achievements-taxi,
deadmines-entry, chest-loot, module-limits, skinning, fishing) on
SMOKE2–SMOKE4, each on the account its character lives on. Smokes that share an account run one after another, and
the accounts run in parallel. It prints one PASS/FAIL line per smoke with its
duration and exits 1 on any failure. A smoke retries only a named transient
condition, once or within a stated bound, and prints a `RETRY:` line when it
does (`infra/smoke/lib/transient.ts`); a PASS that needed one shows the retry
on its line. It refuses any member that would log in on the pool, PROBE,
PARTY* or SMOKE, so it never holds the fleet. Before any member runs it
reclaims each of its accounts from a session a killed suite left there
(`infra/smoke/lib/reclaim.ts`), silently when nothing did. Run it after any
release that touches the game surface, and start it only once
`kubectl -n wrathbench rollout status deploy/wrathbench-runner` has
completed: a suite started on the runner pod being replaced dies with it. A
smoke that fails after the resume has found a defect in a live build: revert
the pin, which is another window, or fix forward.

The accounts for hand runs:

- `PROBE`, the default of most smokes (`jump-knockback`, `stack-wave3` and
  `module-limits` default to SMOKE4, the party smokes to PARTY1–PARTY5). It is free while no
  enabled job or campaign pins it and no run, such as the scripted reference
  run, holds it. `bun wb fleet status` lists each account with what is on it.
- `SMOKE2`–`SMOKE4`, which the suite uses and some smokes use beside PROBE
  (swim's observer is SMOKE3, death-recovery's priest SMOKE4), so a hand smoke
  on one of them waits for a suite run to finish, and a suite waits for the
  hand smoke: its reclaim would take the account from it.
- A suite member run alone goes through the suite, `bun wb smoke suite
  <member>`, which keeps it on its own account. The bare `bun wb smoke <name>`
  passes none of this shell's environment into the pod, so it logs in on PROBE
  and fails at character creation on a name its own account holds. A variable
  a smoke reads goes in by name, as a global flag before the group:
  `bun wb --env MODULE_ACCOUNT=SMOKE3 smoke <name>`, repeatable
  (`--env MODULE_RAID_ACCOUNTS=… smoke raid-group`, `--env
  MODULE_PARTY_ACCOUNTS=… smoke party-staging`), the same under `--local`.
  The value rides on the command line in the pod, so never pass a secret this
  way.
- Leave `SMOKE` to the gate. The supervisor runs its gate on SMOKE as soon as
  it boots, and again after any worldserver restart.

**A smoke that needs a campaign's accounts holds that campaign, never the
fleet.** The party smokes (`party-entry`, `party-staging`) stage and delete
characters on PARTY1–PARTY5, which only the party campaign uses, and
`arena-match` does on those and PARTY6:

```
bun wb config patch campaigns/<id> '{"enabled":false}'
bun wb fleet status    # wait until no run on PARTY1–PARTY5 is live or paused
bun wb smoke party-entry
bun wb config patch campaigns/<id> '{"enabled":true}'
```

A disabled campaign spawns nothing, and its live attempt drains at its
episode boundary rather than being signalled, so the wait is that attempt's
own leash. Every staging deletes whatever the party accounts hold, a paused
attempt's characters included. A campaign without `resume` ends a paused
attempt on the next tick; one with it keeps the paused party, listed and not
resumed while the campaign is disabled, so run the smokes once that attempt
has finished, or end it deliberately first.

#### A viewer release

A full release drains first, and a drain can wait hours on a scored run. A
change that only the viewer group runs (the viewer, the publisher and the
collector) does not need that: the chart gives the group its own tag,
`image.viewerTag`, which defaults to `image.tag`, and a viewer release moves
that one value.

```
bun wb release viewer --dry-run                          # the fleet's tag, the range, the plan
bun wb release viewer --viewer-pin-hook <your viewer hook>
bun wb release viewer --from pin                         # restart at the pin
```

It reads the fleet's tag off the worldserver, builds the runner image at this
checkout's tag, has the hook set `image.viewerTag`, waits for the three
Deployments to carry it and roll, and fails loudly if the worldserver, runner
or fleet left the fleet's tag. Nothing drains, gates, smokes or resumes, and
the harness stamp every pod carries stays the fleet's tag.

The viewer then runs newer code than the fleet, so three rules keep that safe:

- **It refuses a range it cannot carry.** The chart stays at the fleet's
  revision, so a range that changes `infra/chart/` is refused, as is one that
  changes the config store (`runner/src/config-store.ts`,
  `runner/src/store-secrets.ts`) or the collector's schema
  (`collector/schema.sql`), which the fleet's side shares. So is a checkout
  that does not contain the fleet's commit: a viewer older than the fleet
  would read records newer than its code. Those go out as a full release.
- **Admin writes are held.** While the viewer's build is not the fleet's, every
  write on the `/admin` page or `/api/config` is refused with the reason, and
  the page shows `read-only`: the viewer's copy of the config parser could
  accept what the supervisor refuses. Reads are served. `bun wb config` in the
  runner pod still writes, with the fleet's own code.
- **The pages read older records.** A field a page wants that the fleet does
  not write yet reads as absent until the full release, which is the backwards
  compatibility the viewer already keeps for every older run.

Pages that compute fleet facts in the viewer (the tools, the scheduler's
verdict) show the newer build's answer while runs get the fleet's, until the
full release. A viewer pin is still a Helm upgrade, so the chart's
`db-import` and `bootstrap` hook Jobs run on it, at the fleet's tag, against
the live realm; `templates/jobs.yaml` says why each step is a no-op there.
Watch them on the first viewer release (`kubectl -n wrathbench get jobs`):
dbimport's log should find every database up to date, and bootstrap's should
find the runner account already matching and create nothing.

The next full release puts the group back on one tag: its pin also sets
`image.viewerTag` to its tag or clears it (`infra/README.md`, "Releasing on
Kubernetes"). For the public site, a viewer release rolls the publisher, so a
change to the data the SPA reads goes out as `bun wb release viewer`, then
`bun wb site verify` after the publisher's next pass, then `bun wb site ship`
from the same checkout.

#### Holding the fleet for a CLI-env or sandbox change

The gate and the suite's smokes drive the module with a scripted client. They
never start the Claude Code or Codex CLI and never run a model's snippet, so a
change to the environment the CLIs start with, or to the snippet sandbox's
confinement, passes them untested, and the resume phase puts every paused run
straight onto that build. For an ordinary change that is fine: watch the
first real run after the release. Holding the fleet is an option, not the
default, for a change that could break every run of a driver at launch, such
as a CLI version bump or a sandbox policy change:

```
bun wb release run --pin-hook <your pin hook> --keep-paused
bun wb run episode --account PROBE --driver claude-code --model <id> --max-tool-calls 20
bun wb run episode --account PROBE --driver openai --model <id> --max-turns 5
bun wb fleet resume
```

Codex has no hand launch on the cluster ("Run pods", "Codex episodes"), so
the hold cannot check it: watch its first run pod after the resume.

`--keep-paused` reaches `k8s-deploy.sh`, which sets the pause switch before
its drain if nothing has, scales the fleet back to 1 on every exit path as
always, and never clears the switch; the release skips its resume phase and
says so. The supervisor comes up and spawns nothing, a resume included. The
hold is one short real run per driver on PROBE (or SHAKEOUT), a couple of
minutes, then `bun wb fleet resume`. Module smokes and anything longer wait
until after the resume.

Each run has no `--episode`, so it is unscored; `--credential-env` picks a
second subscription's variable. The CLI drivers have no turn limit, so `--max-tool-calls`
bounds them. Read each trajectory as far as a logged-in CLI and a snippet that
reached the module. A run that hits its limit costs the model nothing, but one
that dies before the model answers, or on an adapter error, is a rung on that
model's cooling ladder, and `bun wb fleet clear-model` forgives it. A
provider-paused run is not resumed while the switch is set and can go stale,
which counts ("Graceful"). If a run fails, nothing scheduled has run on that
build: revert the pin, and resume once a build passes.

#### Images

The images are built from the commit, never from the working tree:
`build-images.sh` builds from a `git archive` of the commit, so nothing
untracked, ignored or uncommitted can reach an image, and a dirty tree is
refused (`--allow-dirty` builds the commit anyway, but its `-dirty` tag is
never pushed). The submodules are exported the same way from the commits that
commit pins, so they have to be initialised in the checkout you build from.
The runner image also takes the scripted reference program from the private
checkout's HEAD, and the build stops when it cannot find it ("The scripted
reference run").

Each image goes through `infra/image-guard.sh` before anything is pushed. The
guard refuses an image that holds a secret-shaped path (env files, keys,
credential and token files, agent or wrangler state, sqlite stores) or client
data, naming the paths, never their contents. A refusal means the commit or a
Dockerfile step put that file in the image, so fix it there. Don't widen the
guard's allow-list to get past it.

A worldserver whose world load came up short is never started. Its pod waits
for MySQL to answer a query before the load begins (the `wait-for-db` init
container), and its startup probe passes only on a `200` from the module's
`/health`, which answers `503 world_not_loaded` when a core store came up empty
or MySQL restarted during the load (wrath-mcp/module/PROTOCOL.md, `GET /health`). Such a
pod is restarted when the startup budget runs out (`worldserver.startupProbe`,
15 minutes), and a release waiting on it fails rather than smoking it. `bun wb
server health` prints the counts and
`dbRestarted`; `kubectl -n wrathbench delete pod -l
app.kubernetes.io/component=worldserver` restarts it now instead.

#### What each phase means

`infra/k8s-deploy.sh` writes `data/runs/server-state.json` at every
transition, and the Fleet page's banner is the phase plus the script's own
`detail` sentence verbatim.

- **draining** — the fleet Deployment is scaled to 0. Every live run pauses
  ("Stop it"), and the supervisor writes its final state and exits. The script
  then waits, up to 300s each, for that state file to say no job is alive, for
  the fleet pod to be gone, and for every run pod and world pod to be gone. A pod that outlives the
  wait, or a pod listing that fails, fails the window closed with the pod
  named.
- **waiting** — the worldserver rollout, then `/health` answering ready with
  the bearer, each for at most 900s.
- **verifying** — the gate smokes (`preflight.smokes`) run through `kubectl
  exec` into the runner pod within their timeout, then any
  `preflight.deploySmokes` (none today). The detail names the smoke in flight.
- **resuming** — every smoke passed; the fleet is scaled back to 1 and the
  pause switch cleared. The supervisor boots, re-gates on the new server
  identity and resumes every paused run on its own account before the queue or
  the policy gets one. Under `--keep-paused` the pause switch stays set and it
  resumes nothing.
- **running** — the window is over. The script prints `DEPLOYED and verified
  by …` and exits 0.
- **failed** — the window failed closed: the drain never completed, the
  worldserver never answered ready, a smoke failed, or the fleet would not
  scale back. The detail says which. Exit 1.

Whatever happens after the fleet is scaled to 0, the script's EXIT trap scales
it back: a deploy never leaves the fleet stopped, and after a failure the
fleet's own preflight gate blocks spawning until a build passes.

The script does not change the image tag and does not roll back: a rollback
is reverting `image.tag` where the pin lives to the previous immutable tag
(and the chart revision with it, and `image.viewerTag` to that tag or empty),
and the script says so when it fails. A viewer release rolls back alone, by
reverting `image.viewerTag`, or by `bun wb release viewer` from a checkout at
the fleet's tag, which builds nothing and puts the group back on the fleet's
images. The supervisor writes `running` over
any window phase it finds on file when it boots, which is the acknowledgement
of a `failed` notice.

#### If it says failed

Read the detail: it names what failed, and the script's output has the tail.
Then:

1. **The drain did not complete** (a job still alive, a fleet or run pod still
   listed, or a pod listing that failed). Nothing was smoked, but the window
   only opens once the cluster carries this tree's tag, so the new build is
   already live, or rolling out, and unverified. The fleet's own gate still
   smokes it before anything spawns. Check `data/runs/fleet-<stamp>.jsonl` for
   why the supervisor did not exit cleanly (a roster that ignored SIGTERM, a
   runner past its 60s backstop), or the named pod, then run the window again.
2. **The worldserver never answered ready.** The rollout or the module is the
   problem: `kubectl -n wrathbench logs deploy/wrathbench-worldserver` and
   `bun wb server health`. Revert the pin if the build is at fault.
3. **A smoke failed on the new build.** The fleet is up and gated shut, so
   nothing has spawned on that build. Revert the pin; the gate re-runs on the
   new server identity and unblocks the fleet once the old build passes. If
   the old build fails too, the failure is not in the build (auth, the
   database, the smoke accounts, the runner image). Run a smoke by hand and
   read its output: `bun wb smoke preflight` logs in as PROBE. The gate's own
   account needs the variable set in the pod, which is the kubectl form,
   `kubectl -n wrathbench exec deploy/wrathbench-runner -- env MODULE_ACCOUNT=SMOKE bun infra/smoke/preflight.ts`.
4. **The fleet did not scale back up.** The one case with a command for you:
   `kubectl -n wrathbench scale deploy/wrathbench-fleet --replicas=1`.

`--no-smoke` is the escape hatch for a cluster where the preflight accounts
do not exist yet: it drains, waits for health, verifies nothing, says
`DEPLOYED UNVERIFIED`, and hands the server to the fleet, whose own gate is
then the only check. An enabled preflight with no `smokes` configured is not
that: it fails and exits 1.

`--dry-run` prints the plan and every resolved value and executes nothing. It
is read-only and safe while the fleet is up.

### The preflight gate

The supervisor smokes the server before it launches anything. The knob is the
top-level `preflight` block of the config, hot-reloaded like the jobs;
`infra/fleet.example.json` shows its shape. There are two lists:

- **`smokes` is the gate.** It runs before the first job is spawned and again
  whenever the server identity changes: on every worldserver recreate and on
  every restart the container does by itself. Every job waits on it, so it
  proves only that the stack is alive end to end, and the default,
  `infra/smoke/preflight.ts`, does that in well under a second: health and the
  port secret, the event stream, a login, the login state on the stream, one
  action's reply, a logout. Its character is persistent, created the first
  time and never deleted. Entries with distinct accounts run in parallel;
  entries sharing an account run in order. A bare string entry means "on
  `account`".
- **`deploySmokes` is what a release proves on top, and it is empty.** The
  deploy window would run these after the gate smokes, one after another,
  with the fleet down, under the one deadline `deployTimeoutMs`; the
  supervisor never runs them. The game-surface regression smokes run on
  demand instead (`bun wb smoke suite`, "The lean path").

A smoke runs with the module's and the game database's credentials, so an
entry's `script` names one of the smokes the image ships, never a path:
`preflight`, or the older `infra/smoke/preflight.ts` form, and only a regular
file directly under `infra/smoke/` (`infra/preflight-smoke.ts`); `suite` and
`local-model` are not preflight smokes. Every account in the row is an
account name: a letter, then letters and digits, 16 at most. A config write
naming anything else, or a smoke that is not there, is refused. A smoke is
handed the supervisor's environment without the model credentials and the
store key (`infra/preflight-smoke-run.ts`, which the deploy window runs its
smokes through too).

A stored row that breaks these rules fails closed. If its shape is wrong, the
supervisor refuses the whole config at read: it logs `config NOT loaded`
with the `preflight:` reason, keeps the last good config (on a fresh boot that
is an empty board, so nothing spawns), and retries every tick. If it names a
smoke the image does not ship, the gate fails with `refused, not run`. The
deploy window stops before it drains either way. To recover, overwrite the
row; the store accepts the write because it leaves a valid config:

```
bun wb config set preflight '{"enabled":true,"account":"SMOKE","smokes":[{"script":"preflight","account":"SMOKE"}],"timeoutMs":45000,"deploySmokes":[],"deployTimeoutMs":600000}'
```

**The budget.** Whatever the window smokes stays within about a minute, since
it runs while the fleet is held with nothing running. Today that is the gate
alone. The suite runs with the fleet live, so it holds nothing and has no
budget: about 80 s once its characters exist, longer the first time. A new
smoke is never added to either list to cover a gap: it lives on demand, as
`bun wb smoke <name>`, and a smoke that truly must gate releases has to fit
inside the minute by replacing or shrinking another, which is the operator's
call.

The supervisor runs the gate before it reads the run history, so with the
server up the gate passes within seconds of a start. While `/health` is not
ready it asks again every 5s, not once a tick.

A failure spawns nothing, complains once, and is re-checked every tick, so a
fix or a rollback unblocks the fleet with no operator action. Drains still
work while the gate is shut. `timeoutMs` is the budget for the whole gate,
sized for the slowest legitimate login (the module bounds a create that
reclaims a stale session at 20s), not for the smoke's usual run. `bun wb fleet
status` shows the last gate result, per script; `bun wb fleet dry-run` shows
the plan.

**Gate accounts.** Every account a smoke is bound to must exist in auth and be
in the module's allowlist — `worldserver.accounts` in the chart's values
(`AC_WRATH_BENCH_ACCOUNTS` in `infra/compose.yml`, plus `WRATHBENCH_EXTRA_ACCOUNTS`, on the quickstart stack),
which the module reads **only at worldserver recreate**. A smoke bound to an
account the running module does not permit gets 403 `account_not_permitted`,
the gate fails, and no job spawns until it is fixed, so a new gate account is
added at a recreate and not before. `bun wb accounts ensure` creates one (an
auth-DB insert, safe with the server running), and only the accounts it is
named:

```
bun wb accounts ensure SMOKE2
```

It is `infra/bootstrap/bootstrap.ts --accounts-only` in the runner pod: the
password is the account's name, an account that exists is left alone, and no
realm row is written. On the quickstart, `bun wb --local accounts ensure`
runs the same mode as a one-off of compose's `bootstrap` service, which needs
only `db` up (infra/README.md, "Bootstrap", has the form without Bun), and an
account of the operator's own can instead go in `WRATHBENCH_EXTRA_ACCOUNTS`,
which both creates it and appends it to the allowlist at the next `up`.

The gate accounts must be their own: an enabled job or campaign pinned to
one is refused, a gate account in the account pool rejects the config, and
none should be `PROBE`, the ad-hoc debugging account. Benchmark characters
are never fixtured: the fixture tool (`infra/fixtures`) writes only to smoke,
probe and party accounts.

Server identity is `/health`'s `build` and `startedAtMs` (`serverIdentity`,
`infra/run-fleet-plan.ts`), so it changes on every worldserver boot.

### Groups

A deployment is three groups, each on unless switched off (chart
`groups.<name>.enabled`; `viewer/groups.ts`):

- **runner**: the fleet supervisor, its run pods, the runner pod and the
  codex home. Off, nothing launches a run.
- **evals**: scored episodes, campaigns, the ladder and comparability. It
  has no workload of its own. Off, the supervisor launches no scored or
  probing episode: every campaign and every e90, e360 or probing job reads as
  disabled (each drains at its boundary, as a disabled job does), and an
  `idle: unlimited` entry gets its freeplay session whether or not it owes a
  counted run. What is counted does not change. `bun wb fleet status` and
  `dry-run` read the config the same way and say so on their first line: a
  job only the group turned off reads `disabled (evals group off)`, a model
  that owes a counted run reads `free`, and nothing is outstanding.
- **viewer**: the viewer, the publisher, and ClickHouse with its collector.

A group that is off is absent, not hidden: its workloads are not rendered,
whatever their own `enabled` says, and the pods that remain are told through
`WRATHBENCH_GROUPS` (the groups that are on, comma-separated; rendered only
when one is off). The viewer then has none of that group's pages or routes
(runner: `/fleet`, `/models`, `/api/fleet`, `/api/models`; evals: `/ladder`,
`/dungeons`, `/campaigns`, `/about`, `/episodes`, `/api/ladder`, `/api/dungeons`,
`/api/campaigns`, `/api/episodes`), no
link into them from the pages it keeps (a direct URL to one is the not-found
page), and the publisher none of its objects (evals: the ladders, `dungeons.json`,
`campaigns.json`, `episodes.json` and the social card; runner: `models.json` and the fleet in
`live.json`). A viewer-only deployment reads the sessions its own agents
produced. Groups are deployment config, so a change is a values commit and a
rollout, not a store write. The world itself (worldserver, authserver,
database) is in no group.

### The admin interface

The `/admin` page (once `/config`, which redirects there) and every write
route the viewer has. Off by default
(chart `admin.enabled`; `WRATHBENCH_ADMIN=1` for a hand-run viewer), so a
deployment that does not turn it on has no write route at all; the chart
refuses it with the viewer off, and `serve.ts` refuses it together with
`WRATHBENCH_VIEWER_PUBLIC=1`. It is private only, like the viewer: no login,
reached on the LAN by the viewer's own names ("Where the config lives").

It is one more client of the config store, beside `bun wb config`: every
write goes through `/api/config` and `parseFleet`, is refused with the
supervisor's own sentence, and lands in `config_audit` as the viewer's,
with nothing asked. It is one section at a time, each its own address
(`/admin/<section>`), listed down the side (a row across the top on a
phone); a section whose group is off is absent, and every store row's raw
editor sits in the section of the table that edits it. The read-only
sections render with no store; a writing one waits for a seeded store, but
the site's settings on a deployment with no runner group, whose first save
creates it:

- **wrath-mcp** (`/admin/wrath-mcp`), first in every deployment: the module as
  its `/health` answers the viewer (an allowlist of its fields: build,
  protocol, uptime, whether the world loaded, sessions and leases, the
  limits), whether the viewer holds the port secret (by its variable's name),
  the session store's sessions with the stack each reports, and the command
  or `mcpServers` entry that connects an agent, with placeholders for the
  account, the secret and the paths.
- **providers** (`/admin/providers`): every credential with its health, and
  its non-secret fields edited in place: add one (provider, the env var NAME
  its secret is in, slots, billing, a budget), edit those of an existing one
  (its id and provider stay; a new provider is a new credential), enable or
  disable it, remove it. A credential's health is one state, the first that
  applies of `disabled` (the store's switch), `secret-missing` (the
  supervisor's environment lacks the variable, or the chart's `modelKeys`
  does not hand it to the model pods), `auth-failed` (a provider read or a
  paused run says the key was refused), `no-access`, `overage` (a run on it
  was billed to the balance past the allowance; ahead of a spent window,
  since that run also marks its allowance spent), `quota-spent` (a usage
  window at 100%, the provider's word, or a paused `quota-exhausted` run),
  `held` (a budget holding starts: a usage threshold, today's spend or runs),
  `unread` (the provider's usage endpoint gave no answer) and
  `ok`, with the reason, since when where known, the provider's last answer,
  the usage windows as meters, and the fix. Unknown while no supervisor is
  up, except what the store and the chart say themselves. Every state is
  derived from state that already exists (`runner/src/credential-health.ts`).
- **roster**: the roster's fields, a new entry, and the drafts ("Adding a
  model").
- **freeplay**: an entry's `idle: unlimited` on or off, which plays or
  pauses its durable character ("Freeplay characters are durable").
- **campaigns**: enable, disable or remove one, or add one from a published
  definition with its assignments. Publishing a definition stays the CLI's
  ("Probe campaigns").
- **queue**: enable, disable or remove a job, or add one.
- **policy**: the remaining fleet rows (`policy`, `accounts`, `preflight`) as
  raw JSON; the runner group's.
- **site**: the deployment's name, theme, home and about (`site`) as raw
  JSON, in every deployment.
- **deployment**: the groups and how publishing is set, read-only, with the
  chart key on each row.
- **history**: the audit table and the export.

New credentials, campaigns and jobs are written disabled. A secret is
write-only from the browser: each credential's `set key` (an endpoint) or
`re-auth` (a Claude subscription: paste what `claude setup-token` prints)
takes a value into a password field and stores it sealed in the config store,
and `clear` removes it; nothing ever reads one back ("Secrets set from the
browser"). A Codex home's `re-auth` asks the supervisor to log it in again
and shows the link and code ("The Codex home"). A refusal seen before a
secret was replaced no longer reads `auth-failed`. The status comes from
`GET /api/admin` (`viewer/README.md`), which the chart feeds with the
`modelKeys` names and, when there is a publisher, its non-secret settings and
its state file, mounted read-only.

After a viewer release, until the full release that follows it, every write
here is refused with the reason and the page shows `read-only` ("A viewer
release").

### Changing the config shape

The new shape under the old code is the one thing that must not happen, and
the store's validator is the code in the runner pod, so a new-shape document
can only be seeded once the new code is deployed. There is no compatibility
read: a shape the running code does not read is refused by name. So:

1. `bun wb config export > fleet-before.json`, and write the new-shape
   document beside it.
2. Release the new code as usual. The new supervisor refuses the old-shape
   store and runs an empty board (`config REJECTED` at the top of `bun wb
   fleet status`): nothing spawns and nothing resumes.
3. Copy the new document into the runner pod (a file argument is a path
   there), `bun wb config seed --force <path in the pod>`, and check `bun wb
   fleet dry-run`. The supervisor loads it on its next tick.

Have the document ready, because the fleet runs nothing between the window
and the seed. Roll back with `seed --force` of the export. Run ids carry the
job name, so a renamed job starts a fresh id; nothing resumes across the
rename.

### The scheduling policy

The `queue` normally holds only the pinned jobs: the supervisor fills free
pool accounts from the roster by policy — each model's tier budget
(`t0` to `t3`, "Config reference"), `e90` for everyone, `e360` once earned
or on a declared `t2`/`t3`,
the Deadmines evals once a counted `e360` reaches `deadminesAtLevel` on a tier
that buys them,
models with no counted run yet first, then the model with the fewest attempts
under way, then shorter episode first, fewest runs toward the target first and
roster order, each pick on the first credential with room ("Credentials"), or for an entry with `providers` on
the first provider whose credential has room ("Config reference"). A model is one model whichever
provider serves it (operator, 2026-11-16): roster entries that name it in two
providers' spellings, at one effort and window (`modelSiblings`,
`runner/src/models.ts`), count each other's runs toward their targets, each
under its own tier, the attempts in flight included. Of
two such entries that both owe, the picks go to the first in roster order;
when its credential has no room it is held, with why, and the
next entry of the model takes the rest on that tick. What stays per entry: the attempt numbers in its run ids, its defer
ladder (a refusal is evidence about its endpoint, not the model), its paused
runs and its freeplay character, which is resumed only on the entry and
credential it recorded.
`--status` and `--dry-run` print such a model as one row, its first entry
with the counts, and a `└` line per other entry with what is its own. Scored episodes can be held
by one line, `SCORED_EPISODES_WAIT` in `runner/src/config.ts`, set to the
reason (none today: the wait for a long-clock program-loop run to be read
ended once it was, docs/METHODOLOGY.md). While they are held, no scored
episode is picked, and a scored queue or pinned job is held with the same
reason rather than spawned for `run.ts` to refuse. Only runs from the running build's harness **series** (`1.0`
of `harness-1.0-12-g…`) count; a minor bump starts every model's evidence
over, a fix commit does not. How many paid runs are in flight at once is the
paid credentials' slots — never a budget: how much a paid model runs is its
tier.

Nothing limits how many runs of one model play at once (operator, 2026-12-22):
limits are for resources, so that no provider is hit too hard and the hardware
holds what is running. What limits launches is a credential's slots and
budget, `policy.maxSessions`, `runPods.maxPods`, the account pool,
`worlds.max`, the cooling and defer ladders, tiers and targets, and the
campaigns' caps, and nothing else.

- **Targets are not overshot.** An attempt in flight counts against what is
  owed, under any entry of the model, from the tick that launches it, so a
  model owing three `e90` launches three at once where there is room and no
  fourth. One that fails is owed again on the next tick. A run of
  another condition or series than the entry launches now is not in flight
  toward its target.
- **Names.** The first attempt is the job `<ref>-<episode>`; one beside it is
  `<ref>-<episode>~2`, `~3`, as is one beside a queue job of that name. Run
  ids carry no `~`: they are numbered `-a<n>` past every id on disk, in flight
  or handed out that tick.
- **Freeplay beside evals.** An `idle: "unlimited"` entry takes its one
  freeplay session whether or not its targets are met, stamped `extra: true`:
  an attempt but never counted. Scored work is picked first, so a session
  starts only on an account and a slot no scored attempt is short of,
  including one waiting on a world. A paused session is not in that line: it
  resumes at the start of the tick, before anything fresh is picked, so after a
  deploy it takes its slot back first. A session already playing is never
  preempted: on a one-slot credential it holds the slot until it ends, so an
  entry whose evals must come first there stays `idle: "none"` until they are
  done.
- **Cooling.** Attempts under way together when the provider refused them are
  one rung of the ladder; the next attempt launched after the refusal is the
  next.

Everything it decides is derived from `data/runs/` each tick; nothing is
stored except an operator's clear.

```
bun wb fleet status                       # models table: status, counted/target per episode (`>n` in flight), why (not) schedulable
bun wb fleet dry-run                      # what the next tick launches, holds and ends, and why
bun wb fleet clear-model <roster-name>    # forgive a retired/cooling model (not one gone from its provider's list); picked up on the next tick
```

Both reports print the supervisor's own plan for its next tick. The tick
gathers one snapshot of what it reads (the config, every run's facts, the
credentials' readings and holds, the accounts' holders, run pods, worlds, its
own live jobs and the clock), plans from it with no I/O (`planTick`,
`infra/run-fleet-plan.ts`), then acts; `--status` and `--dry-run` gather the
same snapshot from disk and `fleet-state.json` and print that plan, so a
model the models table calls schedulable but the tick holds reads `held:`
with the tick's reason, and one it launches says where. What a report cannot
see is the supervisor's memory of the last seconds: a job handed an account
that has not spawned yet, or a probe or party spawned so recently that
neither its row nor its run says its square or its accounts.
Both read what is running as the supervisor does: a job whose process
is alive, never a row `fleet-state.json` keeps for a roster that has exited.
`--dry-run` plans the next tick around that: a job in flight keeps its account
and counts against what is owed, and its row says what a restart does to its run; a paused run
the supervisor would bring back reads `resumes <run id> in place`. A live
fleet run no job owns (a killed runner's heartbeat stays warm for two minutes
after a pod recreate; a run pod plays on after a supervisor container restart)
keeps its account, its credential slot and, a run pod, its place under
`runPods.maxPods`, and counts as in flight, so neither its attempt nor its
character's session is launched twice. Once it reads cold, on a resuming lane it is an
`offline` pause and resumes in place, and a scored run waits for the stale
sweep. With the pause switch set the dry-run leads with the switch, and the
plan is what launches once it is cleared.

The status words: `new` has no counted run yet; `active` is working toward
its declared tier's targets (a declared `t2` or `t3` is a pin and includes
`e360`); `promoted` has climbed from `t1`, to `e360` or on to the Deadmines
evals; `cooling` is on
the defer ladder (`1m … 6h`) after consecutive zero-response,
`adapter-error` or provider-refused (`attempt-failed`) attempts; `retired` failed once more at the 6h ceiling and
will not be scheduled until cleared; `pinned` is outside the policy (a pinned
ref or a probe). A launch that produced no model response never counts toward
a target but does climb the ladder, so a dead provider costs at most ten
launches over about 11 hours before it is retired. Nor does a run of another condition than the one its entry
launches now count: another loop or `yield`, or another wiki
(`countsTowardTarget`). The routing is not compared: a run counts whichever
provider served it (operator, 2026-11-16), so editing an entry's routing, or
the fleet's routing default, keeps its target where it was.

`retired` has a second cause that needs no launch at all: the model's
provider no longer lists it. The supervisor reads the model list of every
provider a roster entry is on (the entry's `<apiBase>/models`) at boot and
then every six hours, in the background, and writes what it found to
`fleet-model-lists.json` beside the runs (`runner/src/model-lists.ts`). An
entry whose model every successful read has left out for at least a day, two
reads or more, is `retired` with the reason "gone from <provider>'s model list
since <date>", in `--status`, on the models page and in `/api/models`. The
first read that lists it again brings it back, with no clear; `clear-model`
does not lift it. The lists read are OpenRouter's public catalogue (every
output modality), OpenCode Zen's and Go's (public too), and Cerebras's and
DeepSeek's with the provider's key (the first enabled credential of that
provider whose variable is set, else the provider's own variable, sent only
where the provider table lets it go). A Claude or ChatGPT subscription's and
the self-hosted server's are not read: the CLI credentials read no model list,
and the local server lists only what is loaded. A failed read (an error, a
timeout, a non-200, an empty list, no key) is said in the supervisor log and
in `--status`, and changes nothing: it neither confirms an absence nor resets
one. Like the ladder's, this retirement only stops the policy picking the
model: a run in flight runs on, a pinned job is outside the policy as always,
no row is deleted, and nothing is counted differently. `--status` ends the
models table with each list's newest read and what is not on it (operator,
2026-11-12).

A manual pool job (a `queue` entry without an account) always outranks the
policy for a pool account; add one to force a specific run (an `e360` for a
model that has not climbed needs `tier: "t2"` on its roster entry as well).
Its `repeat` tops the model's counted runs on that episode up to `n`, the
policy's runs included ("Steer it"). How many runs a model gets is its `tier`
and nothing else.

### Probe campaigns

A probe is a cell of a published campaign definition, and nothing else
(`docs/EPISODES.md`, `probing`). The definition is a JSON file,
`runner/campaigns/<id>@<version>.json`, published into the config store; it
fixes the cells, the arms and the shape. The store row `campaigns/<id>` says
which version is active, whether it runs, who sweeps it and how many counted
runs each owes per square. `/campaigns` lists every published version;
`/campaigns/<id>/<version>` shows its arms, grid and arm comparison, and
`bun wb inspect campaign <id>@<version>` reads a version's result in one
command: per cell, assignment and arm, the counts, end levels, pass rate, cost,
error rates and seeded-workspace figures, each arm against a baseline arm
("Inspect a run"). A square whose counted runs include one that played
another start than its pin has a `start` line naming each by run id and the
race and class ids it ran as, off its session record (else its launch
config); `--runs` marks the same on the run ids, and `--json` carries it as
`otherStart`.

**Adding or changing a campaign** needs no release:

1. Write `runner/campaigns/<id>@<version>.json`. A change to a published one
   is a new file with the next version; never edit a published version. `bun
   test` checks every file parses and is named for what it holds.
2. Commit it and push it to any branch on origin. A pull request can carry
   its own campaign beside the code its arms test.
3. Publish it from a checkout that has the commit:

```
bun wb campaign publish runner/campaigns/<id>@<version>.json
bun wb campaign publish runner/campaigns/<id>@<version>.json --dry-run   # check and print, write nothing
```

The CLI (`runner/src/campaign-publish.ts --k8s`) runs on your machine, where
git is. It fetches origin, refuses a file that is untracked or modified or whose
last commit no origin branch holds, and pipes the publication into the runner
pod's store (under `bun wb --local` it writes the local store). Publishing the
same definition again is a no-op; publishing a different one under a
published `id@version` is refused. Which commits may publish is
`PUBLISH_RULE` in `campaign-publish.ts`: any origin branch today,
`origin-master` to tighten it.

**Assigning models to a campaign.**

1. Name the roster entries in `assignments`, in priority order. Each owes
   `runsPerCell` counted runs per square, and a square is one (cell, arm).
2. Enable the row.
3. To queue more data later, raise an assignment's `runsPerCell` or append
   another assignment.
4. An entry runs as many squares at once as there is room for, and each
   square no more often than it owes; a pinned campaign plays one at a time on
   its account. To move to a new version, point `version` at it; work
   is counted per version, so the new one starts from nothing. A run in flight
   on the old version plays to its end and is recorded against the version it
   launched on, as it is if the row is deleted.
5. To declare a version finished whatever its squares hold, list it in
   `concluded` (the whole list: a patch replaces it). It launches and resumes
   nothing, and the page marks it `complete*`.

```
bun wb config set campaigns/race-probe \
  '{"version":1,"enabled":true,"assignments":[{"model":"codex-sol-61","runsPerCell":1}]}'
```

A row naming a version nobody has published is accepted by the store and
refused by name on read: `--status` lists it, the campaigns page shows it
under refused, and nothing launches until the version is published.

**Arms.** An arm with no `image` runs the release image; a definition with
more than one arm must pin every arm's image, by tag or `@sha256:` digest
(never `:latest`). A pinned arm (an `image` or a `command`) runs only in a run
pod ("Run pods"): with `policy.runPods` off, or off the cluster, every
(assignment, arm) pair of it is refused before any launch and listed as
`<id>@<v>:<ref>:<arm>`, never run on the release image, and it schedules again
once the switch is on. An arm image must be a build that has
`--campaign-file` and refuses unknown flags; anything older ignores the
campaign file it is given. An arm's `args` come after the supervisor's own
and may not restate a shape flag or a supervisor flag; `--compact-window` is
the exception.

An arm that sets the window may be assigned only roster entries on the
claude-code, codex or pi driver that set none themselves (`"auto"` on a
claude-code entry is a window set): any other pair is refused before it
launches. An arm that passes no window runs the entry's stated one, else the
driver's default, like any fresh launch: 300k on claude-code (operator,
2026-11-10), including a square of a definition published before the default,
since a campaign is a spike and is not kept comparable across such a change.
An arm that measures the CLI's own window says `--compact-window auto`. An arm
pinned to an image built before the default runs that image's runner, which
has none.

An arm that sets `--wake-on-result true` (a wake raised while the model is
awake rides its next tool result; `runner/README.md`, the program loop) may
be assigned only roster entries on the claude-code or codex driver, on the
program loop: any other pair is refused before it launches. Read its runs
with `bun wb inspect requests`, whose `wakes on results` row counts those
blocks apart from the sleeps.

Every pair of an assignment whose roster entry the fleet refuses (an unknown
key, a base no credential provider serves, a pinned credential that cannot
carry it) is refused too: the campaign sweeps
its other assignments, and the entry's own refusal, with its reason, is under
`--status`'s refused pins. The campaigns page shows those squares as refused
without the reason, because the reason can name a key, a credential or a host.

**A hand launch** names the square and nothing that sets its shape.
`run-episode.sh` writes the run's `campaign.json` from the published
definition and launches `run.ts` with `--campaign-file`; the runner refuses
`--episode probing` without one, and with one it refuses `--objective`,
`--race`/`--class`/`--choose-start`, `--wiki-coords`/`--wiki`,
`--max-tool-calls`, the watchdog flags and the fan-out grant
(`--max-characters`, `--accounts`), which is the arm's `agents`. `--arm` may be left out when the definition has one arm; an
arm that pins an image or a command cannot be hand-launched.

```
bun wb run episode --model <id> --campaign class-probe@2 --cell dwarf-paladin
```

**The pi harness: a probe-only roster entry.** The `pi` driver
(runner/README.md, "The pi driver") runs only as a campaign's assignment until
the operator promotes it. Its entry is an ordinary roster entry with
`driver: "pi"` and an endpoint, like the openai driver's, and the window when
the campaign compares at a fixed one:

```
bun wb config set roster/deepseek-flash-pi \
  '{"model":"deepseek-flash","driver":"pi","tier":"t1","apiBase":"https://api.deepseek.com/v1","effort":"high","compactWindow":"300k"}'
```

- It may sit beside the `wrathbench` entry for the same model and endpoint:
  the one-model-one-harness rule does not apply to a probe-only driver,
  because none of its runs is in a scored lane. A probe run maps back to the
  entry it names, never by model id, so the two never pool.
- Its `tier` and `idle` buy nothing. The policy gives the entry no target and
  no freeplay, a queue job naming it outside a campaign is skipped, and the
  runner refuses a hand launch of it on any episode but a campaign's `probing`.
  `--status` says "driver pi is probe-only" against it.
- A routing block is refused, and a key the provider table gives no pi
  provider refuses the entry: today that is every key but `DEEPSEEK_KEY`.
- Give the same `effort` as the `wrathbench` entry it is compared with.
  Absent is each harness's own default, which differ: pi thinks at `high` on
  deepseek-flash, and the openai driver sends no level at all. A level pi
  would clamp (`medium` on deepseek-flash) ends the run before its first turn.
- `compactWindow` on a pi entry, or `--compact-window` on an arm, is pi's
  reserve below the model's window (`300k` compacts above 300,000 tokens on
  deepseek-flash's 1,000,000); one at or above the window ends the run before
  its first turn. Absent is pi's own threshold, 983,616 tokens there.

A wrathbench-against-pi campaign assigns both entries, and the arm leaves the
driver alone: the assignment, not the arm, chooses the harness. The run pod
gets the entry's one key and nothing else (`runPodEnv`). The image carries the
pinned `pi` (`PI_VERSION`), so a branch arm needs an image built from a commit
that has the driver.

### Run pods

A probe-campaign arm may name its own container image — a branch build, or a
harness that is not this repository — and an image cannot be a child process
of the fleet pod. So on the cluster a probing episode can run as **its own
pod**, created by the roster from the chart's template and watched until it
ends (`infra/run-pod.ts`; the contract both sides honour is
`docs/ARCHITECTURE.md`, "Launching a run: the run contract"). Every codex
episode is a run pod too, whatever its lane ("Codex episodes" below). Every
other scored or freeplay episode stays a child process.

**The switch.** `policy.runPods` in the config store, `"off"` by default:

```
bun wb config patch policy '{"runPods":"probes"}'
bun wb config patch policy '{"runPods":"off"}'
```

It reaches a job at its next roster spawn (the supervisor hands it to
`run-roster` as `--run-pods`), so a roster already mid-episode keeps the mode it
started under. With it on, every probing episode is a pod, image-less arms
too, so arms compare on one execution path.

**What the chart provides** (`templates/run-pods.yaml`): the fleet's
ServiceAccount and a Role over pods in the release namespace only; the pod
template, rendered from the same helpers as the fleet pod and mounted into it;
and the launcher's settings. Three values matter at deploy time:

- `runPods.allowedImages` — the image *repositories* an arm may name, matched
  on the part before the tag or digest, exactly or as a path prefix. Empty
  means the release runner alone (`<image.registry>/wrathbench-runner`). Add
  the repository branch images are pushed to
  (`ghcr.io/shard/wrathbench-runner`).
  An image outside the list, untagged, or `:latest` is refused before a pod
  exists.
- `runPods.imagePullSecrets` — pull Secret names for run pods only, merged
  with the chart-wide `imagePullSecrets` ("Secrets"), for a repository in
  `allowedImages` the chart-wide Secret cannot pull.
- `runPods.maxPods` — how many run pods may be in flight at once; unset is no
  cap. In a namespace with a ResourceQuota, set it to what the quota fits
  beside the release's own pods. The supervisor plans under it like a
  credential's slots, so a probe past it waits with `cap: run pods 3/3 in
  flight` on `--dry-run` instead of being launched into a namespace that
  refuses the pod. It is a chart value rather than a `policy` key because it
  follows the namespace, which the deployment owns, not the fleet config.

**An arm image from an unmerged branch.** `bun wb release build --probe <name>
--only runner --push` builds one whose wrath-mcp pin is on any pushed branch of
wrath-mcp, not only master, so it still rebuilds from the public stack.
It refuses a dirty tree, pushes only to the operator's own registry, tags it
`probe-<name>-<12-hex commit>` and prints the digest to pin the arms to. A
build without `--probe`, `release run` and `release deploy` all refuse a
`probe-` tag, and the deploy window refuses a cluster running one.

A run pod gets the module secret and the one credential its driver bills (its
credential's `CLAUDE_CODE_OAUTH_TOKEN*`, its endpoint key, or the mounted codex home;
a key or token the config store holds arrives sealed with the store key's
reference, "Secrets set from the browser"),
`WRATHBENCH_LOCAL_MODEL_HOSTS` from the chart's `localModelHosts`, its own
run directory read-write and the wiki read-only, and no config store, no
database variables and no `ANTHROPIC_*` variable. Its harness stamp is the arm's image tag, never
master's; a digest-only pin stamps `<repository basename>@sha256:<12 hex>`.
The launcher writes `runs/<id>/image.json` (`ref`, `digest`, `pod`, `node`,
`startedAt`) when the container starts, and a resume in a pod relaunches that
digest whatever the arm says now. That holds only for a probe, and only
while `runPods` is `probes` (a codex probe, always): switched off, a paused
probe on an image-less arm resumes as a child process on the release, one on
a pinned arm waits, listed, until the switch is back on, and the supervisor
exempts a probe from the harness-series gate only when it has an
`image.json` and resumes as a pod.

**The runs tree.** A run pod mounts `runs/<id>` and nothing else of the runs
directory, at the path the fleet pod has it, so a model's own runtime cannot
read another run's records; a freeplay continuation also gets its
predecessor's directory read-only, live or archived, wherever it is (none when
it is in neither place, and the run starts fresh as it always has). The
launcher makes the directory as the fleet's user before the pod exists, and
reads for it what run.ts would read from the other runs, handed over as
`WRATHBENCH_LAUNCH_CONTEXT`: hygiene's character owners on every account the
run drives, its flags' and, for a one-agent arm, every party member's from its
campaign file (a fresh launch in a pod without them exits 2 before writing
anything), the run's credential's newest usage reading, and the guids the
other runs on its world have recorded, which its session record counts as
the deployment's own. That last is a snapshot: a character a sibling records
after the launch reads as foreign in this run's record. Two things the runner
does to the runs directory are the launcher's for a pod: refusing a fresh id
the archive already holds, and archiving a run that terminated with no model
response, which it does once the pod is gone. An arm image built before this
reads none of the context: its hygiene sees no owners but the ones on its own
account's `keep` list, and its own archive attempt fails and is logged.

**Codex episodes.** On the cluster every codex episode runs as a run pod —
freeplay, probing and scored alike — whatever `runPods` says, and no store
write can put one back in the fleet pod (`runPod` on the driver's entry,
`episodeRunsInPod`). The CLI gives GPT-6 models tools no flag removes and no
sandbox confines: code mode's `view_image` opens any file its user can read.
In the fleet pod that is the env Secret, the config store and its key; in a
run pod it is the run's own module secret, its own run directory, the wiki,
and the Codex home it bills. The pod is the release image (an arm's image still
needs `probes`) with the module secret, `CODEX_HOME`, and the `codex-home`
volume mounted whole and read-write. It has to be whole: the CLI refreshes
`auth.json` in place and keeps its thread stores beside the sessions, and a
second copy of the login would invalidate the first (runner/README.md,
"Billing: the credential's CODEX_HOME or nothing"). It has no other
credential, no config store and no store key: codex bills no stored secret.

- It counts under `runPods.maxPods` beside the probes, so a codex stream past
  the cap waits with `cap: run pods n/max in flight`. Size the cap for both.
- A paused codex run resumes in a new pod on the release image. Its
  `image.json` only records where it ran; only a probe's pins the digest. A
  pod that cannot be created, pulled or scheduled on a resume leaves the run
  paused for the next tick. A quota refusal is no attempt.
- The supervisor's own work on the home is unchanged, because the fleet pod
  still mounts it: the rollout sweep, thread deletion and the operator's
  re-login. The usage gate reads the windows the run records on the runs
  volume.
- Off the cluster (the compose quickstart, a host fleet) there is no pod, and
  codex runs as a child process. On the cluster run.ts refuses a codex
  episode in any process its launcher did not stamp as a run pod
  (`WRATHBENCH_RUN_POD`): a hand launch from the runner pod, which has no API
  token to make one, is refused with the reason. Launch codex through a
  roster or campaign entry, which the fleet runs in a run pod.

**Lifecycle.** Each pod carries an ownerReference to the fleet pod, so a fleet
stop or a recreated fleet pod deletes its run pods with the pod's 90s grace —
the same SIGTERM → `operator-pause` an episode gets from its roster. A
supervisor *container* restart (the process crashed, the pod stayed) deletes
nothing: the run pod plays on with no roster behind it. The restarted
supervisor reads it as a live fleet run no job owns ("The scheduling
policy"): it keeps its account, its model, its credential slot and its place
under `runPods.maxPods` until the run ends, and the run records its own
verdict on the runs volume. Its log is not followed into a job log (read it
with `kubectl logs`), and the finished pod is left until the next deploy
window removes it with the fleet pod; a finished pod holds no quota. A roster's SIGTERM
deletes its pod with that grace and waits for it to be gone, and the
supervisor's drain counts a roster's run pod as an episode in flight.
`infra/k8s-deploy.sh` waits for zero run pods after the fleet pod is gone and
before the worldserver is touched, and fails the window closed naming the run
if one outlives the budget, or if the pods cannot be listed for that long.
`bun wb fleet state` lists them.

A pod that will not pull (`ImagePullBackOff`), cannot be scheduled for five
minutes, stays Pending for fifteen, or is evicted before its run began ends
the attempt as `launch-failed` with the kubelet's reason in the roster's log,
never as a hang.
So does an image the allow-list refuses, a pod the API will not create, and a
run.ts that refuses its flags. Each leaves a stub run terminated `launch-failed`
with that reason, which counts toward the definition's `maxAttemptsPerCell`:
a square that cannot launch settles as capped instead of being picked again
every tick. One refusal is not an attempt: the namespace's ResourceQuota
refusing the pod at creation (`403 … exceeded quota`). Nothing ran and the
namespace will have room once a run ends, so the roster records nothing (its
log says `no capacity for <run id>`), the run id is reused, and the square is
picked again on a later tick. `runPods.maxPods` keeps the supervisor from
launching into a full namespace in the first place. The pod's log is followed into the job log, and the finished pod
is deleted.

**Debugging one.** Pods are labelled `app.kubernetes.io/component=run`, with
the run id in the annotation `wrathbench.shard.page/run-id` (the label
`wrathbench.shard.page/run` is its hash: a run id can exceed 63 characters) and
the owning roster's pid in `wrathbench.shard.page/roster-pid`.

```
kubectl -n wrathbench get pods -l app.kubernetes.io/component=run -o wide
kubectl -n wrathbench describe pod <name>          # pull errors, scheduling, the image digest
kubectl -n wrathbench logs <name>                  # run.ts's own lines; also in the job log
kubectl -n wrathbench get cm wrathbench-run-pod-template -o jsonpath='{.data.pod\.json}'
```

**A branch runner image** is built by hand, from a clean checkout of the
branch, or naming the branch's head from any clean checkout; a definition
usually pins its digest:

```
./infra/build-images.sh --only runner --push --registry ghcr.io/shard --without-reference
./infra/build-images.sh --only runner --push --registry ghcr.io/shard --without-reference \
  --commit <sha> --tag "$(git describe --tags --always <sha>)"
```

`--without-reference` is required there: an image carrying the scripted
reference program is never pushed to a public registry host ("The scripted
reference run"). The image is built like a release's ("Images"), and its tag
is `git describe` of the commit, so a run stamped with it groups with the
series.

**Checking the launcher.** One short probe on `PROBE`: pin a one-cell
campaign there, assign a model, set `runPods` to `probes`, and watch
`bun wb fleet state` and the job log for `run pod … created`, `… running on <node>: <image> is
sha256:…`, and the roster's verdict. Expect the first pull of a new image to
take minutes; the account is held through it by `image.json` and the heartbeat.

### Worlds

Every scored or probing attempt can play on a **world of its own**: a
worldserver pod over its own characters schema and realm row, made for the
attempt and dropped at its verdict, while freeplay shares the long-lived
world (`infra/world.ts`; `docs/ARCHITECTURE.md`, "Worlds"). It ships dark
behind two switches.

**The chart:** `worlds.enabled` renders the world pod template, the headless
`worlds` Service and the world pods' policy (values.yaml `worlds`). Set
`worlds.max` to what the namespace's ResourceQuota fits beside the release's
own pods and the run pods. The supervisor plans under it, and an attempt past
it waits with `cap: worlds n/max`.

**The fleet setting:** `policy.worlds`, `"off"` by default:

```
bun wb config patch policy '{"worlds":"evals"}'
bun wb config patch policy '{"worlds":"off"}'
```

It reaches a job at its next roster spawn (`--worlds`). With it on, a fresh
`e90`, `e360` or `probing` attempt never plays on the shared world. Off the
cluster, or while worlds are held (below), every such launch is held, listed
with the reason. A resumed run goes back to the world its launch file names
(`runs/<id>/world.json`), whatever the setting says now. A run that started on
the shared world resumes there.

**Turning it on.** A run's session record counts only the characters of runs
on its own world as the deployment's own. It reads the world from the run's
`world.json` pointer, or from `config.world` once the runner stamps it. In
order:
1. Release with `worlds.enabled`.
2. Set `policy.worlds` to `evals`.
3. Run one solo probe. Its world is the measurement: boot time (`bun wb
   inspect worlds`), memory at boot and at the end (`kubectl top`), and CPU.
4. Set `worlds.max` and `worlds.resources` from those numbers.
5. Run a party.

**What the roster does.** Before staging, for a fresh attempt:
- it allocates an id (`w` and ten base32 characters) and a realm slot (2–254);
- it writes the world's record under `data/worlds/<id>/`, the realm row and
  each run's pointer;
- it creates the pod and waits for its module's `/health`.

The world's allowlist is the attempt's accounts. The stager works on the
world's own module, SOAP console and schema: the roster lays them over the
stager's env (`stagingEnvOf` in `infra/world.ts`, `MODULE_HOST` included,
since the stager's module lookup prefers it), and the stager logs all three
before it touches anything. Allocation and boot sit under one lock,
so one world boots at a time.

**Hosted mode's secret.** With `hosted` on, an eval world opens with its own
port secret (`hosted.worldsSecretKey`), not the freeplay world's. The fleet
presents it on its own calls to a world (`/health`, session releases, the
stager). An episode on a world gets it as its `WRATHBENCH_MODULE_SECRET`: a
child process by value, a run pod by a reference to that key. No episode
ever gets the fleet's `WRATHBENCH_WORLDS_MODULE_SECRET` variable itself.

**After the attempt** the roster reads the runs' own files:
- every run has its verdict, or never started: the world is ended. Its
  console log is saved to `data/worlds/<id>/server.log`, its pod deleted, its
  schema dropped and its realm row deleted. Between the pod and the schema,
  the fleet reads each run's characters in the world's characters database
  and writes `server-check.json` beside the run's record: `agree` when the
  server holds at least the (level, xp) and money the record reached,
  `disagree` when the record's (level, xp) is over a row the server saved at
  a logout and the record is of that one character, `unverified` otherwise
  (a row never saved at a logout, no such character, a record whose name or
  falling level says it held another, or money alone over the server's). The
  read is bounded and never holds up the drop. It is an annotation: `bun wb inspect run` prints it as
  its `server` line, and nothing counts, orders or ends a run on it. A world's
  runs are the only ones it covers; freeplay on the shared world is not read.
- a run may resume: the world is parked. The pod is deleted with its full
  grace and the schema kept, for a resume that boots it again on the digests
  its first boot ran.

**When a world does not come up.** A boot that is not ready inside its budget
is no attempt: nothing is recorded, and the world is ended on the spot. The
same holds for a pod the quota refuses. Three failed boots in a row hold
every launch that needs a world for 30 minutes, or until a boot succeeds,
and the hold is listed with the last failure.

**Every world boot logs the entrypoint's warning about write permissions on
the configuration dir.** It is harmless: the confs are mounted read-only on
purpose and exist already. Read the console log for the real cause of a
failed boot.

**The reconcile.** At the fleet's start and hourly, the supervisor settles the
worlds no roster holds: those of another fleet pod, or of a roster that is
gone. Each is ended or parked by the same rule. A world pod with no open
record is deleted. A world schema or realm row no record holds is only
listed, in the fleet log and by `bun wb inspect worlds`, and dropping one is
the operator's call.

**Where to see them.** The private fleet page lists the open worlds and those
ended in the last day: state, realm, boot time and runs, with a banner while
failed boots hold them. A run's page and its row on the runs list name its
world. The public site carries no world id. The collector writes the world to
`runs.world_id`; a store made before the column gets it on its next start, and
its older rows fill on a `--replay`.

**Measuring the first world.** Beside the boot itself, note how long the
fleet pod takes to resolve a new world's `<id>.worlds` name: the boot waits
on its module's `/health` at that name.

**Releases.** The deploy window waits for every world pod to go after the run
pods. World pods are owned by the fleet pod, so the drain ends them, and the
attempts on them end by their lanes' rules. The audit log is the shared one,
named by token fingerprint as before.

### Ad-hoc launches

One episode, launched in the runner pod (`bun wb --local run episode`: in the
quickstart's runner container):

```
bun wb run episode --model <id> [--driver openai|claude-code|codex|pi] [--credential <id>]
```

On the cluster a codex launch or resume is refused here: a codex episode runs
only in a run pod, so it goes through a roster or campaign entry ("Run pods",
"Codex episodes"). In the quickstart it runs as any other.

`--credential <id>` names the credential the run is counted against. It
records the id and chooses no key, so name the one whose key the run uses (a
CLI driver's variable is `--credential-env`). The supervisor counts a live
run it did not launch against that credential, with an episode or without
one: a slot while it is live, and its launch and spend in the day's budgets.
A run that records no credential is counted against none. Its accounts are
held while it is live either way ("A fan-out run, by hand").

`./infra/run-roster.sh` and `./infra/run-fleet.sh` still start a roster or a
whole supervisor by hand, on the quickstart. Both read the config store and
`data/runs/` of the machine they run on, so on a workstation against the
cluster they have nothing to read. Never run a second supervisor against the
same store while the fleet is up: both would spawn jobs on the same accounts.

### A fan-out run, by hand

One agent driving several characters (Shard/wrath-mcp#29). The fleet
launches one as a party campaign's one-agent arm (docs/EPISODES.md,
"One agent, the whole party"), on the party's pinned accounts, staged as the
party is, and as a scored one-agent attempt the policy draws (`deadmines-solo`,
`onyxia-solo`, `naxxramas-solo`); anything else is launched by hand.

```
bun runner/src/run.ts --driver <driver> --model <id> [--objective "<text>"] [--credential <id>] \
  --max-characters 5 --accounts POOL01,POOL02,POOL03,POOL04,POOL05
```

- `--max-characters <n>` above 1 with `--accounts <a,b,…>` is the grant: up
  to `n` characters in the world at once, on those accounts, at least `n` of
  them (the module holds one session per account). The run uses one model
  credential. Without the flags, or with a count of 1, the run is the
  single-character one, unchanged.
- It is refused for a scored episode other than the one-agent task ids
  (`e90`, `e360`, `deadmines`), a party member and a continuation.
- The supervisor counts every account a live fan-out run's grant names
  (`config.fanout.accounts` in its `meta.json`) as held, pool accounts
  included, so the queue and the policy leave them alone and a roster waits
  for all of them. A paused run's accounts are reserved only by its resume,
  which the fleet plans for a run it launched; a paused hand launch on pool
  accounts is not protected, so resume it or launch on accounts outside the
  pool. Each must be on the module's allowlist ("The account pool"). The run
  takes one slot on its `--credential`, as any hand launch does ("Ad-hoc
  launches").
- Launch hygiene clears every listed account, as it clears the one account of
  any fresh run.
- The run directory has `sessions/<Character>/` (a session record per
  character) where a single-character run has `session/`, and `roster.json`,
  mode 0600, which holds each character's session token: never copy it out
  of the runs volume. A resume (`--resume <run-id>`) logs back in the
  characters that were in the world when the run paused.
- What it is served: the nine tools with `character` on `run_snippet`,
  `recent_events` and `state_summary`, plus `login_character`,
  `logout_character` and `list_characters`, in the stack's plain default
  wording; the fixed loop's turn context carries the stack's roll-up and no
  event window. On the program loop the routine tools take a `character` too,
  and the roll-up, the merged feed and `list_characters` take the runner's
  frozen copy of that wording (`runner/src/fanout-wording.ts`;
  docs/ARCHITECTURE.md). The system prompt is the single-character one.

`runner/test/fixtures/stub-fanout-demo.json` is a scripted five-character
session for the stub driver (`--driver stub --stub <that file> --wiki false`,
with the flags above): it logs five characters in, acts for all of them from
one snippet, reads the roll-up and the merged feed, logs one out and back in,
and blocks the sandbox once to show every character reattached.

`bun infra/quickstart-fanout-resume.ts --project <compose project> --accounts
<five accounts>`, with the quickstart up and its fleet service stopped,
checks a resume on that session end to end: it stops the run with SIGTERM
once the five are in, resumes it, kills it with SIGKILL, resumes it again,
and lets it end, checking the roster file, the module's sessions and each
character's record at every step. Its launch deletes every character on the
accounts it is given, as any fresh run's does; on the stock compose,
`RUNNER` and `POOL01` … `POOL04` are allowlisted. Its header says what it
proves. By hand only: it needs the live stack.

### The scripted reference run

Once per harness series, by hand, on `PROBE` (docs/EPISODES.md, "The scripted
reference run"). The runner pod runs the image's code, so launch it after the
release that carries the series:

```
bun wb run episode --driver reference --episode e90 --account PROBE
```

It needs no key, no credential and no `--model`: the route is the model
(`reference/<route>@<version>`). Nothing schedules it: the fleet config
refuses `driver: reference`, and the scheduler counts it toward nothing. What
it shares with everything else is the account, so run no smoke on `PROBE`
while a reference run holds it. The program never ends a run itself, so the
verdict should be `episode-limit`.
A pause is not resumed.

Check it with `bun wb inspect run <run-id>` and `bun wb inspect trajectory
<run-id> --grep 'REF'`. Every turn's result ends in one `[log] REF {…}` line:
the step, `advance`, what the tick did, and the level, xp and health. An `npc
… not in view` after walks that arrived is a route position to correct; the
same `move …` failure repeated from one spot (the audit's move results give
the position) is the program's to fix. Bump the route's `version` with the
correction, so the next run is a new line rather than the old one moved, and
release, since the image carries the program.

The program is not in the public repository: a working route script for this
SDK is an answer key a future model could be trained on, so it is kept in the
operator's private checkout and built into the runner image from there
(docs/METHODOLOGY.md, "Scoring"). This tree holds only the hook: the driver,
its adapter, the stamp and the counting rules.

- `infra/build-images.sh` takes the program from `reference/src/` at the
  private checkout's HEAD and lays it at `runner/src/reference/` in the build
  context. The checkout is `WRATHBENCH_PRIVATE_DIR` (or `--private-dir`); the
  default is the operator's own path, so a build anywhere else has to set it.
  It must name the checkout's top level, with `reference/src/index.ts`
  committed at HEAD and no uncommitted tracked change under `reference/src`
  (`--allow-dirty` builds HEAD anyway).
- A runner build that cannot find the program stops before anything is built,
  so a release never ships without it. `--without-reference` builds an image
  without it for local use or for a public registry, and is refused when
  pushing to the release registry.
- Any build without the program, a public clone or the compose quickstart
  included, refuses a `--driver reference` launch in one line and writes
  nothing. To check the program in an image:

```
docker run --rm <runner image> bun -e 'const r = await (await import("/wrathbench/runner/src/reference-program.ts")).loadReferenceProgram(); console.log(r.ok ? "present " + r.program.route.id + "@" + r.program.route.version : r.reason)'
```

The program's own tests live beside it and run against a public checkout
(`reference/test.sh <checkout>` in the private checkout).

Nothing of a reference run reaches the public site: the publisher withholds
every run whose driver is not a model, and deletes what an earlier pass
published for one (docs/PUBLIC-DASHBOARD.md, "Runs that are never published").
The ladder's scripted reference line is public as numbers only: level, xp,
route, series and tier.

### Seeded workspaces

A probe arm may start its run's workspace with program files the run did not
write: `--seed <id>@<hash12>` in the arm's `args` (`runner/src/seed.ts`;
docs/METHODOLOGY.md, "Scoring", the module ladder). The launch copies the
seed's files into the run's workspace before the sandbox's first start, which
loads them as version 1 and starts nothing, and the first turn carries one line
naming the files and whether they loaded. The run is stamped with the `seed`
key, so it never pools with an unseeded run.

- Only a probe on the program loop, one character, may carry one: a scored
  episode, freeplay, the snippet loop, a continuation, fan-out, a party and the
  external driver refuse it at launch (exit 2), and the planner parks a pair
  its launch would refuse.
- A seed is a module (below): at most six TypeScript files with `main.ts`
  among them, 12,000 characters in all and 6,000 each, named by sha256 over
  its files (and memory) alone.
- It reaches the run as `seed.json` in the run directory, written by the
  fleet's roster from the config store before the launch: the run checks it
  against its `--seed` ref and refuses, in one line and writing nothing, a
  launch whose directory holds none or one that does not hash to the ref. No
  image carries a module.
- An arm takes one with `"seed": "assigned"` and its campaign row's (or
  suite's) `modules`, one square per module. A static `--seed` in an arm's
  args is legal only on an arm pinned to an older build, which reads the
  module from its own image; the release image refuses it.
- Every run of a campaign that seeds an arm, its control runs included, is
  withheld from the public site, and so is the campaign's page.

What a seeded run did with its seed is `bun wb inspect program <run-id>
--diff-seed`: the newest version against the seed, read from the version it
loaded as, or from the run's `seed.json`, checked against its hash.

### Modules

Modules live in the config store, never in git or an image
(`runner/src/module-store.ts`): `module-defs` holds each, `module-suites` the
suites that measure them. A new module or variant is played with no release.

```
bun wb modules publish <dir> [--dry-run]     # <dir>/module.json + <dir>/files/; checked here
bun wb modules assign <suite> <ref> [--status screening|validating|promoted|…] [--champion]
bun wb modules assign --campaign <id> <ref>  # a plain campaign row's modules instead
bun wb modules status [suite]                # read-only: refs, rows, what they expand to
bun wb modules export <dir> [ref…]           # out to <dir>/<id>/<hash12>/ here; no ref: the promoted ones
```

- `publish` reads a module directory: `module.json` (`id`, and optionally the
  `hash` the files must give, `memory`, `entry` for the module alone,
  `parent`, `routines`, `provenance`, `checks`) and `files/`. It is the layout
  `export` writes, so the private checkout's copy round-trips.
- `assign` writes the suite or campaign row; a module must be published first.
  A suite row is set by hand first (`bun wb config set module-suites/<suite>
  '{"version":1,"subjects":[…],"alone":{…}}'`); it is off until `enabled`.
  `assign` prints the squares it adds (cells × assignment arms, runs wanted,
  launches at the attempt cap); on an enabled row it writes only with
  `--yes`, and `--dry-run` prints the same and writes nothing.
- `publish` and `assign` are writes to the store; `status` and `export` read.
- A row or suite is refused, with the reason, when an arm takes an assigned
  module and none is assigned, or modules are assigned and no arm takes one
  (`ml@1` over `scenario-climb@1` is such a suite: its arms carry a static
  `--seed`).
- Assign or enable nothing module-related until every pod runs a build that
  carries this machinery, and never assign a module to a campaign whose arms
  pin an older image: such a run refuses its launch, and each refusal spends an
  attempt. The roster cannot tell an older pinned image from a newer one.
- No rollback by an older build's `config seed --force` once modules are
  stored: that build does not know `module-defs` and deletes them.
- Module text is in the config store's audit history and in `config export`
  and `modules export` output: private, like the store, and never published.

### The module alone

A seeded arm's comparison needs the module's own floor: the same seed played
with no model behind it. That is the `module` driver
(`runner/src/module-adapter.ts`), a roster entry a campaign assigns like a
model's:

```
bun wb config set roster/ml-module-alone '{"model":"module-alone","driver":"module","tier":"t1"}'
```

- Its arm takes the module (`"seed": "assigned"`), and the module names the
  routine to start: `"entry": { "routine": "play", "args": {} }`. A launch without a seed, or
  with one that names no entry, is refused in one line (exit 2) before
  anything is written, and the planner parks a pair whose arm has no seed.
- It is probe-only: no target, no freeplay, and a hand launch on any episode
  but a campaign's `probing` is refused. It runs the program loop with
  `yield`, which an arm may not turn off.
- Its turns are scripted, never a model request: one `run_snippet` that runs
  `connect()` and `createSession` (a name derived from the run id for a fresh
  character, the run's own on a staged start or a resume), one
  `start_routine` of the entry on a fresh launch, then `yield` for five
  minutes at a time until the clock or a watchdog ends the run. A login that
  fails is tried again after thirty seconds. It never edits, stops or
  restarts what the seed runs.
- No endpoint and no credential: the fleet places it on none, so it needs no
  `credentials/` row; `policy.maxSessions.module` caps it like any driver.
  It bills nothing.
- Its runs are stamped `unscored (module alone)`, like the scripted
  reference: no episode's member, no target, no ladder, never published. They
  do count toward their own campaign square's `runsPerCell`, and the entry's
  `model` is what its runs record (`module/<id>@<hash12>` on a hand launch
  that names none).

### Module suites

A module suite, `runner/module-suites/<id>@<version>.json`
(`runner/src/module-suite.ts`), lists the scenarios a seed is scored on: each
one cell of a published definition, on the `climb` or the `heldout` split,
with the limit and the partial credit a run that misses the end earns, and
the map, areas and world layers it needs as metadata. Like a definition, a
version is never edited once runs are read against it; a change is the next
version, and `bun test` checks that every suite parses and agrees with the
definitions it names (each cell there, each limit the definition's clock).

`bun wb inspect modules` reads a suite off its runs as the module ladder's
derivation scores them (`viewer/module-ladder.ts`, versioned as
`MODULE_SCORE_VERSION`): a run's arm is what it carries (no seed is the
control, a seed driven by a model seeded, the module driver the module
alone), each counted run scores in [0, 1] (a pass 1 down to 0.5 by its time
against the limit, a miss half its progress), and each scenario's module
mean is set against the control's with Welch's error. Per module it gives the
held-out lift (the ladder number), the climb lift per subject, the module
alone and the model share, each with a seeded bootstrap error over the
scenarios and then the runs (undefined while any arm of a scenario in it has
one run). A comparison whose runs ran on two images or two
staging hashes is refused with the reason, and left out of every pooled
figure. The promotion rule is the derivation's (`promotion`) but is not read
by the command: it needs the parent, which subject is primary and the
candidate's manifest, which no run carries.

The private viewer's `/modules` page is the same readout (viewer/README.md,
"The module ladder"): each suite's modules by held-out lift with their status,
reason and parent, the per-scenario grid against control, the suite's
progress, the research loop's caps and proposals, and one page per module.
With the admin switch it also turns a suite on or off and approves, rejects,
retires or makes champion a row's module, each rebuilt from the row as it
stands and asked twice on an enabled suite, as `modules assign` asks for
`--yes`. The public build has no such page.

### Module proposals

A proposal is a strong model's variant of a suite's champion module, screened
before any run is spent on it (`runner/src/module-propose.ts`):

- **The brief** (`runner/src/module-brief.ts`) is built on the fleet into
  `data/module-ladder/briefs/<n>/`, once: the champion, the climb split's
  results and its worst climb runs' excerpts (`runner/src/module-evidence.ts`),
  the module contract and the SDK reference. Nothing of a held-out scenario is
  in it but whether the last candidate held up there.
- **The proposer pod** (`infra/proposer-pod.ts`) is the run-pod template with
  its brief read-only, its own `data/module-ladder/proposals/<n>/`, the
  reference bundle and the one lane token its CLI bills; no runs, no module
  secret. The CLI runs with no built-in tool, reading and writing only through
  the proposer's tools, and checks its work against the climb split.
- **The checks** (`runner/src/module-checks.ts`) run again in the pod over the
  whole suite. A failure goes back to the proposer once with its report, and a
  second ends it as `check-failed`; a literal carrying a word only a held-out
  scenario has ends it at once, with no report and no retry. The verdict is
  `result.json` beside the proposal.
- **Collecting** (`collectProposal`) on the fleet runs the static checks a last
  time and takes the load from the pod's own report (the fleet never runs a
  proposed module),
  writes their report into the manifest, publishes the module (its ordinal in
  its provenance) and assigns it to the suite as `screening` (`proposed` with
  `approve: "operator"`), or lists it as `check-failed` with its reason and
  never stores it, in the store's `module-defs` and `module-suites` (see
  "Modules"; `runner/src/module-registry.ts`).
- **Private inputs**: the proposer's instructions are the private checkout's
  `module-proposer/PROMPT.md`, laid at `runner/src/module-proposer/`
  (gitignored) by `infra/build-images.sh` from the same private HEAD as the
  reference program. Without it, or without the bundle at
  `data/wiki/bundle.sqlite`, the pod refuses in one line (exit 2) before the
  CLI starts.

### Module research

The loop that climbs the module ladder (`infra/module-research.ts`,
decisions in `infra/module-research-plan.ts`). The supervisor runs a pass
every ten minutes, after its tick, on the cluster, not while paused, while
the store's policy has a `moduleResearch` block ("Config reference") or a
proposal is still in flight. It decides only the modules it made from its
own proposals (`provenance.kind` "proposed"): a module assigned by hand is
measured as its status says and left to the operator, whatever its status.

1. **Collect** each proposal whose pod left a verdict. The fleet runs every
   static check again; the load is the pod's word, taken from its own
   report, so the fleet never executes a proposed module. A proposal of a
   module the suite row already lists (the champion's files, a rejected or
   retired one) records nothing. A pod gone with no verdict, or a proposal
   not collected 2½ hours after it started (its pod's own deadline is 2¼),
   is recorded as failed with its last known cost; a pod is deleted only as
   the label-selected list names it, and a collected proposal's pod is
   deleted too.
2. **Screen** each `screening` candidate: its squares are the primary
   subject's (the suite row's first) on the climb split, two runs each. Once
   they and the champion's there are settled with nothing live, its climb
   lift against the champion decides: below 0 `rejected`, else `validating`;
   unreadable, or read on too few scenarios, `held`. The row records the
   champion the screen was against (`against`).
3. **Validate** each `validating` candidate: every square, every subject and
   alone. Once settled, the six promotion rules decide: `promoted` (the new
   champion, the old one `retired`), `held` (rule 4 alone fails: it plays by
   itself; or a rule still unreadable), or `rejected`. Every figure, the
   model share's included, must rest on at least half its scenarios for its
   subject, and never fewer than two; a scenario with no run on a side,
   refused, or whose square ran out of launches counts as missing, and below
   that the candidate is `held`. A candidate whose screen was against a
   champion since replaced is screened again in place, once, against the
   new one, keeping its status and its squares; it is never promoted over
   the champion that stands. With `approve: "operator"` a promotion waits
   too: the candidate is `held` with the verdict and the command, and the
   operator makes it champion with `bun wb modules assign <suite> <ref>
   --champion --yes` (and retires the old one).
4. **Propose** when `enabled`, the suite row is enabled with a champion that
   has counted climb runs and two subjects, fewer than `inFlight` proposals and
   candidates are in flight, and the day's `proposalsPerDay` and
   `proposerUsdPerDay` are open (the proposal's cost is the CLI's running
   total for its session). The proposer's entry needs a Claude credential
   slot the tick left free, with no held launch waiting on it, under both
   usage thresholds. The pods report the lane's usage (`usage.json`, taken
   only under the credential the fleet launched the pod on) and the tick's
   gate reads it with the runs'. A lane never read gets one proposal, whose
   own frames then read it; a lane whose last reading is past every window's
   reset waits for a fresh one.

With `approve: "operator"` a checked proposal waits as `proposed`; the
operator screens it with `bun wb modules assign <suite> <ref> --status
screening --yes` (`--yes` because the row is enabled) or sets it `rejected`
with `--reason`. A plain `modules assign` puts a module on every square
(`validating`) and says so; only `--status screening` asks for the screen.
The loop's own status writes go through the registry, not that prompt, and
always leave the row a champion, so the suite never reads as measuring
nothing.

A proposal in flight holds its credential's slot on every tick until it is
collected, whatever the policy says: deleting the block stops new proposals
and decisions, and the one in flight is still collected (as `proposed`).
The suite's run caps hold only once set: the tick then holds the primary
subject for the rest of the UTC day at `localRunsPerDay` runs on the suite,
and the hosted subject (its second) at `hostedUsdPerDay` of its runs' cost
at list, as-if-metered, as the last pass read it. Nothing live is touched.
`bun wb modules research` prints the caps in effect. `enabled` off stops new
proposals only: a proposal in flight is still collected, a candidate still
decided, and its squares still run while the suite row is enabled. A
proposer pod is owned by the fleet pod, so a fleet restart ends one
mid-proposal; it is then recorded as failed.

Briefs and proposals live in `data/module-ladder/{briefs,proposals}/<n>/`,
the fleet pod's mount of the data volume's `module-ladder` subPath, beside
the runs and never under them; what the fleet decides by (each proposal's
launch and what became of it) is in `records/<n>/`, which no proposer pod
mounts. A pass refuses, whole and in its log, when that directory is not
there, not writable, or not on the runs' volume. Nothing the publisher reads
reaches it; the viewer's private `/api/modules` lists each record's launch and
outcome (never a brief, transcript or file) only where the directory is
beside its runs, which on the cluster it is not. The supervisor's lines name refs and statuses
only, and a public handle lists no campaign-only roster entry (a subject,
the module alone, the proposer) unless a public run was launched under it.
A proposer pod has a NetworkPolicy of its own ("Network policy").

The hand commands run in the fleet pod, which holds the directory, the
Kubernetes token and the run-pod template:

```
bun wb modules research               # the switch, the caps in effect, each proposal and its cost, what each candidate waits for
bun wb modules propose --dry-run      # one pass: what it would collect, decide and start, and why not
bun wb modules propose                # one pass by hand; proposes though enabled is off
```

**The first cycle, by hand.** After the release that carries the loop:

1. A Claude subscription roster entry for the proposer, `campaignOnly`:
   `bun wb config set roster/ml-proposer '{"model":"<model>","driver":"claude-code","effort":"high","tier":"t0","campaignOnly":true}'`.
2. The suite row enabled with its champion and at least two subjects (`bun wb
   modules status ml` shows it), the champion's baseline counted.
3. The block, switch off, one proposal a day, each waiting for you, no run
   cap: `bun wb config patch policy '{"moduleResearch":{"enabled":false,"suite":"ml","proposer":"ml-proposer","approve":"operator","proposalsPerDay":1,"inFlight":1}}'`
   (the patch replaces the whole `moduleResearch` block; `runPods` and the
   rest of `policy` stay).
4. `bun wb modules propose --dry-run`, then `bun wb modules propose`: one
   proposer pod. `bun wb modules research` follows it; the supervisor
   collects it as `proposed`.
5. Read it (`bun wb modules export <dir> <ref>`), then screen it: `bun wb
   modules assign ml <ref> --status screening --yes`. The supervisor screens
   and validates it; a promotion waits as `held` for your `--champion`.
6. To let it run on its own, the admin "module autoresearch" button on the
   campaigns section (or `enabled: true` in the block).

### Choosing the derived store

The listings, the publisher and `bun wb inspect` read a derived store the
collector fills from `data/runs` (`collector/README.md`). There are two, and a
deployment runs one:

- **ClickHouse**, the default: the chart's `clickhouse` StatefulSet, compose's
  `clickhouse` service.
- **One sqlite file**, opt-in: the chart's `sqliteStore.enabled: true`, or
  compose with `-f infra/compose.yml -f infra/compose.sqlite.yml` on every
  command (and `mkdir -p data/store` first). ClickHouse is then not run at
  all. The file is `data/store/store.sqlite` on the data volume, named to the
  collector, viewer, publisher and runner pod in `WRATHBENCH_STORE_DB`.

The sqlite store's constraints are hard ones. **One writer**: the collector,
enforced by a lease in the file; a second collector service waits, a
`--once` refuses, and a collector killed without exiting holds it for two
minutes. **Every reader on the writer's host filesystem**: WAL's index is
shared memory, so the file must live on a block or local volume that every
pod reading it mounts on the same node (the data volume already is), and
never on NFS or an RWX volume. Every pod's `store` mount is writable, readers
included.

Switching either way starts from an empty store: the collector's first pass
on the new one is a replay of every run, which takes minutes on a large tree
and reads every trajectory once. The file is marked filled only when that
pass finishes, and until then it is **not ready**: the viewer answers every
store-backed route as it does when ClickHouse does not answer (an error, never
a short listing), the publisher gives up each pass before writing anything
(`publish: pass N failed — skipping this pass, nothing published: the sqlite
store … has not finished its first pass`), and inspect reads the files and
says why. A replay's memory is the collector's peak (`collector.resources`),
well above its steady state. The chart change ships only in a full release.

**Comparing the two before switching (the tee).** `sqliteStore.tee: true`
keeps ClickHouse as the store and every reader on it, and has the collector
fill the sqlite file as well, in a lane of its own (`collector/README.md`,
"The tee"): the `store` subPath is mounted on the collector alone, and the
file is named there in `WRATHBENCH_STORE_TEE_DB`, the same
`data/store/store.sqlite` that `sqliteStore.enabled` reads, so a later switch
keeps what the tee filled. Its first pass reads every run from the start; the
lane's failures are its own log lines (`collector (sqlite tee): stopped (…);
ClickHouse carries on; starting it again in Ns`) and never stop ClickHouse's
ingestion. Once that pass is done,

```
bun wb store compare                       # every listing, and a sample of runs
bun wb store compare --runs <id>,<id>      # and these runs' pages and tracks
```

creates a short-lived pod of its own (`infra/store-compare-pod.ts`). It is
an operator-approved action, not a read-only one (skill `fleet-readonly`).
Exactly what it touches:

- **The cluster:** one Pod, `<release>-store-compare-<random>`, created from
  the collector's Deployment (its image, its ClickHouse coordinates with the
  password by the same Secret reference, the tee's file name), and deleted
  when the command ends, by a label of that invocation's own: on exit, Ctrl-C,
  SIGTERM or SIGHUP, including a signal that lands while it is being created.
  With network policies on, the chart's `store-compare` policy lets it reach
  DNS and ClickHouse and nothing else.
- **The node:** required node affinity to the collector's node (the data
  volume is ReadWriteOnce, attached there), so the scheduler still checks it
  fits; memory requested at its limit (`--memory`, default 4Gi) and a CPU
  limit (`--cpu`, default 1): 1 CPU and 4Gi reserved on the data volume's
  node beside the collector and whatever else runs there, for as long as it
  runs. It has no priority class, so it never preempts a live pod (a node
  without room leaves it Pending), and `activeDeadlineSeconds` (`--deadline`,
  default two hours) ends it, and gives the reservation back, even if the
  command that made it was killed outright. Check the node has that free
  first.
- **The data volume:** the runs tree mounted read-only; the store's and the
  config store's directories mounted writable, as the viewer's are, because a
  read-only sqlite handle on a WAL file maps the `-shm` beside it and cannot
  open one whose `-wal` has no `-shm` on a read-only mount. Every sqlite
  handle it opens is read-only; the most it leaves is a `-shm`.
- **ClickHouse:** reads only, every request with `readonly=1`, so ClickHouse
  itself refuses anything else.

Never the collector's container: the comparison's peak is the viewer building
the largest track it compares (2.1 GB for a 64 MB synthetic track of 240,000
samples against a local ClickHouse), and an OOM there would take ingestion
down with it. It builds each route off both stores and prints, per route:

- `same`: the same bytes, with something in them;
- `floats … the same apart from N last-digit floats (first at <path>: …)`:
  both bodies walked whole, and the only differences are numbers a few units
  in the last place apart (below);
- `empty`: the same bytes (or floats) with every list empty, nothing to
  compare;
- `files`: the same bytes (or floats), but a run page built partly from the
  run's files, because a store holds none of one of its series (the viewer
  falls back to the files then), so the agreement proves nothing about that
  store;
- `moving`: a body that changed between two builds (a live run a pass ahead
  in one store);
- `FAILED … status clickhouse N · sqlite N`: a store did not answer 200
  (status 0 is a store read that threw, with its message). Never `same`, even
  when both sides fail alike;
- `DIFFERENT … first at <path>: clickhouse … · sqlite …; N more real
  differences and M last-digit floats in the body`: the first difference
  that is not a last-digit float. An array of another length, a missing key,
  another type or another key order is real.

Before a run's pages it prints a `counts` line per series (states, inventory
samples, moves in each store), `DIFFERENT` when they are not equal. A picked
run whose track would not fit in what the pod has left (the larger store's
rows at about 6 KB each, against `memory.max` less `memory.current`, read per
run) is `skipped`; a run named in `--runs` is built regardless, so name the
long freeplay character there (the sample's "longest" is by trajectory size,
which need not be it). Exit 1 on any difference or failure. A full release turns the tee
on or off. A tee file another build laid out (a release that changes the
layout) is deleted and filled again, but only a file carrying the store's own
tables whose writer lease is free; a tee path that is the collector's offsets
file or the config store is refused at startup.

One difference it finds is ClickHouse's own and stays: a float a few units in
the last place off (ClickHouse's default float parser is not correctly
rounded, so `83.9116` in the files is stored as `83.91159999999999`).
Switching the readers changes those bytes. The comparison tolerates and
counts them and walks on, so one never hides a real difference later in the
same body: two finite numbers, not both integers, within a few units in the
last place, never a number against a string or an infinity. The tally
counts such routes as `floats`, and they do not set the exit code.

**A side-by-side trial on a real deployment.** The steps, in order, for
filling the tee beside a live ClickHouse and comparing the two. Every step
that changes the cluster is the operator's (skill `fleet-readonly`); `<ns>`
and `<release>` are the deployment's namespace and release.

Two steps look at the data volume's `data/store/` directory, which only the
collector mounts while the tee is on and nothing mounts while it is off. They
use a one-off pod on the collector's node (the volume is ReadWriteOnce) that
mounts that directory alone, as the collector's user, so nothing else on the
volume can be touched:

```
NODE=$(kubectl -n <ns> get pod -l app.kubernetes.io/component=collector -o jsonpath='{.items[0].spec.nodeName}')
IMAGE=$(kubectl -n <ns> get deploy/<release>-collector -o jsonpath='{.spec.template.spec.containers[0].image}')
SC=$(kubectl -n <ns> get deploy/<release>-collector -o jsonpath='{.spec.template.spec.securityContext}'); SC=${SC:-'{}'}
PULL=$(kubectl -n <ns> get deploy/<release>-collector -o jsonpath='{.spec.template.spec.imagePullSecrets}'); PULL=${PULL:-'[]'}
store_pod() {  # store_pod <name> '<shell command>': runs it with data/store/ at /store, then the pod is gone
  kubectl -n <ns> run "tee-$1" --rm -i --restart=Never --image="$IMAGE" --overrides="$(cat <<EOF
{"spec": {"affinity": {"nodeAffinity": {"requiredDuringSchedulingIgnoredDuringExecution": {"nodeSelectorTerms": [{"matchFields": [{"key": "metadata.name", "operator": "In", "values": ["$NODE"]}]}]}}},
  "securityContext": $SC, "imagePullSecrets": $PULL, "automountServiceAccountToken": false,
  "volumes": [{"name": "data", "persistentVolumeClaim": {"claimName": "<release>-data"}}],
  "containers": [{"name": "tee-$1", "image": "$IMAGE", "imagePullPolicy": "IfNotPresent", "command": ["sh", "-c", "$2"],
    "volumeMounts": [{"name": "data", "mountPath": "/store", "subPath": "store"}]}]}}
EOF
)"
}
```

It carries the collector's pull secrets, so a private registry pulls the
same image, already on that node. With network policies on, it needs no
network.

1. **Release the build** that carries the tee, with the tee still off. The
   chart changed, so it is a full release (skill `release`), timed around
   live runs as any is. Nothing of the tee renders yet.
2. **Check the data volume has room, and that `data/store/` is empty.** The
   tee's file grows to about 1–2% of the runs tree (110 MB beside an 8.7 GB
   tree here), and its WAL can add tens of MB during the first pass; with
   sealing off (the tee's default) it writes no objects.

   ```
   kubectl -n <ns> exec deploy/<release>-collector -- df -h /wrathbench/data/runs
   kubectl -n <ns> exec deploy/<release>-collector -- du -sh /wrathbench/data/runs
   store_pod check 'ls -la /store'
   ```

   Go on only with several times that free. Anything already in
   `data/store/` decides what the tee does with it:
   - `store.sqlite` of the current layout (an earlier trial's): the tee
     resumes it from its own offsets rather than filling it afresh, and the
     comparison then judges that file;
   - `store.sqlite` of another layout: deleted at the tee's first start and
     filled again from the runs, and its objects (`store.sqlite.objects/`)
     pruned;
   - a file there that is not a store at all: refused at every start (one
     `collector (sqlite tee): stopped (… not a sqlite store …)` line), never
     deleted;
   - an `objects/` directory: an earlier build's default, which nothing reads
     or prunes any more.

   For a clean trial, remove whatever is there with the step 8 command first.
3. **Raise the collector's memory limit, and turn the tee on, in one
   release**: `sqliteStore.teeMemoryLimit` and `sqliteStore.tee: true`
   together, leaving `sqliteStore.seal` unset so the tee writes no objects.
   The limit never goes out alone (it renders only with the tee on), and the
   tee never goes out without it. Both lanes share the container, and the
   tee's first pass replays every run beside ClickHouse's steady state.
   Measured against a local ClickHouse, both lanes' first pass over 605 runs
   (an 8.7 GB tree whose largest run's trajectory is 669 MB) peaked at
   0.49 GB for the whole process: the peak follows the largest single run,
   not the size of the tree, and the tee lane holds its batches to a quarter
   of ClickHouse's (`TEE_BATCH`). The default 2Gi covers that; set 3Gi or
   4Gi when the deployment's largest run is well past that one or its
   collector has run near its limit before, and check the collector's node
   has that free (`kubectl describe node`). ClickHouse stays the store and
   every reader stays on it.
4. **Wait for the first pass.** It reads every run from the start, minutes to
   an hour on a large tree. The file records when it is done, and

   ```
   bun wb store status
   ```

   reads it back, read-only, in the collector's container: `first pass done
   at …`, or `not done: the file is filling`. The collector also logs
   `collector (sqlite tee): first pass done; …` once, but a log line is lost
   to a restart or a rotation; the file's own marker is not. Until it is
   done the comparison refuses the file. A `collector (sqlite tee): stopped
   (…)` line is the tee's alone: ClickHouse carries on, and the tee starts
   again after its backoff. An OOM restarts the whole container, so watch
   the collector's restarts too
   (`kubectl -n <ns> get pod -l app.kubernetes.io/component=collector`); one
   means the limit in step 3 was too low.
5. **Run the comparison**, at a quiet moment, naming the long freeplay
   character:

   ```
   bun wb store compare --runs <long-character-run-id>
   ```

   It creates its own pod on the data volume's node (what it touches is
   above), which reserves 1 CPU and 4Gi there (`--cpu`, `--memory`) for as
   long as it runs, at most two hours (`--deadline`). It has no priority
   class, so it never preempts the live pods: check the node has that free
   first, or it waits in Pending.
6. **Read the output.** Per route, a line:
   - `same`: the evidence the trial is for;
   - `floats`: evidence too: the whole body agrees apart from last-digit
     floats, ClickHouse's float parsing, known and staying;
   - `empty` and `files`: nothing compared, never evidence;
   - `moving`: a live run a pass ahead in one store; run again at a quieter
     moment;
   - `DIFFERENT` or a `counts` line marked `DIFFERENT`: a real difference
     (last-digit floats never make one; the line counts those beside it);
     keep the output and stop the trial there;
   - `FAILED`: a store did not answer; the status and message say which;
   - `skipped`: a run that would not fit the pod; name it in `--runs` with
     a larger `--memory`.

   The last line is the tally (`N same, N floats, N empty, N from the files,
   N different, N failed, N series counts different, N moving`), and the exit
   code is 1 on any `DIFFERENT` or `FAILED`, never on `floats`.
7. **Switch it off**: `sqliteStore.tee: false` and `sqliteStore.teeMemoryLimit`
   back to empty, in one full release. Then wait for the collector's rollout
   to finish, so no collector still has the file open, and for no comparison
   pod to be left:

   ```
   kubectl -n <ns> rollout status deploy/<release>-collector
   kubectl -n <ns> get pods -l app.kubernetes.io/component=store-compare
   ```

   The second must list nothing (a pod still there ends by itself at its
   deadline; `kubectl delete pod` it rather than wait).
8. **Remove the file**, which stays on the volume until removed:

   ```
   store_pod cleanup 'rm -f /store/store.sqlite /store/store.sqlite-wal /store/store.sqlite-shm && rm -rf /store/store.sqlite.objects && ls -la /store'
   ```

**Rebuilding the sqlite store** (a layout change refused at startup, or any
doubt about what it holds): stop the collector, delete the file with its
`-wal` and `-shm` and the `<file>.objects/` directory beside it, and start the
collector again; its first pass is the replay, and the store is not ready
until it finishes. The viewer, publisher and inspect reopen the new file by
themselves.

A finished run's heavy series (its inventory history and moves) are not in
the file but in objects beside it, written by the collector once the run has
ended or paused and been quiet for ten minutes (`collector/README.md`,
"Sealed series"); a resumed run's come back into the file at its first
write. They sit in `data/store/store.sqlite.objects/` unless `WRATHBENCH_STORE_OBJECTS`
names another directory or an `s3://` bucket. An object that goes missing is
an error on that run's track and character page, never an empty series, and
on the public site that run keeps its last published version (the publisher
logs `run … failed to render`); if the run resumes, its series is dropped and
read again from its files, and a rebuild writes them all again.

The collector's offsets record what it has added, not what the store still
holds: it keeps, per v1 series, how many trace samples it added and skips a
trace it has read whole. So a store that loses rows while the offsets survive
is not refilled by a restart. On the sqlite store the offsets live in the
same file, so deleting it removes both; on ClickHouse, a purge of stored rows
needs `--replay` (or `data/collector/collector.sqlite` deleted) to refill them.

```
# compose
docker compose -f infra/compose.yml -f infra/compose.sqlite.yml stop collector
rm -f data/store/store.sqlite data/store/store.sqlite-wal data/store/store.sqlite-shm
rm -rf data/store/objects
docker compose -f infra/compose.yml -f infra/compose.sqlite.yml start collector
```

On the cluster the same three steps are a scale of the collector Deployment
to zero, the delete from a pod that mounts `store` (the runner pod), and a
scale back to one: the operator's to run, as any write is.

### A bucket for the sealed series

Optional, and off by default: with no bucket the sealed series are files in
`data/store/store.sqlite.objects/` and there is no server to run. A deployment on the
sqlite store may put them in any S3-compatible bucket by configuration alone:
Cloudflare R2, AWS S3, or a self-hosted server such as MinIO, Garage or
versitygw, named here as examples only. Nothing in the chart deploys one.

```yaml
sqliteStore:
  enabled: true
  objects:
    s3:
      enabled: true
      bucket: wrathbench-store          # made beforehand, out of band
      prefix: sealed                    # optional
      endpoint: https://<your S3 endpoint>
      region: us-east-1                 # what the server signs against (below)
      virtualHostedStyle: false
      secretName: wrathbench-objects    # an existing Secret of its own (not envSecretName: refused)
      accessKeyIdKey: OBJECTS_ACCESS_KEY_ID
      secretAccessKeyKey: OBJECTS_SECRET_ACCESS_KEY
      egress: []                        # with networkPolicy on: the endpoint as {cidr, port}; empty is a public one
```

That renders `WRATHBENCH_STORE_OBJECTS=s3://<bucket>/<prefix>` on every pod
that reads the store, and the `WRATHBENCH_OBJECTS_S3_*` settings, the
credentials by `secretKeyRef`, on the three that read or write sealed series
(the collector, the viewer and the publisher; the runner pod, where inspect
runs, gets no credential and says a bucket's series are the files' to read).
A compose deployment sets the same variables on those services itself. A full
release applies it.

**Switching a store that has sealed series to another location** is refused
at start (`ObjectsElsewhere`): the file records where its objects are. Either
rebuild the store, or copy the objects to the new place first and start the
collector once with `WRATHBENCH_STORE_OBJECTS_MOVED=1` to record it.

**What the bucket holds**: each ended or paused run's inventory history and
moves, two objects per series under `sealed/<store id>/v<layout>/`, written
when the run goes quiet and read by its track and character pages. The
`<store id>` is the store file's own, so a rebuilt file (a new id) never
overwrites the old one's objects. **What it
never holds**: the sqlite file (the metadata, the listings' rows, the
collector's offsets), which stays on the data volume, and anything of a live
run, whose series stay in the file until it ends or pauses. The run files
themselves stay on the data volume too.

**The settings that bite:**

- **Region.** Requests are signed with SigV4, and a region the server does
  not expect is refused outright (`AuthorizationHeaderMalformed … the region
  'x' is wrong`). R2 takes `auto`, AWS the bucket's region, most self-hosted
  servers `us-east-1`, the default when unset.
- **Path-style or virtual-hosted.** Path-style (`<endpoint>/<bucket>/<key>`)
  is the default and what self-hosted servers expect. With
  `virtualHostedStyle: true` the endpoint must be the bucket's own host
  (`https://<bucket>.<service host>`): Bun's client sends the key as the
  whole path to that host and does not add the bucket itself.
- **The bucket must exist.** Bun's client has no bucket operations; create it
  with the provider's console or CLI before the switch. Until it can be
  written, every seal fails: the collector logs one line, keeps the rows in
  the file and tries again five minutes on.
- **Not the publisher's bucket settings.** The store's bucket has its own
  variables and its own Secret; `S3_*`, which the publisher uses for the
  public site, is never read for it. A session token in the environment
  (`S3_SESSION_TOKEN`, `AWS_SESSION_TOKEN`) is refused, because Bun's client
  would send it to the store's endpoint.
- **Egress.** With `networkPolicy` on and `egress` empty, the collector is
  given the internet rule (a public endpoint); with `egress` listed, that
  alone, never the whole internet. The viewer and the publisher get the
  listed entries too.
- **Timeouts.** Every bucket request gives up after 30 seconds, each part of
  an upload on its own: a bucket that hangs fails the pages of its sealed
  series, sealing backs off, and a run whose restore waits on it is backed
  off too (30 seconds doubling to half an hour); nothing else waits on it.
  An upload streams a part (8 MiB) at a time and is aborted on any failure
  or timeout, so a failed seal leaves no incomplete upload behind when the
  bucket still answers.

**Lifecycle is mostly the deployment's.** Nothing here expires, versions or
compresses objects beyond the zstd they are written in. The collector's
prune, at every start (collector/README.md, "Sealed series"), deletes keys
under its own store id that no seal names and the prefix of a tee file it
replaced; it never lists another store id's prefix in a bucket, so a store
file deleted by hand leaves `sealed/<old id>/` behind, to delete by hand or
by a lifecycle rule scoped to it. An upload the bucket stopped answering in
the middle of can still be left incomplete (its abort never arrived), which
a rule aborting incomplete multipart uploads clears. Never expire the current store id's prefix: an
object expired from under a sealed series makes that run's track and
character page fail rather than show less, until the run resumes or the
store is rebuilt.

**Losing the bucket is recoverable** while the run files exist: rebuild the
store (above), whose passes read every run again and seal what has finished,
writing the objects afresh under the new file's id. The objects are derived,
never the record.

### Archiving runs

A run that terminates without a single model response — the provider was dead
on the first request, the key was refused, the adapter threw before a turn
existed — is **archived by the runner itself as it exits**, into
`data/runs/archive/<run-id>/`. It is a launch that did not happen, so no
listing shows one. A *pause* is not a termination: a paused run with no
response yet is resumed, not archived. Nothing is deleted, and the viewer
never reads inside `archive/`; `--status` and the scheduler do, because the
defer ladder is made of launches that did not happen and attempt numbers must
stay unique on disk. A policy pick's attempt is the model's count plus one,
but its run id is numbered past every id on disk, archive included: a run
deleted by hand lowers the count without freeing a later attempt's id, and
the pick moves on to the next free number instead of naming a run that has
already ended. A fresh spawn whose every run id has already ended is held
with that reason rather than launched for its roster to skip.

The CLI parks runs for two other reasons: the comparability floor, and the
operator's own judgement about what a listing should show. It runs in the
runner pod (`kubectl -n wrathbench exec deploy/wrathbench-runner -- bun
runner/src/archive.ts …`; an `@file` is a path there):

```
archive.ts --pre-series <X.Y> --dry-run          # everything outside series X.Y
archive.ts --pre-series <X.Y> --release-paused   # ...including parked runs nobody holds
archive.ts --run-ids a,b,c --dry-run            # exactly these runs
archive.ts --run-ids @ids.txt --release-paused  # ...one id per line, # comments skipped
```

`--pre-series` parks every run whose recorded harness version is not a build
of the series: an older series, or no `harness-` tag at all. `--run-ids`
parks exactly the runs you name. Both refuse, with the reason, a run the
fleet may still be holding: its own files written inside the last ten
minutes, a `run.ts` process naming it, or a fleet job jsonl naming it inside
the same window. `--release-paused` lets a run through the activity hold when
its meta records a pause and no `run.ts` process names it, because a
supervisor retrying a paused run rewrites its files every few minutes.

**Run the dry-run first and check the count**: a live run is the one thing
this must not touch, and `archiveRun` is a rename with no guard of its own.
An id that names no movable run (a typo, a run already parked, a directory
that is not a run) is reported on its own line and counted separately.

### Credentials

The scarce things a run spends are a provider credential and a game account,
so the fleet models those and nothing else. A **credential** is one provider
secret — an OpenRouter key, a Claude subscription token, a Codex home, an
OpenCode key — kept as a `credentials/<id>` row in the config store, in
preference order (`runner/src/credential-slots.ts`):

```
"credentials": {
  "claude-1":        { "provider": "claude",     "secretEnv": "CLAUDE_CODE_OAUTH_TOKEN",   "slots": 1, "budget": { "kind": "usage", "scoredMaxPct": 80, "freeplayMaxPct": 80 }, "billing": "paid", "enabled": true },
  "claude-2":        { "provider": "claude",     "secretEnv": "CLAUDE_CODE_OAUTH_TOKEN_2", "slots": 1, "budget": { "kind": "usage" }, "billing": "paid", "enabled": true },
  "chatgpt-1":       { "provider": "chatgpt",    "secretEnv": "CODEX_HOME",                "slots": 1, "budget": { "kind": "usage" }, "billing": "paid", "enabled": true },
  "openrouter-free": { "provider": "openrouter", "secretEnv": "OPENROUTER_KEY",            "slots": 1, "budget": { "kind": "runs", "perDay": 40 }, "billing": "free", "enabled": true },
  "openrouter-paid": { "provider": "openrouter", "secretEnv": "OPENROUTER_KEY",            "slots": 1, "budget": { "kind": "spend", "usdPerDay": 5 }, "billing": "paid", "enabled": true },
  "lmstudio":        { "provider": "local",      "secretEnv": "LMSTUDIO_KEY",              "slots": 1, "billing": "free", "enabled": true }
}
```

- **provider** — `claude` (a Claude subscription, the claude-code driver),
  `chatgpt` (a Codex home, the codex driver), `openrouter`, `opencode` (Zen),
  `opencode-go`, `cerebras`, `deepseek`, `local` (the self-hosted server). A
  model's provider is its CLI driver's, or its `apiBase`'s host. A new one is
  a row in `runner/src/credential-slots.ts` and `runner/src/providers.ts`.
- **secretEnv** — the NAME of the env var holding the secret (for `chatgpt`,
  the var naming the logged-in Codex home), never the secret: the provider's
  own name or that with a numbered suffix (`CLAUDE_CODE_OAUTH_TOKEN_2`,
  `CODEX_HOME_2`, `OPENROUTER_KEY_2`). A value where a name belongs is refused
  by shape, and a numbered key still goes only to its provider's host. Two
  credentials share a secret only as a metered key's free/paid split.
- **slots** — how many runs may be live on it at once.
- **budget** — one limit on the credential's total use, below. `{ kind:
  "usage", scoredMaxPct?, freeplayMaxPct? }` (claude, chatgpt, opencode-go;
  each default 80, 100 is off) is the usage window. `{ kind: "spend",
  usdPerDay }` (openrouter) is the provider's own reported charge on the
  credential's runs since 00:00 UTC. `{ kind: "runs", perDay }` (any) counts
  launches since 00:00 UTC: each fresh start, and each segment a resume
  starts. Absent is `usage` at 80/80 on a credential that bills a plan with
  usage windows (claude, chatgpt, and opencode-go's paid side), and none on
  any other; to run a subscription without the shares, write `usage` at
  100/100 or another kind.
- **billing** — on a metered provider, which models the credential carries: a
  free credential only free models, a paid one only paid models. On a
  subscription every model bills it and the word describes it. It never
  reaches a run's recorded billing, a price or a ladder.
- **enabled** — a disabled credential takes no new run; live runs on it finish.

`bun wb config credentials [list | add | edit | disable]` edits them ("Where
the config lives"). A credential is config, and its secret is one of two
things ("Secrets"): a key in the env Secret plus a `modelKeys` line in the
chart, which reaches a pod only when the pod starts and so lands with a
release; or a secret set on the admin page (or `bun wb config secrets set`),
sealed in the config store, which wins and applies to the next launch with
nothing restarted ("Secrets set from the browser"). `--status` names a
credential whose variable is not set.

**What a budget holds.** A budget holds launches, never a run in flight, with
one exception, the freeplay share of a usage window:

- `spend` and `runs` hold every launch the supervisor makes on the
  credential once used: a fresh start, a resume, and a running scored job's
  next episode, which waits while its live episode finishes. Both reopen at
  00:00 UTC. Neither pauses or ends a live run, so a running job's own retry
  of a deferred attempt is counted but not held. Each counts from the runs on
  disk at every tick, so a tick that starts several runs on one credential at
  once can pass a `runs` budget by what it starts together, at most the
  credential's free slots.
- `usage` holds a scored start at `scoredMaxPct`, holds a freeplay start or
  resume at `freeplayMaxPct` and also pauses a live freeplay run there, and
  holds everything at a spent window ("The usage window", below).

`--status` says which budget holds which credential and why; `--dry-run`
names it on every held pick.

**How a run starts.** A run takes a slot on the first enabled credential that
serves its model's provider and has room under its slots and its budget, and
the host carries a session of its driver under `policy.maxSessions` (the one
cap that is not a credential's). Every launch path asks the same question:
pinned jobs, the manual queue, the policy's picks, resumes and parties. A
party takes a slot per member on one credential, all of them or none. A pick
with nowhere to start is held with the reason (`--dry-run`'s `HELD`); a pick
with no credential at all says so ("no enabled … credential").

`roster.<name>.credential`, `queue[].credential` and
`campaigns.<id>.credential` pin one credential: the run takes that one or
waits for it, never another. Normally absent.

**What a run records.** `config.credential` (the id), and for a CLI driver
`config.credentialEnv` (the variable its CLI reads) and `config.usageMaxPct`
(its usage thresholds). The fleet counts live runs per credential off that
record every tick, so the count survives a supervisor restart, and a resumed
run goes back to the credential it started on and nowhere else: a paused run
whose credential is gone or disabled is listed and waits. A 0.5 run recorded
its subscription lane (`config.subscription`) instead; the viewer reads both,
the scheduler only the credential.

**The usage window.** A subscription bills a flat plan whose allowance is
metered in rolling windows, and a window the fleet drains stays empty until it
resets. So the fleet reads each credential's usage and stops short of the top:

- a scored run (`e90`, `e360`) does not start on a credential while any of its
  windows is at or over `scoredMaxPct`. A scored run already live is never
  paused (that would spend its attempt): its episode finishes, and the job's
  next episode waits;
- a freeplay run does not start or resume on a credential at or over
  `freeplayMaxPct`, and a live one pauses at its next turn boundary as
  `subscription-budget`, resumable, waiting for the window's reset. That pause
  is the harness's doing: no rung on either ladder, no streak;
- a window at 100% — or a `quota-exhausted` pause — holds every launch on the
  credential, scored, freeplay or probe, until it resets, capped at seven
  days, with or without a usage budget. A probe is held only by that. A
  per-model window at 100% holds only its family's launches (below).

The readings: the codex driver reads the thread's rollout after each turn, the
claude-code driver the CLI's `rate_limit_event` frames, and each records the
newest reading on change in the run's meta.json and as a `harness` record of
kind `rate_limits`, keyed by the run's credential: the used percent, the
window's length and its reset, nothing else. For OpenCode Go the supervisor
reads Go's usage endpoint for each enabled paid `opencode-go` credential,
whatever its budget (a `runs` budget still draws the allowance), and any Go
credential given a `usage` budget, at most once a minute, and leaves the reading in
`data/runs/fleet-credential-usage.json`, and a live run on that credential
reads and records the same at its turn boundaries. A credential switched off
or left without its key is no longer read, and its last read holds nothing.
Go's windows are the five hours, the week and the month, and one Go reports `rate-limited` is spent whatever its
percent. No reading counts for longer than seven days, and a credential with
no reading is open — unless its last read failed in a way that says so. Each
Go read is classified, and a change of class is logged:

- the key refused (401, `auth-failed`): every Go credential naming that key
  is held, free side included, until a read succeeds;
- no access to usage (403, `no-access`: a key without usage permission, or a
  workspace with no Go plan): that credential is held until a read succeeds.
  A 403 on a chat request pauses the run as `no-access` the way a 401 pauses
  it as `auth-failed`, on any provider the openai driver serves; neither is a
  cooling rung. A moderation refusal (OpenRouter's 403 for flagged input) is not
  the key's and still ends the run;
- no answer (a timeout, a 5xx, a shape the reader does not know, `unread`):
  nothing is held, and the class is kept with when it began;
- a response a run on it saw billed to the balance (`overage`): that
  credential is held until a read at least a minute later shows every window
  with room. The run marks its allowance spent, so a live freeplay run pauses
  at its turn boundary like any spent window; a live scored run finishes.

A Claude per-model cap is a window of its own that holds only that family's
launches: a rejected frame naming `seven_day_opus`, say, or the CLI refusing
the run's model for usage credits (its API error `model_requires_usage_credits`,
whose 429 says to switch to another model). The family is the run's model's
first word past `claude-` (`claude-opus-…` and `opus` are `opus`); the window
ends at the refusal's own reset, else at its stated length. The refused run's
pause records it spent, the credential's own windows stay as last read, and
it is carried past other runs' later readings of the credential until it ends,
so the refused model is not launched into it again while the rest run.
A reading's window whose reset has passed holds nothing and `--status` no
longer prints it.

`--status` prints one line per credential: slots in use, the budget and what
it has used (the windows with their percent and reset, today's spend or
runs), whether a scored and a freeplay launch are held, whether its variable
is set, the newest `auth-failed`, `no-access` or `quota-exhausted` on it, and a Codex
home's volume. The supervisor publishes the same in `fleet-state.json`, and the
private viewer's `/api/fleet` serves it. None of the figures reach a public
page: a paused run a credential holds shows there only as the kind of hold (a
usage window, the day's runs or spend budget, or the credential itself), with
no credential named and no reset time.

**The Codex home.** `CODEX_HOME` names a logged-in Codex home (`codex login`;
the login is its `auth.json`), and a second subscription is `CODEX_HOME_2`
pointing at a second directory. A directory is never copied per run: its
refresh token is spent by whichever process refreshes first.

A home whose login has gone bad is logged in again from the Providers
section's `re-auth` (`runner/src/codex-login.ts`). The home's volume is the
fleet's and the runner pod's, never the viewer's, so the page leaves a
request beside the config store (`codex-login/<id>.request.json` in the
`config` subPath) and the supervisor, polling every two seconds, runs `codex
login --device-auth` against the home with only the CLI's plumbing and
`CODEX_HOME` in its environment. The page shows the link and the one-time
code; enter the code there within its 15 minutes, signed in to the
subscription the credential is. The CLI writes `auth.json` into that home
itself; nothing is copied. One login per home at a time, and only on a
disabled credential with no run live on it, since a login replaces the
refresh token a live CLI may be about to spend and a run placed on it during
the login would lose its token: disable it, let its runs finish, log in, then
enable it. A code not entered in time ends the login as failed, as does one a
supervisor restart cut short or a request no supervisor took within a
minute; ask again. By
hand it is still `kubectl exec -it deploy/<release>-runner -- codex login
--device-auth`.

The CLI never deletes a thread's rollout (`sessions/**/rollout-*.jsonl`), so
the fleet deletes them: the driver at a thread change and at its episode's
end, and an hourly supervisor sweep of every home a `chatgpt` credential names
for any rollout unwritten for two hours that is no live run's recorded thread
(`<run-dir>/codex-thread.json`). Each thread whose rollouts went is then
deleted from the CLI's own stores (`thread_history_1.sqlite`,
`state_5.sqlite`) with `codex delete --force <thread>`, which needs no login.
That is best effort: a failure is logged (the driver's
`codex_rollouts_removed` record, the sweep's line) and its rows stay. Deleting
rows does not shrink the file; a `VACUUM` while no codex run is live does.

#### Moving a run to another credential

Quotas run out at different rates, so a durable freeplay character sometimes
has to move to the subscription with room. Patching the roster pin alone does
not do it: a resume rebuilds the run's config from its `meta.json`, whose
`config.credential` is the credential it is on. `move-credential` is the
supported way:

```
# 1. pause it, so nothing resumes it mid-move: the runner writes operator-pause
bun wb config patch roster/sonnet '{"idle":"none"}'
bun wb inspect run <run-id>             # wait for "paused: operator-pause"
# 2. move it: meta.json first, then the roster pin
bun wb config move-credential <run-id> claude-1 --pin
# 3. let the fleet resume it, on the new credential
bun wb config patch roster/sonnet '{"idle":"unlimited"}'
```

**Step 1 is not optional**, even for a run that already reads paused. While
its ref is `unlimited` the fleet may resume it on any tick, and a resume that
read `meta.json` before the move writes the old credential back over it. The
command re-checks the owner and the file just before its rename, but cannot
see a resume that has read the file and not yet started its heartbeat.

The move rewrites `config.credential`, `config.credentialEnv` and
`config.usageMaxPct` to the new credential's. `--pin` writes the roster
entry's `credential` too, after `meta.json`, so the fleet counts the run where
it bills. Without `--pin`, an entry that pins a different credential refuses
the move. The pin is validated before `meta.json` is touched; if writing it
still fails, the command says so, and running it again applies only the pin.

What it refuses, writing nothing: a run with a live owner or with no verdict
at all (the fleet would resume it as `offline` on its next tick); a credential
that is not configured, disabled, another provider's or the other billing
side; a run that records no credential (0.5, or launched by hand without
`--credential`); an
archived run; and any driver but claude-code. A Codex home holds the CLI's own
threads, so codex runs stay where they started.

Each move is appended to the run's `credentialHistory` in `meta.json` as
`{ from, to, at, actor, note }` (the note null without `--note`), which no
public projection carries.

### The account pool

A run that names no account is drawn from the pool, one live session per
account. Nobody names the pool's accounts: they are `POOL01` … `POOLnn`, and
one chart value sizes them, `worldserver.pool.size` (default 8, at most 99;
`runner/src/account-pool.ts`). From that value the chart:

- appends the names to the module's allowlist (`AC_WRATH_BENCH_ACCOUNTS`),
  after `worldserver.accounts`;
- gives the bootstrap Job `WRATHBENCH_POOL_SIZE`, and the Job creates each
  missing pool account in auth with its name as its password, the convention
  every harness account follows (the module opens its sessions in-process and
  never uses it). No secret is in values, and an account that exists is left
  alone;
- gives the fleet, viewer, runner and publisher pods the same
  `WRATHBENCH_POOL_SIZE`, so a config with no `accounts.pool` reads the same
  pool everywhere.

The size lives in values and nowhere else, because the allowlist is rendered
from values and Helm cannot read the config store. **Changing it is a values
change and a worldserver restart**: the Job creates any new accounts at the
upgrade, but the module reads its allowlist only at start, so until the
worldserver is recreated a new account answers 403 `account_not_permitted`.
That is a deploy window ("Deploy window"). Shrinking it deletes no account and
no character; an account past the new size is simply never drawn from again.
`accounts.max` in the config still caps how many are live at once, with no
restart.

A config may list `accounts.pool` instead, in preference order: the 0.5-era
named accounts (`RUNNER` … `RUNNER7`, still on the default allowlist), which
replace the generated pool while they are listed. A paused run comes back only
on its own account, and one whose account is no longer in the pool is listed
"not in the account pool — resume by hand". So a deployment with paused
characters on the named accounts keeps listing them until those runs are done.
The reserved accounts are as they were: `SMOKE*`, `PROBE` and the preflight
gate's are never in the pool, and a `POOLnn` name is never listed, pinned by
an enabled job, or a gate account.

**The eval pool.** With worlds on, the chart also makes `EVAL01` … `EVALnn`
(`worlds.pool.size`, default 10, at most 99): the bootstrap Job creates them
the same way, and the config-reading pods get `WRATHBENCH_EVAL_POOL_SIZE`.
They are on no allowlist of the long-lived world's: an eval world's allowlist
is its attempt's accounts. So growing the pool is a values change and an
upgrade, with no worldserver restart. A party campaign with `accounts:
"evals"` takes five per attempt: none a run without a verdict holds, and none
another party drew this tick and is starting. A party or a policy pick that
does not start (held on its credential, gated) gives its draw back in the
same tick, so it never holds the pool against the ones behind it. An eval account is never pinned, listed in
`accounts.pool`, or a gate's. Solo scored and probing attempts still draw from
the generated pool above, on a world of their own while worlds are on.

On the quickstart, compose cannot loop: `x-pool-size` in `infra/compose.yml`
(4) sizes bootstrap and the services, and the worldserver's allowlist lists
`POOL01` … `POOL04` by hand. Change the two together and recreate the
worldserver.

### Secrets

Never argv. On the cluster every key is a key of the env Secret
(`envSecretName`, `wrathbench-env`), which the cluster repo generates from
`.env`; the chart hands each pod only the keys it names (`modelKeys` and
`templates/_helpers.tpl`), never the whole Secret, so a new provider key is a
`modelKeys` line plus the key in the Secret — a second key of a provider
(`OPENROUTER_KEY_2`, `CLAUDE_CODE_OAUTH_TOKEN_2`) included, which reaches no
pod until it is named there ("Credentials"). On the quickstart Bun loads
`/wrathbench/.env` inside the container, in the supervisor and again in every
child. A claude-code job needs the token of the credential it was placed on
(`claude setup-token`): `CLAUDE_CODE_OAUTH_TOKEN`, or
`CLAUDE_CODE_OAUTH_TOKEN_2` for the second subscription. Without it the roster
refuses the episode with a `launch-failed` row naming that variable. A
credential's row holds only its secret's variable NAME; a value set from the
browser lives sealed in the store's own table (below).

#### Secrets set from the browser

A model key or a Claude token may instead be set on the admin page's
Providers section, or with `bun wb config secrets set <NAME>` (the value on
stdin, never argv), and is then kept in the config store, sealed
(`runner/src/store-secrets.ts`; operator decision, 2026-11-12, over a SOPS
PR to GitOps or an app-owned Secret):

- **Where it lives.** The `config_secrets` table of `config.sqlite`, one row
  per variable NAME (`OPENROUTER_KEY`, `CLAUDE_CODE_OAUTH_TOKEN_2`), as
  AES-256-GCM ciphertext with the name bound in, so a row moved to another
  name or a changed byte does not open. Only a token's or a key's variable
  that a credential names may be set, never a Codex home and never an
  arbitrary variable. Not a config row: `export`, `get`, `/api/config` and
  every reader of the config never see one, not even as ciphertext. A copy of
  the sqlite file carries ciphertext that is useless without the key.
- **The history.** Each set, rotation and clear is a `secrets/<NAME>` line in
  `config_audit` with when, the path, any note, and an 8-hex HMAC fingerprint
  keyed by the store key, enough to tell two values apart and nothing else.
- **Precedence.** A stored secret wins over the env Secret's value for that
  variable; with none, the environment's stands as before. It is read at
  each use: every launch (a child episode gets it in its environment, a run
  pod the sealed row, below), and every supervisor tick (health, the
  OpenCode Go usage reader), so a new one applies to the next launch with no
  restart and no `modelKeys` line. `clear` puts the environment's back.
- **Fail closed.** A stored secret that does not open (another key, a changed
  byte, no key in the pod) makes its variable unset, never the environment's
  value: a launch that needs it is refused with the reason, and the
  credential's health reads `secret-missing` with it.
- **Run pods.** The pod spec never holds the value: the launcher drops the
  Secret's reference for that variable and hands the pod the sealed row as
  `WRATHBENCH_SEALED_SECRET`, with the store key's reference kept for that
  pod only, and run.ts opens it before anything reads its environment, then
  drops both. The key stays in the pod's initial environment (PID 1's and
  run.ts's `/proc/<pid>/environ`), which nothing a model drives can read: the
  snippet sandbox's Landlock ruleset refuses every other process's `/proc`
  entry (`runner/test/sandbox-secrets.test.ts` plants it there), the Claude
  and pi CLIs run with no built-in tools, and a codex pod is never handed
  one. A run pod mounts no config store, so the key there opens only the row
  it was handed. An arm image that predates this, or a harness that is not this
  repository, cannot open it: keep that credential's key in the Secret, or
  clear the stored one, while such an arm runs.
- **The store key.** `WRATHBENCH_STORE_KEY`, 32 random bytes (`openssl rand
  -hex 32`), a key of the env Secret, which the chart hands, optional, to the
  fleet and runner pods, the admin viewer and the run-pod template. Without
  it, setting a secret is refused with the reason and everything else works
  as before; it is never on a page, in a log or in an API answer.
- **Rotating a secret** is setting it again; the audit line's fingerprint
  changes. **Rotating the store key**: change it in the Secret and restart
  the pods that carry it; every stored secret then reads as sealed under
  another key (`bun wb config secrets list` names them) until set again, and
  until then their launches are refused. **A lost store key** is the same:
  nothing else in the store depends on it, so set each secret again, or
  clear it to fall back to the Secret's.
- **Hand launches.** `bun wb run episode` runs run.ts directly in the runner
  pod, which reads only its environment: a key kept only in the store does
  not reach it. Launch through a roster (`./infra/run-roster.sh`), or keep
  that key in the Secret too.
- **Who can set one.** Whoever reaches the admin viewer, which has no login
  ("The admin interface"). The viewer holds the key so it can seal, which
  means the LAN-reachable process could open what it seals; it never does,
  and no route reads one back.

**Moving a SOPS model key into the store** is optional, per key: set it on
the page (or `printf %s "$KEY" | bun wb config secrets set OPENROUTER_KEY`),
check the credential reads `stored` and its next run starts, then remove it
from SOPS and from `modelKeys` in a later release if nothing else needs it.
Bootstrap secrets stay in SOPS: the
database passwords, the module secret, the store key itself, image pull
credentials, the publisher's bucket pair and anything a pod needs before the
store is readable.

Database clients follow the same rule: `mysql`, `mysqladmin` and `mysqldump`
take the password as `MYSQL_PWD` and `clickhouse-client` as
`CLICKHOUSE_PASSWORD`, never as `-p`/`--password`.

Where a secret may travel from the runner is fixed in code, not config:

- A provider key goes only to its own provider's host (`KEY_PROVIDERS` in
  `runner/src/providers.ts`; the self-hosted key only to the deployment's
  `WRATHBENCH_LOCAL_MODEL_HOSTS`).
- No child inherits the runner's environment: the snippet child gets a named
  list (`sandboxChildEnv`), and each CLI driver an allowlist of its own
  (`childEnv` in `adapter-claude.ts` and `adapter-codex.ts`), the plumbing a
  process needs plus the one credential it bills.
- The per-run session secret the child authenticates with is registered for
  redaction the moment it is leased: a snippet that prints its environment
  writes `[redacted]` into the trajectory, the sandbox host scrubs it from the
  child's stdout and stderr, and every tool result and context message is
  scrubbed before it is sent, so the model and the CLIs' own session files
  carry `[redacted]` too (runner/README.md, "The sandbox", says what no scrub
  catches).
- A run pod gets only the module secret and its driver's one credential ("Run
  pods"), sealed when the store holds it.
- The store key reaches no child: the launcher strips it from an episode's
  environment, and run.ts drops it before anything reads its own.

**The images are private.** Every pod built from WrathBench's images pulls
with a Secret the cluster owns, named in the chart's `imagePullSecrets` value;
the chart never holds the credential. The MySQL and ClickHouse pods pull
upstream public images and carry none. Run pods add
`runPods.imagePullSecrets` for a repository that Secret cannot pull.
`runPods.allowedImages` defaults to `<image.registry>/wrathbench-runner`, so a
registry move moves the allow-list with it.

`WRATHBENCH_MODULE_SECRET` is the module's **port secret**
(wrath-mcp/module/PROTOCOL.md, "Authentication"). Every request to the
worldserver's control port, `GET /health` included, must carry it (or a
session secret leased with it) as `Authorization: Bearer`, and a module
started without one, or with one shorter than 32 characters, refuses to
listen and says so at ERROR in its log. Generate it once with `openssl rand
-hex 32` and put it in `.env`; it is the only place it lives. Who reads it:

- the **runner and fleet**: the run host presents it for hygiene, `/health`
  and `POST /lease`, then hands the snippet child only the per-run session
  secret the lease returned. The child's environment never carries the port
  secret: a snippet that could read it could list and delete on any account;
- the **smokes** (`infra/smoke/lib/auth.ts`), exec'd in the runner container,
  and the deploy script's `/health` probes, which run there too;
- the **worldserver**, as `AC_WRATH_BENCH_SECRET`. On the cluster the chart
  takes it from the `WRATHBENCH_MODULE_SECRET` key of the env Secret. On the
  quickstart compose interpolates it, and with `infra/` as its project
  directory it reads the repo-root `.env` only when told to: `--env-file .env`
  on every `up` (`infra/README.md`). An `up` without it ships an empty secret
  and the module refuses to listen.

An operator's loopback probe inside the worldserver container needs the
header too, and the image has neither curl nor wget: `bun wb server health`
(`infra/module-health.sh`) does it with perl and prints the full census
(`sessions`, drops by opcode). A probe from anywhere else, the runner
container included, gets liveness with the counters zeroed.

Rotating it is a deploy window: the worldserver and everything that presents
the secret must change together, and a process reads it once, at start. On the
cluster that is the env Secret, then the worldserver and every pod carrying
the key restart onto it with the fleet drained. On the quickstart stack it is
`.env`, then `down` and `up` again with `--env-file .env`.

### Network policy

The chart can put NetworkPolicies on the pods that run model-driven code: the
fleet pod and the run pods. Each gets an egress allow-list and no ingress. The
viewer, publisher, collector and the log-retention CronJob get egress
allow-lists too; log-retention's is DNS and the module on 8086, for the
`/health` its pass reads. The switch is
`networkPolicy.enabled`, off by default. `templates/networkpolicy.yaml`
says what each policy admits and why. A module proposer pod gets its own: DNS
and the TCP 443 rule below, and nothing else. In short, the fleet and run pods may
reach:

- the module on 8086;
- cluster DNS;
- TCP 443 anywhere outside the private, CGNAT and link-local ranges, for the
  model APIs and the CLIs' own endpoints;
- the self-hosted model servers in `localModelHosts`, each of which must then
  be written as IPv4:port.

Only the fleet may reach the Kubernetes API, for the run-pod launcher, and
MySQL, which it writes directly with `worlds` on (each world's realm row and
schema) and with `staging` on (the party stager), and for a gate smoke that
stages a fixture (none does today). Neither may reach ClickHouse, the viewer
or any other address on the LAN.

**Turning it on is a release step of its own.** Ship the chart first, with the
switch off, which changes nothing. Then set the values in a separate GitOps
commit: a chart change and the values that depend on it can otherwise land in
either order. The values:

```
networkPolicy:
  enabled: true
  kubeApi:            # kubectl get svc kubernetes -n default; and its EndpointSlice
    - { cidr: <service ClusterIP>/32, port: 443 }
    - { cidr: <apiserver address>/32, port: 6443 }
```

A missing `kubeApi`, or a `localModelHosts` entry that is not IPv4:port, fails
the render rather than producing a policy that silently drops traffic. A
dropped connection does not fail fast: it hangs until its own timeout. So turn
the policies on with the fleet quiet, and check the result before resuming:

```
bun wb fleet drain                   # switch set, every run parked, fleet at 0
#  ...the values commit lands; `kubectl -n wrathbench get networkpolicy` lists seven (one more each with staging and worlds on)
kubectl -n wrathbench scale deploy/wrathbench-fleet --replicas=1   # if the upgrade has not; it comes up paused
kubectl -n wrathbench exec deploy/wrathbench-fleet -- bun -e '
for (const u of ["http://worldserver:8086/health", "https://openrouter.ai/api/v1/models",
  "http://<localModelHost>/v1/models", "https://kubernetes.default.svc/version",
  "http://wrathbench-clickhouse:8123/ping", "http://wrathbench-viewer:8090/api/info"])
  await fetch(u, { signal: AbortSignal.timeout(5000), tls: { rejectUnauthorized: false } })
    .then((r) => console.log(r.status, u), (e) => console.log(e.name, u));'
bun wb fleet resume
```

Every line but the last two should print an HTTP status: any status means the
connection was made. ClickHouse and the viewer should print `TimeoutError`.
Resume as soon as it passes. After the resume, watch these with the fleet
live:

- the next preflight gate pass, and the next `bun wb smoke suite` (kill-credit's
  fixture staging uses MySQL from the runner pod);
- with `worlds` on, the first world created and ended, and with `staging` on,
  the first staged launch: both write MySQL from the fleet pod;
- the next log-retention pass: its log says `server start unknown` if it could
  not reach `/health`;
- each driver's first episode, through its first model call and first module
  call;
- the first run pod.

To roll back, set the switch off again. The policies are deleted and nothing
else changes.

### Party staging

The Deadmines eval (`docs/proposals/GROUP-PLAY.md`) runs on five staged
characters, put into their loadouts by `infra/fixtures/stage-party.ts`.
Gear is the one thing SQL cannot stage guid-safely, so it goes through the
worldserver's SOAP console as `.additem` on an admin account, STAGER. SOAP is
off until the chart's `staging` switch turns it on. The switch also does
these things, and nothing else:

- binds SOAP to the worldserver pod's own address, and adds 7878 to the
  ClusterIP Service;
- admits 7878 only from the fleet and runner pods, through an ingress policy on
  the worldserver, and adds the matching rule to the fleet's egress when the
  egress policies are on;
- adds PARTY1 to PARTY6 to the module's allowlist (STAGER is never on it, and
  the chart refuses to render it there);
- gives the fleet and runner pods the SOAP URL and STAGER's password. Run
  pods get neither, and `infra/run-pod.ts` refuses any SOAP or STAGER
  variable outright;
- mounts the data volume's `characters` subPath in the worldserver too, and
  sets `PlayerDump.DisallowPaths` to 0, so the character archive's `.pdump`
  can name a file the runner pod also sees ("Backing up and moving a
  character").

The compose quickstart keeps SOAP off.

**Turning it on** takes one deploy window, because SOAP, the allowlist and
the module are all read when the worldserver is recreated. Everything after
the window runs with the fleet live: PARTY1–PARTY6 are not in the pool and
on no job until a party campaign is enabled, and neither the gate nor the
suite touches them.

1. Before the window, with the server up, run
   `bun wb accounts ensure PARTY1 PARTY2 PARTY3 PARTY4 PARTY5 PARTY6`. A party
   takes the first five; PARTY6 is `arena-match`'s sixth and on no campaign.
2. Pick STAGER's password: at most 16 characters, and there is no default. Put
   it into the env Secret as `WRATHBENCH_STAGER_PASSWORD`, the way every
   other key gets there, and never in this repository. The key has to be in
   the Secret before the pods start: the reference is optional, so a pod
   started without the key carries it empty until it restarts.
3. The values commit: `staging: { enabled: true }`. Then run the window as
   usual (`bun wb release run`); the fleet resumes when the gate passes.
4. After the resume, with no party campaign enabled yet, run these in this
   order:
   - `read -rs P && printf '%s\n' "$P" | bun wb accounts stager` creates STAGER
     with gmlevel 3, using the password from step 2.
   - `bun wb smoke deadmines-entry` checks the mine's mesh and the portal, on
     PROBE.
   - `bun wb smoke party-entry` stages a party, walks it into map 36 together,
     checks that it is one instance, and deletes the characters.
     `--scenario silverpine-keep` or `--scenario stormwind-stockade` runs the
     same entry for Shadowfang Keep (level 20) or the Stockade (level 24),
     on demand only: neither is in the suite or the gate.
   - `bun wb smoke party-staging` stages the party, checks every member at
     login, and deletes the characters. It takes the same `--scenario`, and
     checks each member at that scenario's level: at 24 the talents and key
     spells of `LEVEL_EXTENSIONS`, no point unspent, and at any level each
     talent's spell in the login spellbook. A `--keep` and its
     `--recheck` take the same `--scenario`.
   - Both take `--scenario dustwallow-lair`: Onyxia's Lair's raid of ten at
     80, converted to a raid at staging, checked inside a raid map and out
     again on map 1. It needs ten accounts the module admits: EVAL01..EVAL10
     by default (a world's allowlist carries them, the shared world's does
     not), or ten named in `MODULE_PARTY_ACCOUNTS` (`bun wb --env
     MODULE_PARTY_ACCOUNTS=… smoke party-staging …`); and a stack release that
     allows `CMSG_GROUP_RAID_CONVERT`. On demand only.
   - `bun wb smoke arena-match` stages an arena match's two sides, a frost
     mage, a discipline priest and a rogue each in the same level-80 arena
     loadouts, by the arena battlemaster in Gadgetzan, and takes them through
     3v3 skirmishes: an invitation declined, all six queueing alone and one
     side walking out, and a fight to the end with its scoreboard. It needs
     six accounts the module admits, PARTY1..PARTY6 by default, or six
     named in `MODULE_PARTY_ACCOUNTS`; and a stack release with the arena opcodes. On
     demand only, about ten minutes.
   - Both take every instance the generator registered
     (docs/EPISODES.md, "Defining a dungeon"). The `--scenario` names are the
     registry entries' `staged`. A five-player one stages the five-member
     party at the entry's level (80, or a classic or Burning Crusade
     instance's bracket) on PARTY1..PARTY5 and forms a party. A raid stages
     ten on EVAL01..EVAL10, as `dustwallow-lair` does. Run both smokes on
     each scenario before you publish its probe. The generator placed the
     spots on the navmesh floor where the way out lands a party, but only the
     smokes show that a member logs in standing there, that one move of the
     door's centre walks in, and that the door admits the group. The walk
     out moves to the exit trigger's centre and, when that ends
     `path_incomplete`, to the `reachedPos` it names, as an agent would:
     several exits' centres (Razorfen Downs', the Sunken Temple's) stand on
     a mesh island past the module's 7y, with the reachable floor inside the
     trigger. Where the
     scenario carries keys the staging fails unless the leader's saved
     inventory holds them. `plaguelands-main-gate` (Stratholme's main gate)
     has no way out of its own: its spots stand between the gate's two
     triggers and its `exit` is the service entrance's, so `party-entry`'s
     walk out is expected to fail there; check that it walks in.
5. While a party campaign is enabled, run `deadmines-entry` after any release
   that touches the module, on PROBE with the fleet live.

To turn it off, set `staging.enabled` back to false in another window. The
policy, the port and the env go away. The PARTY and STAGER accounts stay in
auth, where they are harmless.

**Restaging** happens before each fresh party launch, never on a resume. The
roster runs `bun infra/fixtures/stage-party.ts --request -` with one request
on stdin (`infra/party-stager.ts` holds the contract): the party id,
campaign, version, scenario and level, and per member the member id, role
word, race, class, character name, account and run id. The first member
leads. A member's account is PARTY1–PARTY6, or one the attempt drew from the
eval pool (`EVAL01`…); the stager refuses any other before touching anything,
so a pool, tenant, runner or smoke account is never staged. The definition names the characters and the stager creates them under
those names. Each member wears the loadout of its race and class
(`infra/fixtures/loadouts.ts`): a Human Warrior tank, a Dwarf Priest healer,
and as damage a Human Mage, a Human Rogue and a Dwarf Paladin, so no pet is
ever staged. The request's level is the definition's `start.level`: 20, or
24, which is the same loadout with the trainer's spells to 24 and four more
talent points in each role's tree (`LEVEL_EXTENSIONS`, which says what each
buys and why); the level-20 loadouts are untouched by it, so the scored
Deadmines groups' staging hash does not move. A talent that is an ability
(`spellbook` on the pick: Last Stand, Icy Veins, Seal of Command at 20 and 24,
and the raid loadouts' active talents) is also written as the spell row a
client's learned talent leaves, at the active spec's mask; without it the
talent's points load but the ability is not in the spellbook and cannot be
cast. Each member stands on its own
spot of the scenario (`partySpots`): `moonbrook-mine` for the Deadmines,
`silverpine-keep` outside Shadowfang Keep and `stormwind-stockade` above the
Stockade's door, five spots each, and the generated scenarios beside every
generated instance (`infra/fixtures/scenarios/`). A member of any other race
and class, a level other than 20 or 24 (or 80 for a member that names its
spec), or a party larger than its scenario's spots is refused before
anything is touched.

A raid is staged the same way at 80, with ten members. Each member names its
talent tree (`spec` in the definition and the request), which picks its
loadout with its class (`infra/fixtures/raid-loadouts.ts`: two tanks, three
healers, five damage in item level 226-232 gear, the tier Onyxia is tuned
for, enchanted, gemmed and glyphed, with 1000 gold and reagents, food,
potions and flasks for many wipes). Each also rides and flies as a level-80
character does, because some doors stand off the ground (Naxxramas over
Dragonblight) and a wipe sends everyone to a graveyard below
(`infra/fixtures/riding.ts`): Artisan Riding with the ranks before it,
riding 300, Cold Weather Flying, a Swift Blue Gryphon and the race's epic
ground mount, each a learned spell, the riding skill its own row written
after the level cap. A party of five at 80, which a
five-player instance's probe stages, wears the raid loadouts of the level-20
party's five classes (protection warrior leading, holy priest, frost mage,
combat rogue, retribution paladin; `PARTY80_LOADOUT_IDS`) with the same kit,
and is formed as a party. A party above five is taken only on a
scenario outside a raid that large (`dustwallow-lair`, ten spots outside
Onyxia's Lair), never on a group's. Four steps differ from a group's. A raid
set does not fit a fresh backpack, so each member's four bags are stored and
worn in a login of their own before the gear. Once the gear is worn, still
offline, each enchanted or socketed piece gets the `item_instance`
enchantments a client's enchanting and socketing leave; the glyphs are the
one `character_glyphs` row a client's glyphing leaves, and a weapon skill the
class does not start with (the Combat rogue's One-Handed Swords) is written
at the level's cap with its spell. Trainer ranks past a talent the build does
not take are dropped. After the first member accepts, the leader converts the group to a
raid with `CMSG_GROUP_RAID_CONVERT`, because the door admits only a raid
group, and then invites the rest. The raid is 10-player normal: a fresh
leader's default, which the group takes when it is created. A module whose
raw allowlist lacks that opcode fails the staging at the group step (exit 1,
`the module refused CMSG_GROUP_RAID_CONVERT`), after every member is staged
and before anything launches. A raid campaign therefore waits for the stack
release that allows it. Its ten accounts come from the eval pool, so the
chart's `worlds.pool.size` must cover ten plus any other party drawing at
the same time. The script exits 0 when the party is
staged and formed with no session open, and its last stdout line is then
`{"ok":true,"detail":…}`. Otherwise the reason is the last line on stderr:
exit 1 for a staging that failed, 2 for a refused request. If a member does
not wear its loadout at login, the loader refused an item and mailed it, and
the stager says so.

The same five are also staged at the levelling brackets, 30, 35, 40, 45, 50,
55, 60, 65, 70 and 75, for the classic and Burning Crusade dungeons
(`infra/fixtures/bracket-loadouts.ts`); a bracket level is taken as 20 and 24
are, and a level between brackets is refused. A bracket member is keyed by
class at the request's level, so the level-20 party definition staged at 55
is the level-55 party; it may name its spec, which must be its build's. Each
one is its class's raid build cut to the level (Protection warrior, Holy
priest, Frost mage, Combat rogue, Retribution paladin, the first `level - 9`
points in an order legal at every point), the trainer's spells to the level
with ranks past an untaken talent dropped as a raid's are, the class quests'
spells from their quest's level, and greens and blues a player a few levels
below would wear, with food, drink, potions, poisons and reagents of the
level and `100 × level²` copper. At 70 and 75 a member also rides, for the
Tempest Keep doors floating over Netherstorm: Expert Riding (riding 225), a
Golden Gryphon and its race's epic ground mount, and no Cold Weather Flying,
which the trainer teaches at 77. Bags go on in a round of their own as a
raid's do. The gear, key spells and supplies are generated offline and
committed (`infra/fixtures/bracket-data.ts`); regenerate them, after a core
pin change for instance, from the repository root with the core and client
data where they are:

```sh
bun infra/fixtures/gen-bracket-loadouts.ts --core deps/azerothcore --dbc data/client/dbc
```

A second run is a no-op diff. The party smokes stage and check a bracket's
five as they do any party, on any classic or Burning Crusade instance's
scenario (docs/EPISODES.md, "Defining a dungeon"). A scenario's keys
(`Scenario.keys`, a door on the dungeon's route) go to the leader with its
supplies and are read back off the saved inventory. The rogue's Lockpicking
is, by the core's code, not raised with the level: the skill row appears
only when Pick Lock loads at the next login (`Player::addSpell`), after the
offline write that raises skills to the level's cap, so it starts low; no
smoke reads it yet. The staged keys, not lockpicking, open the routes'
locked doors.

A fresh launch never takes a run id already on disk: its stem is numbered
(`-a<n>`) past every run there, of any version, and it never resumes the day's
roster file (`--resume-roster` is for a paused party only). A new version
counts its own attempts against `maxAttemptsPerCell` from nothing. Once an
attempt's roster exits, the campaign's tally alone decides whether the square
launches again. A solo probe square's same-day retry is numbered the same
way, but its exited roster still waits for a disable and re-enable, or a
supervisor restart.

By hand, in the runner pod:

```
bun infra/fixtures/stage-party.ts --example | bun infra/fixtures/stage-party.ts --request -
```

This stages the default party: PARTY1 to PARTY5, one of each loadout, named
from the account (`Tankpartyb` on PARTY1). The smokes use the same request.
**Every staging deletes every character on the party accounts, so never run
one while a party run holds those accounts.** Each party smoke takes about
three minutes end to end, which is why they never run in a hold.

### Hosted mode's freeplay world

Hosted mode (wrath-mcp's `docs/ARCHITECTURE.md`, "Hosted") lets invited people
drive characters through a hosted gateway, on the long-lived `worldserver`
(the freeplay world) and never on a world per eval. The chart's `hosted`
block, off by default, prepares that world; the gateway and its workers are
not in the chart yet. On, it:

- sets the freeplay world's module io threads to 8 and its per-lease caps,
  20 requests a second with a burst of 40 (wrath-mcp `module/PROTOCOL.md`,
  "Limits"). World pods keep `worldserver.threads` and no cap. The caps are
  read only by a module that has them; an older one ignores the keys;
- gives the world pods a port secret of their own, the env Secret's
  `WRATHBENCH_WORLDS_MODULE_SECRET` (`hosted.worldsSecretKey`), so the
  freeplay world's `WRATHBENCH_MODULE_SECRET`, which the gateway will hold,
  opens no eval's world. Generate it as the other (`openssl rand -hex 32`),
  never as a copy of it. Only the fleet pod carries both, as
  `WRATHBENCH_WORLDS_MODULE_SECRET` beside the old name;
- creates the tenant pool, `TENANT01` … `TENANTnn` (`hosted.tenants.size`,
  default 20, `infra/tenant-accounts.ts`), in the bootstrap Job, each with a
  random password nobody is shown and no account access, and appends it to
  the freeplay world's allowlist. No pod that reads the fleet config is told
  of it, and a tenant's name is refused by `bun wb accounts ensure`, by the
  fleet config (`accounts.pool`, a job's `account`, the preflight gate's,
  and so every store write), by a campaign row, and by a run's own config;
- renders the `wrathbench-hosted` ConfigMap: `reserved-accounts`, every other
  name on the freeplay world's allowlist, which is every account the
  operator's own sessions can lease there, in the form `grants reserve`
  takes; and `tenant-accounts`.

**The caps apply to the operator's sessions too.** The port secret is exempt,
but a run's sandbox and the smokes hold lease secrets, so freeplay streams and
smokes on the freeplay world are held to the same rate.

**Evals must not play on it.** The chart refuses `hosted` with the evals
group on and `worlds` off, and the fleet setting `policy.worlds` must be
`evals` before a gateway is live: a scored or probing episode on the freeplay
world would play under the caps, beside the tenants, and behind the
gateway's secret.

**Turning it on** takes one deploy window, since the threads, the caps and
the allowlist are read when the worldserver starts:

1. Put `WRATHBENCH_WORLDS_MODULE_SECRET` into the env Secret
   (`openssl rand -hex 32`, never a copy of `WRATHBENCH_MODULE_SECRET`).
2. The values commit: `hosted: { enabled: true }`, with `worlds` on. Then run
   the window as usual (`bun wb release run`).
3. Set `policy.worlds` to `evals` before any gateway is live.

### Camera

The camera follows a run's character and keeps frames and the run's one
video under the run's `camera/` (`docs/ARCHITECTURE.md`, "Camera"). It ships dark behind the
chart's `camera` block. A camera is a pod of its own per filmed world
(`<release>-camera-<world>`), never a container in a world's pod: it can never
hold the shared worldserver or an eval world short of Ready, delay a world's
deletion, or stall a release's rollout. Turning the block on or off changes
the worldservers' env (the two GM settings below), so it is a deploy window
like any worldserver change ("Updating the live fleet").

**Enable.** Four things first, then the block:

1. The client's 3.3.5a `Data` folder on a PVC in the namespace, at the
   claim's `Data/` (the speech and backup MPQs can be left out: the camera
   has no sound). Blizzard-derived, so it is copied in by hand from the
   operator's machine and never baked into an image:
   a throwaway pod that mounts the claim (scheduled by `nodeSelector`, not
   `nodeName`, or a `WaitForFirstConsumer` claim never binds), then
   `tar -c … Data | kubectl exec -i <pod> -- tar -x -C /client`.
2. The camera client image in the private registry.
3. The `CAMERA` GM account, and its password in the env Secret under
   `camera.passwordKey` (`WRATHBENCH_CAMERA_PASSWORD`), the same password:

   ```
   read -rs P && printf '%s\n' "$P" | bun wb accounts camera
   ```

4. The renderer. `gpu` claims one `devic.es/dri` per camera through the
   node's device plugin, so `maxConcurrent` is at most the free claims:
   about 0.25 core and 3 GiB on the reference node's Intel Iris Xe at 5 fps.
   `software` renders on the CPU (Mesa's lavapipe) and claims none: about one
   core and 3 GiB at 2 fps. Size either against the namespace quota.

```yaml
camera:
  enabled: true
  image: <registry>/wrathbench-camera:<tag>
  renderer: gpu
  maxConcurrent: 2
  frameKeepHours: 24
  restartMinutes: 60
  mallocArenaMax: 2
  clientData:
    claimName: <the PVC>
```

**What runs.** With the block on:

- every worldserver gets `GM.LoginState = 1` and `GM.Visible = 0`: a GM
  enters the world in GM mode and invisible. The harness accounts are not GMs
  and are untouched; the operator's `SPECTATOR` now enters invisible too
  (`.gm visible on` shows it);
- the fleet keeps the shared world's camera, `<release>-camera-shared`, owned
  by the fleet pod, and puts it back within a minute if it goes. It follows
  the newest live freeplay character;
- the world launcher starts a world per eval's camera, `<release>-camera-<id>`,
  once the world answers ready and a slot is free: `maxConcurrent` cameras in
  all, one slot always held for the shared world's, so `maxConcurrent: 1` is
  the shared camera alone. It is owned by the world's pod and goes after it;
  its director keeps the frames its ring holds in its 30 s grace. A camera
  the quota or the node refuses is skipped and the world is unaffected;
- the runner labels each filmed run `camera: true` in meta.json on its next
  rewrite (a pause or the verdict); a camera never writes a live run's
  meta.json;
- a CronJob, `<release>-camera-sweep`, runs `infra/camera/sweep.ts` every ten
  minutes whatever camera is up: it assembles the video of any filmed run with
  no live owner whose frames are newer than its video, a live run's at most
  hourly, and any run whose `clips.json` is of an older layout; and it deletes
  still frames `camera.frameKeepHours` (24) after the assembly that covers
  them (a live run's that long after they were taken), never a frame of the
  open part before the run has ended. The video is one per run, in parts of at
  most six hours of play: a closed part is kept as it is and never encoded
  again, and each assembly re-encodes only the open part, so a freeplay
  character filmed for days costs one part's encode and upload an hour. An
  older layout's `timelapse` and `event-*` clips are removed by the first
  assembly in the new one.

**Disk.** Frames go on the data PVC beside the runs. A camera takes about
1.3 GB a day of interval frames, and up to about 2.5 GB in a day full of
events (the live proof: 30 MB in 17 minutes). With `frameKeepHours: 24` and
the open part's frames (up to six hours) held until it closes, that is at
most about 2 to 3.5 GB a camera on disk at once, plus its video (a few MB an
hour of play). Size `maxConcurrent` against the PVC's free space.

**Quota.** Each camera pod requests about 3.25 GiB of memory and 0.3 CPU
(`gpu`); the sweep's pod 256 MiB while it runs. A camera that does not fit is
not started, and the shared one is retried every minute.

**Memory.** The client's heap grows with the ground it streams and is not given
back: about 0.6 to 1.4 GiB an hour on the move, flat while idle or over ground
it has already loaded, on top of about 1.3 GiB of GPU buffers the cgroup also
counts. Left alone it reaches the 5 GiB limit in 1.3 to 1.9 hours and the
`camera` container is OOMKilled (the director survives and takes the client
back in). Two settings work against it:

- `camera.restartMinutes` (60; 0 is off): after that long in the world the
  director restarts the client itself, at a moment no event is being filmed
  (no event's burst still in its ring) or while idle. It logs
  `scheduled restart: the client has been in the world N min …`, then the
  usual way back in; one costs about 40 s of footage. A restart with that
  line before it is this, not a crash; an OOM shows as the `camera`
  container's `OOMKilled` last state and no such line.
- `camera.mallocArenaMax` (2; 0 leaves glibc's default): most of the heap sits
  in glibc's per-thread malloc arenas, which keep what they free.

Whether the arena cap alone flattens the growth is to be measured on the fleet
(`kubectl top pod … --containers` on a camera following a moving run, over a
few hours); if it does, the restart interval can be lengthened.

**Disable.** `camera.enabled: false` and a release. The fleet then starts no
camera and, within a minute of reading the template without one, deletes
every camera pod left up, the shared one and the worlds' (`camera ... removed:
the camera is off` in its log), each with its 30 s grace to keep its frames.
Frames and video already written stay with their runs.

**Troubleshoot.** A camera pod's two containers are `camera` (the client) and
`camera-director`:

```
kubectl -n <ns> get pods -l app.kubernetes.io/component=camera
kubectl -n <ns> logs <release>-camera-shared -c camera-director --tail=50
kubectl -n <ns> logs <release>-camera-<id> -c camera --tail=50
```

- `REFUSED: the camera entered the world without GM invisibility`: the world
  did not apply `GM.Visible = 0` (a worldserver from before the block, or a
  conf without the key). The camera logged out and stays out until its pod
  restarts; nothing else was sent. Fix the world first.
- `the client left the world while idle (…)` or `the client is not in the
  world; logging in again`: the client lost its session (its process fell
  over and came back, a worldserver restart). The director takes it back in
  on its own, through the same invisibility check, and logs `in the world,
  invisible, after N s out`. A crash shows in the client's log as a panic and
  `camera: client exited; starting again in 20 s`.
- `STUCK: the client has been out of the world for N min (<state>)`, every
  five minutes: it cannot get back in. The state says where it sits (`Login`
  is the account screen: check the authserver and the `CAMERA` password;
  `no answer from the client` is a client that is not up). Deleting the pod
  is safe: the fleet makes the shared one again within a minute, and a
  world's goes with its world.
- A quiet director log is idle: with nothing to follow it says `no live run
  on <world> to follow` once and `idle N min` every half hour.
- `skip: <name> not in view`: the subject is not streamed to the camera,
  usually a loading screen after a map change; it rejoins on its own.
- A camera pod `Pending`: no free `devic.es/dri` claim. No world waits on it.
- No adapter: the client's log names the Vulkan device it picked; `llvmpipe`
  on a `gpu` camera means the device was not visible in the container.
- `skip: a blank frame`: the client answered with a flat image, never kept.
  A run of them is a screen held black by a fade the client never lifted: a
  world per eval's camera makes a new character, whose first login plays its
  race's intro, and a stop sent before the intro starts leaves its fade at
  black. The director skips an intro only once it plays (`skipped the intro
  cinematic`), and after three minutes of the same blank frame (one size,
  byte for byte; a dark scene's frames vary) with the subject in view it logs
  the client out and in again, which clears any fade
  (`the screen is stuck; logging out and in again`). The renderer is not the
  cause; a frame from the client's own port shows it (`GET /screenshot` with
  the bearer in `/run/camera/token`, from the `camera-director` container).
- `login: refused (World(39), 0x27)` in the client's log: the world's realm
  row is missing or flagged offline, so the client was handed another realm.
  A world's row is the launcher's; a release no longer prunes it.
- No clips: the sweep makes them within ten minutes of a run's end
  (`kubectl -n <ns> logs job/…` of the newest `<release>-camera-sweep` job).
  By hand, in the runner pod: `bun infra/camera/assemble.ts
  data/runs/<run-id>` (idempotent), or `bun infra/camera/sweep.ts data/runs`.
- Is the camera ever in an agent's record? Search the run's trajectory and the
  module audit log of its session for the camera character's name and guid
  (counts only); expect zero. The session record is not a test: its writer
  drops every other player anyway.

### Harness version stamping

Every episode is stamped with a harness version. On the cluster it is the
image tag the chart passes (`WRATHBENCH_HARNESS_VERSION`, the `git describe`
the image was built at), and an episode running as its own pod on an arm's
image is stamped with that image's tag, never the fleet's ("Run pods"). On
the quickstart `run-roster` computes `git describe --tags --always --dirty` at
launch against the bind-mounted `.git` (on the host, `run-episode.sh` does),
so a dirty tree stamps `-dirty`.

## Public dashboard

The public site is **push-based**: a publisher on the lab renders the viewer's
own API to JSON on a timer and PUTs it to a bucket (R2 here; any S3-compatible
one, "Where it publishes, and how"), and the SPA is built a
second time to read that bucket instead of `/api`. No public request ever
reaches the lab. `docs/PUBLIC-DASHBOARD.md` is the design, the rejected
alternatives and what the site may carry; `infra/cloudflare/README.md` is how
to stand it up and verify it, step by step; this section is operating it once
it exists.

**The live viewer is private and operator-only, and is unsupported as an
Internet-facing service.** It stays on loopback, or on a LAN the operator has
explicitly opted in with `WRATHBENCH_VIEWER_LAN=1`. Public delivery is the
static snapshot path in this section and nothing else: never a port on the
viewer, the module or the MCP bridge, and never a tunnel to one.
`WRATHBENCH_VIEWER_PUBLIC=1` exists so the snapshot renderer can call the
handle in-process; it is not an exposure plan.

The publisher's key pair (`S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`) lives
in the `wrathbench-env` cluster secret, and in `.env` for a hand-run pass or the
tile upload; the deploy token (`WRATHBENCH_CF_DEPLOY_TOKEN`) lives in `.env`
alone. Neither can do the other's job.

### First publish, by hand

On the cluster the publisher is the chart's `publisher` Deployment
(`publisher.enabled`), which runs `--loop` from its first boot; `bun wb inspect
publisher` shows what it last did. On the quickstart, `mkdir -p data/publish`
first — it is the publisher's only writable path and Docker would otherwise
create it as root. Then one pass:

```
docker compose -f infra/compose.yml run --rm --no-deps publisher \
  bun infra/publish-dashboard.ts --once
```

The chart's Deployment, compose's service and a hand pass take the same
variables, and they must stay in agreement:

| variable | value | why |
| --- | --- | --- |
| `WRATHBENCH_RUNS_DIR` | `data/runs` | the evidence record. The publisher only reads it, and opens a 0.5 run's `run.sqlite` read-only, but the mount is writable: a reader of a WAL-mode database creates and maps its `-wal` and `-shm` beside it (`runner/src/rundb.ts`) |
| `WRATHBENCH_CONFIG_DB` | the config store (the chart sets the PVC's path; unset under compose, where the default `data/config.sqlite` holds) | the store's roster names the models the pages label |
| `WRATHBENCH_PUBLISH_STATE` | `data/publish/state.json` | what was uploaded last, so a pass PUTs only what changed. Deleting it is the repair for a bad immutable object, and it also re-uploads every published trace segment in one pass: 288 a day for each character a trace recorded, which for a long freeplay fleet is tens of thousands of PUTs at once |
| `WRATHBENCH_PUBLISH_INTERVAL_MS` | `60000` in the script; the chart and compose set `300000` | `--loop` cadence. Five minutes is a cost choice against R2's class-A free tier, not a freshness one; the harness's own floor is 30–60s, so a faster push would buy little |
| `WRATHBENCH_PUBLISH_BATCH` | `8` | runs projected before the pass uploads them and drops the bodies. The pass's memory dial: measured peak RSS over a 1,016-run tree is 1.08 GB at 25, 0.78 GB at 8 and 0.59 GB at 1. Eight matches the per-run read pool's width |
| `WRATHBENCH_PUBLISH_FULL_RENDER_MS` | `21600000` (6 h) | the longest a cold run goes without being rendered in full. A pass skips a finished run whose inputs have not moved (docs/PUBLIC-DASHBOARD.md, "The publisher (lab side)"), and this bounds how stale anything the skip cannot see leaves its objects. `0` renders every run every pass |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | the publisher's key pair | `.env`, never argv |
| `S3_BUCKET` | `wrathbench-public` | the Secret's, or the chart's `publisher.target.bucket` |
| `S3_ENDPOINT` | `https://<account-id>.r2.cloudflarestorage.com` | the bucket's S3 API endpoint, not a public hostname: the Secret's, or `publisher.target.endpoint`. Unset is AWS's, from the region |
| `S3_REGION` | unset (Bun's `us-east-1`) | `publisher.target.region`; R2 takes `auto` |
| `WRATHBENCH_PUBLISH_VIRTUAL_HOSTED` | unset | `1` for an endpoint that names the bucket in its hostname (`publisher.target.virtualHostedStyle`) |
| `WRATHBENCH_PUBLISH_DELAY_MS` | `0` | how far the public view trails live play (`publisher.delayMs`) |
| `WRATHBENCH_PUBLISH_HISTORY` | unset | `0` publishes only the current view (`publisher.history: false`) |

The `S3_*` names are `Bun.S3Client`'s own, which is why they are not
spelled `WRATHBENCH_*`. `infra/publish-settings.ts` reads the target, delay
and history settings, and `infra/publish-dashboard.ts` the rest.

### Where it publishes, and how

Deployment config, in the chart's `publisher` block; every default is the
publisher as it was.

- **Target**: any S3-compatible bucket: R2, MinIO, Spaces or AWS. The key pair
  is always the Secret's. The endpoint and bucket are too unless
  `publisher.target` sets them, where they are plain values, since neither is
  a secret. With `networkPolicy` on, the publisher reaches only
  `networkPolicy.internet`, so a bucket on the LAN needs a rule of its own.
- **Delay** (`publisher.delayMs`): the public view trails live play. A pass's
  content-addressed objects go up at once, named by nothing yet; the keys a
  reader can reach without the manifest (`live.json`, `nearby.json`, the
  manifest and the trace windows) are held in the state file's `held` and
  written once the pass is that old, with its flip and prune recorded then.
  Nothing a held pass names is pruned before it is shown, and the social
  card waits with its pass. The public map is unaffected: its playhead is set
  from each snapshot's `generatedAt`, which is the render's. `live.json`
  carries the delay (`delayMs`, only when there is one), so the shell's
  staleness warning waits that much longer. The cost is a
  state file that carries the held passes' mutable bodies, and a site the
  delay plus one interval behind. Turning the delay off writes what is held,
  oldest first, before the next pass.
- **History** (`publisher.history`): `false` publishes only the current view:
  the runs that have not ended (live, or paused and coming back) and the
  aggregates over them. A run that ends is withheld and withdrawn like a run
  that is never published, so its objects leave the bucket. Fewer objects
  change a pass, which is what a bucket's writes are billed on.
- **Off**: `publisher.enabled: false`, or the viewer group off. Nothing is
  rendered, and nothing already in the bucket is touched.

Then read the bucket back before trusting the loop with it: `bun wb site
verify` (`infra/publish-accept.ts`) walks the whole generation, and `--base
https://wrathbench-data.shard.page` walks it again through the public
hostname, which also exercises the custom domain and the cache rules.

### Minimap tiles (a separate step, never automatic)

The snapshot loop uploads JSON only. Tiles go up by hand, from a checkout with
`data/minimap` populated by the extraction in `minimap/` and its bakes of the
zoomed-out levels and the art layer (`minimap/README.md`), and only when the
extraction has changed: the skip-unchanged check is a content hash kept in
`tiles/manifest.json` in the bucket, so a re-run with nothing new PUTs nothing.

```
bun wb site tiles --dry-run    # transcodes locally, then counts; uploads nothing
bun wb site tiles --upload
```

It uses the same `S3_*` credentials as the snapshot publisher
(`WRATHBENCH_MINIMAP_DIR` overrides the root) and uploads the served tree, not
the PNG masters: each pass first runs the transcode, which only re-encodes
what changed (`minimap/README.md`, "Served formats"). `bun wb site ship
--tiles` runs the same upload as part of a deploy. Two things go with it:

- `WRATHBENCH_TILES_BASE` in `.env`, without which the built site asks for
  nothing.
- After a re-extraction, a purge of the `/tiles/` prefix, since the keys are
  reused; otherwise the tiles cache rule's day has to pass. An upload ends by
  naming the maps whose art it changed: purge `/tiles/<map>/art/` for each
  (`infra/cloudflare/README.md`, steps 4 and 6).

### Start the loop, then deploy the SPA

On the cluster the loop is the Deployment, and `kubectl -n wrathbench logs -f
deploy/wrathbench-publisher` follows it. On the quickstart:

```
docker compose -f infra/compose.yml up -d --no-deps publisher
docker compose -f infra/compose.yml logs -f publisher
```

`--no-deps` for the same reason as the fleet. The service sits behind the
`publish` profile so a bare `up -d` cannot start a second publisher against
the same bucket. Stopping the publisher needs no drain: an interrupted pass
leaves the last manifest pointing at the last complete set.

The app is a separate deploy, and only ever a UI change, because data never
moves through it:

```
bun wb site ship
```

`infra/deploy-dashboard.sh` needs three names from `.env`:
`WRATHBENCH_SNAPSHOT_BASE` (`https://wrathbench-data.shard.page`),
`WRATHBENCH_PUBLIC_ORIGIN` (`https://wrathbench.shard.page`, which the card's
absolute `og:image` is built against) and `WRATHBENCH_CF_DEPLOY_TOKEN` (or a
`bunx wrangler login` in its place). The first two are hard failures if
unset: an empty snapshot base would quietly build the *private* bundle, which
on the public hostname polls `/api` forever. `WRATHBENCH_CF_ANALYTICS_TOKEN`
is optional: the public hostname's Web Analytics token, built in as
`VITE_CF_ANALYTICS_TOKEN`; unset, the site ships with no beacon.

### Verify

`infra/cloudflare/README.md`'s verify step is the check, the cache rule first
because it is the one misconfiguration that bills. Two readings belong to the
steady state:

- The staleness banner reads a plausible age: a few minutes (up to about six
  at the five-minute cadence), never hours and never negative. It reads only the last push, so hours means the publisher
  stopped, not that a cache is cold.
- A run detail page shows its published entries window and nothing more: no
  "load earlier", no live tail, no raw line. If a raw line ever renders, stop
  the publisher — the content boundary has a hole.

### Every Eval Ever export

`bun wb export eee` writes the scored ladders, `e90` and `e360`, as
[Every Eval Ever](https://github.com/evaleval/every_eval_ever) aggregate
records (schema 0.3.0, vendored at `infra/eee/eval.schema.json`). It reads the
same artifacts the public site does — `ladder-e90.json` and `ladder-e360.json`,
already through the public projection — and derives each record with the
ladder page's own code (`dashboard/src/lib/ladder.ts`), so the numbers are the
site's. Freeplay and probes have no scored ladder and are never read.

```
bun wb export eee --base https://wrathbench-data.shard.page   # the published generation, no credential
bun wb export eee --runs data/runs                            # rendered from a runs tree, as the publisher does
bun wb export eee --base … --series 0.5 --out data/eee/0.5 --bundle data/eee/0.5.json
```

One record per (series, episode, harness, model, effort, compaction window,
loop, `yield`, wiki),
over the runs the ladder ranks: no live, paused, lapsed or steered run, and no
scripted reference. Free runs are left out by default, as on the public site;
`--include-free` exports them too, and the coverage line counts what was left
out either way. Each record carries:

- the series as `eval_library.version`, and every exact harness version in
  the cell;
- the harness label as `agent_scaffold`, the effort, the run ids and `n`;
- `model_availability` (`open_weights`, `closed_weights` or `unknown`), from
  the model's `weights` in `infra/model-catalogue.json`, looked up at export
  time;
- the ladder's keys as results — `best_level` (with the xp within it, and the
  min, median and max level of the cell's runs) and `best_money` — plus the
  order between them. No milestone rung: the rungs are freeplay achievements
  and on no scored ladder (operator, 2026-11-15). A cell that recorded neither
  a level nor money is left out and counted.

No game text: no character, zone or map. Every
record is scanned as the publisher scans a body, and a finding writes nothing.
A run left out is counted on stdout with its reason: a flat model id the
catalogue cannot place has no developer EEE could file it under.

Output is the datastore's own layout, `<out>/data/wrathbench/<developer>/<model>/<uuid>.json`,
under `data/eee/<snapshot time>/` by default, and the file name is fixed by the
record's identity, so a re-export of a cell lands on the same file. EEE's
validator is a Python package: run it from a throwaway venv outside this
checkout, with Hugging Face's client offline, and from `<out>`, because it
checks each path's depth from `data/`.

```
uv venv /tmp/eee-venv && VIRTUAL_ENV=/tmp/eee-venv uv pip install every-eval-ever==0.3.0
cd <out> && HF_HUB_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1 /tmp/eee-venv/bin/python -I -m every_eval_ever validate 'data/wrathbench/*/*/*.json'
```

Exit 0 is clean, 2 is warnings only (which still block a merge there), 1 is an
error. The export submits nothing. Submitting is the operator's decision, made
on EEE's side: a pull request to the `evaleval/EEE_datastore` dataset on
Hugging Face carrying `data/wrathbench/`, titled `[Submission] …`, with the
coverage line from stdout. EEE also asks for the converter as an adapter in
its own repository and for the benchmark and metric ids in
`eval-card-registry`; model ids are not resolved against that registry here.

### Run rows for outside tooling

`bun wb export runs` prints one JSON row per run the public site lists, and
`bun wb export series <run-id>…` prints a run's level and xp over time. Both
read a runs tree on this machine (`--runs`, default `data/runs`), never the
cluster's store, and write to stdout or `--out`. `docs/RUN-EXPORT.md` is the
contract and the reason for each field. The Weights & Biases adapter in
`integrations/wandb/` turns the rows into offline W&B runs under
`data/wandb/`. Uploading them with `wandb sync` is a separate, deliberate
step.

```
bun wb export runs --runs data/runs --episode e90 --since <ISO date> --out data/export/runs.jsonl
uv run integrations/wandb/wandb_offline.py data/export/runs.jsonl
```
