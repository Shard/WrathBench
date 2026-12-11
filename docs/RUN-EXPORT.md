# Run export

`bun wb export runs` prints one JSON object per recorded run, as JSONL.
`bun wb export series <run-id>…` prints one object per change in a run's
level or xp. These two are the interface for outside tooling: an experiment
tracker, a notebook, a training loop's eval callback. Such a consumer reads
the rows and never a run directory, the viewer's API or the harness's types,
so it can change on its own schedule and the harness depends on none of
them. The adapters live under `integrations/`, outside every workspace
(`integrations/wandb/` is the first). The commands write to stdout or to
`--out`, and send nothing anywhere.

```
bun wb export runs [--runs DIR] [--model M] [--episode E] [--series S] [--since D] [--until D] [--out FILE]
bun wb export series <run-id>… [--runs DIR] [--out FILE]
```

`--runs` defaults to `WRATHBENCH_RUNS_DIR`, else `data/runs`. `--model`
matches the recorded id, the canonical id or the roster entry. `--since` and
`--until` bound the start time, given as an ISO date or time or as epoch ms.

## Where the rows come from

A row is what the public site already says about a run. The command builds
the viewer's handle in-process, in public mode, the same way the snapshot
renderer does. It reads `/api/results` through the public projection,
derives the dungeon fields with the board's own functions
(`viewer/dungeons.ts`), and reads the series from the public run detail's
samples. Two things follow:

- A number in a row is the same number the site and the boards show.
- A run the site withholds is in no row: the scripted reference, and any
  probe fan-out run.

The handle runs on the store it derives in memory from the tree it is
pointed at. It never reaches ClickHouse, whatever `CLICKHOUSE_URL` says.

A row is figures, ids and stamps. It never carries game text, trajectory
content, or the character's name, race, class or maps. The public projection
would allow the name, and it is left out anyway, because no consumer needs it
to compare runs. Every row passes the publisher's path and secret scans
before anything is written, and a finding writes nothing.

## Versions

Every object carries `schema`: `wrathbench.run/1` for a run,
`wrathbench.series/1` for a series point. Within a version, fields are only
ever added. Every documented key is always present, set to null when unknown,
so a consumer can rely on its keys. Removing or renaming a field, or changing
what one means, makes a new version. A consumer should refuse a version it
does not know rather than guess at it.

The dungeon board's derivation has its own version (`DUNGEON_BOARD_VERSION`),
which a row carries as `score.dungeon.boardVersion`. A board change can then
be seen in the data without the export's schema moving.

## A run row

- **`model`**: `id` is the model id the run recorded. `canonical` is the one
  id across providers that the ladder and the board key on. `served` is the
  id the provider reported serving. `roster` is the config store's entry for
  the run's (model, effort, window), and is null where no store is on the
  machine. `effort`, `compactWindow`, `driver` and `billing` (`free` or
  `paid`) are as stamped.
- **`harness`**: `tag`, `series` (`major.minor`, the comparability group),
  `build` (the exact version stamp), and the condition fields the ladder
  keeps apart (`loop`, `yield`, `wiki`). Runs from different series or
  conditions are not one population.
- **`episode`**: `id`, whether it was stamped or derived (`source`), and
  whether its watchdogs were overridden (`override`). `campaign` names the
  probe campaign, version, arm and cell, or is null. `extra` marks a run
  past the policy target.
- **Time**: `startedAt` and `endedAt` are ISO strings. `durationMs` is the
  wall clock, null until the run ends. `activeMs` leaves pauses out, and is
  the clock a level's time is read on.
- **`status`** is `live`, `paused` or `ended`. **`verdict`** is why the run
  ended (`terminationReason`), and is null while it has not.
- **`counted`** says whether the run is evidence on its episode's board, by
  the board's own predicates. On a level ladder that means a stamped,
  non-overridden member of the tier with no unscored reason; extras are kept,
  as the ladder keeps them. On a dungeon id with a table it means the board's
  `countedRow` (which excludes extras), and then whether the attempt counts
  as the scheduler counts a party. A dungeon id with no table (the five-agent
  `deadmines`, which runs only as a probe campaign) counts no row, and its
  attempt's own verdict stays in `score.dungeon.attemptCounted`.
  `uncountedReason` gives the first reason that
  failed, in the viewer's own words where it has them. `unscored` is the
  viewer's raw reason. A consumer that wants the scheduler's or a campaign's
  definition can recompute it from `extra`, `episode`, `status` and
  `unscored`.
- **`score`**: `kind` is what the episode's board ranks by. A level ladder
  ranks by `level` and the `xp` within it, with `money` (copper) breaking
  ties. On a dungeon id, `dungeon` holds the attempt the run belongs to:
  whether it cleared, distinct route bosses killed out of `routeBosses`, the
  bosses' creature entries in route order, time to clear (from launch to the
  end boss's kill), time to the last boss, time to first entering the
  instance, deaths, wipes, and the attempt's member runs and party. A party's
  members carry the same attempt. A boss that is an encounter of several
  creatures (Naxxramas's Four Horsemen) counts once, by its key entry, when
  every member has died with no reset between. For an attempt not cleared,
  `stoppedOnEntry` is the route boss it last pulled and never killed, and
  `stoppedOnLowestPct` the lowest health in percent its clients read that
  boss at across its pulls (null for an encounter of several creatures, or
  where no pull read it); both are null when it cleared or every route boss
  it pulled died. They are added in board version 5 and order nothing.
  From board version 6 a client reads the boss wherever it had it in view
  (the session record's `health` events), not only as its selected target;
  a run recorded before those events reads as it did. From board version 7
  `wipes` is read off the encounters, as `bun wb inspect encounters` lists
  them: each pull of a boss lost with at least half the party down (an
  encounter of several creatures once an attempt), and each time every
  member fell within one stretch of combat with no pull lost as a wipe
  ending there (adds, trash, a boss no client read, or a pull the record
  ended inside or that read as a reset because most of the party fell
  before it); a reset alone is no wipe. Before it a wipe
  was every character dead at once, which a raid whose dead are released
  alive at the graveyard almost never is, so a raid's lost pulls read 0. A
  single character's count is its deaths either way, a lost pull's taken
  once, and an attempt with no fight track reads as before.
- **`cost`**: the ladder's reading. That is the provider's charge
  (`basis: reported`) where there is one, else the price table over the
  run's tokens (`list-price`). `asIfMetered` marks a figure nobody paid. It
  is null when nothing prices the run.
- **`tokens`**: `input` includes `cacheRead` and `cacheWrite`, which are a
  subset of it. `source: snapshot` marks a total known to under-read.
- **`turns`** is the run's model turns in its driver's own unit: the
  harness's requests, which on codex are whole CLI turns of many calls, and
  on claude-code the CLI's own count. It does not compare across drivers. `modelResponses` and `toolCalls` are counted off
  the trajectory.

## A series point

`ts`, `elapsedMs` (wall clock from the run's start), `activeMs` (pauses left
out), `level` and `xp`, one point per change. These are the public run
detail's samples, so they are first observation rather than first reach (see
`viewer/results.ts`). The series has no cost or token curve: those would
need a reader of the trajectory over time, and the viewer has none.
