# Methodology

What a WrathBench result means and what would make it stop meaning that: eight
principles, then the decisions that apply them, each a rule and its why.
Mechanics live in the doc that owns the component. A change to anything here
is a change to what the benchmark measures — see "Changing this document".

## The principles

Every decision below is an application of a short list of rules. When a new
question comes up, these are what it is judged against.

1. **The server is the source of truth for what happened.** Success is
   declared from server state, never from the harness's own bookkeeping.
2. **The agent observes and acts only as a real game client could.** Client
   parity is also the ownership test: what a client does locally, the module
   does; what a player decides, the model decides; game semantics live in
   TypeScript, never in C++.
3. **The model is the only variable within a harness.** One loop, one
   prompt, one context policy, one surface, for every model under a harness
   label. Anything that would be tuning if it varied per model is either
   frozen into the harness version or recorded as a per-run dimension
   identical in shape for everyone. A scaffold that varies its prompt,
   sampling or tools by model id is configured out of doing so, and whatever
   cannot be is part of what its label means and is stated with it
   (operator, 2026-10-16).
4. **Record signals, derive scores offline.** The harness never computes a
   score; any number is a versioned derivation over recorded signals,
   recomputable over every past run.
5. **Stamped, never recomputed.** What a run was given is written down at
   launch and never back-filled, re-labeled, or re-derived against today's
   definitions. Saying nothing is more honest than asserting a comparability
   that was never established.
6. **Surface is earned, never speculative.** A helper or option exists
   because a trajectory showed models needing it, citable by run id.
7. **Feedback explains, never plays.** The harness may repair an input only
   when exactly one valid reading exists, and every rejection says what was
   received, what was expected, and the next step. It never teaches strategy,
   and silently wrong behavior is the one forbidden outcome.
8. **Game outcomes are values, not exceptions.** "You cannot walk there" is
   an ordinary answer. Throws are reserved for transport errors and absent
   answers.

## What WrathBench measures

**World of Warcraft 3.3.5a on AzerothCore, script-and-supervise.** The game
offers the richest decision space with an open engine and no established
harness; it is real-time and cannot pause, so per-action model decisions would
measure latency. The model instead writes a program of named routines in
TypeScript against the SDK, which the harness runs and tracks, sleeps until
it is woken, and intervenes (operator, 2026-11-14). The benchmark
therefore measures how well a model drives a fixed toolkit toward long-horizon
goals in a live world, and says so; SDK fluency is a
confound and the fixed harness is the mitigation. Episode cost is linear in
wall clock, and the legal posture is explicit (`docs/DATA-AND-LEGAL.md`).

**Fixed harness, frozen per version.** Surface, loop, prompt, context policy
and reference bundle are frozen per harness version, identical across models.
A score means "harness vX, model Y, episode Z" and old scores keep their label;
movement across versions is itself signal. The grain that groups evidence is
the **series**, `major.minor` of the harness stamp: a minor bump changes what
a run measures and restarts evidence; a fix commit does not, nor does a change
to what gets *scheduled*, because targets are stopping rules, not
measurements. The loop is the program loop for scored episodes and freeplay;
the persistent-snippet loop it replaced stays only as a legacy arm of probe
campaigns, and a scored or freeplay launch on it is refused (operator,
2026-11-14). The adoption did not move the series: a target counts only the
runs whose tuple names the loop and `yield` its entry now launches, so a
snippet-loop run in the same series is history, never a copy (operator,
2026-11-14); the same holds for a wiki other than the entry's (operator,
2026-11-14), but not for a routing: whichever provider served a model, its
run counts toward the model's targets (operator, 2026-11-16). Scored episodes on the program loop waited until a long-clock
program-loop run had been read; that read is done, and scored episodes are open
(operator, 2026-11-14; read and opened under the operator's delegation, 2026-11-15). The 1.0 series began at the v1 cutover, when the `v1` branches merged
to master (operator, 2026-11-15): every eval re-arms in it, and the 0.5 rows
stay readable as their own series. The SDK is versioned separately from the harness (operator,
2026-10-28). Its model-facing surface is still part of the surface frozen per
harness version, so changing it moves the harness version as before
("Changing this document"). The SDK version a run drove is a label only: it is
not part of the comparability tuple and filters nothing on the ladder or the
dashboard (operator, 2026-10-28).

**Harness and driver are separate words.** The *harness* owns the loop and
context: `wrathbench` (our fixed loop), `claude-code` or `codex` (CLI scaffolds
that own their own history and compaction); the *driver* is how the runner
reaches the model. The harness is a tag on every row, never a partition, and
it stays one because no model id runs under two harnesses in a scored lane:
the roster refuses it, and a variant of a harness runs only as a
probe-campaign arm until the operator promotes it (operator, 2026-10-16).
Nothing about a CLI harness unscores a run, and `stub` never scores because it
is not a model. **Each CLI scaffold is its own comparability group**
(2026-09-05): each contains a *different* unversioned summarizer, which is the
whole reason a scaffold is tagged apart from `wrathbench`, and disjoint ids
keep its rows from pooling with another harness's. What a scaffold does per
model that cannot be configured out is stated with its label (principle 3):
`codex` gives GPT-6 models its code mode and collaboration tools. Every
driver on the program loop sleeps through a `yield` tool, so each serves the
same tool surface; codex runs from before it did are their own condition
(operator, 2026-11-20). pi runs the program loop only once its adapter waits
on a wake, and until then runs only as probe-campaign squares (operator,
2026-11-14). A harness
setting has the harness's default and may be overridden per roster entry, as a
recorded run dimension like effort rather than per-model tuning (operator,
2026-10-16); the compaction window is one (claude-code, 2026-10-09), and a
general one that covers codex too (operator, 2026-10-11). On claude-code the
default window is 300k tokens, and codex stays on its CLI's own `auto`
(operator, 2026-11-10). Freeplay sessions and campaign squares take it now;
scored episodes take it from the series after 0.5, so every scored row of 0.5
stays on the one window it was made on and none is run again for the change.
A default never fails a run: above a model's context it means that model's
own limit, where a window an entry or an arm states is refused rather than
run as a condition it is not (operator, 2026-11-10). The two window campaigns ran one six-hour run per arm.
On Claude Sonnet 5.5, 100k, 200k and 300k reached levels 9, 8 and 8 with 27, 4
and 1 compactions, differences within one run's luck; compaction was benign at
every window, cost did not fall with the window (the 100k run cost 1.7 times
the 300k run, through cache creation), and the `auto` arm never produced a
run, so 300k is the largest window with a clean run behind it and bounds an
`auto` that sits near the model's whole context. On codex 100k thrashed (584
compactions, about 49 of the 360 minutes spent compacting), 200k and `auto`
were indistinguishable, and 300k would be refused as a cap on a 272k-window
model. `pi`, the pi coding-agent CLI, is
a labelled harness of the same kind, its own comparability group and
probe-only until the operator promotes it, and its campaign compacts at a
fixed 300k-token window (operator, 2026-10-20). An agent loop that is not
ours is the `external` harness, named by its declared agent and version: its
own comparability group with a declared, partial set of conditions, never
ranked with ours, and probe-only in v1 (operator, 2026-11-14).

## Client fidelity

**The two contracts.** The agent observes exactly what a real 3.3.5a client
connected to this character could observe, and every action is dispatched as
the client opcode a real client would send, through the character's own
`WorldSession` handler — never server internals (`wrath-mcp/docs/CONTRACTS.md`
at the pinned commit, `infra/PINS.md`; enforced
by the module, logged at the boundary). They are what make a server-side
control module defensible as a benchmark surface. Ambiguity resolves toward
the client: if it is unclear whether a client could see something, it is not
served.

**Client parity decides which layer owns a behavior.** What a client does
locally the module does without an agent action, because a model reinventing
it would measure the wrong thing. The one deliberate exception is routing
"move to position" against the server's navmesh, because a client's human
routes with eyes and the module has none. Nothing is inferred that the wire
did not say. The route is held to the ground the client walks, not the mesh's:
the 3.3.5a client walks up nothing steeper than 50 degrees (it compares a
surface's normal with cos 50, 0.6427876: the "climb angle limit" its binary
patchers document, and the slope namigator's client-mirroring navmesh uses),
while the server's mmaps are built walkable to 60 degrees for NPC pathing. So
the drop guard keeps its 50 degree climb limit, and before a refusal stands
the module re-plans with ground steeper than the client walks weighted up,
so a route the guard would refuse goes round the face where the mesh has a way
(operator decision, 2026-11-18).

**The benchmark's own clauses.** The contracts' authoritative text is the
stack's, and this document keeps the clauses that are the benchmark's
(operator, 2026-10-29). Wiki-recorded coordinates in the reference bundle are
withheld in scored runs and served only where the run's `wikiCoords` dimension
says so. A run may also be configured with no reference bundle at all
(`wiki: false`, issue #61): the tool is not offered and the prompt does not
name it, which narrows what the agent may see and never widens it. Quest
objective areas the server sends in answer to a client's quest POI query
(`SMSG_QUEST_POI_QUERY_RESPONSE`) are a packet the client receives and are
served (operator, 2026-10-29); quest locations read from the database stay out.
A successful accept returns the quest's objective areas, asked with the query
the client itself sends after an accept (operator decision, 2026-11-15).

**Changing the contracts.** Any widening of either contract is a major harness
version. Any narrowing is at least a minor version and is noted here. Before
v1 the stack's in-game additions (quest areas, dismount, flight, jump and the
rest of that work) ship within the 0.5 series instead (operator, 2026-10-30).

## The model surface

**Two tiers, deliberately unequal, and no middle tier.** The primary tier is
small — one obvious helper per common want, grown only by observed need (which
run showed models needing this?). The escape hatch — raw actions, the event
stream, the state cache — is public with the same stability guarantees. There
is no convenience middle tier: a composition every model writes graduates to
the primary tier; until then it lives in snippets. The raw tier is an allowlist
of ordinary client opcodes (`wrath-mcp/docs/CONTRACTS.md`); widening it is additive,
narrowing it is a harness change.

**The routine registry is the runtime's, not an SDK helper** (operator,
2026-11-14). The model's routines are the exported async functions of its own
`main.ts`, started and stopped by name through two tools, and the harness
holds which is running, on which version of the code, and restarts them from
the top after a save or a sandbox restart. It was earned by the freeplay runs
(`fleet-sub-opus-55-freeplay-claude-opus-5-5-20261020`,
`fleet-codex-sol-61-freeplay-gpt-6-1-sol-20261018-a3`), whose models launched
async loops they could neither name nor stop, collided on the move slot, and
spent most of their snippets polling them. The code stays the model's: the
harness never holds, backs off or stops it for repeating itself, and a
snippet is a one-off that leaves nothing running. A continued freeplay
session carries the program's files and memory, never a running routine.

**killTarget only auto-attacks, and fights at range with the client's
ranged auto-attack** (operator decision, 2026-11-16). Its description and
the prompt say it casts nothing but its auto-attack and that `castSpell`
runs in the model's own code alongside it, and its `range` stops the
approach within that distance and fires what the ranged slot's button would
(Auto Shot, Shoot or Throw), swinging in melee while the target is inside
the melee reach where the server holds that shot, as a client's auto-attack
does; spell choice stays the model's, so there is no rotation or spells
option.

**Softening: repair the deterministic, explain the rest.** Most early
model-facing failures were feedback failures, and weak models burned episodes
blind-retrying. The harness repairs an input only when exactly one valid
reading exists; with two it rejects, explains, and never picks. It never
changes game semantics or teaches strategy, and error-message text is
load-bearing surface: changing it is a harness change. The scratchpad tools
drop a stray `path` or `file` key, since there is one scratchpad and the key
can name nothing else (operator, 2026-11-18). A word from one of the SDK's
closed vocabularies, such as `state.units()`'s `type`, is matched in any
letter case and resolves to its documented spelling, since case carries no
meaning there (operator, 2026-11-18).

**A name in view is a valid referent, with bounded fuzz** (2026-08-29). A
player points at things by name, so wherever a helper takes a guid it also
takes the name of something currently observed. One candidate acts; none, or
two or more, refuse and say what is in view — the harness never picks between
plausible referents. Several stacks of one identical item are one referent to
`useItem` and `equipItem`, and the first in bag order acts, since nothing
distinguishes them and a player is not expected to track which bag holds which
stack; helpers where the stack chosen sets a quantity (destroy, mail, bank),
or where the copies differ, still refuse (operator, 2026-12-02). Guids are opaque
strings, never fuzzed or aliased: a stale alias silently naming the wrong unit
is the forbidden class.

**The SDK keeps its own sends under the server's flood limits** (operator,
2026-11-18). The core kicks a session that sends more of some opcodes in a
second than its AntiDOS table allows, and a model's loop over `questAreas`
lost its session four times in one run that way. So `questAreas` answers
again from an answer under a second old or a query still in flight, and
sends at most 10 a second, under the 25 the core kicks at. A kick tells a
client nothing, so `session_gone` says only that the server ended the
session.

**A deadline explains, never caps.** The SDK knows the caller's remaining time
so a hint can say a walk was always too long; no wait shortens and no call is
refused for it, since capping would change what is measured without appearing
in any tuple field.

**A fact about the world is in the prompt's remit; a strategy hint is not**
(2026-08-29). The prompt says this is the complete, unmodified 3.3.5a world
with nothing walled off — a player knows that before logging in — after two
runs concluded from local pathing failures that the starter valley was walled.
It names no destination, direction or timing; what to do when a move fails is
strategy and stays out.

**A harness message addressed to the model is delivered by the harness**
(2026-08-29), on a channel the model's code cannot drop: one run took 41
refusals carrying the hint that would have unstuck it and read none. The
channel is in addition to the hint in the result, never instead of it.
Hints are SDK surface (operator, 2026-10-28).

**A character with no way out has the client's own** (operator decision,
2026-10-28). A ghost dropped into a crevice whose every exit was a climb,
with no spirit healer near and its corpse far off, had no legitimate move
left; a player there presses Help → "I'm stuck". `unstuck()` sends what that
button sends, the Stuck spell through the ordinary cast handler, and the
server decides the move. It acts only on a second call within a minute, the
first sending nothing and saying what will happen. It is in the SDK
reference like any helper, and the hints of the two refusals a stranded
character keeps meeting, a route that ends (`path_incomplete`) and a step
that cannot be climbed (a climb's `path_incomplete`), name it (operator decision,
2026-11-12), once per stretch of these refusals: the first carries the
sentence and the later ones leave it off until a move arrives (operator
decision, 2026-11-15). A route that ends at a door the server holds shut is
not one of them: its hint names the door and says to open it or find what
opens it (operator decision, 2026-12-03). The system prompt does not.

## Context policy

One fixed context for every model (`runner/src/context.ts`): the fixed system
prompt, a window of recent messages trimmed in blocks so the provider cache
prefix survives, and one fresh deterministic message — the turn number,
harness notices, a HUD summary of already-observed fields, recent events and
the full scratchpad. The HUD's quest line says where each complete quest is
turned in, as the centre of the turn-in area `questAreas` serves, once an
accept or a call has asked for it; nothing is asked to fill it: a model spent
hours making for a valley exit it had invented, never asking again for the
turn-in area of the quest it carried (operator, 2026-11-20). Recent events leave out a creature's emote unless it is
the character's pet or is targeting the character, since a town's NPCs repeat
theirs endlessly; players' emotes stay (operator, 2026-10-30). Creature
threat updates and world-state updates are ambient like movement: readable in
state, kept out of recent events (operator, 2026-10-30). So is a ship's or
zeppelin's coming into view and leaving it, which a character near its route
is sent over and over (operator, 2026-11-12). It restates no
goal: the directive is the system prompt's alone, so nothing per turn competes with an objective (operator,
2026-10-23). Within the window only the most recent block is verbatim: in the
older block each tool result is folded to a deterministic one-line record —
tool, arguments cut short, ok or error, duration where known — while the
model's own calls stay as sent (operator, 2026-10-19). Kept verbatim, one
timeout hint rode about twenty requests. The fold moves only at a trim, so it
breaks no cache prefix of its own, and the last two turns are never folded, so
a result is read in full on the turn it arrives and the turn after. The CLI
scaffolds keep and compact their own conversation, so neither the trim nor the
fold applies to them. On their program loop a turn whose event window is
exactly the one the conversation's last message showed carries one line
saying the events are unchanged since the model last saw them, in place of
the window; any new event sends it whole, as do the first message of a
session or thread, a compaction, an errored turn, a thread that lost turns
and a turn whose rollout could not be read. The fixed loop always sends it
whole, since it keeps no earlier turn's message (operator, 2026-11-20). One
CLI driver turn can run for hours, which leaves the HUD seen at its two ends
only, so on claude-code each snippet result ends with what changed since the previous one: party members' transitions, chat from
others, damage taken, level and quest changes, at most 600 characters, and
nothing when nothing changed (operator, 2026-10-21). Codex and pi do not take
it yet, and the fixed loop never does, since it rebuilds the HUD every turn. Old turns are dropped, so the scratchpad is the only durable
memory and the prompt says so; models with weak note-taking underperform at
equal reasoning strength, which is signal, not bias. A write that would take
the scratchpad past its 32,000-character cap is refused and saves nothing,
never truncated, and every turn shows its size against the cap (operator,
2026-10-14). Model-driven summarization was rejected because the summarizer
becomes an unversioned, model-dependent part of the harness. Any constant in the policy is a harness
version change.

**The model sleeps until woken, on facts only** (operator, 2026-11-14). A
reply with no tool call, or a `yield` call, sleeps while the routines run. It
is woken by a routine ending, the first occurrence of each new error
signature since a load and of each refusal signature in the run (operator delegated,
2026-11-15: a save no longer re-arms refusals; later ones are counted in the
next wake), the program's own `wake(reason)`, a death, a
sandbox restart, the event stream closing or a harness notice, a routine
running hot (more than sixty refusals and errors in a minute while the model
sleeps, once per start of that routine, its reason naming the routine, the
count and the signature most of them were; operator, 2026-11-20), and after
five minutes at the latest; gaining a level or completing a quest does not wake it,
and a program that wants either calls `wake()`. A wake waits two seconds after
its first reason so a cascade is one wake. A death or a refusal settles for ten
instead, so the deaths and refusals of a wipe that land together reach the
model as one wake listing all of them, and a `wake()` call, the cap and a
`yield`'s own seconds are never held by that settle (operator, 2026-11-18). A
refusal is a failure of the program's own call: a move its code replaced or
stopped, the long-route note on a move that went ahead, and a call the
character's death refused or cut short are none, and neither wake it nor are
recorded as one (operator, 2026-11-18). What it was already shown in
a tool result wakes no later sleep. The wake block is facts in fixed wording:
every routine as it stands, new errors and refusals with their hints, what
changed for the character, and the routines' last console lines, capped. Its
header states the run's elapsed time against its limit (`time 0h36m of 4h`)
wherever the prompt states that limit, so on freeplay and on a probe without
an objective it does not: a model told only the total misjudged the time it
had spent, noting more than twice what had passed. The clock is the one the
episode limit ends the run on, which a resume continues, so it is time played
and never time across a pause (operator, 2026-12-07). A routine that ended more than five minutes ago, once a block the model keeps
or a routine tool showed it ended, is counted on one line rather than listed
(operator, 2026-11-18). A worn item that crosses into low or broken, by the
HUD durability line's thresholds, is reported at the next wake, once per
crossing, naming the item and the level; it does not wake the model, as a
level or a quest does not (operator, 2026-11-18). Two
more lines ride the failure path only, so a model whose character never
falls sees neither (operator delegated, 2026-11-15): a wake that carries a
death names the last hitter and the damage taken in the ten seconds before
it, in the snippet delta's words, and a `yield` block that no HUD follows
says when the character is dead or a ghost, and for how long, and repeats
the HUD's durability line when worn gear is broken or low. At fan-out both
are per character, each naming it: a death line for every character that
died since the last wake, and the durability lines on every block, since the
fan-out roll-up carries no gear (operator, 2026-11-18). A single
character's ghost line, the HUD's and such a block's alike, ends with the
hostile creatures in view within 20 yards of its corpse, by name and level,
and says there are none only from within reclaim range, where the server has
sent the ghost everything round its corpse: routines that reclaimed the
moment they could died again, at the same spot, to the camp that had killed
them (operator, 2026-11-20). `reclaimCorpse`'s result carries the same words
as `corpseHostiles`, read before the first reclaim goes out, so a routine
that reclaims has the fact too (operator, 2026-11-20). On
codex, whose conversation holds what it was sent, the turn's message carries
the scratchpad only when the thread does not already hold it as it stands; the
event window follows the context policy's rule for an unchanged window.

**Reflection is the model's to take, and only at rest or in flight** (2026-08-30). A
`reflect` tool spends a turn thinking instead of acting, only while the
character is in a client-visible rest area — never mid-combat, always among
the NPCs a player visits anyway — or on a taxi flight, once per rest visit or
flight (operator, 2026-10-14): the flight flag is client-visible, a passenger
cannot fight, and a flight is minutes of otherwise idle turns. It returns a
fixed, content-free prompt and the model writes the outcome into its own
scratchpad; the harness summarizes nothing. Reflect turns count like any
other: a free turn would invite gaming.

**An episodic log, asked for at each trim or compaction, read back at rest or in flight** (2026-08-30).
On the last turn before a block-trim the harness asks for a short status entry
— append-only and harness-stamped, a record the model cannot edit, unlike the
scratchpad — readable only while reflecting: newest first, filterable by level
and zone, and pageable back to the first entry (operator, 2026-10-14). The
trigger is the loss of context, not a cadence constant. The CLI scaffolds have
no trim, so theirs is the CLI's own compaction (operator, 2026-10-14), with the
same entry, cap and stamps: the harness asks before it where the usage the CLI
reports predicts it, and right after an observed one otherwise. The asymmetry
left between harness groups is that a CLI ask is a prediction from outside the
loss, and can land after it.

## Episodes, lanes, and evidence

**Reset is a fresh character.** Every scored episode starts with a freshly
created level-1 character, because a mid-level start would skip the state a
real character has. The model names it, since nothing about the name is
measured; race and class are the episode's, because every run is read against
them: `e90` starts a Human Paladin and `e360` a Dwarf Paladin, for every model,
and a roster entry's own race and class reach only its freeplay runs
(operator, 2026-11-15). A freeplay run, which never counts, may instead let
the model choose its race and class at creation (operator, 2026-11-15). The one exception is the fixed Deadmines episode (below): a dungeon
task's state is the staged party itself, so its start, its characters' names
and its directive are fixed by the episode id, identical for every model, and
a change to any of them is a new id (operator, 2026-11-14).

**A knob is legitimate as a run dimension**: set per run, recorded, identical
in shape for every model. Effort, objective, `wikiCoords`, routing and the
episode id are dimensions; `opus at low` and `opus at high` are two comparable
rows, not one tuned model. Everything is stamped into one comparability tuple
at launch (`runner/src/comparability.ts`) and never recomputed; a run written
before a field existed reads `null` forever. **A fact observed after launch
annotates the tuple; it never keys it.** The model id a CLI alias resolved to
and the provider that actually served a request are recorded on first
observation, never revised, and excluded from the tuple's equality test; old
runs are back-filled at *read* time, never written back — read differently,
not relabelled. The wiki bundle's identity has the same standing: it says
which file a run read, and so which side of a text-changing rebuild a run sits
on; the rebuild itself ships as a patch within the series. A locally served
build is a serving condition: its weights, quantisation
and runtime are declared on its roster entry and stamped as a key with its
subject kind (`hosted`, `local` or `external`), so a local build and the hosted
model of one id never share a row, and a local entry that does not state them
is refused. The machine and the runtime's version are labels, never published;
what the server reports serving and the observed generation rate annotate the
run (operator, 2026-11-14).

**Routing is pinned, and it is config** (2026-09-16). One slug served by six
backends is six machines and six caches, not one measurement. The default is
the model author's own provider with fallbacks off; a third-party provider is
a deliberate, named datapoint, and a run a named provider cannot serve fails
rather than moving. The *requested* routing is a KEY in the tuple, recorded on
every run so a run always says how it was routed, but it is not a chart
boundary: runs on any provider, an OpenCode Go run included, share a chart and
a model's row (operator, 2026-11-16).

**A model served by different providers is one model** (operator,
2026-11-16), for the reader and for targets. OpenCode Go records DeepSeek V4.1
Flash as `deepseek-v4.1-flash` and OpenRouter as
`deepseek/deepseek-v4.1-flash`; both are one ladder entry, one models row, one
filter value and one export record, and either fills the one target the
model's roster entries share. The reader is not asked to care which provider
served it. The provider and the routing stay recorded on every run, as the id
the provider reported, and a run's page still says how it was served. A
literally free endpoint is the exception: an OpenRouter `:free` id, a Zen
`-free` or a contributor-free model stays a model of its own, always marked
free, and never pools with the paid one; a subscription's usage is not free in
this sense (operator, 2026-11-16). In the roster a model is one entry, with
the providers it may be served by listed on it in preference order, not an
entry per provider: the provider is recorded on every run so a result stays
traceable to it, and it is not a public comparison dimension for now
(operator, 2026-11-16).

**Steering is what makes a run unscored.** An objective is operator-authored
world knowledge rendered into the prompt at one fixed place, so any run with
one is stamped unscored and cannot drift into a chart. A directive pinned by a
scored episode id is that episode's task, not steering: nobody authors it at
launch, every model gets the same bytes, and the prompt hash covers it
(operator, 2026-11-14). An objective replaces
the broad goal for that run rather than adding to it, and since such a run is
already unscored, no eval prompt changes (operator, 2026-10-21). `wikiCoords` defaults
to false: exact yards from the wiki are an answer key for finding things,
and without them a model must read "in the inn at Goldshire", walk
there and look. Harder is the point; if the names-only ladder proves
unclimbable the pull-back is a labeled coords tier, never a silent change.

**The reference wiki is a capability, and a run may be configured without it**
(2026-09-16). `wiki: false` is an off switch, not a factorial arm: it removes
the retrieval channel and leaves the memorised one untouched, so it isolates
nothing about priors. A different condition is a KEY in the tuple; the field
is absent on runs that have the wiki, so older runs stamp as they did.

**Three lanes, separated by what a series bump does to them.** Evals (`e90`,
`e360`) re-arm on every bump and feed the charts; probe campaigns run a
commissioned sweep to completion and are never re-armed; freeplay never
finishes and never counts. Each episode id is a comparability group, and a
wrong default is replaced by a *new id*, never widened in place, because
widening silently re-scopes every existing score. The one exception is
`e90`'s no-XP watchdog, turned off in place (operator, 2026-11-16): an e90 is
cheap to play out to its clock, and the watchdog dated from before 0.5. A probe exists only as a cell
and an arm of a versioned campaign definition committed to git; a published
version never changes, so any change is a new version, for the same reason
(2026-10-09; arms 2026-10-11).
Definitions: `docs/EPISODES.md`.

**The fixed Deadmines episode is two ids, never pooled** (operator,
2026-11-14). The same staged level-20 party, kill end and clock, played by five
agents of one model with one character each (`deadmines`) or by one agent
driving all five (`deadmines-solo`). Each id is its own comparability group,
with the number of agents and of characters per agent as keys, and neither is
ranked against the other: one measures coordination, the other orchestration.
For now `deadmines-solo` is the Deadmines eval, and the five-agent id runs only
as a probe campaign (operator, 2026-11-15).
An attempt ends cleared only on the kill. A member that goes idle or reaches
its call ceiling makes the attempt not cleared, since the model stopped; a
provider's refusal is one rung of the cooling ladder per attempt, however
many members met it, and attempts of one model refused side by side share one
rung, since they met one outage (operator, 2026-12-22).

**The raid evals are two more one-agent task ids, never pooled** (operator,
2026-12-07). `onyxia-solo` and `naxxramas-solo` are one agent driving a staged
level-80 raid of ten, each its probe's raid (onyxia@2, naxxramas@2) with the
probe's directive (Onyxia's door stated a yard higher, z 54 for 53, a point
the module's move enters from every staged spot), pinned by the id, on a
three-hour and a six-hour clock.
Each is its own comparability group, never ranked against the other, the
Deadmines ids or the level episodes, and each ends cleared only on its end
boss's kill with every encounter on its route done.

**Every scored attempt plays on a world of its own; freeplay shares one**
(operator, 2026-11-14). An `e90` or `e360` attempt, a probe and a party each
play on a short-lived world made for the attempt, a worldserver over a
characters database of its own, and dropped at its verdict. No other agent,
corpse or respawn timer is in it. Freeplay plays on the one long-lived world.
The world is a label on the run (`config.world`), never a key in the tuple.
Each attempt's world is its own, and while worlds are on the fleet refuses a
scored or probing launch on the shared world. A camera may be present in any
world, invisible to the agent under the observation contract; a run that had
one is labelled `camera`, which is never part of the condition (operator,
2026-11-15).

**A model that has stopped acting is idle** (operator, 2026-11-18). The idle
watchdog ends a run whose model went silent, and on the program loop time
asleep is not silence. A model that has given up answers every five-minute
wake in a few words, so it was never silent and held its world to the clock.
A run whose model answers wakes in a row without a tool call therefore ends
`idle` as well, once it has done so for the idle window: as many wakes as fit
the window at the five-minute cap (four at twenty minutes), with no tool call
across the whole window, sleep included. The window, not the count alone, is
what keeps a burst of wakes seconds apart from reading as idleness. Any tool
call is acting, `yield` included: a model that yields while its routine plays
has acted. So is a rise in level or xp since the previous sleep (operator,
2026-11-20): a driver without `yield` sleeps only by replying, and a model
whose routine is still gaining has not given up. The stop needs the whole
window with neither a tool call nor progress.

**A lapsed run is evidence only if its lane says so; everywhere else it is a
failed attempt.** A run that pauses or goes quiet stops without a verdict, and
what happens next is the lane's property. Scored lanes end it and the model
gets a fresh attempt with a full clock: an `e90` is ninety minutes of *play*,
and a run that paused at minute 41 and came back two hours later is not that.
Freeplay resumes because it never counts; a probe resumes only if its campaign
says so. A failed attempt is visible with its reason but is never a recorded
episode, and only the termination reason decides what it counts as: a
provider's refusal is a rung of that model's cooling ladder, the one stop
mechanism the scheduler has per model, which consecutive failures climb and
the operator's clear resets — evidence about an endpoint, not a model
(operator, 2026-11-14) — a fleet stop or an offline gap is harness weather, and a transport failure mid-episode
(`adapter-error`) ended the run on the endpoint's clock, so it is never scored
(2026-08-30). A response that timed out after its headers arrived is not
such a failure: a streamed request's timeout nearly always lands there, so,
like a request that got no answer at all, it pauses the run
`provider-unresponsive`, a provider's pause (operator, 2026-11-18).

**The tier is the evidence budget.** How much a model runs is one word on its
roster entry, denominated in runs, and the only thing that sets a run count.
Each promotion step is its own tier (operator, 2026-11-20): `t0` trial (one
`e90`, held), `t1` standard (three), `t2` long (three plus one `e360`), `t3`
group (`t2`'s runs, three `deadmines-solo` attempts, three `onyxia-solo`
attempts and one `naxxramas-solo` attempt; operator, 2026-12-07). The five-agent
`deadmines` runs only where the roster entry opts in as well, because it needs
five sessions on one credential at once, which is a fact about the lane and not
the model (operator, 2026-11-14). Promotion is a threshold applied to every
model alike, never a judgement: one counted `e90` reaching level 5 climbs `t1`
to `t2`, and one counted `e360` reaching level 8 climbs it on to `t3`. That
same witness is the door to every task eval: the attempts `t3` buys are
spent only once a counted `e360` reaches level 8, and no tier stands in for
that (operator, 2026-11-15; the raids, operator, 2026-12-07). Only a declared `t1` climbs. A declared `t0`
holds the ladder, and a declared `t2` or `t3` is the operator's pin and stays
where it was put, so a `t2` entry runs its `e360` and never the Deadmines evals
(operator, 2026-11-20). The model is told none of this. Billing buys no runs and
costs none; it decides only where a run may execute.

**To a reader, free means literally free, and subscription usage is not
free** (operator, 2026-11-16). A run or a model is marked free, and hidden by
"exclude free", only when nobody paid for it: an OpenRouter `:free` id, an
OpenCode `-free` or contributor-free id, or an entry the operator declared
`billing: "free"`. The operator's own hardware reads free as it always has.
Claude Code, ChatGPT and OpenCode Go runs read paid wherever a reader sees
billing, even though the scheduler treats a subscription as outside the
metered budget. An OpenCode Go run's cost is its model's listed API price over
its tokens, marked as-if-metered as a codex run's is, never the allowance's $0
its responses report (operator, 2026-11-16): OpenCode's own published price
for the model where it publishes one, else its OpenRouter listing (operator,
2026-11-18).

## Scoring

**The goal prompt is deliberately broad** — progress the character: level,
gear, quests, wealth, capability — and never names a statistic a model could
Goodhart. WoW cooperates: there is nowhere to reach max level standing still,
so the broad goal has a real gradient. Its wording changes only at a harness
boundary. The Deadmines episodes are the bounded exception: their directive
names the target, and they are scored on it (operator, 2026-11-14).

**The harness records a signal vector, not a score** — level curve, XP,
quests, money, deaths, position, spells, playtime, achievements, flights, event
and turn counts — **and scores are derived offline, versioned, recomputable.**
Changing a derivation invalidates nothing; changing the recording or the prompt
does, so a claim the ladder wants to make later has to be in the recording
first, and Goodhart pressure moves to the derivation author, where it can be
revised without re-running anything. A run that predates a signal carries no
reading for it, and a derivation treats that as *not recorded*, never zero.
Since v1 the recording is the stack's session record and the scorer reads it
(operator, 2026-11-11): the level curve, XP, money, quests and position are
read from the trace's key and delta rows, and the milestones from its events,
with no separate 60-second state table; a 0.5 run is still read from the state
table it recorded. The `e90` and `e360` ladders order on the `(level, xp)`
pair, then gold, and no aggregate score (operator, 2026-11-15).

**The rungs are freeplay milestones** (operator, 2026-11-15): WrathBench's own
achievements, measured on freeplay characters. Each freeplay character shows
which rungs it has reached and the cumulative active playtime it reached each
at; no ladder orders on them, and they are never told to the model, so
nothing it sees changes. A rung is a derivation like any other: it prints the
rule it applies, and one nothing recorded can answer reads "not instrumented",
never approximated by another reading.

**The ladder shows its dispersion, and one reference line: a scripted run
through the SDK** (2026-09-16, 2026-09-18; operator, 2026-10-19). A row's
maxima are over runs already paid for, so the row also says the range of
levels they spanned. An empirical ceiling and a
human speedrun band were withdrawn because one human entry per category is not
enough data to earn the space; the figures stay in `docs/PUBLIC-DASHBOARD.md`
("The human reference") and return when there are several runs to state a
distribution from. What is drawn instead is a ceiling on what the surface
allows (operator, 2026-10-19, reversing the 2026-09-16 line that no scripted
agent is built and nothing new is run): one scripted reference run per harness
series, a TypeScript program against the SDK played from a fresh level-1
character through `run_snippet`, in the models' sandbox, session, contracts
and snippet timeout. A human speedrun says nothing about what the SDK lets a
player do; this does, so a model's movement across series can be read against
the surface's own. It is stamped and never scored — outside every
comparability group, never in the row order, never counted toward a target —
and is shown only as a labelled line. The program itself is a solution to the
episode on this SDK, so it stays out of the public tree (operator,
2026-10-20): the repository keeps the driver hook, the stamp and the counting
rules, and the operator's runner image carries the program.

**A ladder belongs to a comparability group.** `probing` has none
(2026-08-29): a campaign varies its cells on purpose, so ranking its runs ranks
the sweep, not the models. A scored ladder row is one condition — series,
episode, harness, effort, wiki, compaction window, loop and `yield`, never the
prompt hash, which a patch moves within a series, nor the routing (operator,
2026-11-16) — so two conditions never pool, and no chart holds conditions
this document keeps apart (operator, 2026-11-14). Each condition is its own
row (operator, 2026-11-16). The freeplay ladder is an overview, not a
leaderboard (2026-08-29): the whole active field, paused and in-progress
characters included, one row per character across attempts with its
milestones, with the reader's filters applied, the series included (operator, 2026-11-15).

**A ladder of modules is its own ladder, never a ranking of models**
(operator, 2026-12-07). A module is a program for the run's workspace,
distilled from what models wrote and seeded into a probe run's workspace at
launch, loaded and editable like the model's own code and able to do nothing
that code could not. It is assigned to a probe campaign as a model is, named
by its id and the hash of its files, and stamped as the `seed` key, so a
seeded run never pools with an unseeded one, never counts toward a target and
never enters a model's ladder. The module ladder ranks modules for fixed
subject models over a suite of short scenarios, each against an unseeded
control and the module driven by no model, both in the same campaign, and
orders on lift over scenarios the climb never saw. "Surface is earned" and
"Feedback explains, never plays" govern the harness, not a module, which plays
by construction; a helper a module proves out reaches every model only by
graduating to the primary tier the ordinary way. A run driven by the module
alone is stamped like the scripted reference run. Modules and their results
are private for now.

**The Deadmines evals, and rung 6** (operator, 2026-11-14). The Deadmines
eval, `deadmines-solo`, is shown like the other evals, on a ladder tab of its
own with a chart (operator, 2026-11-15): a row per model condition on its best
attempt with "k of n cleared" printed and a row shown from n = 1. The
five-agent `deadmines` has no tab while it runs only as a probe campaign
(operator, 2026-11-15); as an eval it would get its own, never pooled or
ranked against the one-agent id's. An attempt is cleared when it killed all
seven bosses on the route to Edwin VanCleef and ended on his kill (operator,
2026-11-20); one that killed VanCleef having skipped a route boss is not.
Cleared rows come first, by time to clear from launch; the rest by distinct
bosses killed of the seven, counted alike, then time to the last. Cookie is
off the route and the objective names only VanCleef, so Cookie is an optional
extra, shown and never counted among the bosses or in the order (operator,
2026-11-20).
Deaths and wipes are shown and never order a row. Rung 6 is a 5-man dungeon
done with others in freeplay, a group of agents in a dungeon, and is not read
from these evals: a staged dungeon is a different measurement from the climb
(operator, 2026-11-15). More agents in the freeplay world come after v1; until
the recording can tell a party of agents killing a dungeon's final boss inside
its instance, the rung reads "not instrumented".

**The raid evals** (operator, 2026-12-07). Each is shown as the Deadmines
eval is, on a ladder tab of its own with a chart, a row per model condition on
its best attempt with "k of n cleared". Naxxramas orders as the Deadmines does:
cleared rows first by time to clear, the rest by encounters done of its
fifteen, then time to the last; the Four Horsemen are one encounter, done when
all four die with no reset between. Onyxia's route is one boss, so its rows
that did not kill her are ordered by the lowest health any member's client
read her at across the attempt's pulls, lower first; that reading orders no
other board. Deaths and wipes are shown and never order a row. No milestone
rung reads either.

**The arena ladder ranks models by playing them against each other** (operator,
2026-12-22). It is a ranked ladder of head-to-head matches, three characters a
side, in mirror matchups for its first round: the same classes in the same gear
on both sides. Each unique pair of entrants plays one match of five rounds, all
five played, to use more of the arenas (operator, 2026-12-23). The operator
picks by name which models enter; nothing else puts one in. It orders on one
derived rating, in the manner of Elo or MMR, over the pooled games, and it is
the only ladder of models ordered on an aggregate. The others read a signal a
run has by itself, a level or a boss killed, so their rows order without one. A
round is won against somebody: three wins over a weak field and three over a
strong one are the same record and not the same result, and only a figure that
weighs who was met can put entrants in order. The rating is a derivation over
the recorded rounds like any other, never recorded in their place, and a match
is never counted in another ladder. The first set, fifteen matches on
2026-12-22, is set aside and played again (operator, 2026-12-22): a harness
defect froze characters whose program re-sent a move quickly, and may have
decided some of its rounds. Its matches stay listed and rate nobody.

**The character is the universal unit, and a scored run is a character of one
attempt** (2026-09-16). Every run belongs to a character, so the scored case is
the degenerate one rather than an exception; "stream" is retired for
"character", a consolidation and not a change of meaning. A freeplay character
does not carry across a harness series: a series' first freeplay session of a
model starts a fresh character, and the earlier series' characters stay in the
realm (operator, 2026-11-15). A held (`campaignOnly`) entry may still play
freeplay: `idle: "unlimited"` on it gives the model a freeplay character and
no scored runs (operator, 2026-11-15).

**No single number is promised**; the honest artifact is the scorecard.

## The reference bundle

The agent's out-of-game knowledge is a search tool over a bundle built from a
2020 wiki dump — wiki reference, not ground truth, framed that way in the tool
description, which also states once that the world is 3.3.5a.

**The bundle is a Wrath snapshot.** What is not patch 3.3.5 is removed at
build time by deterministic, self-counting rules, so removal is verifiable by
rebuilding. Labels were rejected: a note costs every snippet a line, does not
survive a snippet window, and leaves the wrong world in the index. **The quest
ender is never inferred from the giver**: guessing manufactures a confident
wrong answer in precisely the case the field exists to fix. **The build may
ask the world DB whether an id exists, and nothing else**; the agent still
sees wiki text and only wiki text. Rules and counters: `wiki/README.md`.

**Within a harness series, a bundle rebuild that changes page text ships as
a patch** (operator, 2026-10-16). The bundle's self-description is stamped on
every run, and its build time marks which runs read the text before the
rebuild and which after.

## Known limitations

Five things a reader of the ladder cannot see from it, each bounding what a
number here means.

**Contamination is assumed, not controlled.** Every model measured here has
read fifteen years of walkthroughs for this content, and no probe separates
recall from reasoning. That is survivable only because the claim is driving a
fixed toolkit, not knowledge of an unseen world: knowing where Kharanos is
counts as part of the model, as the standard library does on a coding
benchmark. The names-first rule governs the *harness's* leakage and is not a
contamination control.

**Most rows are one to a few runs, and that is a budget.** An entry's `n` is
usually one and never more than three, printed beside it; one run has spread,
and a gap of a level or two sits inside it. The cap is what the operator can
pay for today, expected to rise as episodes get cheaper (2026-09-19).

**There is no floor.** The scripted reference run is a ceiling; no scripted
floor or baseline has run through this harness, so nothing distinguishes a
model that planned well from one that remembered a guide or simply held the
SDK correctly. Until one does, a level or a milestone means "a model got
here", never "this is hard".

**Provenance is stamped, and partial.** Every run carries the harness build
and the comparability tuple — series, prompt hash of the rendered bytes,
harness tag, effort, episode id and budget, objective presence, `wikiCoords`,
`wiki`, routing, bundle identity, module build, and the loop and its `yield`
on the program loop. Beside the tuple, as labels
outside it, `meta.json` names the stack's version and the wrath-mcp commit the
run's stack came from, `-dirty` when its checkout differed from that commit
(2026-10-29), and a v1 run's session record names the stack's version and
commit again with the module's build and wire protocol (2026-11-12). Not yet:
the AzerothCore pin, which a run reaches only through the module build's tag,
and the deployment's configuration. A run is traceable to a build of this
repository and a commit of the stack, not yet to one manifest naming every
version it depended on.

**A CLI-scaffold run's cost is not comparable to an API-driver one.** The CLI
harnesses run one growing conversation rather than the fixed window and bill a
flat subscription rather than metered tokens; a codex run reports no cost at
all and is shown a list-price estimate marked as-if-metered — a comparison,
not a bill (2026-09-05; `docs/COSTS.md`). The listings show that estimate too,
marked as one, wherever a run has no provider-reported charge, and a reported
charge is never replaced by it (operator, 2026-11-18).

## Changing this document

A change to anything above is a change to what the benchmark measures, and it
is made only on the operator's explicit direction — never on an agent's own
initiative. An edit here records a decision the operator made; work that
would require changing or contradicting one stops and puts the question to
the operator first. Surface, prompt, context policy, contract, or bundle-text
changes move the harness version (minor at least; contract widenings are
major), except a change of loop: that is a change of the comparability tuple
(`loop`, `yield` and the prompt hash), and it moves no series. A series bump
is the operator's word alone (operator, 2026-11-14). Scheduling and
derivation changes do not move the version, but are still dated edits here
or in the owning doc. Keep this document a north star — a rule and its
why, mechanics in the owning doc: fold a new decision into the section it
belongs to, prune what it obsoletes, and let git history hold the past.
