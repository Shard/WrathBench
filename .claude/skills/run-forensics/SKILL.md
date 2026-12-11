---
name: run-forensics
description: Answer any question about a WrathBench run, live or past, with `bun wb inspect` — is it live, paused or ownerless, its level and xp (per character on a fan-out run), what it cost, what each request cost and how often it woke (a probe readout), snippets and errors, tool calls by name, a v1 run's events and calls, the scratchpad over time or at a moment, its program's versions, loads and routine starts and the diff from its seed, whether it is stuck, a probe campaign version's result read whole (per cell, assignment and arm, each arm against a baseline), a module suite scored against its control, the module audit log, what the publisher last did, the worlds per eval. Use whenever a task needs run data, and always before writing a script that reads a run's session record, trajectory.jsonl, meta.json, a 0.5 run.sqlite, audit files or the publisher's state.
---

# Run forensics

`bun wb inspect` is the only reader of run data. Every view is read-only,
bounded, and strikes the run's session token from what it prints, which a
scratch script gets wrong: a careless read of a live run's `run.sqlite` once
held the runner's writer off long enough to kill the run. Run from the
repository root; `bun wb --local …` targets the compose quickstart. How it
works is `docs/RUNBOOK.md`, "Inspect a run"; this skill is which view answers
which question, how to read the answer, and what never to do.

```
bun wb inspect live                                   # every run with a heartbeat: live, or ownerless
bun wb inspect run <run-id> [--since 2h] [--until 1h] # verdict, model, level/xp, quests across restarts, the server check on a world's run, counts, errors by class, model silences, marks, cost, sizes, trace, nearby
bun wb inspect trajectory <run-id> --last 20          # one capped line per snippet or tool call with its result
bun wb inspect trajectory <run-id> --errors --last 10
bun wb inspect trajectory <run-id> --grep 'moveTo|too_far' --since 30m
bun wb inspect trajectory <run-id> --all --last 50    # every record kind; big ones by size only
bun wb inspect trajectory <run-id> --all --grep 'yield\(' --width 3000   # a value the grep matches runs long from just before the match (a codex exec's input)
bun wb inspect trajectory <run-id> --since <iso> --next 20   # the first 20 items after a moment
bun wb inspect tools <run-id> [--since 2h] [--until 1h]      # calls per tool, ok/error, reflect granted/refused, pad writers
bun wb inspect pad <run-id> [--since 6h] [--last 30]         # pad size over time, its writes (drops over 30% flagged), cap refusals
bun wb inspect pad <run-id> --at <iso>                       # the pad's text at a moment, rebuilt from the record
bun wb inspect stuck [<run-id>] [--window 2h] [--until 1h]   # no game progress over a window (a death loop included), and the failure signals in it; no id: every live run
bun wb inspect session <run-id> [--kind death,level] [--last 20]       # a v1 run's events stream: deaths, levels, zones, turn-ins
bun wb inspect session <run-id> --stream calls --grep 'moveTo|too_far' # its calls stream: each call, result, actions, moves, served batches
bun wb inspect session <run-id> --character Alfa --since 30m           # one fan-out character; without it, all of them, a column each
bun wb inspect session '<run-id>~Alfa' --since 30m                     # the same, by the session id the viewer shows
bun wb inspect requests <run-id> [--since 1h] [--until 30m]            # per request: uncached/cached input, output, reasoning; per wake or turn; per hour; cost; stall minutes
bun wb inspect requests <run-id> --at-level 5 --at-minutes 60,90 --json   # up to each cut from the start, as one JSON object for a script
bun wb inspect messages <run-id> [--last 50] [--wakes] [--text]        # each turn's context message by part (wake, HUD, events, pad), the wake blocks, each message whole
bun wb inspect program <run-id> [--last 20]           # the program workspace: files and sizes, what is loaded and running, each version's save, changes, loads, starts and errors
bun wb inspect program <run-id> --version 7 [--full]  # one version's source, each file's first 80 lines unless --full
bun wb inspect program <run-id> --diff-seed [--version 7] [--full]     # the newest (or that) version against the seed the run started with
bun wb inspect audit <run-id>                         # module audit log: counts per kind, op/opcode and status
bun wb inspect audit <run-id> --op WB_MOVE_RESULT --status target_off_mesh --last 20
bun wb inspect audit <run-id> --summary --op move_path,WB_MOVE_RESULT   # move verdicts by op
bun wb inspect audit '<run-id>~Alfa' --since 1h      # one fan-out character; without it, every character's, a line each
bun wb inspect audit --smoke edge-drop --op move_edge_drop --since 1h   # a smoke's own sessions, by the name `bun wb smoke` takes
bun wb inspect publisher [<run-id>]                   # last flip, versions per run, the secret scan, last passes
bun wb inspect encounters <run-id> [--json] [--until T] # boss pulls as the run view derives them: kill, wipe or reset, the boss's lowest health, who went down; an encounter of several one row an attempt; party wipes no boss is named for (adds, trash); per dungeon, the route bosses done, the one it stopped on and the wipes, as the board reads them
bun wb inspect worlds [--all]                         # the worlds per eval: state, runs, realm, boots, teardown, the boot hold, orphan schemas
bun wb inspect campaign <id>@<version>                # a probe campaign version whole: a row per cell × assignment × arm, each arm against control; `start` names counted runs whose character (its session record) is not the pinned race/class
bun wb inspect campaign <id>@<version> --baseline auto --within 15 --arm 100k --runs   # another baseline, another seed window, one arm, the run ids
bun wb inspect campaign <id>@<version> --json         # the aggregates as one object for a script
bun wb inspect modules [--suite ml@1] [--module <id>@<hash12>] [--runs] [--json]   # a module suite scored off its runs: per module the ladder number, climb lift, alone and model share; per scenario each arm's mean and the lift with its SE
```

`--since`, `--until` and `--at` take `90s`, `30m`, `2h`, `1d`, epoch ms or an
ISO time. `--last N` reads back from `--until` (or the end), `--next N`
forward from `--since` (or the start). A command refuses a flag it does not
take; `bun wb inspect` lists each command's flags.

**v1 and fan-out runs.** A v1 run's trajectory is the model side only: its
deaths, levels, zones and turn-ins are its session record's `events` rows, and
its tool calls, actions, moves and served batches its `calls` rows. `run`'s
`marks` line reads the events; `session` is the reader of both streams that
`trajectory --grep` was on 0.5 (`--kind key` shows the rows that restate a
stream). A fan-out run (`sessions/<Character>/`, one agent, several
characters) is read per character: `run` prints a block each, `live` a line
each under the run's, and `stuck` judges each and calls the run stuck only
when every one is. A call that named no character is in every character's
record; `session` shows it once, as `Alfa+1`. A character's session id,
`<run-id>~<Name>` as the viewer names it, is taken wherever a run id is:
`session` and `audit` read that character alone, every other view the run.
`audit` on the run reads every character's files (their tokens are in the
run's `roster.json`; its `config.token` names no session), a line per
character and each record named by its character. It reduces every byte of
them in the worldserver container, gigabytes on a long raid: narrow with
`--since` or `~Name`. Its "no files" line says `never written` or `deleted
by retention` only when the directory's oldest day file proves it, and
otherwise gives the dates and says it cannot tell.

**Cost.** `run`'s `cost` line is the whole run's whatever the window: the
provider's own charge where it reported one (OpenRouter's `usage.cost` per
response, the Claude Code CLI's `total_cost_usd` per session) and the tokens
the responses reported. The line prices nothing but a paid OpenCode Go run:
Go is a subscription whose `usage.cost` is the allowance's $0 (or Extra Usage
past it), never the run's cost, so that line leads with the tokens at the
catalogue's list row, as-if-metered, and names the `usage.cost` for what it
is. Otherwise the list-price figure is the viewer's, and `requests` prices a
window's tokens at the catalogue's row. A
claude-code run's tokens and model turns are its CLI results' (`num_turns`
and `usage` on each `claude_result`), because its response records are a
message's envelopes, only the last carrying usage, and that usage's output is
the stream's opening snapshot unless the driver recorded the message's
finished count (`completion_final`); what no result covers is listed apart and
called a snapshot or finished output by which it carries (a result, where
there is one, still settles its turn), and `activity` counts model turns as the run page does:
each result's `num_turns`, a message no result covers one each, the response
records beside them. The token sums are not the bill on a codex run
from before per-turn deltas (running totals), and the CLI's dollar figure
leaves out the turns that got no result, which the run page adds at list.

**Requests.** `requests` is the probe readout: a column for the run (or the
window) and one per cut, each from the run's start. Read its `note` lines
before its numbers: they say what a request is on that driver (claude-code:
the CLI's model turns, each result's `num_turns` and output spread evenly over
its turn's messages, a message with no result one request with its output
unreported, never its snapshots, and the wind-down's records after the run's
end counted in the run's column; codex: a whole CLI turn, a running thread
total turned into the turn's), whether wakes are
`wake` records or harness turns, and that paused time is left out. A figure
with `(n/m)` was reported on n of m requests; `cost priced*` priced output only
where it is known; `(+N?)` after stall minutes is time the record does not
cover, which is never a stall. The price row is the model catalogue's at the
run's start (`--price-at DAY` for another day's), and a run it cannot price
says why: the viewer's figure is then the one.

**Silences.** A long wait on the model is a `model_silence` record: two
minutes or more with a turn in flight, no tool call in flight and nothing from
the model, written on claude-code and codex. `run` counts them on its
`silences` line, `requests` per window, and `trajectory` shows each (how
long, after what, what ended it, the CLI's retry notices in it). Read a codex
one by its `rollout` fields: a count `resent unchanged` about 300 s in (the
line says how far in) is a stream the CLI dropped at its idle timeout and
retried (its first retry prints no `codex_retry`); a large output and
reasoning growth with no count inside is the model thinking; a compaction
or `CLI tools` (code mode's own `exec` or `wait`) is the CLI's own work. A
claude-code silence is a stream with no bytes on it, or a compaction when it
ended by `cli compact_boundary`. These readings are untested against a live
codex silence: check the first ones against the `codex_retry` records around
them. A run recorded before the record has none and no line, which says
nothing about its waits.

`stuck`'s verdict is the progress line alone; the other lines are evidence,
and `asks` is a phrase heuristic. On a v1 run the progress line counts the
record's deaths: `death loop: N deaths …` is `STUCK` (at least `--deaths`, 5,
in the window), however far the corpse runs moved, what the repairs and loot
changed or what xp came between the deaths, which it names `beside` them;
fewer deaths print as `N death(s)` beside what moved. `unjudged` means what was recorded does not
cover the window (a young or resumed run, a pause, a runner that was down),
not that the run is fine. A 0.5 run is covered by its minute state samples;
a v1 run's trace writes only changes, so a character standing still has no
trace row for hours, and its window is covered by the record's other writes
(its `calls` and `events` rows and `live.json`'s heartbeat, read off the
files on either source) and starts from the newest reading before it.

## Rules

- **Live means no termination and no pause.** A paused run is unterminated
  too, so check both. Unterminated, unpaused and a heartbeat older than two
  minutes is a run that lost its process: `inspect` says `ownerless`.
- **Never read a whole trajectory line.** `trajectory.jsonl` lines run to
  megabytes. `inspect trajectory` caps every field; if you must script, read
  the head of each line only.
- **Never print a session token**, and never put one in argv. It sits in
  `meta.json` as `config.token` (a fan-out run's characters' in
  `roster.json`), so never print either whole; older
  audit files are named by it, so never `ls` the audit directory. `inspect
  audit` takes a run id and prints only counts or struck records.
- Do not print env, `.env` or Secrets while investigating.
- **A missing view is a change to `infra/inspect-*.ts`** with a fixture test
  beside it (`infra/inspect-*.test.ts`), not a scratch script.

## Reading the `source` line

`live`, `run`, `trajectory`, `tools`, `pad`, `stuck`, `requests` and `messages`
read ClickHouse, the store the collector tails runs into, and say so on a
`source` line; `program` reads its loads and starts there and the workspace
itself (`program/`) off the files. `session` reads the session record's files, which the store
does not hold whole. `audit` and `publisher` read the module's audit files
and the publisher's state where they live, and `worlds` the world records under
`data/worlds` and the database.

- `ClickHouse through <time>, current with the file` or `…, 8s behind the
  file`: normal; a live run trails by a few seconds. Past two minutes the
  line says the collector is behind or down and the newest records are
  missing: add `--files`.
- `the sqlite store for the row and samples; the trajectory from the files`:
  a deployment on the sqlite store (`WRATHBENCH_STORE_DB`), which holds no
  trajectory. Normal there; the row and level are the store's, a few seconds
  behind, and the trajectory views read the file.
- `the files: <why>`: no store configured, ClickHouse unreachable, the run
  not in it yet, or `--files`. A v1 run is read whole off its files: the row
  is meta.json's and the level, quests and `stuck`'s samples are its session
  record's, which no reader can hold. For a live 0.5 run the verdict reads
  `unread` and the level `not read`, because the fallback will not open a
  live `run.sqlite`; the trajectory views still work.
- `ClickHouse failed mid-read (…)` on stderr, exit 1: run it again, or with
  `--files`. On a `Code: 241`, check `system.query_log` by pod before blaming
  inspect, whose queries carry `log_comment = 'wb inspect'`.

## What `tools` and `pad` can say, by driver

The pad's text is recorded only on `request` records, so a snippet's
`scratchpad.write/append` gets a size only from the next request, and only
when no other write came between. `pad` marks an unsized write `→ ?` and
prints `per-turn  none for N of M snippet write(s)` when any went unsized.

- **Fixed loop**: a request per model turn, so every write has a size.
- **codex and pi**: a request per CLI turn, which can hold several tool
  calls; a snippet write followed by another write in the same turn goes
  unsized.
- **claude-code**: a request only when it hands the CLI a new context, often
  once per session. Its snippet writes are mostly unsized, and the sizes
  between come from `write_scratchpad`/`edit_scratchpad` results. Its
  `reflect_window` records are drained late and together, so `tools` shows
  them zero-length: count grants from the `reflection` line.
- **Snippet pad writes are found in the snippet's code**, so one behind a
  branch that never ran still counts.
- `pad --at` replays `edit_scratchpad` calls from the newest request or
  `write_scratchpad`, and prints `uncertain` when it cannot vouch for the
  text: a snippet wrote the pad in between, an edit missed, or the rebuild
  disagrees with the newest write's reported size.

## What `program` can say

`vN` is the stack's deploy N: every save that changed a file keeps one, and a
seed's or a continuation's files are kept as one when they first load. A
version is timed by its save's load (or its result, when it loaded nothing),
its loads and failed loads by the `deploy` records, its starts by the
`start_routine` results and its ends and errors by the `routine` and
`program_error` records. Versions past the record's end (a live run read a
moment behind, a copy without its trajectory) read `not on the record`, timed
by their directories; when the record's saves do not line up with the
versions at all, the `written` line says so, every version is timed by its
directory and what made each is not shown. `--diff-seed` reads the seed from the version it loaded as, checked
against the seed's hash; when the model saved before it first loaded, that
version holds the edit too, so it reads the `seed.json` the fleet wrote
beside the run (a seed from an older build's image left none) or says it has none. A seed that
carries `memory.json` cannot be checked from a version and reads `UNVERIFIED`.

## What `campaign` can say

It answers "what did this campaign version show" in one command, never by
looping `run` over its runs. Which runs a row holds, counted, launched and
owed are the scheduler's tally (`campaignSquares`), so they match `--status`
and the campaigns page; `owed –` means nothing is known to be owed (no store
row of this version, a row that moved on, a concluded version, an assignment
whose roster entry is gone, or no config store at all). Every figure is over the row's counted attempts, a party's
members together: live, paused, ownerless and uncounted runs are in the
`runs` line's verdicts and the `in flight` line, never in a mean, so a row in
flight says less than it will. Read `n` beside every figure: the level is per
character (a fan-out run or a party gives several), cost and tokens per
attempt and only over the runs that reported one (`provider`, `cli` or
`list` names whose figure it is, as on `run`'s cost line), the error rates
pooled over runs. The minutes to the end are active minutes (pauses out), to
the level mark on a level end, else to the run's end; a definition with no
end has no pass rate worth reading. The `seed` line is on seeded runs alone:
a start counts only on the seed's own version (one started after an edit does
not), and a load is `unknown` when the record shows none. The `vs` line is a
difference with Welch's standard error, `SE undefined` below two attempts a
side: it states the numbers, never a verdict, and rows are never ranked.

## What `modules` can say

It scores a module suite's counted runs with the module ladder's derivation
(score version on the first line; `docs/RUNBOOK.md`, "Module suites"). Which
runs count is `campaign`'s tally. An arm is what a run carries, never its
arm's name: no seed is control, a seed driven by a model is seeded, the
module driver is `alone:<module>`, one per scenario for every subject. A
scenario's `Δ` has Welch's SE (undefined below two runs a side); the module
lines (ladder, climb, alone, share) are pooled over scenarios with a seeded
bootstrap SE (undefined while any arm of a scenario in it has one run), so a
rerun prints the same. `vs control refused` means the
scenario's runs are on two images or staging hashes: it is out of every pooled
figure and the line names them. `L –` on a suite with no held-out scenario,
and `share –` on one with no directed scenario, are the suite's shape, not
missing data. `not the pinned start` is counted, not excluded. The promotion
rule is not read here.

## When the checkout is ahead of the deployed image

`live`, `run`, `trajectory`, `tools`, `pad`, `stuck`, `session`, `requests`,
`messages` and `program` run the runner pod's copy of `infra/inspect-run.ts`, `worlds`
its copy of `infra/inspect-worlds.ts` and `encounters` its copy of
`infra/inspect-encounters.ts` (which imports the viewer's derivation, so it
cannot be run from stdin into an older image: copy the ended run out and use
`--runs-dir`), and `campaign` its copy of `infra/inspect-campaign.ts` (which
imports the runner's campaign tally, the same way), `modules` its copy of
`infra/inspect-modules.ts` (likewise); `audit` and `publisher` run this
checkout's code. If `bun wb` says the file is not in the
runner pod, or the pod's copy answers `unknown command` or refuses a flag, run
this checkout's copy in the pod from stdin, the command and its flags after
the `-`:

```
kubectl -n <ns> exec -i deploy/<release>-runner -- bun run - tools <run-id> --since 2h < infra/inspect-run.ts
```

## Offline, against a copy

```
bun infra/inspect-run.ts run <run-id> --runs-dir <dir>
bun infra/inspect-run.ts session <run-id> --stream calls --runs-dir <dir>
bun infra/inspect-run.ts requests <run-id> --at-level 5 --runs-dir <dir>
bun infra/inspect-audit.ts <run-id> --audit-dir <dir> --runs-dir <dir>
bun infra/inspect-publisher.ts --state <file>
bun infra/inspect-campaign.ts <id>@<version> --runs-dir <dir>   # the checkout's definition when no config store is there: owed unknown
bun infra/inspect-modules.ts --suite ml@1 --runs-dir <dir>     # likewise
```

With no `CLICKHOUSE_URL` in the shell these read the copy's files, and the
`source` line says so.
