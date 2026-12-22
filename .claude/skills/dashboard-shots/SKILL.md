---
name: dashboard-shots
description: Render the WrathBench dashboard locally, private viewer and public build side by side over fixture or copied runs, and screenshot it headlessly with `bun wb dashboard shots`. Use after any change under `dashboard/` or to the viewer's API or the publisher's output, to see it in a real browser (phone width and light mode included) before claiming it works; never start servers or a browser by hand for this.
---

# Dashboard shots

```
bun wb dashboard shots --out <dir>                         # both sites, every named state
bun wb dashboard shots --out <dir> --site public --viewport 390x844 --scheme light
bun wb dashboard shots --out <dir> --path /runs --path /models
bun wb dashboard shots --out <dir> --run <run-dir> [--run <run-dir>]
bun wb dashboard shots --out <dir> --groups viewer --sessions <store>   # a bare session store beside the runs
bun wb dashboard shots --serve                             # the stack only: URLs until Ctrl-C
bun wb dashboard shots --out <dir> --seed --site private --path /admin/providers    # an admin page over a seeded store
bun wb dashboard shots --out <dir> --path /modules         # the private module ladder over its invented fixture (--modules, implied)
bun wb dashboard shots --out <dir> --path "/ladder?episode=arena"   # the private arena tab over its invented fixture (--arena, implied)
bun wb dashboard shots --out <dir> --site private --path "/map?match=fxarena-m16"   # an arena match's replay over the same fixture; fxarena-m28 is its void one
```

The private viewer has the admin switch on (`--no-admin` drops it, as the
chart's default viewer does), `--seed` gives its config store
`infra/fleet.example.json`, and `--groups` sets the deployment's groups on
both sites.

About a minute. Put `--out` in your scratchpad, then look at the PNGs with
Read. It writes `private-<state>.png` and `public-<state>.png` for each named
state, one `path-*.png` per `--path`, and `facts.json` with each page's
uncaught errors, console errors and third-party requests. It exits 1 when a
page threw or a state was not reached.

| State | What it shows |
| --- | --- |
| `home` | the landing page |
| `run-live` | the live run's page |
| `map-live` | nothing selected: the sidebar lists the live characters |
| `map-live-selected` | the live character's row clicked: the map framed on it, with its money, bags and quests |
| `map-live-nearby` | then zoomed in on it: the units around it |
| `map-live-raid` | a live raid eval's ten characters in Onyxia's Lair, on both sites: one party, its lead named |
| `map-replay` | the ended run, paused halfway |
| `map-party-fight` | a party's replay inside an instance, mid-fight: the health rings, two members down, the boss bar |
| `map-party-wipe` | the same party just after its wipe: every pip crossed, the result on the bar |
| `map-party-second` | the pull after it: the route drawn from the wipe on, the bar's pull count |
| `map-raid-fight`, `map-raid-wipe` | private only: a ten-character fan-out raid stacked on one spot, its pips shrunk where they stand (fanned out only with the reader's spread setting on) |
| `map-untargeted-fight`, `map-untargeted-kill` | private only: the party's fight with nobody's target on the boss, the bar from its combat with no health, then the kill |

`rig.arena` (with `arena: true`), `rig.party`, `rig.raid` and `rig.untargeted` carry those runs' ids and moments for a script.

The rig is self-contained (`infra/dashboard-shots.ts`; `dashboard/README.md`,
"Screenshots", says what it stands up): invented fixture runs, or copies of
each `--run` directory, and nothing read from the operator's ClickHouse,
config store or `data/runs`, so it is safe while runs are live. Wowhead's
tooltip script is stubbed and every other third party refused, so names read
as they do where the script is blocked; `--real-wowhead` lets it through.
Chromium comes from the PATH or `WRATHBENCH_CHROMIUM`, with no dependency to
install; `--settle MS` sets the wait before each shot (2500 by default).

## States that need clicks

Script it against the rig rather than starting servers yourself:

```ts
import { startRig } from "<repo>/infra/dashboard-shots.ts";
const rig = await startRig({ out: "<dir>" });
const p = await rig.page("public", { width: 1440, height: 900 });
await p.open(`/map?run=${rig.ended}`, ".timeline-track:not(.off)");
await p.seek(0.8);
await p.page.click(".popover-anchor.bag .popover-button");
await p.shot("public-replay-bag");
await rig.close();
```

`rig.page()` pages also have `select(character)`, `page.eval(js)`,
`page.clickAt`, `page.wheel` and `page.facts`; `rig.publish()` runs another
publisher pass. `seek(fraction)` presses the timeline's bar, on a run page or
a replay. `rig.long` is the fixture's run of more than three days, the one
whose timeline can be zoomed.

## A real run

Copy a run that has ended (skill `fleet-readonly`; never a live one) out of
the runner pod, leaving its live files behind, then pass the directory with
`--run`:

```
kubectl -n <ns> exec deploy/<release>-runner -- tar -C data/runs -cf - --exclude=nearby --exclude=heartbeat <run-id> | tar -C <dir> -xf -
```

The copy holds `meta.json`, and so the run's session token, and its shots
show real character names: keep both in your scratchpad, and never print,
commit or publish them.
