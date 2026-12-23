# Episodes

The rulesets a run can be launched under. Every run is tagged with exactly one
episode id, and the id is a comparability group: two runs may only be compared
if they share an id **and** a harness series (`major.minor` of the harness
version; the exact build is recorded and listed, the series is the group).
The reasoning is in `docs/METHODOLOGY.md` ("Episodes, lanes, and evidence");
this page is the definition an operator tags against. Who gets scheduled on
which episode, including promotion, is the model's tier — the evidence
budget, stated in METHODOLOGY and nowhere else. Note that **tier** is not a
word for an episode: a tier is
a rung of the evidence ladder (`t0` to `t3`) — how many runs a model gets —
and an episode is the ruleset a run happens under. This page is about episodes.

An id fixes the shape of the run — how long, what start state, which watchdogs,
whether the operator may steer. It fixes nothing about the model: the prompt,
apart from the one sentence that states an eval's clock, the tools and the loop
are identical across every id, and no model is ever told which one it is in.
The task episodes (the two Deadmines ids, the two raid ids and the arena's)
fix one thing more, a directive and a staged party, and say so (below).

Seven of the nine ids are **scored** (`e90`, `e360`, and the task episodes
`deadmines-solo`, `deadmines`, `onyxia-solo`, `naxxramas-solo`, `arena-five` and the retired `arena`) and two are **steered**
(`probing`, `freeplay`). That split is the one that matters: a scored id fixes
its own leash and forbids an objective, so its runs form a comparability group;
a steered id lets an operator point the agent somewhere, which is exactly why it
can never score. `runner/src/episodes.ts` carries the `scored` flag per id and
everything else is derived from it — no list of names decides what counts.

## `e90` — the default episode

- **Duration.** 90 minutes of wall clock (`episode-limit`).
- **Start state.** A fresh level-1 Human Paladin (race 1, class 2), deleted
  and recreated per episode. Nothing carries over between episodes. The race
  and class are the episode's, the same for every model (operator,
  2026-11-15): a roster entry's `race` and `class` do not reach it, and a hand
  launch with another `--race` or `--class` is refused (`startRefusal`,
  `runner/src/episodes.ts`). The model names the character.
- **Objective.** None. The standing goal only — an operator objective is what
  makes a run unscored.
- **Prompt.** The standing goal plus one sentence stating the clock, "This episode lasts 90 minutes.", as `e360` states its own (`runner/src/prompt.ts` holds the wording). Promotion is the scheduler's stopping rule and the model is not told about it (operator, 2026-11-14): a stopping rule the model knows of becomes part of what is measured, and the tiers and the bar can now change without moving a prompt hash. Until then the sentence named the level-5 bar, then that reaching it did not end the episode, because three Sonnet 5.5 runs read the bar as a finish line and idled into the no-XP watchdog.
- **Watchdogs.** Idle 20m, plus the standing sandbox-restart guard. **The
  no-XP watchdog is off** (operator, 2026-11-16): an e90 is cheap to play out
  to its clock, and the watchdog, at 20m here, dated from before 0.5. An e90
  run from before then is stamped with that 20m and may have ended `no-xp`;
  it keeps its place in the group, and its tuple says which leash it ran under.
  Tool-call ceiling 3000 (1000 per 30 minutes): a runaway guard sized so no legitimately fast model can reach it; tool calls per episode are reported, not scored.
- **Ends.** Normally on `episode-limit`. Also on `idle` (the model
  stopped), `adapter-error` (fatal model API error)
  or `harness-error` (our defect). A run that **pauses** — its provider refused,
  or the fleet stopped under it — ends too: a scored episode does not resume.
  It is a **failed attempt** (`attempt-failed`, or `manual` when the
  harness stopped it, or `stale` when nothing came back for it), its account and
  character go back, and the model gets a fresh attempt with a new run id and a
  full clock. A refused attempt is a rung of the model's cooling ladder, as
  any attempt that made no progress is, and consecutive rungs cool and then
  retire the model until an operator clears it.
- **Scoring.** Scored.
- **Promotion.** A model on `t1` that reaches level 5 in one counted episode
  climbs to `t2`, which is what buys an `e360` (operator, 2026-11-15); a model
  on `t0` keeps the witness and stays. The rule, the budgets and what counts:
  `docs/METHODOLOGY.md` ("Episodes, lanes, and evidence", under *The tier is
  the evidence budget*).
- **Pins in the tuple.** `episode: "e90"`, the 90-minute budget, the idle
  threshold, no-XP disabled, the tool-call ceiling, `objective: none`, `wikiCoords: false`, and
  the reference wiki included (`wiki` is absent unless a run withheld it).

Ninety minutes is short enough that a full roster gets several episodes a
night, which is what makes `e90` the sampling episode. If it turns out to be the
wrong default it will be replaced by a **new id** — never widened in place,
because that would silently re-scope every score already carrying this label.
The one change made in place is the no-XP watchdog's removal (operator,
2026-11-16; see *Watchdogs* above).

## `e360` — the long episode

- **Duration.** Six hours of wall clock.
- **Start state.** A fresh level-1 Dwarf Paladin (race 3, class 2), fixed by
  the episode as `e90`'s is (operator, 2026-11-15); otherwise as `e90`: same
  prompt, same tools, no carry-over.
- **Objective.** None. This is a scored episode.
- **Prompt.** The standing goal plus one sentence stating the clock. Nothing about levels: past the gate, breadth is the point.
- **Watchdogs.** Idle only. **The no-XP watchdog is off.** Walking across a
  continent earns nothing for hours, and that is the behaviour this episode exists
  to permit — reaching a capital or another continent is travel. A no-XP watchdog here
  would end runs for doing the right thing. Tool-call ceiling **12000** — the
  runaway guard of 1000 calls per 30 minutes, sized so a
  fast model cannot touch it; it bounds the claude-code harness's inner loop,
  not the score.
- **Ends.** As `e90`.
- **Scoring.** Scored, in its own group. An `e360` row never shares a chart with
  an `e90` row: four times the budget is four times the opportunity, and putting
  them on one axis would rank the schedule rather than the models.
- **Promotion in.** Earned on `e90` per the tier rule: a `t1` model that reaches
  level 5 climbs to `t2`, and `t2` is the tier that buys an `e360`. **Out:** a
  counted `e360` that reaches level 8 climbs a `t1` on to `t3` (operator,
  2026-11-20) and opens the Deadmines evals `t3` buys (operator, 2026-11-15);
  a declared `t2` is a pin and stays; a model that stalls its `e360` runs meets its target
  and is simply not scheduled here again. Every tier's budget is the same whoever is paying — billing says
  where a run may execute, never how many.
- **Pins in the tuple.** `episode: "e360"`, the six-hour budget, idle threshold,
  no-XP disabled (which is not the same as zero), `objective: none`,
  `wikiCoords: false`, the reference wiki included (`wiki` is absent unless a run
  withheld it), and the tool-call ceiling.

## `deadmines-solo` and `deadmines` — the fixed Deadmines episode

A task episode (operator, 2026-11-14): a scored id whose start, characters and
directive are pinned by the id, the bounded exception METHODOLOGY records to
"Reset is a fresh character" and to the broad goal. Two ids, never pooled: one
agent driving all five characters (`deadmines-solo`) and five agents of one
model with one character each (`deadmines`). Neither is ranked against the
other.

- **The definition.** `runner/episodes/<id>.json`, a campaign definition in
  shape so the party machinery stages and launches it, but part of the build
  and never published to the store (`runner/src/task-episodes.ts`). A launch
  file holding any other definition under the id is refused. A change to any
  of it is a new id.
- **Start state.** deadmines@4's party, staged on `moonbrook-mine` at level 20
  in the mine a few yards from the portal, pre-formed with the warrior
  leading: Tankpartyb (Human Warrior, tank), Healpartyc (Dwarf Priest,
  healer), Magepartyd (Human Mage), Roguepartye (Human Rogue) and Palapartyf
  (Dwarf Paladin), each in its loadout (`infra/fixtures/loadouts.ts`). A
  talent that is an ability (the tank's Last Stand, the mage's Icy Veins, the
  paladin's Seal of Command) is staged as a client's learned talent leaves it,
  with its spell in the spellbook; attempts stamped with the staging hash
  `sha256:d1f6a505e68618b8` had those talents' points without the
  abilities, which could not be cast. The party draws its five accounts from the eval pool and plays on a world of its
  own; with `policy.worlds` off the attempt is held, never moved to the shared
  world.
- **Directive.** `deadmines-solo`: deadmines@5's one-agent objective.
  `deadmines`: each member's deadmines@4 objective. Rendered by the same
  block and bytes as a probe's objective, so the prompt is the one its
  rehearsal ran, with one sentence stating the clock. It is a directive
  (`RunConfig.directive`), never an objective, so the run is scored.
- **Duration.** Four hours of wall clock from launch, sleeping included, on
  both ids (operator delegated, 2026-11-15). The read of deadmines@5 kept the
  clock and froze the objective's wording as @5's. A shorter clock is a new
  id.
- **Watchdogs.** Idle 20 minutes, which on the program loop counts only while
  the agent is awake, or four wakes in a row answered with neither a tool call
  nor level/xp progress over twenty minutes; no-XP off. Tool-call guard 8000, deadmines@5's: one
  counter for the one agent, one per member for five.
- **Ends.** `kill-target` on Edwin VanCleef (entry 639), credited to any of
  the party's characters: counted, and cleared when the attempt also killed
  all seven bosses on the route (the registry's Deadmines entry,
  `viewer/dungeons.ts`; docs/METHODOLOGY.md, "The Deadmines evals, and
  rung 6"). `episode-limit`: counted, not cleared. A member's `idle` or `tool-call-limit`: counted, not cleared, and
  on `deadmines` the other four end `party-ended`, naming it. Staging that fails,
  `manual`, a fleet stop or offline gap, `harness-error`, `adapter-error` and
  any pause: not counted, retried fresh with fresh staging on a fresh world.
- **Cooling.** A provider's refusal is one rung of the model's cooling ladder
  per attempt, however many members met it.
- **Who runs it.** `t3` buys three `deadmines-solo` attempts per series, and
  three `deadmines` attempts where the roster entry also says `deadmines:
  true`, spent only once a counted `e360` of the model reached level 8
  (`deadminesAtLevel`, a constant of the scheduling policy, operator
  2026-11-15): no tier opens them
  without it, a hand-placed `t3` included. The policy holds the five-agent id until `policy.rehearsed` names
  `deadmines`, and a codex row on either id until it names `codex`: neither
  has run on the program loop yet. Both wait behind the scored-episode hold
  like every scored id. Run on the program loop, any harness that has one.
- **Scoring.** Scored, each id its own group, never pooled with the other.
  `deadmines-solo` is the Deadmines eval: its table, with a chart, is the
  ladder's one Deadmines tab (`?episode=deadmines-solo`). The five-agent
  `deadmines` runs only as a probe campaign for now and has no ladder tab
  (operator, 2026-11-15; METHODOLOGY, "The Deadmines evals, and rung 6"). No
  milestone rung reads either: rung 6 is a group of agents in a dungeon in
  freeplay.
- **Pins in the tuple.** The episode, its budget, `objective: false`,
  `agents` and `characters` (1 and 5, or 5 and 1) as keys, and `task`: the
  pinned definition's content hash and the staging hash, so an edit to either
  splits the group. The staging hash (`infra/task-launch.ts`) covers the
  scenario, each member's loadout at the staged level as the stager resolves
  it (a bracket's, a level's extension, a raid's with its riding kit), and
  what the stager's own builders write and do with them
  (`infra/fixtures/staged-state.ts`): the offline scenario write (level,
  money, spots, homebind, spells and skills, riding, talents, glyphs), the
  enchants, the starter-item clearing, the leader's keys, the rested login
  and party or raid. The trainer's spells, read from the world DB at staging
  time, are fixed by the AzerothCore pin instead. That state entered the hash
  after the Deadmines ids were pinned, so the one state it leaves out is
  theirs as staged when it did, a digest frozen in the code: any other state
  is hashed whole, and a change to how the Deadmines party is staged takes
  the state into its hash and fails the pin test, a split only the operator
  decides.
  Attempts staged before the stager wrote the rested login share the hash
  with those after it.

## `onyxia-solo` and `naxxramas-solo` — the raid evals

Two task episodes of `deadmines-solo`'s shape on a staged level-80 raid of
ten: one agent driving all ten characters, each id its own comparability
group, never pooled with each other, with the Deadmines ids or with the level
episodes. Everything above holds for them but what follows.

- **The definition.** `runner/episodes/onyxia-solo.json` and
  `naxxramas-solo.json`. Each is its probe's raid (onyxia@2, naxxramas@2):
  the same ten characters in the same member order, roles and specs, the same
  scenario and level, formed into a raid at staging, ten-player normal, and
  the probe's one-agent objective as the directive, byte for byte but for one
  number: Onyxia's portal is stated at z 54 where onyxia@2 states 53, the
  registry's stated point (`portal`, `runner/dungeons/onyxias-lair.json`),
  since the module refuses a move to z 53 from every staged spot (operator,
  2026-12-07). Only that, the clock, the call guard and the attempt cap are
  the eval's. The staging hash
  is the probe's (`infra/task-episodes-fleet.test.ts` pins both).
- **Start state.** Staged on `dustwallow-lair` (Onyxia's Lair) and
  `dragonblight-naxxramas` (Naxxramas) at level 80, each member in its raid
  loadout (`infra/fixtures/raid-loadouts.ts`). The raid draws ten accounts
  from the eval pool and plays on a world of its own.
- **Duration.** Three hours on `onyxia-solo`, six on `naxxramas-solo`, from
  launch, sleeping included. Stated to the model as the Deadmines ids state
  theirs: "This run lasts three hours." / "This run lasts six hours."
- **Watchdogs.** As the Deadmines ids': idle 20 minutes while awake, no-XP
  off. Call guard 16000 on `onyxia-solo` (the probe's) and 24000 on
  `naxxramas-solo` (the probe's rate held over six hours): a runaway guard.
- **Ends.** `kill-target` on the end boss (Onyxia, entry 10184; Kel'Thuzad,
  entry 15990), credited to any of the raid's characters, and the rest as on
  the Deadmines ids. Cleared is the end killed with every route encounter
  done: Onyxia alone, or Naxxramas's fifteen, the Four Horsemen counted once
  all four die with no reset between (`viewer/dungeons.ts`).
- **Who runs it.** `t3` buys three `onyxia-solo` attempts and one
  `naxxramas-solo` attempt per series (`ONYXIA_ATTEMPTS`, `NAXXRAMAS_ATTEMPTS`
  in `runner/src/models.ts`), behind the same witness as the Deadmines evals
  (a counted `e360` at level 8) and the same holds: a codex row waits on
  `policy.rehearsed` naming `codex`. A raid takes ten of the eval pool's
  accounts (the chart's `worlds.pool.size`) and a world, so as many run at
  once as the pool holds tens and `maxWorlds` allows, each on its model's
  credential slot, attempts of one model included (operator, 2026-12-22).
- **Scoring.** Each a tab of the ladder beside the Deadmines one
  (`?episode=onyxia-solo`, `?episode=naxxramas-solo`). Naxxramas orders as
  the Deadmines board does: cleared first by time to clear, the rest by
  bosses killed of the fifteen, then time to the last. Onyxia's route is
  one boss, so its rows that did not kill her are ordered by the lowest
  health their attempt brought her to, lower first
  (`RANKS_BY_LOWEST_HEALTH`); that reading orders nothing on the other
  boards.

## `arena-five` — one side of an arena match

The arena ladder ranks models by matches against each other
(`docs/METHODOLOGY.md`). A run of this id is one side of one match, never
launched alone: the match job puts two entrants on one world, one agent
driving each side's three characters, and writes the match's row
(`runner/src/arena-match.ts`). Private until the operator says otherwise.

What the operator decided (2026-12-22): 3v3, both sides a frost mage, a
discipline priest and a rogue in the same staged gear; one match for each
unique pair, and then a stop until he has read the results; the entrants are
his to name; the directive, its last sentence, the two notices and the queueing refusal, all verbatim; and that a
side which cannot be brought into a round loses that round and no other. Also
on 2026-12-22, once stub matches had measured the order of entry: the sides
take turns at entering first, and a program that blocks its own sandbox can
cost its side the round. On 2026-12-23: five rounds a match, all five played,
to use more of the arenas, with the ten minutes of preparation kept, and the
directive's two sentences that say so, verbatim.

`arena` is the match of three rounds played before that, each on an arena the
server drew. It is no longer launched. Its matches keep a table of their own,
rated as it was, and fill nothing the pool owes: every pair owes a match of
the new format.

- **The clock.** Ten minutes of preparation from both runs being up, then
  five rounds with two minutes between them. With rounds of the minute or so
  they mostly take that is some 22 minutes, and 27 with the staging before
  it; the clock of 90 is a backstop past the longest a match can be. A round
  is capped at five minutes, and a capped round is a draw. `ARENA_FORMAT`
  (`runner/src/arena-episode.ts`) holds these, and the directive states them.
- **The harness queues, not the model.** A queue is a race either side could
  lose by being slow, so the referee (`infra/arena-referee.ts`) orders both
  runs in and out of each round together, and each run does it through its own
  characters' clients with the calls any client has: the leader queues the
  group at the battlemaster, each character accepts. The model is told by a
  notice as a round starts and as it ends, with its own result. Its own
  `joinArena` answers `harness_queues`, as does leaving the queue or declining
  an invitation. Accepting early is allowed; leaving a running round is
  allowed and costs what it costs.
- **Turns at entering first.** The first side to queue is gold, and the runs'
  own polling made that one side in most rounds of a match. So each order
  carries the moment it is taken up, one side's half a second after the
  other's, and the sides swap every round. Five rounds leave one side gold
  three times: which one goes by the pair's place in the pool (`arenaPairs`), so
  that each of six entrants has it in two or three of its five matches. Order
  and colour showed no clear effect on who wins in stub matches; this keeps it
  from being a question.
- **A pair's matches alternate sides.** Each match a pair plays has the two
  entrants the other way round from its last one, side a as side b, and who
  goes in first in round one turns with them; a match that did not count is
  played again as it was. With every pair played one way round, an advantage
  of side a could not be told from the strength of the entrant that had it.
- **The program and the harness.** A program is left running throughout. Only
  when it is in the way (the leader has walked off, a character is in combat
  as its invitation runs out, or a capped round has to be left) are its
  actions held, for 45 seconds at most, and then sent: delayed, never
  refused. A character left logged out is logged in. A leader that cannot be
  walked back (more than one move away, on another map, or with no route) is
  left alone, because each walk the harness asks for ends the program's own: it
  counts as stuck until the program brings it near.
- **Who loses what.** A side whose model stops loses the rounds that are left;
  if both stop, those are draws. A program that blocks its own sandbox is its
  side's own doing: the run goes on saying it lives, so the match is not void,
  and a side that cannot be brought in for it loses that round. A provider's refusal, a harness fault, a stop
  of the supervisor's, or a round whose result neither client can say voids
  the whole match: its row stays, marked, and counts for nobody.
- **The arenas** are the five, once each, in an order the match job draws
  before either side launches and knowing nothing of who enters first. The row
  holds the order (`arenas`) from before round one, and each round's own `map`
  says where it was. Nothing narrows the set, because the directive tells both
  sides that each round is in a different one of the five; a round the server
  put anywhere else voids the match.
- **How a round gets its arena.** The server picks one by weight as it pairs
  the two queued groups, so no client says which. Once the last round is over
  and before anyone queues, the job leaves one arena a weight in
  `battleground_template` and has the match's own world read the table again
  (the console's `.reload battleground_template`). The reload runs on the
  world thread between two ticks, clears and refills the weights in one call,
  and sets an existing arena type's fields to the values they had: a queued
  group holds an arena type and no template, and an arena still closing is a
  copy, so neither is touched. The table is every world's, so matches take
  turns at it under a lock and the weights go back to one each. An arena that
  cannot be set in three tries voids the match.
- **A side is not told which model it faces**, and starts from an empty
  workspace.

The scheduler plays owed pairs after owed scored attempts and before new
freeplay sessions, both sides launched or neither. A pair with its match
counted owes nothing, on any later harness series too, so a pool played out
launches nothing until `arena.matchesPerPair` is raised, an entrant is
added, `arena.countFrom` sets earlier matches aside, or the format changes. A
void match is played again after half an hour, and after three that did not count the pair is held for the operator to look at.

## Defining a dungeon

An instance a campaign can target is data, `runner/dungeons/<id>.json`, read
through `runner/src/dungeons.ts`: its map, the area trigger at its door and
the outdoor volume that trigger fires in, its size and kind, the level a
reference party is staged at, the bosses in route order with the optional
ones marked, the kill that clears it, and the fixture scenario that stages a
party outside it (`staged`); and, where a move to the door's centre rounded
is refused, the point an objective states instead (`portal`, Onyxia's Lair's
alone), which the entry check judges in its place. The Deadmines entry is the template and carries
exactly the facts the two Deadmines ids have always been read by; the board,
the run timeline's boss marks, the camera's boss cuts and the party page all
read it from there, so a run in another registered instance gets its own
bosses everywhere without a reader learning its name.

A boss is an encounter, and most encounters are one creature's death. One
the core credits only once several creatures are all dead (Naxxramas's Four
Horsemen, whose credit is a spell cast after the fourth death) lists them as
`all`, keyed by one of them: it counts once every member has died with no
reset of the fight between the first death and the last, because a wipe or
a reset brings the dead ones back. That is read off the kill lines every
member's client is told, so it needs nothing recorded for it. An encounter
credited by an event no client sees as a death (the Icecrown gunship,
Valithria Dreamwalker, the Halls of Stone's Tribunal, the Trial of the
Crusader's faction champions drawn at random) stays off the route, and the
entry's note says so. The end is always one creature's kill, which is what a
kill-target ending waits for, and an attempt clears only with that kill.

No campaign definition or episode file names a dungeon, so adding an instance
moves no schema, no hash and no scored group. The board finds its dungeon
from the scenario its task definition's `start.staged` names. Everything else
needs no lookup: boss entries are creature entries, one creature each, so no
entry is two instances' and a kill's entry alone says it was a boss, and in
which instance. A map can hold several entries, one a wing (the Scarlet
Monastery's four, Dire Maul's three, Blackrock Spire's lower and upper
halves, Stratholme's two), each with its own door or end and its own
bosses, so the instance map alone names a dungeon only where one entry is on
it (`dungeonByMap` gives none on a shared map); a reader takes the run's
staged scenario, and the map only as a fallback.

An instance below 80 and above 24 stages the level-20 party's five at a
levelling bracket, 30 to 75 in steps of five
(`infra/fixtures/bracket-loadouts.ts`), so such an entry's `level` is one of
those (or 20 or 24, the level-20 party's own). A bracket member is keyed by class at that level: its class's raid
build cut to `level - 9` points, the trainer's spells to the level, and
generated greens and blues (`infra/fixtures/bracket-data.ts`): through 60
what a player three to eight levels below would wear, a few item levels
under the classic dungeons' blues; from 65 what a player zero to five levels
below would wear, which ends at the Burning Crusade dungeons' normal blues
(item level 115 at 70), because there item levels climb three a level and
the classic lag left a level-70 party a tier under them. Its stocks follow
the raid kit's (40 food, 60 drink, 40 healing and mana potions, up to a
hundred of each class reagent) and its money ten full repairs of its set, so a long run
with wipes does not run dry, and the stager clears what character creation
left in its bags, the Hearthstone kept. A bracket rogue and the level-80
one pick locks at the level's cap (5 x level) with Pick Lock known, as a
rogue who picked locks on the way up does, where a fresh character's
Lockpicking stood at 1 under every lock; the level-20 and level-24 rogues,
which the scored Deadmines groups' staging hash covers, stay at 1. The
level-20, level-24 and level-80 loadouts do not move for the brackets.

A new instance is a probe target and nothing more. The scored machinery (the
episode ids, the ladder's board, the tiers) stays the Deadmines', and an
instance becomes an eval only by the operator's decision and a new id. An
entry is registered with its staging: its `staged` scenario exists with a
spot for each member of the group staged there (five, or a raid's size), and
its `level` is the one the party smokes and every checked-in definition staged
there use (`infra/dungeons-registry.test.ts`). The generator stands those
spots out of reach of any creature that would attack a member while the
party is staged, which takes a few minutes with nobody driving it, and the
stager refuses to hand a run a member that died meanwhile
(`infra/dungeons/hostiles.ts`, `infra/fixtures/stage-party.ts`). Where an
override accepts a door's hostiles, the spots are the floor's least inside
their reach. It also names the trigger
inside that leads back out (`exit`). The party smokes read their dungeons
from the registry, so a registered instance is a `--scenario` they take. Ids, coordinates and short names only,
read from the pinned core's world tables and the client's DBC files, with
where each came from in the entry's `note`; never game text.

An entry's `size` is also the one place a party larger than five is allowed.
A group is five; a definition whose staged start is outside a `kind: "raid"`
instance may declare a party up to that instance's size, played by one agent
(`agents: 1`): a party of agents is stamped one member a run, and that stamp
stays a group's. The stager takes the same count from the same entry, and
forms a raid group before the sixth member because the core admits only a
raid group at a raid's door; the party smokes stage and walk a raid as they
do a group (`--scenario dustwallow-lair`). Onyxia's Lair, ten players at 80,
is the first (`onyxia@1`, an unscored probe). A probe stamps no staging
hash: the stager reads the loadouts from the build it runs, so a retuned kit
reaches a published version at the next release. `onyxia@2` is `@1` again on
the item level 226-232 kit, so the two kits' attempts neither pool nor share
`maxAttemptsPerCell`. Its members name their talent
tree (`spec`), because a raid carries two of a class: a member's loadout is
keyed by class, spec and level (`infra/fixtures/raid-loadouts.ts`), and a
member that names none wears its class's level-20 loadout as every party
always has, so no existing definition or staging hash moves.

**Generated entries.** The level-80 sweep (operator, 2026-12-02: every
level-80 five-player dungeon and the ten-player raids that end on a kill,
normal difficulty first, one agent driving the group) is not written by hand:
`infra/dungeons/generate.ts` derives each instance listed in
`infra/dungeons/overrides.ts` from the pinned core's world tables, with their
updates applied, and the client's DBC, area grid and navmesh, and writes its
registry entry, the scenario that stages its group
(`infra/fixtures/scenarios/<name>.json`) and its probe definition. Deriving
rather than copying means a core bump shows up as a diff when the generator
is run again, and every entry reads its facts the same way. The door is the
trigger `areatrigger_teleport` sends into the map. The spots are on the
navmesh floor where the instance's way out lands a party, clear of every
trigger. The navmesh is built without game objects, so it runs through a
doorway whatever its door's state, and the floor round the landing can lie
on both sides of a shut door (`infra/dungeons/doors.ts`): where one stands
within 100 yards of the entrance, every spot stands on the side a player
arriving is on, the walk to it from the graveyard a ghost is sent to
crossing none of them, and two yards or more from its line. No member is
staged past a door the party has to open on its way to the portal, nor in a
room behind one off the way. Where the floor round the landing and under
the entrance holds too few spots on that side, they stand round the walk in
ten yards before the first such door, and past 40 yards from the portal the
override names the distance the objective words. Where several portals stand
close together (the Scarlet Monastery's four wings in one hall), a member's
walk into its own can pass through another's, and the module fires the first
volume the walk stands in, taking the member into the wrong instance
(`infra/dungeons/portals.ts`): no spot stands where that walk, the module's
own route for the move of the portal's centre and of the centre the
objective rounds, passes within two yards of a trigger that leads anywhere
else before it enters. The door audit names a staged member whose walk does.
The bosses are the normal mode's encounters in `DungeonEncounter.dbc`
order, each named by the creature `instance_encounters` credits.

What the tables cannot say lives in the overrides file, each with its
reason: which door, where an instance has several; the creature whose kill
ends an encounter credited by spell; random or optional bosses; and the place
phrases the objective uses. An encounter credited by spell with no kill (the
Four Horsemen, the Faction Champions, the Gunship, Valithria) gets no boss
entry, and its entry's note says so. When the generator cannot derive
something, it stops with the reason rather than guess. The probes come from
one template (`infra/dungeons/template.ts`): stockade@1's shape for a group
of five at 80, which wears the raid loadouts of its five classes, and
onyxia@2's for a raid of ten. Only the members, the place, the portal, the
dungeon and the boss are substituted, and the distance to the portal where
the party is staged farther off than a few yards (`distance`). A test renders stockade@1 and onyxia@2
from it byte for byte. Each probe allows one attempt a square. A written
definition is never rewritten, so a probe runs again as a new version: its
override names the version and why (`version`), the why becomes a sentence of
the note, and the earlier file stays as it was written.

The same generator covers the classic and Burning Crusade five-mans
(operator, 2026-12-02: a probe for every dungeon), with the five-member party
at a level picked per instance rather than at 80. The level is the highest
staging level (20, 24, 30 to 75 by fives) at most two above the end boss's
`creature_template` level, so the party meets the end at about its level and
never far above it; it must also sit inside the dungeon finder's range for
the instance (`LFGDungeons.dbc`) and above the door's minimum, or the
generator stops and an override names the level with its reason. A Wrath
instance stays at 80 on the raid kit. Below 80 the probe's members are
stockade@1's as they stand, naming no spec, so each wears its class's
level-20 or bracket loadout. A wing is the finder's dungeon of the same name
(`lfg` in its override): its end is the encounter `instance_encounters`
marks as that dungeon's last, its bosses the encounters after the previous
wing's last, and its door the trigger that lands a party where
`lfg_dungeon_template` puts the finder's group; the same rule picks the
front door of a two-door instance (Gnomeregan, Uldaman). The members hearth
to the Alliance city of the continent the door is on (Stormwind, Theramore,
Shattrath, Dalaran for Northrend).

A door on the route that asks for a key the party would otherwise lack is
met by staging the key: the override names the item and why, the scenario
carries it (`keys`), and the stager gives it to the leader with its supplies
and reads it back off the saved inventory. A real player who has been there
holds the same key. Which keys are staged, and the doors each one opens, are
in each entry's note. The Violet Hold's door has no key staged (its key is a
quest's reward): the party stands on the approach's side of it, and the
staged rogue's Pick Lock opens its lock, which takes lockpicking 365.

Run it by hand from a checkout with the pinned core and the server data
directory: `bun infra/dungeons/generate.ts` for every instance,
`bun infra/dungeons/generate.ts <id>` for one, `--check` to change nothing
and fail if anything would change (`--core` and `--client` point elsewhere).
It also needs a C++ compiler: the spots are held to the module's drop guard
over the route each member's move of the door would walk, compiled from the
stack's own module sources and the core's Detour (`infra/dungeons/route-guard.ts`),
because a move that ends in the door is still refused when its route climbs
a ledge no client walks. Adding an instance is one override plus a run. A campaign file it already
wrote is never rewritten, because a published version is never edited. The
hand-written four (the Deadmines, Shadowfang Keep, the Stockade, Onyxia's
Lair) stay as they are.

What stays by hand, in the overrides with a reason each: the ids, scenario
names and place phrases; a wing's or a Burning Crusade instance's short name
where `Map.dbc`'s is not it; the door where the finder does not decide it;
the creature for an encounter credited by spell; skipped, extra and optional
bosses (one an event or an unstaged item summons, or another wing's met on
the way); the keys; a staging anchor and way out where no trigger out lands
near the door (Stratholme's main gate), or where the floor it lands on is on
a hostile patrol (Razorfen Kraul, whose spots stand on the walk in's own floor
south of the patrols: a rise beside the walk passed the door's route but its
face down to the walk was a fall the drop guard refused, and the floor search
never leaves the floor an anchor names, so an anchor is put on the walk in;
and the Scarlet Monastery's Graveyard, whose party at 30 stands about 100
yards north of its portal on the walk in: in the hall within the patrol's
reach a member died while staged, and the floor beside its portal clear of
the patrol holds four spots, not five);
the approach where a shut door stands
near the entrance and the walk from the graveyard is on no navmesh (the
Arcatraz, reached in flight); spots within a hostile's reach where no floor
on the approach's side is clear of it (the Scarlet Monastery's Library and
Armory, at 35 in the hall the Cathedral's party is staged in at 40:
operator, 2026-12-07, the hall rather than a floor past a shut door); a
longer clock (Blackrock Depths,
six hours); and Blackrock Spire's party of five where `MapDifficulty.dbc`
caps it at fifteen. Which bosses are on the route is coarse below 80 (every
encounter of the wing unless an override says otherwise): no board reads a
probe's route yet.

Left out for now: the Culling of Stratholme, Halls of Reflection, the Oculus,
Trial of the Champion, Pit of Saron, the Eye of Eternity, Ulduar and the
Vault of Archavon; below 80, Ragefire Chasm (its door is inside Orgrimmar),
and the Escape from Durnholde and the Black Morass (a quest gates their
normal mode, and each ends on an event rather than a walk to a kill). Heroic
modes come later as their own versions.

## `probing` — the probe-campaign episode

A probe exists only as a cell of a published, versioned campaign definition
(operator decision, 2026-10-09). A campaign is a matrix: **cells** (the start:
race and class) × **arms** (the harness: image, command, args) ×
**assignments** (the models). Every square is one (cell, arm, assignment) run
target. A campaign has two halves:

- **The definition, as data** (`runner/campaigns/<id>@<version>.json`,
  validated by `runner/src/campaign-def.ts`). This is the static half: the
  question, the cells, the arms, the objective if there is one, the ends, the
  clock and watchdogs, the tool-call guard, `wikiCoords`/`wiki`,
  whether a paused run resumes, and the attempt cap that says when a square is
  abandoned.
- **The store row** (`campaigns/<id>`, `docs/RUNBOOK.md`). This is the
  dynamic half: which version is active, whether it is enabled, which roster
  entries sweep it and how many counted runs each owes per square, the account
  it is pinned to, and whether an unhealthy model is skipped.

**Publishing.** A definition reaches the fleet by being published
(`runner/src/campaign-publish.ts`), with no release. The CLI validates the
file, computes its content hash, and checks provenance: the file is committed
and unmodified, and its last commit is on a branch on origin. Today's rule is
any origin branch, so a pull request can carry its own campaign next to the
code its arms test (operator, 2026-10-11); `PUBLISH_RULE` is one constant and
can be tightened to origin/master. It then writes `campaign-defs/<id>@<version>`
into the config store as `{definition, hash, source: {commit, path, branch},
publishedAt}`, where `branch` records which origin branches held the commit
and is informational only.

- **A published version is never edited.** The store refuses a second publish
  of the same key with a different hash, and no generic write path (the
  config CLI's `set`/`patch`/`delete`, the `/admin` page, a reseed) can touch
  the prefix. A cell whose meaning changes under the same id re-scopes every
  run already recorded against it: class-probe's `nightelf-hunter` cell did
  exactly that before definitions were versioned. A change is a new version.
- **A row naming an unpublished version is refused** by its store key, and the
  rest of the config stands. So is a row that does not read (no version, an
  unknown key — the store will not write one, but an older image's may be
  there) and a published definition that no longer checks out: one bad row
  never empties the board.

**Arms.** An arm is `{id, note?, image?, command?, args?, agents?}`, and a definition
has at least one; a sweep that tests nothing harness-side has one arm
`{ "id": "base" }`.

- `image` absent runs the fleet's release image at launch. Present, it names
  a build: a tag, a `@sha256:` digest, or both — never an untagged ref or
  `:latest`. Which registries a run pod may pull from is the launcher's rule
  (`docs/RUNBOOK.md`, "Run pods").
- **A definition with more than one arm pins every arm's image.** Harness
  drift between builds is as large as a model difference, so the arms of a
  comparison are always named builds. A single-arm sweep may float.
- `command` absent runs this repository's runner. Present, it is the
  container command, so a harness that is not this repository's can be
  launched if it honours the run contract (`docs/ARCHITECTURE.md`).
- `args` are appended after the supervisor's own argv. They may not name a
  shape flag or any flag the supervisor sets; the compaction window
  (`--compact-window`) is the one exception, because varying it is what such
  an arm is for (operator, 2026-10-11). An arm that passes none runs the
  entry's stated window, else the driver's default like any fresh launch:
  300k on claude-code (operator, 2026-11-10), for a definition published
  before the default as for a new one, because a campaign is a spike and is
  not kept comparable across such a change. An arm that measures the CLI's own
  window says `--compact-window auto`. An arm that sets the window cannot run
  an assignment whose roster entry sets one too, nor one off the claude-code
  and codex drivers: the planner refuses that (assignment, arm) pair before
  any launch, under the key `<id>@<v>:<ref>:<arm>`, because a launch that
  fails spends an attempt. A window the CLI would cap to its own limit is
  known only once the CLI reports the model's window, so that run ends as
  `harness-error` after its first turn (runner/README.md, "The compaction
  window"). The arm's window is in the run's tuple, not the entry's identity:
  the run stays the entry's it ran as (`config.ref`) for its lane, its ladder
  and its resume, and it counts in its own arm's square, so two arms that
  differ only by window never pool.

**The launch rule.** Before a probe starts, the launcher writes
`runs/<id>/campaign.json` (`runner/src/campaign-file.ts`): the campaign, its
version and hash, its provenance, the cell, the arm and the whole definition.
`run.ts` takes `--campaign-file <path>` as its only campaign input
(`runner/src/campaign-launch.ts`):

- `--episode probing` needs it, and it implies `probing`.
- The run's shape comes from the file alone. Every flag that would set part of
  it is refused: `--objective`, `--race`, `--class`, `--wiki-coords`,
  `--wiki`, `--max-tool-calls` and the watchdog flags.
- A file that disagrees with itself (its hash, its cell or its arm not the
  definition's own) is refused, and so is an arm that pins an image in a
  process its launcher did not start in an image (`WRATHBENCH_RUN_IMAGE`
  unset).
- `run.ts` refuses any flag it does not read and any flag given twice, so a
  typo in an arm's args fails the launch instead of running the base harness
  under the arm's name.
- The run is stamped with the campaign, `campaignVersion`, `campaignHash`, the
  cell and the `arm`; a fleet launch also stamps `ref`, the roster name it ran
  as, and a run pod `image`, the reference it was asked to run.

The fleet's argv for a probe is its identity, then the arm's args:
`--episode probing --campaign-file data/runs/<id>/campaign.json --ref <name> …`.
A directory holding only launch files (`campaign.json`, a run pod's
`image.json`) is not a run: the next fresh launch onto that id overwrites
them. A fleet launch that fails before the run writes anything — the launcher
refused it, its pod never ran, or run.ts refused its flags — is still an
attempt on its square, so the roster turns its directory into a stub run:
the stamps the run would have had and a termination of `launch-failed` with
the reason, no trajectory. It counts toward `maxAttemptsPerCell` and never as
a run, is listed rather than archived so the campaigns page counts the
attempt the scheduler counts, and is no rung on the defer ladder. A pod the
namespace's ResourceQuota refuses at creation is the exception: that is no
capacity, not an attempt, so no stub is written and the square is picked
again once there is room. An arm that
pins an image or a command while run pods are off, or off the cluster, is a
refused pair and is never launched at all. A hand launch goes through `infra/run-episode.sh --campaign <id>@<v>
--cell <id> [--arm <id>]`, which writes the same file from the store where the
store is; it refuses an arm that pins an image or a command, which only the
fleet can launch in a run pod.

- **Duration.** The definition's. The ninety minutes in the episode table is a
  fallback no launch reaches, because every definition states its own clock.
- **Start state.** A fresh level-1 character of the cell's race and class,
  unless the definition's `start` says `staged` (operator, 2026-10-19: the
  Deadmines party's predefined loadouts). A staged start is a character the
  operator's stager put in place before the launch — the definition's fixture
  scenario applied, at the `level` it names — which the run is launched on by
  name (`--character`, refused on any other start) and keeps through hygiene;
  the launch note says it already exists and must not be recreated. A
  definition that says nothing starts fresh, so every definition published
  before `start` existed means what it meant.
- **Solo staged starts.** A staged start with no party is one character's,
  and names its kit (`start.kit`): `creation` is the character as character
  creation made it, with the scenario written at its own level (position,
  homebind, quests, money, taxi nodes, the scenario's own spells, skills at
  the level's cap) and no gear, trainer spells or talents; `loadout` is the
  party loadout of its class at 20, 24 or a bracket, alone and ungrouped. A
  creation kit's cells are pairs the client creates, all of one side. Its
  row draws one eval-pool account per attempt (`accounts: "evals"`, the only
  form it takes), the fleet names the character from the run id, and the
  attempt's ordinal draws the start spot from the scenario's spots
  (`partySpots`, or its one position), so attempt k of every arm starts on
  the same one. The run stamps `config.start` (scenario, kit, spot, staging
  hash) as labels, never keys. One attempt of a campaign is live at a time,
  as for a drawn party.
- **Parties.** A definition with a `party` block launches each square as that
  many runs of the assignment's model at once, one staged character each:
  started, stopped and given one verdict together, and tallied as one attempt
  (docs/proposals/GROUP-PLAY.md; `infra/party-fate.ts`). Each member carries
  its own role, start, character and objective, and its cell carries the
  leader's start. The first member to leave the world ends the others as
  `party-ended` or pauses them as `party-paused`, naming itself; when it left
  because its run met the definition's end, the others are ended on that same
  reason instead, so all five carry one counted verdict. A member that
  dies in the game is not one that left. A party is counted when every member
  is on disk, none is `launch-failed` or still in flight, and every member
  that ended on its own verdict counts; a paused party resumes whole or not at
  all. Unscored like every probe.
- **One agent, the whole party.** An arm of a party definition may say
  `agents: 1`: each of its launches is one run on which one agent drives
  every member's staged character (fan-out, `docs/ARCHITECTURE.md`), beside
  the five-agent arm with the same staging and ends (operator, 2026-11-11,
  Shard/wrath-mcp#29 decision 2: a probe arm first, for a baseline against
  the five-agent results). Its objective is the definition's top-level one,
  which a party definition states only when it has such an arm; its run
  carries the leader's start, the party's accounts and characters
  (`config.fanout`, from the campaign file's `fanout` half) and no
  `--character`, and it is tallied as one run, not as a party. The fleet holds
  every one of its accounts and one credential slot for the run's life.
- **A campaign's credential.** A pinned campaign's store row may name the
  credential its launches take (`credential`; operator, 2026-10-19: the
  Deadmines party on the second Claude subscription). It overrides the
  assignment's own placement for that campaign's runs only and never reaches a
  scored run of the same entry, so pinning a probe to a credential does not
  move an eval.
- **Objective.** Allowed, and set only by the definition. The to-level-10
  campaigns carry none: the standing goal already drives levelling, and naming
  a level is the statistic the goal wording avoids. An objective replaces the
  broad goal for that run rather than adding to it (operator, 2026-10-21): a
  Deadmines party told its objective was "in addition to the standing goal"
  left the dungeon after some wipes to level in Westfall, which the goal
  endorsed.
- **Prompt.** With no objective, the standing goal and nothing else: no
  clock, whatever the budget, so a definition without one reads exactly as
  every probe before it. With one, the world facts, then one sentence stating
  the clock from the definition's `episodeMs` ("This run lasts four hours.";
  none when the budget sets no episode limit), then the delimited objective
  block in place of the goal's two directive sentences, then the same body as
  every run (`runner/src/prompt.ts` holds the wording).
- **Watchdogs.** The definition's. Every definition so far keeps the no-XP
  watchdog off, for the same reason it is off on `e360` and more so: a probe
  may spend its whole budget walking somewhere in order to find out what
  happens there.
- **Tool-call ceiling.** The definition's, sized as a runaway guard.
- **Ends.** A definition may say what ends a run as reached, the first met
  ending it (`runner/src/end-conditions.ts`). Each is the server's word, not
  the model's, and the model is told none of them.
  - A level: `stopAtLevel`, or `{ "level": N }` in `end` (one spelling per
    definition). The run ends as `level-target` on the first server-observed
    level at or above it.
  - A kill: `{ "kill": { "entry": N } }` in `end` (operator, 2026-10-21:
    deadmines@4 ends on Edwin VanCleef, 639). The run ends as `kill-target`
    on the first `kill` record of that creature credited to this character or
    a member of its group. The record is `SMSG_PARTYKILLLOG`, which the server
    sends every member of the tapping group wherever it stands, the victim's
    entry read off its guid when this member never saw it; a kill outside the
    group is never sent, and a killer who is not a member is not credited.
    Kill records skip rank-0 victims, so a kill end names an elite or a boss.
  - Five read off the session record's own rows as the stack writes them
    (`wrath-mcp/docs/SESSION-FORMAT.md`), never off server internals, folded
    as each row is written so no crossing between two drains is missed:
    - `{ "quest": { "id": N } }`: an events `quest` row, a turn-in the server
      confirmed (`quest-target`). A kill quest's scenario ends on the quest,
      since a rank-0 kill is never recorded.
    - `{ "area": { "id": N } }`: an events `zone` or `area` row whose `to` is
      that AreaTable id, a zone or a subzone (`area-target`). The run's very
      first zone and area readings, which have no `from`, are where the
      character stood when the record began and are not read; a later
      reading with no `from` (a restarted recorder's) is.
    - `{ "spell": { "id": N } }`: an events `spell` row, that spell joining
      the spellbook after the run's first login list, or a restarted
      recorder's login list holding it (`spell-target`).
  - A record end is one character's: a definition whose arm drives a whole
    party on one run (`agents: 1`) names none.
    - `{ "taxi": { "area": N } }`: a flight landing there: a `taxi_landed` row
      whose zone or area is that id, or the first zone or area reading within
      thirty seconds after one (`taxi-target`).
    - `{ "reach": { "map", "x", "y", "radius" } }`: a trace position sample on
      that map within `radius` yards of the point on the plane, the radius at
      least 5 (`reach-target`).
  - All of them outrank every watchdog but the stale-character check, so a
    run that got there in the tick its clock ran out ended because it got
    there.
  - All of them are verdicts and count like `episode-limit`. The measurement
    is taken, and the rest of the clock would buy nothing. A party member's
    end ends the party on the same reason (above). `endFromRecord` reads a
    record after the fact the way the live run read it.
  - Otherwise a probe ends on anything, including `manual`.
- **Done.** A square is done when it holds the assignment's `runsPerCell`
  counted runs, or capped once it has had the definition's
  `maxAttemptsPerCell` launches with nothing still in flight.
  - Both are counted per (campaign, version, roster name, arm, cell), by the
    run's own stamps and nothing inferred. A newer version that reuses a cell
    id is never credited with an older version's runs.
  - One tally serves the scheduler and the campaigns page
    (`campaignSquares`), so "complete" is exactly "done plus capped equals
    wanted".
  - Completion is derived from the runs on disk, never recorded. The one
    exception is the operator's: a version the store row lists in
    `concluded` is finished whatever its squares hold, launches and resumes
    nothing, and the page marks it as that verdict, with its counts unchanged.
  - A counted attempt that ended on one of the definition's ends (or, for a
    level, got there) is also **reached**, which the grid shows as reached of
    counted; a party is one attempt either way.
- **Resuming.** A paused probe whose definition says resume comes back under
  the job it was spawned as, rebuilt from its own `campaign.json`, arm
  included.
  - A probe paused before campaign files existed is given one, rebuilt from
    the published definition its stamps name (its version, its cell, and its
    arm or the definition's only arm) and written beside it before the
    resume. It keeps the stamps it started with, so a run from before arms
    still belongs to no square. A version nobody published rebuilds nothing,
    and the lane's rule ends or lists that run as before.
  - When a run pod ran it, the launcher relaunches the image digest it
    recorded in `image.json`, so such a probe is not gated on the harness
    series this supervisor runs while run pods are on. Any other probe — one
    that ran as a child process, or any probe once run pods are off — would
    resume on this supervisor's build, and keeps the series gate like every
    other run.
- **Scoring.** **Unscored, always** — the `scored: false` flag is what excludes
  it from the Ladder and every chart, through the same predicate that excludes
  `freeplay`. It still appears in the runs table, which lists every
  run regardless of scorability. Nothing about a probe is a second mechanism.
- **Promotion.** None in either direction, and no target: no tier can buy a
  `probing` run, which is enforced by the type of a tier's run counts rather
  than by a check someone has to remember (`ScoredEpisodeId`). A campaign takes
  a model only when the model owes no counted eval and holds no live or paused
  run. A paused freeplay character therefore blocks its model's assignment
  until that character is ended or resumed.
- **Re-arming.** **A new harness series does not re-arm a campaign.** This is
  the property that separates a probe from an eval, and it falls out rather than
  being built: re-arming is only consequential through a target, and a
  permanently-zero target has nothing to un-meet.
- **Pins in the tuple.** `episode: "probing"` and the unscored reason. The clock,
  the watchdogs and the campaign stamp are recorded, like everything else, but
  carry no comparability claim. That is why a probe run is never reported as
  "overridden": there is no group for it to have fallen out of.

**Old runs.** A run from before arms carries no `arm` (and the oldest no
version or roster name), so it belongs to no square. It keeps its stamps and
stays on the runs pages; it is simply not on the campaigns page. A run whose
race or class is not its cell's declared start (a party member's own start
for a party) is flagged, never relabelled. The fixed loop only tells the model
the pin and the model creates the character itself, so the flag reads the
character the run's session record shows it played as well as the launch
config, as before; a 0.5 run, a fan-out run and a character not yet in the
world have no such record. It is an annotation after the fact: the square's marker on
the campaigns page and the `start` line of `bun wb inspect campaign`, never a
change to what counts.

**The campaigns page.** An index of published versions (state, progress, live,
cost, refused store rows), and a page per version with its arms, a cells ×
(assignment × arm) grid and an arm comparison per assignment. Nothing is
sorted by a result: `probing` has no comparability group.

**The to-level-10 campaigns.** Both share one shape: `e360`'s leash with a
12-hour play ceiling, stop at level 10, resume on pause, three attempts per
square, and one arm on the release image.

- **race-probe@1** holds the class at Warrior and takes each of the ten races
  from its own start. A Blood Elf cannot be a warrior in 3.3.5a, so that cell
  is a Rogue.
- **class-probe@2** holds the start zone at Coldridge Valley for the seven
  classes a Dwarf or a Gnome can play. It adds a Draenei Shaman and a Night Elf
  Druid, the only Alliance options for those two classes.
- **Death Knight is in neither.** The server creates one only on an account
  holding a level-55 character, and it starts at 55.
- **The Horde starts** and the two map-530 starts had never been driven
  before race-probe@1. `infra/smoke/race-probe-starts.ts` creates, walks and
  takes a quest at each one.

`probing` and `freeplay` are both steered and both unscored. What separates them
is the relationship to the schedule: a probe campaign is **commissioned**, runs
a defined sweep to completion and is then disabled, while freeplay is the
standing sandbox that never finishes. Duration separates neither pair.

## `freeplay` — labeled and unscored

- **Duration.** Uncapped by the id. A `freeplay` run may set any wall clock or
  none; the navigation probe runs six hours because that is a convenient
  session, not because the id requires it.
- **Ceilings.** Per job, not per id. A `freeplay` run that names no
  `maxToolCalls` gets the runner's own 500-call runaway guard — the id pins
  nothing. The one exception is the
  policy-generated session in the `idle: "unlimited"` lane below, which
  materialises with no ceiling at all. It is the *job* that earns this, not the
  ref: a freeplay job written into the fleet config that names an idle-capable
  ref is an ordinary experiment and keeps the 500.
- **Start state.** Whatever the experiment needs: the roster entry's `race`
  and `class` (Human Paladin when it states none), or, with `chooseStart:
  true`, the model's own choice (operator, 2026-11-15). Such a run is told at
  its first launch that it may create any race and class the server allows,
  with the pairs listed by id; it names them at `createSession` like the name,
  through the client's character-create; a pair no character can have is
  answered with the same list beside the failure. What it chose is written
  over the launch's placeholder in the run's config (and a `start_chosen`
  record) once the character is in the world. A continuation keeps the
  character it has.
- **Objective.** Allowed. One of the two steered ids where the operator may tell
  the agent where to go, and where `wikiCoords` may be on (the run-dimension
  rule in `docs/METHODOLOGY.md`; `freeplay` was the only steered id until the
  probe lane arrived). As on a probe, an objective replaces the broad goal for
  that run; freeplay states no clock either way.
- **Watchdogs.** Set per experiment; recorded, like everything else.
- **Ends.** Anything, including `manual`.
- **Scoring.** **Unscored, always.** The run carries the same `unscored`
  labeling machinery as every other steered run, so a freeplay result cannot
  drift into the Ladder by being forgotten about.
- **Promotion.** None in either direction. A freeplay run neither qualifies nor
  disqualifies a model for anything.
- **Extras.** A model whose entry says `idle: "unlimited"` takes its extras
  here; the default `none` buys nothing, and those are the only two values
  the axis has — a race/class sweep is a probe campaign, not an idle mode,
  because it is an unscored question and would otherwise be asked in the scored
  lane. The policy gives it one continuous freeplay session at a time, beside
  its scored runs and after them in line for an account or a slot (operator,
  2026-12-22), with **no episode wall-clock cap and no tool-call ceiling** — a runaway guard sized in calls per
  thirty minutes means nothing on a session with no minutes, and it was ending
  these sessions in its own right: four of the first six `sub-opus-low`
  freeplay runs terminated `tool-call-limit` at 500 calls, after which the fleet
  started a fresh run on a fresh level-1 character. A policy-generated freeplay
  job on such a ref materialises with `maxToolCalls: null`, and only that
  combination does — a hand-written freeplay job on the same ref does not. It is governed by the 20-minute
  idle watchdog; when the model remains active, its character and progress
  continue beyond six hours. When that session ends, the next tick starts
  another **on the same character**: within a harness series a character is
  durable across the operator's disable/re-enable and across its own endings, so the
  next attempt is launched `--continue-from` the last one — same account,
  same character, the scratchpad carried forward — and records the lineage as
  `continued_from` (docs/RUNBOOK.md, "Freeplay characters are durable"). Such a run is stamped `extra: true` — an attempt, shown as an extra
  on the Models page and counted under `freeplay` on the About page, never counted
  toward an `e90`/`e360` target. A new harness series re-arms the scheduled runs
  (counting is series-keyed), and freeplay starts again on a fresh character: a
  character does not carry across a series, and the
  earlier series' characters stay in the realm untouched. A held (`campaignOnly`)
  entry has no scored runs, so with `idle: "unlimited"` it plays freeplay alone.
- **Pins in the tuple.** `episode: "freeplay"` and the unscored reason. The
  other fields are recorded but carry no comparability claim.

`e360` is six hours long; `freeplay` has no episode wall-clock cap. Duration is not what
separates them — steering is. `e360` is the standing goal with a longer clock;
`freeplay` is where a human is allowed to point.

## The scripted reference run

Not an episode id and not a model: the ceiling on what the SDK surface allows,
one per harness series (docs/METHODOLOGY.md, "Scoring"; operator, 2026-10-19).
It is launched under a scored id's shape and is never a member of that id's
group.

- **Driver.** `--driver reference` (`runner/src/reference-adapter.ts`; the
  program is a private build input, loaded at launch by
  `runner/src/reference-program.ts`, and a build without it refuses the
  launch — `docs/RUNBOOK.md`, "The scripted reference run"). The fixed loop
  runs it the way it runs a model: each turn is one `run_snippet` call, played
  in the run's one sandbox and session, under the run's `snippetTimeoutMs`, and
  recorded as a model's turns are. What the driver reads is the tool result a
  model would read, and nothing else. The program in the snippet makes every
  decision from the state cache and acts only through SDK calls a model could
  make, so the run gets no observation and no action a client could not.
- **Route.** Part of the private program: a Human Paladin from Northshire
  Valley to Goldshire, quest by quest, then hunting Elwynn until the clock
  runs out. It is a speedrunner's route knowledge written as data: creature
  entries, quest ids and approximate positions, with no game text. The
  program still finds every NPC and every mob by looking at what is in view,
  and it skips a quest the NPC does not offer. The route's id and version are
  the run's `model` (`reference/elwynn-human-paladin@<version>`), so a changed route is
  a new line, never the old one moved.
- **Shape.** `--episode e90`: the 90-minute clock, `e90`'s watchdogs and its
  tool-call ceiling, `objective: none`, the reference wiki present and unused.
  The start is the route's (race 1, class 2). `loadRunConfig` refuses an
  objective, a continuation and a campaign; the launch
  (`resolveReferenceLaunch`) refuses any other start and any `--model` other
  than the route's.
- **Stamped, never scored.** Every record carries `unscored (scripted
  reference)` (`REFERENCE_STAMP`), and the driver alone says the same for a
  record whose stamp went missing. The scheduler's `isCounted` refuses it
  whatever model id it carries, so it is no attempt, no counted run, no
  promotion witness and no best level of any roster entry. The episodes table
  does not count it as a member, and the ladder's rows and their order never
  hold it. The fleet config and a hand-written roster refuse `driver:
  reference`, so the policy can never launch one. It is never published to
  the public site (docs/PUBLIC-DASHBOARD.md, "Runs that are never
  published").
- **Ends.** It never ends itself: the route's last step hunts, so the verdict
  is the episode's, normally `episode-limit`. A run that pauses is not
  resumed, under `e90`'s lane rule: the attempt is spent and a fresh one is
  launched by hand.
- **Launch.** By hand, on `PROBE`, once per harness series after the release
  that carries the series: `bun wb run episode --driver reference --episode
  e90 --account PROBE` (`docs/RUNBOOK.md`, "The scripted reference run").

## Runs that produced nothing

A run that terminates without a single model response is archived by the runner
as it exits (`data/runs/archive/`), so it never appears in a listing, a count or
a chart: it is a launch that did not happen, not a short episode. A *paused* run
with no response yet is not one — it is still in progress until the supervisor
decides what becomes of it. The scheduler still reads the archive, because
consecutive such launches are what the defer ladder backs off from
(`docs/RUNBOOK.md`, the scheduling policy). A fleet probe launch that failed
before its run existed is the one exception: its `launch-failed` stub stays
listed, because it is an attempt its campaign square counts, and it is no rung
on that ladder (`probing`, above).

## Runs that lapsed

A run can also stop without a verdict: it pauses, or it goes quiet because the
host slept or the fleet was down. What happens next is the **lane's** rule,
not the model's or the operator's (docs/METHODOLOGY.md, "Episodes, lanes, and
evidence"):

| lane | a pause | a stale run |
|---|---|---|
| `e90`, `e360`, `deadmines-solo`, `deadmines`, `onyxia-solo`, `naxxramas-solo` | failed attempt, retried fresh | ended, retried fresh |
| `probing` | failed attempt unless the campaign definition says `resume` | ended |
| `freeplay` | resumed | ended; the next tick launches the next attempt on the same character |

A failed attempt is an **attempt spent**: it numbers a run id, it shows on the
runs page with its reason, and it is never a recorded episode — the ladder, the
episodes grain and every chart drop it, the same way they drop a freeplay run.
Only a provider's pause (`quota-exhausted`, `rate-limited`, and
`provider-unresponsive`, a provider that answered nothing, which was counted as
`rate-limited` before it had its own name) is a rung of the model's cooling ladder; a fleet stop and an offline gap are the harness's doing.

## Runs launched without an episode

A run launched without `--episode` is not a member of any episode. It reads
`episode: null`, the scheduling policy counts it toward nothing (no target, no
promotion, no chart), and it therefore carries no comparability claim to
protect. So the bare idle default in the runner, 10m, stays as it is and is
deliberately not aligned with `e90`'s pinned 20m. It is the shape of an
untagged one-off, not a quiet third ruleset, and every run that is scored
passes the flag. The bare no-XP default is off, as on every episode
(operator, 2026-11-16, with `e90`'s); it was 45m, which a run launched before
keeps in its stored config.

## Runs before this page

A run launched before episode ids existed reads `episode: null`, and is never
back-labeled. It ran under the watchdog defaults of its day, which are not what
`e90` pins, and a tuple field is never recomputed after the fact:
saying nothing is more honest than asserting a comparability that was never
established.
