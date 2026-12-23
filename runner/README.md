# @wrathbench/runner

The agent loop. The runner sits between a model and the game: it hands the
model a fixed set of tools (a TypeScript snippet sandbox with the SDK loaded,
on the program loop a file workspace and its routines, a scratchpad, the event
and state views, the reference search), supervises
the episode with watchdogs, and records the model's side of what happened as
a trajectory under `data/runs/<run-id>/`, beside the session record the stack
writes there.

It is the benchmark built on the stack, not the stack itself. The sandbox,
the MCP server, the tool dispatcher and the five core tools are
`@wrathbench/mcp` (`wrath-mcp/mcp/`), over `@wrathbench/sdk` (`wrath-mcp/sdk/`), over the module
(`wrath-mcp/module/`) — the client-equivalent agent stack, which records what
its own sessions did, knows nothing of episodes, scores or model trajectories,
and is its own repository (`wrath-mcp/README.md`; `docs/ARCHITECTURE.md`, "The
stack and the benchmark"). The runner plugs in
through the stack's hooks: its tools (`search_reference`, `reflect`,
`log_status`, `read_log`, and on the program loop `yield`) and its rendering of the core tools' answers
(`src/tools.ts`), its child extension (`src/sandbox/child-extension.ts`: the
spell marks, the snippet delta, the turn's event window and the HUD's snapshot
fields), the drains for them (`src/sandbox/host.ts`, a `SandboxHost`
subclass), the directory the stack writes the session record into
(`src/session-record.ts`: `session/` in the run directory, the trace, game
events, tool calls and the live ring of nearby units, in the format
`wrath-mcp/docs/SESSION-FORMAT.md` specifies), and the trajectory, secret
registry, context and watchdogs it supplies every dispatcher. It depends on the stack at an exact version
(`package.json`, `workspace:0.2.0`) and records it in `meta.json` as
`sdkVersion`. The operator launches it through
`infra/run-episode.sh` or the fleet supervisor; the viewer (`viewer/`)
reads what it wrote.

Everything here is model-agnostic. The only per-run variables are the driver
config (base URL, key env var, model id) and the character. The context policy
is fixed in `src/context.ts` and explained in `docs/METHODOLOGY.md` ("Context
policy"); changing it re-baselines results.

This file covers the entry points, the drivers and what each CLI harness
does, the context and the tools, the sandbox and the watchdogs, in that order.

## Entry points

The operator entry point is `infra/run-episode.sh`, which loads `.env`,
computes the harness version on the host for `--local` and compose (a cluster
pod takes its stamp from the image tag, since its baked-in tree has no `.git`)
and execs the runner inside the `runner` service of whichever deployment it is pointed
at — the Kubernetes cluster or the local compose stack:

```bash
./infra/run-episode.sh --model <id> [--driver openai|claude-code|codex|pi|stub] [flags...]
./infra/run-episode.sh --resume <run-id>
./infra/run-episode.sh --model <id> --local     # run on the host instead
```

Underneath it is just the runner:

```bash
# a run driven by an OpenAI-compatible model (key read from env, never stored);
# with no --api-base it goes to OpenRouter, as a fleet entry with none does
bun runner/src/run.ts --driver openai --model <id> [--api-base <url>] [--api-key-env OPENROUTER_KEY]

# the same loop driven by a scripted stub — harness testing without a model
bun runner/src/run.ts --driver stub --stub runner/test/fixtures/stub-live-check.json

# one agent, several characters (fan-out; docs/RUNBOOK.md, "A fan-out run, by
# hand"): here the scripted five-character session
bun runner/src/run.ts --driver stub --stub runner/test/fixtures/stub-fanout-demo.json --wiki false \
  --max-characters 5 --accounts POOL01,POOL02,POOL03,POOL04,POOL05

# the scripted reference run: the private program played through run_snippet,
# stamped and never scored (docs/EPISODES.md); a build without it refuses
bun runner/src/run.ts --driver reference --episode e90 --account PROBE

# bound a run: --max-turns caps driver turns, --max-tool-calls caps tool calls
# for the whole episode (the episode's own, `src/episodes.ts`, else 500; the
# meaningful bound for an external scaffold that owns its own tool loop). `0`
# disables the ceiling outright.
bun runner/src/run.ts --driver claude-code --model opus --max-tool-calls 200

# the same shape on the OpenAI Codex CLI (a ChatGPT subscription; home $CODEX_HOME)
bun runner/src/run.ts --driver codex --model gpt-6-astra --effort high

# resume a killed or paused run (same token, same scratchpad, same trajectory)
bun runner/src/run.ts --resume <run-id>

# MCP over stdio for an external MCP-capable agent: the run is the `external`
# harness's, under the agent and model you declare
bun runner/src/mcp.ts [--run-id <id>] [--token <token>] [--agent-name <a>] [--agent-version <v>] [--model <id>]

# read a run in minutes
bun runner/src/timeline.ts <run-id>

# rebuild every fixed-loop request from the trajectory and check it against
# the hash of what was sent; --line N prints one request rebuilt
bun runner/src/replay.ts <run-id> [--line N]

# manual classification, chiefly environment-defect
bun runner/src/classify.ts <run-id> <reason> [note]
```

Runs live under `data/runs/<run-id>/`. The rest of what `run.ts` reads off
argv (`configFromArgs`) overrides the defaults in `src/config.ts` for that run.

A party member (docs/proposals/GROUP-PLAY.md) is a probe whose campaign
file names its party: the fleet's roster launches it with `--character
<name>`, the character the stager made for it, which is accepted only on a
campaign launch whose definition starts `staged` and must be the member's
own. Hygiene keeps that character, the freshness tripwire stays off, the
launch note says it already exists, and `meta.config.party` names every
member's run, account and character. Its session record carries three more
event kinds, `group`, `instance` and `kill`, latched in the sandbox child off
`SMSG_GROUP_LIST`, the `instanceType` on the `WB_AREA` after a transfer and
`SMSG_PARTYKILLLOG` by the stack's recorder; the loop hands each kill to the
watchdogs for a campaign's kill end (`src/session-record.ts`).

## Drivers

`--driver` picks how the runner reaches the model; the **harness** — what owns
the loop and the context — follows from it. The former spellings `--adapter`
and `claude-subscription` are refused with a message naming the current one,
rather than silently translated.

| driver | harness | what runs the loop | scores? |
| --- | --- | --- | --- |
| `openai` (default) | `wrathbench` | the fixed loop in `src/loop.ts` over an OpenAI-compatible endpoint | yes |
| `stub` | `wrathbench` | the fixed loop over a scripted response file | no |
| `reference` | `wrathbench` | the fixed loop over the scripted reference program, `src/reference-adapter.ts`: one `run_snippet` per turn, branching on the world | no, a labelled line |
| `module` | `wrathbench` | the fixed loop's program loop over a seeded workspace with no model, `src/module-adapter.ts`: a login, `start_routine` of the seed's entry, then `yield` to the clock | no; a probe campaign's arm, probe-only |
| `claude-code` | `claude-code` | the `claude` CLI, driven per turn by `src/adapter-claude.ts` | yes, tagged |
| `codex` | `codex` | the `codex` CLI (OpenAI, ChatGPT subscription), one `codex exec` / `exec resume` process per turn, `src/adapter-codex.ts` | yes, tagged |
| `pi` | `pi` | the `pi` CLI (earendil-works, MIT) on a metered endpoint, one long-lived `pi --mode rpc` process, `src/adapter-pi.ts` | probe-only until promoted |

The `reference` driver is a transport like the others, with a program in
place of a model. The program is not in this repository: it is a private build
input the operator's runner image carries at `src/reference/` (gitignored
here), and `src/reference-program.ts` imports it at launch, before anything is
written. Without it the launch refuses in one line (docs/RUNBOOK.md, "The
scripted reference run"). `src/reference-adapter.ts` answers each turn with one
`run_snippet` call and reads back only that call's result. The first snippet
binds the program's tick (sent as its own source text) and its route (as
JSON) on the sandbox's global. Every later
snippet runs one tick of it inside the snippet timeout, and the tick reports
on a `[log] REF {…}` console line. A sandbox restart drops the binding, the
next tick says `unloaded`, and the program is sent again. The program keeps
its character's name and its step in the scratchpad, so a restart or a resume
picks up where it was. The adapter never ends a run itself.

The harness is stamped into the comparability tuple and shown on every run,
results, ladder and models row. It is a tag, not a partition: claude-code and
codex rows sit in the same charts as wrathbench rows, and `?harness=` on the
API narrows to one when wanted. It can stay a tag because no row mixes two
harnesses: a run is mapped back to its roster entry by model id, and the
roster refuses one model id under two harnesses (`harnessClash` in
`src/config.ts`). A variant of a harness runs as a probe-campaign arm until
the operator promotes it (docs/METHODOLOGY.md, "Harness and driver are
separate words"). `harnessVersion`
is a different word — the `git describe` of this repo, which applies to every
harness, since the SDK, tools, prompt and sandbox each CLI drives are ours.
Each CLI scaffold is its own group because each is a different unversioned
summarizer (docs/METHODOLOGY.md).

The `openai` driver identifies itself the same way to every endpoint:
`User-Agent: WrathBench` and OpenRouter's attribution pair, `HTTP-Referer` and
`X-Title` (`src/adapter.ts`). One header is host-gated. To `opencode.ai` it
also sends `x-opencode-session: <run id>`, the stable per-conversation id that
OpenCode Go's docs ask of agents other than its own client. It never sends the
headers that identify OpenCode's own client.

It streams every request and assembles the events back into the body a
non-streaming call returns, so the trajectory, usage and cost records are the
same shapes either way; a provider that answers with plain JSON is read as
before. Streaming is there for the clock: an attempt fails after 120 s with no
data (keep-alive comments do not count) or at a 10-minute ceiling however
steady it is, rather than after 120 s in total, so a slow model that keeps
producing is never cut for being slow. A failed attempt, a cut stream
included, is retried whole, and attempts start only inside a 5-minute budget.
When they run out on network errors before any response the run pauses
`rate-limited`, or `provider-unresponsive` when the last attempt ended by its
own clock (the model API sent nothing), a provider pause handled the same way.
When they run out on a read after the headers that the last attempt's clock
ended (silence mid-stream, or the ceiling) the run pauses
`provider-unresponsive` as well: every request is streamed, so a slow model's
timeout nearly always lands there (operator, 2026-11-18). A read after the
headers that failed otherwise (a cut stream, a reset mid-body) ends the run as
`adapter-error`. Every retry is on the record as
a `harness` record of kind `adapter_retry` (the attempt it starts, of how
many, the wait before it, the cause and any status, and the failure's first
200 characters), never in the model's context, and `bun wb inspect run`
counts them on its `harness` line. The policy and its reasons are in the
header of `src/adapter.ts`.

### The driver contract

A driver is how the runner reaches a model, and nothing more: everything that
decides what a result means stays with the runner, so that adding a driver
adds a transport, not a second benchmark. This is what `openai`, `claude-code`,
`codex` and `pi` already do, and what another driver would have to.

**The runner owns these, identically for every driver.**

- One `SandboxHost` per run: the SDK runtime, the module session, the
  confinement and the token. A driver never starts a second sandbox or
  session, which is why the CLI drivers reach the tools through a loopback MCP
  listener and the stack's bridge (`wrath-mcp/mcp/src/bridge.ts`) rather than launching `src/mcp.ts`.
- The tools: `toolsFor` and `callTool` (`src/tools.ts`), the hint drain,
  secret redaction and the exact result text. A driver exposes exactly these
  tools under these names; a transport prefix (`mcp__wrathbench__`) is the
  only difference allowed.
- The prompt: the system prompt bytes `buildSystemPrompt` renders for the
  run's harness, and the per-turn context message from `ContextBuilder`.
  Where a scaffold lets its own base instructions be replaced, they are
  replaced, not supplemented.
- The termination and pause vocabulary (`src/config.ts`), the watchdog
  thresholds, the scratchpad, the episodic log, `reflect`, and the trim or
  compaction ask.
- Run identity: `meta.json`, and the comparability tuple stamped once at
  launch by `comparabilityOf`, with the harness taken from the driver's
  registry entry (`src/drivers.ts`); the unscored stamps; the resume rules.
- The child environment: the `CLI_BASE_ENV` allowlist, one credential and
  the run-controlled knobs, and nothing else.

**A driver owns these.**

- The transport and process model — an in-process request, one long-lived
  process, or one process per turn — and so what a "turn" is: one model
  response, or one scaffold turn with its own inner tool loop.
- Who owns history and compaction. The fixed loop applies the context policy;
  a CLI scaffold keeps and compacts its own conversation, which is what makes
  it a different harness, and `contextSentence` (`src/prompt.ts`) tells the
  model which regime it is in.
- How a run dimension maps onto the scaffold. **A level the driver cannot
  express is refused by name, never mapped to a neighbour**: the tuple would
  otherwise carry a level the run never had. codex refuses `none` and
  `minimal`, pi refuses `ultra`; a dimension a driver has no setting for at all is refused at
  config time, as `compactWindow` is off the fixed loop and the stub
  (`loadRunConfig`). A stated value the scaffold would silently cap to its own
  limit is refused too, at the first turn that reports the limit; a driver's
  default that is capped is not ("The compaction window", below).
  Reaching the same level by another mechanism is not a neighbour:
  claude-code's `none` is `MAX_THINKING_TOKENS=0`, because its `--effort` has
  no such level.
- Lane mechanics, and classifying the scaffold's failures into the shared
  pause and termination reasons.

**A scaffold driver must also:**

- Enforce the watchdogs and the tool-call ceiling where control actually comes
  back to the runner, which for a scaffold is every MCP `tools/call` — one
  claude-code turn has held 168 calls — and after a termination refuse every
  further call with the fixed wind-down text.
- Kill the process group with a bounded shutdown, run in a temp cwd outside
  the repository, read no user config, skills, hooks or instruction files, and
  run the CLI version pinned in the runner image.
- Remove every built-in that could observe or act outside our tools, and list
  here, in its own section, whatever it cannot remove or whatever the scaffold
  varies by model. That residue is part of what the harness label means
  (docs/METHODOLOGY.md, principle 3): codex's GPT-6 code mode and
  collaboration tools are the case today ("The codex driver", below).

**Harness settings.** A harness setting is a knob of one harness's machinery:
it has the harness's default, a roster entry may override it, and it is
recorded like effort. The compaction window (`compactWindow`), on claude-code,
codex and pi, is the one that exists, and its shape is the pattern. In a run's
record, absent is the scaffold's own `auto` and stamps nothing, so every run
that recorded none shares one tuple, whenever it was written. A harness's
default may be a value of ours rather than the scaffold's: claude-code's is
300k (operator, 2026-11-10; `DriverEntry.defaultCompactWindow`), filled in
when a fresh launch builds its config
(`launchCompactWindow`) and recorded as the window it is, so a defaulted run
and a run that stated 300k are one condition. A named value is a roster-entry
field normalised to one spelling, `auto` among them where the driver defaults
another. It keys the tuple, and it is part of `RosterIdentity`, so an entry
that differs from another only in it owns its own runs and its own row; an
entry that names none owns the runs it launched at its driver's default,
before and after a change of that default (`entryOwnsWindow`). A
resume keeps it, and a driver without the setting refuses it. An override set
this way is a run dimension, not a per-model prompt: the operator sets it, it
does the same thing to whichever model is given it, and the tuple says so.

**The trajectory records these, whatever the driver.**

- `meta.json` with the config and the tuple. A scaffold driver also writes a
  `driver` record at the start: driver, harness, binary, argv, cwd, the
  credential's variable by name, `systemPromptChars`, and any dimension that travels
  outside argv.
- A `request` record per turn carrying the fresh context message.
- A `response` record per model output. Normalised `usage` (`prompt_tokens`
  including cached, `completion_tokens`, and `cached_tokens`,
  `cache_write_tokens` and `reasoning_tokens` where reported) is attached at
  the finest grain the scaffold reports — per request, per API call or per
  turn — with the raw object beside it.
- For every call, a `tool_call` with its `dispatchTs`, and the `snippet_result`
  or `tool_result` holding the exact text the model saw.
- A `harness` record of kind `compaction` (`CompactionRecord`) for every
  scaffold compaction, with the summary where the scaffold leaves it readable.
- The served model, on first observation (`recordResolved`): what the
  endpoint or the CLI says actually answered, beside what was asked for.
- The termination or pause, a `wind-down` record when there was one, and the
  scaffold's stderr and unparseable lines, bounded.
- On claude-code and codex, a `model_silence` record for every stretch of at
  least two minutes (`MODEL_SILENCE_MS`, a constant) in which the model said
  nothing while nothing of the harness's was outstanding (`src/model-silence.ts`):
  the clock runs only while a turn is in flight and no tool call is, `yield`
  included, so a sleep or the time between turns never counts; it starts at
  the request or a tool result and restarts at every piece of the model's
  output; it ends at the model's next output or tool call, the turn's end, or
  the harness stopping the turn. The record carries `turn`, `start`, `end`,
  `durationMs`, `after` (`request`, `output` or `tool_result:<tool>`),
  `endedBy` (`{kind, name, call}`, `call` the `tool_call` record's number) and
  `retries`, the CLI's retry notices inside it, which do not end it. It exists
  because a request that never came back looks, after the fact, like a model
  that thought for a long time: the codex CLI's stream idle timeout is 300 s,
  its first websocket retry prints nothing, and a codex turn is one usage
  tally. Two minutes catches every request that hit that timeout (the codex
  gaps seen ran 310–403 s, none between 240 and 300) and, on purpose, the
  long tail of ordinary ones too (claude-code's reach 210 s), which a dead
  stream is told apart from. What counts as output is what each CLI streams:
  claude-code streams every token, so its silence is a stream with no bytes
  on it but the API's keep-alive, or the CLI compacting (ended by
  `cli compact_boundary`); codex exec prints whole items only, so its
  silence also covers reasoning it never prints, its compactions and the
  CLI's own tools. On codex the record adds `rollout`, what the thread's
  rollout holds of the gap, read five seconds after it ended and off the
  turn's path (`silenceOfRollout`): the `token_count` lines inside it
  (`counts`, `firstCountMs`), how many re-sent the thread's total unchanged
  and how far in (`resent`, `resentAtMs`: a request that added nothing, the
  dropped stream's mark, about 300 s in), the compactions inside it, the
  output and reasoning the total grew by, and the CLI's own tool calls by
  name (`cliTools`); or `rolloutUnread` and why. An operator record only: nothing
  of it reaches the model, no timing, wake or hint follows from it
  (`test/codex-driver.test.ts` and `test/claude-driver.test.ts` hold the
  model-visible stream to the same bytes with and without one). The viewer
  reads past it as though it were not in the file (`UNSERVED_KINDS`,
  `viewer/tail.ts`), so neither the public site nor the private dashboard
  shows it, not even its kind or time, until the operator decides what the
  public site carries of it; `viewer/test/viewer-unserved.test.ts` holds the
  public pages of a run with one to the same bytes as without. `bun wb inspect run`, `trajectory`
  and `requests` read it.
- Cost as the provider or the CLI reported it, and absent otherwise, never a
  zero. An estimate is the viewer's, marked as-if-metered (`docs/COSTS.md`).

**What a new driver provides.** One adapter, one registry entry and its
fixtures. The runner, the viewer and the fleet read the entry rather than
compare names, so a driver's facts are stated once and the next harness does
not have to find every branch the last one added.
`test/driver-scatter.test.ts` fails on a driver id written as a literal in any
of the three outside the registry and the adapters.

- **The registry entry** (`src/drivers.ts`, `DriverEntry`; import-free so the
  viewer, `infra/` and the dashboard's wire types can read it). It says:
  - `harness`, the tag the tuple stamps, and `kind`: `loop` (our fixed loop
    and a `ChatAdapter`) or `scaffold` (a CLI with its own turn loop, which a
    resume starts fresh).
  - `stamp` for a driver that is not a model, and `route` for the scripted
    reference.
  - Whether a roster may name it (`roster`, `rosterRefusal`), whether
    `policy.maxSessions` may cap its host sessions (`sessionCap`), and the claude-family
    rule it carries (`claudeModels`).
  - `endpoint`: whether it takes `apiBase` and a declared `billing` (its
    key is its credential's, the provider table guards where it goes, and a
    run pod keeps that one key); `routing`: whether it sends OpenRouter's provider routing on
    requests it builds itself, which only the fixed loop does.
  - `cliProvider`: whether it reaches its endpoint through a provider of its
    CLI's own catalogue, named on the key's row (`piProvider`), so a key
    without one refuses the roster entry.
  - `probeOnly`: whether it runs only as a probe-campaign arm until the
    operator promotes it. Its entries are outside `harnessClash`, the policy
    gives them no target and no idle work, and a queue job outside a campaign
    cannot run them (`runnableRefs`), and `loadRunConfig` refuses a run of it
    on any episode but a campaign's `probing`. A probe-only identity never
    matches another (`entryOwnsRun`), so its runs and a same-model
    entry's never pool, either way.
  - `bill` (metered, subscription or none) and, for a subscription CLI, its
    `credential`: the default variable, whether it holds a token or a home
    directory, whether a run may be moved to another credential, and the
    dry-run and container-preflight wording. The credential provider it bills
    is the row of `CREDENTIAL_PROVIDERS` (`src/credential-slots.ts`) whose variable
    that is.
  - `cost`: where the actual figure comes from, which price table, the
    catalogue vendor for a bare slug, and the prefix that tells a model id
    from a CLI alias.
  - `compactWindow`, `usage` (how the trajectory carries usage), `rollouts`
    (session files the fleet sweeps), and `podVolumes`.
  - `programLoop`: whether a scaffold runs the program loop; `snippetDelta`:
    whether `run_snippet` results end with the delta; `runPod`: whether its
    every episode runs in a pod of its own on the cluster; `handRun`: a
    probe-only driver that may run with no episode at all.
  A new field is earned the way an SDK helper is: by a branch the driver
  would otherwise need, not in advance.
- **The adapter** (`src/driver-adapters.ts`, `DriverAdapter`): `prepare`,
  the launch preflight that checks the key or credential, redacts it,
  names a CLI's credential variable in the recorded config and builds a fixed-loop driver's
  `ChatAdapter`, refusing with exit 2 before the sandbox is up; and, for a
  scaffold, `runEpisode`, which owns everything listed under "A scaffold
  driver must also". The map is `Record<Driver, …>`, so a registry entry
  without an adapter fails typecheck.
- **The context sentence and the harness's prompt.** `contextSentence`
  (`src/prompt.ts`) is exhaustive over `Harness`, so a new harness fails
  typecheck until the operator decides what the model is told about its
  history. It changes the prompt hash, so it is the operator's call, never a
  default. The harness's rendered default prompt is a named constant beside
  the others (`CLAUDE_CODE_SYSTEM_PROMPT`, `CODEX_SYSTEM_PROMPT`,
  `PI_SYSTEM_PROMPT`), and a test pins it against them.
- **Tests and fixtures.** A scaffold gets a fake CLI under `test/fixtures/`
  (`fake-claude.ts`, `fake-codex.ts`, `fake-pi.ts` are the pattern): a script that speaks
  the CLI's stream format and calls the MCP tools, so the driver test runs a
  whole episode with no model and no network. Add the entry's facts to
  `test/drivers.test.ts`.
- **The image pin.** A CLI is installed at a pinned version in
  `infra/docker/runner.Dockerfile` (`CLAUDE_CODE_VERSION`, `CODEX_VERSION`,
  `PI_VERSION`),
  and its section in this README names the version its behaviour was verified
  against. A pin bump is a deliberate change.
- **The docs.** This README gets the driver's own section: how it drives, what
  it cannot remove, billing and setup. `docs/RUNBOOK.md` gets its credential, its
  setup and anything an operator runs. `docs/COSTS.md` gets how its cost is
  read when the CLI reports one, and how it is estimated when it does not.

What the entry does not cover, because it carries no driver name for the
guard to see:

- A new subscription CLI needs a credential provider: a row in
  `CREDENTIAL_PROVIDERS` (`src/credential-slots.ts`) naming its variable, what the
  variable holds and the budgets it can be measured by. A home provider's
  directories are what the rollout sweep walks (`codexHomeEnvsOf`).
- The fleet's placement (`placeRef`, `infra/run-fleet-credentials.ts`) is
  driver-blind: it asks `credentialCandidates` for the model's provider.
- The dashboard is outside the scan: it reads the wire, and its harness
  colours (`LadderChart.tsx`, a `--<harness>` token and a `.badge.harness-<id>`
  rule in `styles.css`) and the harness tag's tooltip (`HarnessTag.tsx`) name
  harnesses directly.
  A new harness gets a colour there.
- `infra/run-episode.sh` is shell, outside the scan: it checks a CLI's binary
  (and a subscription's credential) per driver by name before launch.
- The chart (`run-pods.yaml`, `fleet.yaml`, `pvc.yaml`) and `compose.yml`
  carry a home credential's volume and env by hand; `podVolumes` only removes what
  the template already has. A driver that needs a home directory or a config
  directory outside the run needs both. (pi needs neither: its config is
  written into the run's own directory.)
- A subscription credential's usage reaches its `usage` budget only through an
  observation reader in `src/subscription-usage.ts`; a metered driver (openai,
  pi) has no usage windows and needs none.
- An endpoint CLI that keeps its own model catalogue (pi) is pointed at the
  run's base through a provider of its own; which one is a field on the key's
  row in the provider table (`piProvider`, `src/providers.ts`).

The checklist, in order:

1. The entry in `DRIVERS` and `DRIVER_TABLE`, and `HARNESSES` if the harness is
   new.
2. The adapter in `DRIVER_ADAPTERS`, and the image pin for a CLI.
3. The context sentence and the harness's default prompt constant, if the
   harness is new (the operator's call).
4. The fake CLI, the driver test and the registry test, and the scatter
   guard's owner list (`test/driver-scatter.test.ts`) for the new adapter.
5. The launch check in `infra/run-episode.sh`, the dashboard colour, and the
   chart and compose wiring if the CLI needs a home.
6. This README's section, RUNBOOK and COSTS.
7. Probe-campaign arms until the operator promotes it (docs/METHODOLOGY.md,
   "Harness and driver are separate words"); a probe-only driver says so in
   its entry (`probeOnly`), which is the rule the roster and the scheduler
   read.

**Two asymmetries are deliberate.**

- `budget.maxToolCalls` is stamped into every tuple, but only the CLI drivers
  enforce it. The fixed loop owns its tool loop, so its bound is `maxTurns`.
  On a `wrathbench` run the field says what ceiling the run was given, not one
  it was held to.
- `resumedFresh` is stamped only by the CLI drivers. A CLI resume starts a
  fresh session and loses the whole conversation the scaffold had built, which
  can be hours of history. A fixed-loop resume rebuilds the bounded window: it
  loses about the 48 messages the window holds, which the context policy
  already treats as disposable, since the scratchpad is the only durable memory
  there with or without a resume.

### Why claude-code is its own harness

Measured against claude 2.1.238 with a local capture proxy (no model calls):

- **Claude Code keeps its own conversation history and compacts it itself.**
  Turn 2's request carries turn 1 verbatim plus its own `context_management`
  edits. The context policy's message window is therefore not in force, and an
  unversioned model-side summarizer sits inside the scaffold — which is why it
  is a different harness and not a `wrathbench` row (see COSTS.md for what
  that does to the token curve).
- Two system blocks precede our prompt: a billing header and "You are a Claude
  agent, built on Anthropic's Claude Agent SDK."
- Each turn's first user message is prefixed with a `<system-reminder>` block.
- Skills and subagents stay registered as slash commands.
- This CLI version has no `--max-turns`, so `--max-turns` on the runner bounds
  only *driver* turns (context injections). For this driver that is not the
  control that matters — see below.

What is *not* a gap: with `--tools ""` the request carries only our tools,
as `mcp__wrathbench__<tool>` — no built-in Bash/Read/Edit/Task at all. And the
system prompt, tool implementations, sandbox, scratchpad, watchdogs, named
termination/pause reasons and trajectory are the same objects the fixed loop
uses; there is no second sandbox and no second session.

### How it drives

One long-lived `claude -p --input-format stream-json --output-format
stream-json` process for the whole episode. Each driver turn writes the
harness's context message (the same `assembleContext` output the fixed loop
sends; on the program loop the thread context, "The program loop" below) to
its stdin and reads stream-json until the `result` line that closes
the turn; in between, the CLI runs its own tool loop against our MCP server.
Per-turn `--continue` is not needed.

Tools reach the runner over a loopback TCP MCP server plus the stack's bridge (`wrath-mcp/mcp/src/bridge.ts`),
because `--mcp-config` can only launch a stdio child — running `mcp.ts` as that
child would create a second sandbox and a second session on the same token.

The flags are `claudeArgs`, all present in `claude -p --help` for 2.1.238
except `--include-partial-messages`, verified on the pinned 2.1.354.
`--verbose` is not optional: this CLI rejects `-p --output-format stream-json`
without it. `--include-partial-messages` adds the API's raw stream events as
`stream_event` envelopes, one per token delta; the driver reads one figure off
them, each message's finished output count on its `message_delta`, puts it on
that message's `response` record (`completion_final`), and records none of
them. The `assistant` envelopes are unchanged by it. `--allowed-tools` is the whole permission story — verified against
the real CLI (with a local capture proxy standing in for the model, so nothing
was billed) that it dispatches an MCP tool call in headless mode without
`--permission-mode`. With no mode named, the `init` frame reports the mode
the CLI picked: `auto` on 2.1.293, and `default` from 2.1.302 on. On
2.1.309 the call still dispatches on the allowlist alone (probed with
the driver's flags against a stub MCP server).

### Bounding the inner loop — the real control

The first real subscription run made this concrete: **one** driver turn ran 143
snippets and 168 tool calls over 40+ minutes. With `maxTurns` counting driver
turns and watchdogs checked only between them, `--max-turns 2` and every
watchdog were inert for the whole run.

So for this driver the enforcement point is the MCP boundary, where control
actually returns to the runner:

- **Every tool dispatch** re-checks the watchdogs and the tool-call ceiling,
  before and after the call (a single snippet can burn minutes).
- **`--max-tool-calls` / `maxToolCallsPerEpisode`** (default: the episode's
  own, e90 3000, e360 12000, the Deadmines episodes 8000, else 500) caps tool
  calls for the whole episode and terminates as `tool-call-limit`. It is a
  runaway guard, not a task budget. The fixed loop ignores it; its bound is
  `maxTurns`. **`--max-tool-calls 0` disables the ceiling**, and nothing else
  does: leaving the flag off means the episode's ceiling, else the 500, on a
  launch and on a `--resume` alike. Argv cannot carry a null, so `0` is the transport spelling and the
  runner normalises it to `null` on read — the config, `meta.json`, the
  comparability tuple and the API only ever hold `null` or a positive number.
  A run with the ceiling off is still bounded by its watchdogs, the
  snippet-runaway guard and every fatal path; the only lane that asks for it is
  the policy's `idle: "unlimited"` freeplay session (`docs/EPISODES.md`).
- A tool call counts as model output, so `idle` means what it says here too: a
  turn that streams tool calls for twenty minutes without a word of assistant
  text is working, not idle.
- A **coarse timer** (5s) covers a turn that makes no tool calls at all, and
  samples the world on `stateIntervalMs` so a long turn still produces state
  rows and `no-xp` has XP data to measure. Progress is read from `state.xp` as
  well as level.
- When any of these fire, the named termination is written to the trajectory
  **first**, then the CLI is torn down (SIGTERM, SIGKILL after 5s), and the
  episode returns that reason. Tool calls arriving during teardown are refused
  with an explicit "run terminated by the harness" result rather than executed.
- **SIGINT/SIGTERM to the runner** takes the same path and ends the run as
  `manual`, so an externally killed run always leaves a finalised termination
  record instead of an open trajectory.

Subscription window exhaustion (`Claude AI usage limit reached|<epoch>`, or
limit wording on stderr with a non-zero exit) is a **pause**
(`quota-exhausted`) with the reset time in the detail, not a termination —
the pause waits for the window's reset when a `rate_limit_event` named it
(the fleet resumes a freeplay run then), or resume with `--resume <run-id>`
when the window resets. A resumed run starts a
fresh `claude` process: the CLI's own accumulated history does not come back,
only the scratchpad — which is the promise the harness makes anyway: the
scratchpad, not the chat history, is the durable memory.

### The compaction window

A harness setting of the CLI scaffolds since the operator's decision of
2026-10-11; this section is claude-code's mechanics, and "The codex driver"
below has codex's, and "The pi driver" pi's. The CLI summarises its own history once the prompt nears
its auto-compaction window, `CLAUDE_CODE_AUTO_COMPACT_WINDOW`: `auto` or
100k–1M tokens from 2.1.304 on (2.1.309 probed; the pin is 2.1.354). A CLI before 2.1.304 read any `<n>k`
spelling there as 100k whatever `n` was: on 2.1.293 `200k` and `300k` both
logged `effectiveWindow=80000`, where 2.1.309 logs 180000 and 280000 (probed).
An integer token count reads as written on both.
`auto` sits near the model's whole context — with `--debug` the CLI logs
`autocompact: … effectiveWindow=980000` for Claude Haiku 5.5 — so a long run
replays close to a million tokens per call before anything is summarised, and
pays for it above a model's long-prompt price tier. `100k` logs
`effectiveWindow=80000`, and the CLI compacts about 13K below that.

A roster entry (`compactWindow`, docs/RUNBOOK.md), a campaign arm's
`--compact-window` (docs/EPISODES.md) or `--compact-window` by hand sets it
for a run (`RunConfig.compactWindow`); claude-code, codex and pi take it, and
every other driver refuses it. It is a run dimension like effort:
canonicalised to `<n>k` or `1M`, recorded in `meta.json` and the
comparability tuple, matched on beside model and effort
wherever a run is mapped back to its roster entry (`entryOwnsRun`), and
shown after the effort on the pages (`max · 100k`). In a run's record absent
is the CLI's `auto`: nothing is sent and the tuple carries no field, so every
run from before the field reads as `auto` and none restamps.

**The default is 300k** (operator, 2026-11-10; docs/METHODOLOGY.md, "Harness
and driver are separate words"). A fresh launch that states
no window is configured with 300k (`launchCompactWindow`, `src/config.ts`),
and from there it is a 300k run like any other: in `meta.json`, in the tuple,
in the environment, on a resume. A campaign's square takes it like any other
fresh launch, whenever its definition was published: a campaign is a spike,
and an arm that measures the CLI's own window says `--compact-window auto`.
Three things do not take it:

- A scored episode in harness series 0.5 or earlier. The driver table names
  the series once (`defaultCompactWindowScoredAfter`), and `e90` and `e360`
  take the default only in a later one, read off the launching build's own
  version stamp, so the scored rows of 0.5 stay on the `auto` they were all
  made on. A build that names no series holds too.
- `--compact-window auto`, which a roster entry's `compactWindow: "auto"`
  becomes: the CLI's own window, recorded as the absent field, so its tuple is
  the one every earlier `auto` run has.
- A resume, which reads the stored config and fills nothing in. A run that
  recorded no window ran on `auto` and resumes on `auto`. A freeplay character
  moves to 300k when its next session starts fresh (`--continue-from`), which
  that session's own record says.

The roster entry keeps its identity across the change: one that names no
window owns its `auto` runs and its 300k runs (`entryOwnsWindow`,
`src/models.ts`), so its targets stay met and its paused run stays its own,
while the ladder, which groups on the tuple, keeps `auto` and 300k apart.

It reaches the CLI only
through the constructed environment (`compactEnv`), as the integer token
count: `200k` is sent as `200000`. A CLI before 2.1.304 reads any `<n>k` as
100k (on 2.1.293 `200k` and `300k` both log `effectiveWindow=80000`, and
`200000` logs 180000); the run's recorded spelling stays `<n>k`. A value in
the runner's own
environment is dropped like `MAX_THINKING_TOKENS`, so nothing unrecorded can
move it. The CLI's `autoCompactWindow` setting cannot either: the config dir is
the run's own.

**A stated window the CLI would cap is refused; the default is not.** The CLI
applies the smaller of the window and the model's context window, so a window
at or above the model's context is one it replaces by its own. When an entry
or an arm stated that window, the run would be stamped with a condition it
asked for and never ran under, and it ends. When the window is the driver's
default (`RunConfig.compactWindowDefaulted`, set by `launchCompactWindow`),
nobody asked for it and the run must simply work (operator, 2026-11-10): it
plays on at the model's own limit, stays recorded at the 300k it was given,
and a `session_note` in its trajectory names the clamp and the model's
window; its compaction records and the episodic-log ask carry the threshold
really met (`claudeAutoCompactLimit` takes the smaller of the two). In the
pinned CLI's catalogue that is Claude Haiku 4.5 and Claude Opus 4.6, at
200k. The model's context window is known only from
the CLI's own `modelUsage` (the provider's, not the pinned image's; the
repository keeps no per-model table), and the CLI reports it only on a
turn's `result`, so the driver checks the window at the first turn boundary
and, at or past it, ends the run as `harness-error` with both numbers in the
detail (`claudeWindowCapRefusal`, `src/cli-compaction.ts`). That is never
evidence, and it spends the first turn, however long that turn ran. A stated
`1M` is therefore refused on every Claude model the CLI knows.

Each compaction the CLI streams — a `system` envelope with subtype
`compact_boundary` and `compact_metadata` (`trigger`, `pre_tokens`, and when
known `post_tokens` and `duration_ms`: recorded by 2.1.239 runs, and the same
fields on a 2.1.309 compaction, beside new ones the record does not keep) — stays on the trajectory
raw as `claude_system` and is also written as a `harness` record of kind
`compaction` with `trigger`, `preTokens`, `postTokens`, `durationMs`, `at` and
`summary`, so a reader can count a run's compactions without knowing the CLI's
vocabulary. The summary is not on the stream: the CLI writes it into its
session transcript under the run's `claude-config/projects/`, as the first
`user` line flagged `isCompactSummary` after the boundary line with the
envelope's `uuid` (2.1.293 writes two attachment lines between them, and a
2.1.309 `/compact` none), and the
driver reads it from there (a bounded tail read, retried on the next few
envelopes) before appending the record. The codex driver writes the same
record off its rollout. It is trajectory only, and the public projection
passes its token counts and duration but never the summary.

**The episodic-log ask** (`src/cli-compaction.ts`; METHODOLOGY, "An episodic
log, asked for at each trim or compaction"). Neither CLI has our trim, so the
status entry the fixed loop asks for before each trim is asked for around the
CLI's compaction instead, through the next turn's harness notices. In the
pinned CLI the compaction starts at the window less `min(maxOutputTokens,
20000)` less 13,000, the window being `compactWindow` or the model's
`contextWindow` off the `result` envelope's `modelUsage` (`auto` on Claude
Haiku 5.5 compacted at a `pre_tokens` of 967,077). At each turn boundary the
driver compares the last API call's context against that threshold, capped by
the lowest context this run has been compacted at — `auto` can apply a
per-model default window the stream never names — and asks
(`compaction_pending`) when the context plus two turns of the cycle's largest
per-turn growth reaches it. A compaction no ask preceded is asked about on the
next turn (`compacted`). Since a claude-code turn can run for hours and a
notice can only ride a turn boundary, that after-ask is the usual case on long
turns. Each ask is a `harness` record of kind `compaction_ask` with the
context, threshold and growth it was decided on.

### Billing: subscription or nothing

The child environment is an allowlist, not the runner's own (`childEnv`): the
plumbing a process needs (`CLI_BASE_ENV` in `src/adapter-shared.ts` — PATH,
HOME, temp, locale, terminal, and proxy/CA variables when the deployment sets
them), `CLAUDE_CONFIG_DIR`, the run-controlled knobs, and one credential — the
token the run's own credential names, copied onto `CLAUDE_CODE_OAUTH_TOKEN`, the only
name the CLI knows. No `ANTHROPIC_*`, Bedrock or Vertex variable, no other
subscription's token, no other provider's key, no module secret and no
database or derived-store password reaches it. So the CLI bills the
subscription it was scheduled on or refuses; it can never fall back to API
credits. (The CLI reports `apiKeySource: "ANTHROPIC_API_KEY"` whenever that
variable is set, which is exactly the fallback being prevented.) The MCP
bridge the CLI launches inherits that environment and reads nothing from it —
it gets the runner's port on argv, and the MCP server it reaches lives in the
runner process — so the MCP config carries no `env` block.
There is no CLI flag that pins the auth source, so this is done with the
environment. For the same reason `CLAUDE_CONFIG_DIR` is redirected to
`<run-dir>/claude-config` — a user-level settings file could reintroduce a key
via `apiKeyHelper` — and the process runs in a fresh temp cwd so no `CLAUDE.md`
(including this repo's) is discovered.

The subscription's usage arrives on the stream: the pinned CLI emits a
`rate_limit_event` frame whenever its rate-limit status changes or a window's
rounded percent or reset does, carrying the five-hour and weekly windows'
utilization and reset (`claudeRateLimitWindows`). The driver records them on
change for its credential's usage budget, as the codex driver does —
used percent, length, reset; never the overage or credit fields beside them —
waits a spent quota's pause for the rejected window's reset, and stops a
freeplay run at its turn boundary at the freeplay threshold. The shape was read
off 2.1.293's bundle, and a 2.1.309 probe streamed the same frame with the same
keys. Until a frame arrives the credential has no reading and nothing is held.

### Setup, once

```bash
claude setup-token                 # prints a long-lived OAuth token
echo 'CLAUDE_CODE_OAUTH_TOKEN=...' >> .env    # .env is gitignored
./infra/run-episode.sh --model opus --driver claude-code
```

A second subscription is a second variable, never a second spelling of the
first, and `--credential-env` names it:

```bash
echo 'CLAUDE_CODE_OAUTH_TOKEN_2=...' >> .env
./infra/run-episode.sh --model opus --driver claude-code --credential-env CLAUDE_CODE_OAUTH_TOKEN_2
```

The run records the NAME (`config.credentialEnv` in `meta.json`), never the
value, and `--resume` goes back to the same one. The fleet sets it itself,
with `--credential <id>` for the credential the run took a slot on, which the
run records as `config.credential` (docs/RUNBOOK.md, "Credentials").

The runner refuses to start this driver without the chosen variable's token, and
the refusal names that variable. The compose
`runner` image installs the CLI; `--local` needs a module URL the host can
reach (`WRATHBENCH_MODULE_URL`), and the module's port is not published to the
host by default.

## The codex driver

The same shape as claude-code on the OpenAI Codex CLI (the version
pinned as `CODEX_VERSION` in `infra/docker/runner.Dockerfile`), logged in with a ChatGPT
subscription. `src/adapter-codex.ts` mirrors `adapter-claude.ts` invariant for
invariant — one `SandboxHost`, tools over the loopback MCP bridge, the tool-call
ceiling and the watchdogs enforced at every dispatch, a wind-down instead of a
kill mid-turn, a process-group kill on stop, a constructed child environment —
and differs only where the CLI does:

- **One process per turn.** `codex exec --json` runs one turn and exits; the
  next turn is `codex exec resume <thread_id>` on the thread the CLI persisted
  under `$CODEX_HOME/sessions`. The trajectory's `driver` record carries the
  first turn's argv, a `codex_thread` record names the thread, every `request`
  after the first names it too, and one `codex_result` per turn carries the
  turn's status and usage. Exec is itself a client of the CLI's in-process
  app server and drops most of what that server says; what the driver needs
  of it comes back from the thread's rollout instead (below). The CLI never
  deletes a rollout, so the driver does once that thread is done with — an
  old thread's after the turn that moved off it, every one at the episode's
  end after the last read, then the thread's rows in the CLI's own stores
  through `codex delete --force <thread>` — and names the thread it is on in
  `<run-dir>/codex-thread.json`, which the supervisor's hourly sweep keeps
  (docs/RUNBOOK.md, "Credentials", "The Codex home"). Nothing resumes a thread across
  episodes: a resumed run starts a new one. The standalone
  `codex app-server` would add a long-lived process and typed errors
  (`codexErrorInfo`, a retry flag, misalignment steers); it stays parked while
  upstream marks it experimental and unsupported for production.
- **The prompt goes in on stdin, and stdin is closed.** The positional is `-`;
  the context message is written and stdin ended. argv has a per-argument
  ceiling a turn's context can approach, and an *open* pipe is what hung the
  CLI for 180 s (it reads a piped stdin to EOF as a `<stdin>`
  block).
- **The fixed prompt replaces the CLI's base instructions** via
  `-c model_instructions_file=<run-dir>/codex-instructions.md` — verified to
  replace, not supplement (1.9k input tokens against 14.7k with the default
  preamble). `developer_instructions` would have added a message on top, so it
  is not used. The bytes are `CODEX_SYSTEM_PROMPT`, identical to the
  claude-code render: the one per-harness sentence names "the CLI", never
  which.
- **Flags** are `codexArgs`. `-s`/`-C` are exec-only
  in this version, so the sandbox rides on `sandbox_mode` and the cwd (a temp
  dir, so no AGENTS.md is found) on the process; that keeps the first turn and
  a resumed one identical apart from the `resume <id>` words.
  `--ignore-user-config` keeps the operator's `~/.codex/config.toml` out of the
  run; auth still comes from `CODEX_HOME`. What stays built in follows
  the model's row in the ChatGPT catalogue, not these flags. `gpt-5.5` keeps
  `request_user_input`, `view_image`, `apply_patch` and the goal tools, inert
  under read-only in an empty cwd. GPT-6 models (`gpt-6-astra`, `gpt-6.1-sol`,
  `gpt-6-luna`, `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.3-astra`) are also given
  the CLI's code mode (`functions.exec`, a JavaScript runtime with timers, a
  store and the clock, and `functions.wait`), `request_user_input_async` (and
  on GPT-6.2 and 6.3 `send_message_to_user_async`), `list_agent_models` (since
  0.178) and its collaboration tools (`spawn_agent` and the rest), with
  developer messages describing them, a skills list (names only since 0.178),
  a line naming the deferred tool namespaces code mode reaches
  (`mcp__wrathbench` since 0.169; `goals` and `message_user`, the goal tools
  and `request_user_input`, since 0.178) and an environment block carrying
  the date and timezone; `--disable multi_agent` does not remove them. None of
  them searches the web: `web_search="disabled"` removes the search tool, and
  with it `literature_search_query`, which the GPT-6.2 and 6.3 rows list (seen
  over a loopback stub at 0.178.0). That
  per-model surface cannot be configured out, so it is part of what the
  `codex` label means (docs/METHODOLOGY.md, principle 3), and the driver runs
  those models with it rather than refusing them. Every game action still goes through our MCP tools, under the
  tool-call ceiling and the watchdogs. The CLI's own tools leave a trace on
  the trajectory, for the operator only: what exec prints of them as a
  `codex_item`, and every call the thread's rollout holds — `exec`, `wait`,
  `view_image` and the rest, which exec never prints — as a
  `codex_tool_call` with its output, each body cut to 4,000 characters and an
  image reduced to its size.
- **MCP approval.** With `approval_policy="never"` an MCP call that needs
  approval *fails* ("MCP tool call requires approval, but approval policy is
  never" — observed); `default_tools_approval_mode="approve"` on the server is
  what lets ours through (`"auto"` still gates on the tool's readOnlyHint
  and refused). Codex presents the tools to the model as
  `mcp__wrathbench__<tool>` (`mcp__wrathbench.<tool>` before 0.159) and calls
  our server with the plain name. The CLI
  runs MCP servers inside its sandbox with a private `/tmp`, which is why the
  bridge is addressed by its repository path.
- **Effort** is `-c model_reasoning_effort=<low|medium|high|xhigh|max|ultra>`;
  `none` and `minimal` are not Codex levels and the driver refuses them by
  name rather than mapping them.
- **Usage is the thread's, not the turn's.** `turn.completed` carries usage
  only — no cost (a subscription; cost stays absent as on the Claude subscriptions)
  and no rate-limit window — and that usage is the thread's
  running total: `exec resume` rebuilds the thread, counts included, from its
  rollout. The driver logs each turn's delta against the previous total of the
  same thread as `usage`, with the CLI's figure beside it as
  `usageCumulative`; a total that went backwards (a resume that lost turns
  whose rollout could not be written) counts zero and is the next baseline,
  noted as a `usage_regressed` harness record (`src/codex-usage.ts`). Records
  written before the driver did this carry the total as `usage`; the viewer
  derives the same delta for them at read time.
- **Compaction is in the rollout, not the stream.** The CLI compacts its own
  thread once the last call's tokens reach 90% of the model's catalogue window
  (the `model_context_window` it reports is 95% of that window, so 475,000
  reported is 450,000), mid-turn and usually right after the turn's first
  call; on GPT-6.1 Sol that froze the agent for about two minutes every 25
  turns. Exec mode reports none of it. After each turn the driver reads what
  the CLI appended to the thread's rollout (`CodexRolloutFollower` in
  `src/codex-rollout.ts`, `sessions/**` only) and writes each compaction as a
  `harness` record of kind `compaction`: when it started and how long it took
  (the `ContextCompaction` item), the tokens it compacted and the CLI's
  estimate after, and the summary. On a ChatGPT login the summary is not
  readable: the CLI compacts remotely and keeps only an encrypted item, so the
  record carries `summary: null`, `summaryEncrypted` with the item's length,
  and `retainedTurns`, the turns whose context messages the CLI kept verbatim.
  The same reading drives the episodic-log ask, with the threshold above
  (`src/cli-compaction.ts`; the claude-code section "The compaction window").
- **The compaction window is `model_auto_compact_token_limit`.** A run's
  `compactWindow` (operator, 2026-10-11; the claude-code section "The
  compaction window" has what it is as a run dimension) reaches the CLI as
  the integer `-c model_auto_compact_token_limit=<tokens>` (`codexArgs`):
  `200k` is `200000`, a bare TOML integer, which the pinned CLI reads as an
  `Option<i64>` (`codex-rs/core/src/config/mod.rs` at `rust-v0.178.0`, as at
  `rust-v0.169.1`, `rust-v0.163.0` and `rust-v0.159.3`). It
  replaces the catalogue's own limit for the model, and the CLI then compacts
  at the smaller of it and 90% of the catalogue window
  (`ModelInfo::auto_compact_token_limit`), measured against the full active
  context: the run sets neither `model_auto_compact_token_limit_scope`
  (default `total`) nor `model_context_window`, so the 90% cap stands. Unlike
  claude-code there is no summary reserve, so `200k` compacts at 200,000
  tokens, not 167,000; the two harnesses are separate comparability groups
  anyway. The episodic-log ask's threshold is the same minimum. A window at
  or above the 90% cap is one the CLI replaces by its own limit, and the
  catalogue window is the provider's, so the driver checks it at the first
  turn whose rollout reports the window and, at or past the cap, ends the run
  as `harness-error` with both numbers (`codexWindowCapRefusal`). On a
  272,000-token catalogue window (258,400 reported) that refuses `300k`;
  raising the cap would take `model_context_window`, a second dimension the
  run does not set. The window rides on the `driver` record's argv and, by
  name, as its `compactWindow`.
- **The subscription's usage window is in the rollout.** Exec's stdout never
  carries it (upstream declined to add it), but every `token_count` the CLI
  persists carries the account's `rate_limits`. After each turn the driver
  reads the newest one off the rollout and, when it changed, records it as a
  `harness` record of kind `rate_limits` and in meta.json's
  `subscriptionUsage`: per window the used percent, the window's length and
  its reset — never the plan type, credits or any other field. Its
  credential's usage budget reads it (docs/RUNBOOK.md, "Credentials"); a
  freeplay run stops at its turn boundary once its credential reaches the
  freeplay threshold (`subscription-budget`), resumable at the reset. None of
  it reaches the model or a public page.
- **The model that ran is in the rollout too.** Each turn's `turn_context`
  names the model the CLI ran; the first one seen is promoted onto the run
  (`resolved.model`, the run row's `resolved_model`), as the other drivers
  record theirs. A server-side reroute (`model rerouted: A -> B (reason)`,
  which exec prints as an `error` item and the rollout does not keep) is a
  `harness` record of kind `model_rerouted` beside it; the resolved model
  stays the first one, by the first-observation rule.
- **Failure vocabulary.** Exhaustion is a failed turn, and exec prints a
  failure as words alone (`{"message": …}`, details in parentheses; the
  server's typed `codexErrorInfo` never reaches it), so the classification is
  the text: `detectCodexFailure` maps a usage limit to the `quota-exhausted`
  pause — waiting for the window's reset when the rollout named one, capped at
  seven days, and recording that window as spent so the credential's budget holds the
  next attempt until then — a rate limit to
  `rate-limited`, a dead login ("Your access token could not be refreshed",
  401) to `auth-failed`, a blown context window to the `context-limit`
  termination, and the provider's own policy monitor stopping the task (GPT-6
  Astra's misalignment monitor; nobody is there to approve in exec mode) to
  `provider-policy`, with the CLI's message recorded verbatim and no automatic
  steer — the operator's call. The CLI failing on its host — "failed to record
  rollout items", "No space left on device", a thread store it cannot open —
  is the `infrastructure-failed` pause: the model can do nothing about it, and
  a run that kept going would play on a thread that is silently losing turns.
  An unclassified failed turn is a session note and the thread resumes; three
  in a row end the run as `adapter-error`. The model's note says only that the
  turn ended with an error from the CLI; the CLI's own words go to a `harness`
  record for the operator. One unclassified failure is waited out first, on
  the unscored episodes only (freeplay and probing, `retriesAtCapacity`): a
  turn the provider refused with "Selected model is at capacity" is retried
  after a backoff instead of counting, because a model at capacity for a
  minute once ended runs three turns and a few seconds later. The waits are
  30 s, 1, 2, 4 and 5 minutes (`CAPACITY_BACKOFF_MS`, twelve and a half
  minutes in all), the ladder starts again after any turn that completes, and
  each retry is a `harness` record of kind `capacity_retry` with its `retry`,
  `of` and `waitMs`. The model gets the ordinary failed-turn note and nothing
  of the wait. On the program loop the backoff is the turn-end sleep's floor,
  which no wake cuts short; on the snippet loop it is slept in steps of a
  second with the idle clock held, so a stop request or a watchdog verdict
  still ends it. Once the ladder is spent, a capacity failure counts toward
  the three in a row like any other, so a model that stays at capacity still
  ends the run as `adapter-error`. A scored run keeps the three-in-a-row rule
  as it was: its `adapter-error` is a failed attempt retried fresh with a full
  clock, where a backoff would spend the attempt's own clock. A policy stop the server words without the CLI's
  own "misalignment policy violation" sentence is such an unclassified turn —
  the known limit of reading exec's words. A retry notice is not a failure:
  `{"type":"error","message":"Reconnecting... 2/5 (…)"}` is the CLI retrying
  (a retried 429 reads exactly like a rate limit), so it is recorded as
  `codex_retry` and never classified; retries that run out end in a
  `turn.failed`, which is. Not every retry prints one: on the websocket
  transport the CLI's first retry of a stream (it retries up to five times,
  after its 300 s stream idle timeout among other causes) emits nothing, and
  only the second to the fifth say `Reconnecting... n/5`. A stream retried
  once leaves only a gap, which the `model_silence` record keeps ("The driver
  contract", above).
- A `yield` can outlive its turn: in code mode the CLI runs tool calls in the
  background, and a turn it ends does not wait for them. The orphan then took
  the next notice, death or refusal into a reply nobody read, and the model
  slept on. So it ends with its turn (from the turn's `turn.completed` or
  `turn.failed`), takes nothing and is sent no reply, and the turn-end sleep
  starts only once it has ended. A wake it had already taken in that instant
  is the next turn's, block and notices, with no sleep between. Either way a
  `harness` record of kind `yield_orphaned` says so, with the calling `turn`,
  `sleptMs` and `handedOver` (whether it had taken a wake); no `wake` record
  is written for one that took nothing. claude-code needs none of this: its
  CLI waits for every call before it ends a turn, and the driver never
  interrupts one.

### Billing: the credential's CODEX_HOME or nothing

The CLI's auth precedence is `CODEX_API_KEY`, then `CODEX_ACCESS_TOKEN`, then
the ChatGPT login persisted in `$CODEX_HOME/auth.json`; `OPENAI_API_KEY` is
not read for auth but is the `openai` driver's credential. So the child
environment is the same kind of allowlist as the claude driver's: the plumbing
(`CLI_BASE_ENV`) and one credential, `CODEX_HOME`, set to the directory named
by the run's credential (`config.credentialEnv`, an env var whose VALUE is a
Codex home; default `CODEX_HOME`). No `OPENAI_*` or other `CODEX_*` variable, no
Claude token and none of the runner's other secrets reach it — which matters
twice over here, because the CLI writes snapshots of its environment under
`$CODEX_HOME/shell_snapshots`, on the home's volume. The directory
is never copied per run and `auth.json` is never read or logged: a copied
refresh token is spent by whichever process refreshes first and the other side
then fails with "refresh token was already used" (seen on this host). One
directory per subscription, shared by its runs; how many at once is its
credential's slots. On the cluster each codex episode is a run pod of its own
with the home's volume mounted whole, so the CLI shares a pod with no secret
but the one it bills (docs/RUNBOOK.md, "Run pods").

### Setup, once

```bash
codex login                                   # a ChatGPT subscription; lands in ~/.codex/auth.json
echo 'CODEX_HOME=/home/<you>/.codex' >> .env  # the credential's home; .env is gitignored
WRATHBENCH_MODULE_URL=http://127.0.0.1:8086 ./infra/run-episode.sh --driver codex --model gpt-6-astra --effort high --local
```

A second subscription is a second directory under a second variable
(`CODEX_HOME_2=/path/to/other-home`) and `--credential-env CODEX_HOME_2` names it.
The runner refuses to start without the chosen home's `auth.json`, naming the
variable. The compose `runner` image installs the CLI; `--local` with a
reachable module URL is the alternative.

## The pi driver

The pi coding-agent CLI (earendil-works/pi, MIT), the version pinned as
`PI_VERSION` in `infra/docker/runner.Dockerfile`: 1.4.0, the release binary,
verified by its sha256. A labelled harness, `pi`, probe-only until the
operator promotes it (operator, 2026-10-20; the registry's `probeOnly`).
`src/adapter-pi.ts` keeps the invariants the other CLI drivers keep — one
`SandboxHost`, tools over the loopback MCP bridge, the tool-call ceiling and
the watchdogs at every dispatch, a wind-down instead of a kill mid-turn, a
process-group kill on stop, a constructed child environment — and differs
where pi does. Everything below was read off the 1.3.0 source and checked
against the real binary driving a stub OpenAI-compatible endpoint, inside a
network namespace that had only loopback, with every proxy variable pointed at
a logging proxy that refused everything. For 1.4.0 the 1.3.0..1.4.0 diff was
read and the same check run again. The one change it found is the summary
cap under "The compaction window on pi".

- **One long-lived process in RPC mode.** `pi --mode rpc --no-session`
  reads JSONL commands on stdin and writes responses and session events on
  stdout. Each driver turn sends one `prompt` command carrying the context
  message and reads events until `agent_settled`, pi's word for "nothing left
  to do on its own" (retries, compaction and queued work included). The
  session lives only in memory, so a resume starts a fresh conversation
  (`resumedFresh`), as on the other CLIs. Before the first turn the driver
  asks `get_state` and `get_available_thinking_levels` and records what pi
  resolved (`pi_state`: model, provider, base, context window, output cap,
  thinking level).
- **Only our tools.** `--no-builtin-tools` and the allowlist
  `--tools mcp__wrathbench__*` remove read, bash, edit and write;
  `--no-extensions` removes the built-in extensions (codemode, tool search,
  llama.cpp) and `-e builtin:mcp` loads the MCP client back alone. The server
  is declared `exposure: "direct"` with `autoEnableCodemode: false`, so our
  nine tools are declared to the model as ordinary tools, under
  `mcp__wrathbench__<tool>`, and nothing else is: the captured requests carried
  those nine and no other. pi's per-request MCP timeout is raised from 60 s to
  `PI_MCP_TIMEOUT_S` (30 minutes), because a snippet can run its whole
  timeout behind another call; the watchdogs bound a stuck call instead.
- **Our prompt bytes, exactly.** `--system-prompt <file>` replaces pi's own
  prompt, but pi (1.3.0 and 1.4.0) still appends a `<cwd>` section naming the working
  directory. `src/pi-extension.ts`, loaded with `-e`, answers pi's
  `before_agent_start` with that same text as the whole prompt (pi's documented
  override), so the request's system message is byte-for-byte
  `PI_SYSTEM_PROMPT`, which is what the tuple's prompt hash covers. The
  captured requests confirm it. The bytes are the CLI render (`contextSentence`
  is the CLI sentence for pi too), so the hash equals codex's and claude-code's;
  the harness tag tells them apart.
- **Nothing user-level, nothing phoned home.** `HOME` and
  `PI_CODING_AGENT_DIR` are `<run-dir>/pi`, holding only the `settings.json`,
  `models.json` and `mcp.json` the driver writes and the system prompt file;
  `--no-skills`, `--no-prompt-templates`, `--no-themes`, `--no-context-files`
  and `--no-approve` turn off every other source, and the cwd is an empty temp
  directory. `--offline` and `PI_OFFLINE=1` stop the model-catalogue refresh RPC
  mode otherwise starts (`dist/main.js:455-458`, `:766`) and the version check
  (`dist/utils/version-check.js:37`); `PI_TELEMETRY=0` and
  `enableInstallTelemetry: false` stop install reporting and the provider
  attribution headers (`dist/core/telemetry.js:6-8`,
  `dist/core/provider-attribution.js:28`); `cacheWarming: "off"` stops idle
  cache-refresh requests, which would be billed and seen by no record. The
  `@earendil-works/pi-telemetry` package pi bundles has no exporter at all
  (its own README: "no exporter … or dependency on a telemetry backend"). In
  the network-namespace check no request reached the proxy and none left for
  any host but the stub; the same check without the switches is the positive
  control, and there pi opened `CONNECT pi.dev:443` through the proxy within
  seconds of starting.
- **The endpoint and its one key.** pi keeps its own model catalogue, with
  each model's context window, output cap and request quirks. The driver keeps
  that metadata and points pi's built-in provider for the run's key at the
  run's base: `models.json` sets `providers.<provider>.baseUrl` to `apiBase`
  and `apiKey` to `$<apiKeyEnv>`, pi's env interpolation, so the key never
  lands in a file. Which pi provider a key is, is the key's row in the provider
  table (`piProvider`, `src/providers.ts`); only DeepSeek has one, and the
  driver refuses any other key by name. The child environment is
  `CLI_BASE_ENV`, the run's directories, the phone-home switches and that one
  key under its own name; pi's own provider variables (`DEEPSEEK_API_KEY`) are
  never set. pi reports the base it resolved, and a run whose base is not its
  own ends before the first turn.
- **Effort is `--thinking`.** pi's levels are off, minimal, low, medium,
  high, xhigh and max; `none` is `off` and `ultra` is refused by name. pi
  silently clamps a level the model lacks to one it has (deepseek-flash has
  off, low, high and max, so `medium` runs as `high`), so a run whose level pi
  reports differently from the one asked ends as `harness-error` before its
  first turn. Absent is pi's own default, recorded on `pi_state` (`high` on
  deepseek-flash, sent as `thinking: {type: "enabled"}` with
  `reasoning_effort: "high"`), so pi cannot send "no level" the way the fixed
  loop does; a comparison against a `wrathbench` arm names the same effort on
  both, or it has a confound. The same level can still reach the wire in
  different bytes: `none` on pi is `thinking: {type: "disabled"}` with no
  `reasoning_effort`, where the openai driver sends `reasoning_effort: "none"`
  (captured on the stub).
- **Usage per request.** Each assistant `message_end` is a `response` record
  with its usage: pi's `input` excludes the cache, so `prompt_tokens` is input
  plus cache read plus cache write, the claude-code arithmetic; reasoning
  tokens ride along when pi has them. pi's own catalogue-priced figure is kept
  beside it as `piCostUsd`, a cross-check only, never as a cost the viewer
  reads: the run is priced from its tokens by the endpoint row in
  `infra/model-catalogue.json`, and pi's catalogue figure for deepseek-flash
  ($0.30/$1.20 per M) is twice the off-peak row. The model the endpoint
  answered is pi's `responseModel` when it differs from the one asked for,
  else that one, promoted onto the run on first sight.
- **Failures.** A provider error ends the assistant message with
  `stopReason: "error"` and `errorMessage` `<status>: {…}`, after pi's own
  retries (`auto_retry_*`, recorded as `pi_retry`). The final one is
  classified by status (`detectPiFailure`): 402 is `quota-exhausted`, 429
  `rate-limited` (`quota-exhausted` with quota wording), 401 and 403
  `auth-failed`, all pauses; an overflow pi could not compact its way out of is
  `context-limit`. Anything else is a session note to the model ("the previous
  turn ended with an error from the CLI before it finished.", codex's bytes) with pi's words on a private `pi_error`
  record, and three such turns in a row end the run as `adapter-error`. pi
  exiting mid-turn is `adapter-error`.

### The compaction window on pi

pi compacts once the last reply's usage (input, output, cache read and write)
plus an estimate of what followed it exceeds the model's context window less
`compaction.reserveTokens` (`shouldCompact`,
`dist/core/compaction/compaction.js`). The window is the one pi's catalogue
gives the model, which pi reports at launch. With its own reserve, 16,384,
`auto` compacts above 983,616 tokens on deepseek-flash's 1,000,000.

A run's `compactWindow` reaches pi as the reserve that puts the threshold at
the window itself (`piReserveTokens`): `300k` on a 1,000,000-token model is
`reserveTokens: 700000`, and pi then compacts above 300,000 tokens, like
codex, with no summary reserve below it. The reserve is read at startup, so a
run with a window first starts pi once to read the model's window, then
writes the reserve and starts it for the episode. A window at or above the
model's window is one pi never reaches (it would compact only on an overflow),
so it is refused before the first turn (`piWindowCapRefusal`). The window
rides on the `driver` record with the reserve it became.

The reserve sets only when pi compacts. In 1.3.0 it also capped the summary pi
asked for (`min(0.8 × reserve, the model's output cap)`, half that for a split
turn's prefix), so `auto` capped a summary near 13k tokens. In 1.4.0 every
summary asks for the model's output cap (384k on deepseek-flash, clamped to
what fits in the context) whatever the window. That is a ceiling, not a
length, but it means an `auto` pi run on 1.4.0 is not the same condition as
one on 1.3.0. pi keeps the newest 20,000 tokens verbatim (`keepRecentTokens`,
its default, left alone), so a compaction needs more history than that to
have anything to summarise.

Each `compaction_end` is a `harness` record of kind `compaction` with
`trigger`, `preTokens`, `postTokens` (pi's estimate after), `durationMs`, `at`
and pi's summary. The summarisation call is billed and appears on no
`message_end`, so its usage is a `response` record of kind `compaction`, which
the token totals and the cost count, though never as a model reply (`modelResponses`) or as the context. A failed or aborted compaction is a
`compaction_failed` record. The episodic-log ask follows pi's threshold the
same way as on the other CLIs.

**The context window of deepseek-flash** (operator, 2026-10-20: the window
must exceed 300k for `300k` to bind). pi's catalogue (1.3.0 and 1.4.0) gives it 1,000,000
tokens (`pi-ai/dist/providers/data/deepseek.json`, `--offline` keeps pi from
overlaying a newer one), and OpenRouter's public model list gives
`deepseek/deepseek-v4.1-flash-1017` 1,048,576 (read 2026-10-20). DeepSeek's
own docs pages state none. Both are well above 300k, so `300k` binds; pi
compacts against its catalogue's 1,000,000.

### What pi does that is part of its label

- **MCP results over 20 KB are cut in the middle** before the model reads
  them (`MCP_OUTPUT_MAX_BYTES`, `dist/extensions/mcp/tools.js`), with pi's own
  text around them ("Warning: truncated output (original token count: N)" and
  "[Full output: <path> (read it with offset/limit)]"), naming a file the model
  has no tool to read. The constant is not configurable. Our tool results
  have no cap of their own (a snippet's value, a long event list), so the
  driver records what the model was shown as a record of type
  `pi_tool_result_truncated` (private, like `pi_error`) beside the full `snippet_result`, and pi's temp
  directory is inside the episode's own temp cwd, deleted with it.
- **A reply cut off at its output cap** has its tool calls failed by pi with
  its own words ("the response hit the output token limit… Re-issue the tool
  call"), and pi sends `max_tokens` at the model's whole output cap (384,000 on
  deepseek-flash), where the fixed loop sends none and the provider's default applies.
- **pi retries a failed request itself** with its default policy (three
  attempts, backoff from 2 s), and may compact and retry on an overflow.
- **pi may run the tool calls of one reply in parallel**; the MCP listener
  serialises them, one sandbox, one snippet at a time.

### Setup

A pi run is a probe campaign's square and nothing else: `loadRunConfig`
refuses the `pi` driver on any episode but `probing` with a campaign named,
so a hand launch names a published campaign and cell, as any probe does
(docs/RUNBOOK.md, "Probe campaigns"):

```bash
# DEEPSEEK_KEY in .env, as for the openai driver on DeepSeek
WRATHBENCH_MODULE_URL=http://127.0.0.1:8086 ./infra/run-episode.sh --driver pi \
  --model deepseek-flash --api-base https://api.deepseek.com/v1 --api-key-env DEEPSEEK_KEY \
  --effort high --campaign <id>@<v> --cell <cell> --local
```

`--local` needs the pinned `pi` on PATH. The run is metered against the
key's balance; there are no usage windows, and its credential's budget is runs per day if any.

## The context, the prompt and the scratchpad tools

The context policy is `docs/METHODOLOGY.md` ("Context policy"); its encoding
is `src/context.ts`. `assembleContext` is pure and tested byte-identical, and a
loop-level test pins the byte-stable prefix where the bytes leave the loop, at
the adapter (docs/COSTS.md measured that the prefix the policy promises is the
prefix that goes over the wire). The HUD state summary is a fixed-format
presentation of already-observed fields, never new observation; a field no
event carried reads `unobserved`.

The message window keeps up to `MESSAGE_WINDOW_MAX` (48) messages, each up to
`WINDOW_MESSAGE_CHARS` (4,000) characters, and trims the oldest
`MESSAGE_WINDOW_TRIM` (24) in one block. Once a trim has happened, the tool
results of the window's older block are folded (`messageWindowFold`,
`foldToolResult`; operator, 2026-10-19), each to one line:

```
[folded by harness] <tool> <args>: <ok|error>[, <n>ms], <m> chars
```

`<args>` is the call's argument string as sent, whitespace runs made one
space, cut at `FOLD_ARGS_CHARS` (80) with `…`; `<n>ms` is the duration a
snippet result opens with, and no other tool reports one; `<m>` is the length
of the whole result, which the trajectory keeps in full. The fold boundary is
the raw cut plus one trim block, snapped back to the start of a turn, so:

- It moves only on the request the cut moves on. Between trims the folded
  part is the same messages rendered the same way and the verbatim part only
  grows at its tail, so the request is byte-stable to the end of the window and
  the fold costs no cache miss beyond the trim's own.
- The raw cut leaves more than one block above it, so the boundary always falls
  in the turn before last or earlier, and the last two turns are verbatim on
  every request: a hint is read in full on the request it arrives in and the
  one after, the trim's included.

The assistant messages, snippet code included, stay as the model sent them.
Re-rendered over six local fixed-loop runs, the fold of results alone cuts
5–17% of the prompt characters per request, and the code in the folded block
is larger than the results beside it in four of the six, so folding it too
would take that to roughly 20–45%. It is kept because it is the model's own turn
— a call shown back truncated invites truncated calls — and because the
sandbox keeps a snippet's top-level bindings, so the code is the window's only
record of what has been defined. The fold is a harness rule, identical for
every model; nothing is summarised and nothing is scaled per model. The
history holds each result's `isError` for the line and never sends it. The
`trim_pending` and `window_trimmed` notices name the fold, the latter with how
many results it folded, and the prompt's context sentence says older tool
results are folded.

The CLI drivers (claude-code, codex, pi) keep and compact their own conversation;
neither the trim nor the fold applies to them, and their prompt sentence
describes their own regime instead.

A run whose race and class are the episode's (a fresh launch, or a resume
with no character yet, on one character that is not staged, continued or
choosing its start) is told so in the first turn's launch note
(`freshCharacterNote`), whose one sentence on it is `pinnedStartSentence`.
The fixed loop keeps no earlier turn's message, so a model that did anything
before creating its character used to create it later with the pin out of
view and guess. Every turn after the process's first now carries that same
sentence as a `session_note` until a character has been seen in the world
(`ContextBuilderOptions.pinnedStart`, latched, so a dropped session does not
bring it back). The first turn is unchanged and a run that creates on it sees
nothing new on any turn; `test/pinned-start.test.ts` holds both to the bytes
sent before. The CLI drivers hold the launch note in their own conversation
and are not given the line. A createSession off the pin is refused in the
sandbox ("The sandbox", below).

The system prompt states that this is the complete, unmodified 3.3.5a world —
every zone, city, road, flight path, boat and tram a player could use exists
and is reachable, and nothing has been walled off for the benchmark. It names
no destination, direction or timing, so it steers no play. Observed need: two
opus-low freeplay runs (e360, 2026-08-26, and a11, 2026-08-29) concluded from
local pathing failures that the starter valley was walled and wrote that into
the scratchpad as a hard fact, spending the rest of the episode inside it,
while fable and sonnet runs on the same build left the valley. What to do when
a move fails stays out of the prompt: that is strategy, and it was explicitly
rejected (operator, 2026-08-29).

The scratchpad is edited, not only rewritten (operator, 2026-09-01).
`edit_scratchpad` replaces an exact substring of the pad, taking its shape
from the string-replace edit tool models are trained on (Claude Code's): the
old text must match byte for byte and be unique unless the call says replace
all, and a miss or an ambiguity is refused with what to fix rather than
guessed at — the same refusal discipline referent resolution uses.
`write_scratchpad` stays, because full replacement is a different operation
and not a convenience wrapper over the edit. Observed need (issue #41): about
28% of a high-frequency writer's rewrites (sonnet-low, 26 writes in one run)
changed under 20% of the pad, which is a rewrite tax on the models least able
to afford the output tokens; the sample does not show it fleet-wide, so this
is the profile the evidence covers. There is no read tool: the pad is in
every turn's context already (docs/ARCHITECTURE.md, runner section).

The cap refuses rather than cuts (operator, 2026-10-14; `wrath-mcp/mcp/src/scratchpad.ts`).
It used to keep the head of an over-long write and drop the tail, so a
freeplay run that prepended a turn log lost its durable notes off the end, and
its appends at the cap vanished for eighty turns behind a `{ truncated }` it
never awaited. Now the write, the edit and the snippet's `scratchpad.write` /
`append` all refuse with the size the pad would have reached. On the snippet
side the promise rejects, and a snippet's result waits for the writes it made,
so a refusal it never awaited is still that snippet's error (a write from a
background routine is reported as a background fault). A pad already over the
cap — written before the refusal, or under a lowered cap — stays readable and
accepts any write that leaves it no larger, so the condensing the refusal asks
for is never itself refused. The old cut's marker is stripped on read and on
write. The context header shows the size against the cap every turn.

Three HUD lines were reworked by the same operator decision, under the
condition that they not grow the context much (`src/context.ts`). The quest
line names each quest's title (cut at 24 characters), complete quests first.
Each quest also carries its level, with "done" in the same bracket when it can
be turned in (`290 Lifting the Curse [30 done], 9743 Natural Armor [62]`),
which replaced the "complete" and "in progress" group labels (operator,
2026-10-26): models at level 62 kept level-30 quests in a full log and
queried quests one at a time to learn their levels. The number is the one the
client colours its quest log from, printed raw rather than as a colour, since
the grey cut-off is the client's judgement against the character's level; a
quest that scales to the player shows the character's level, as the core
resolves it. A complete quest's bracket also says where it is turned in,
`[6 done, turn in at (-6035,-205)]`, with `on map N` when that is another map
than the character's (`turnInAt`; operator, 2026-11-20): the mean of the
corners of its `objectiveIndex` -1 area, read from `state.questPois`, which
holds what an accept or a `questAreas` call already asked. The HUD asks for
nothing, so after a sandbox restart a quest shows it again only once the
model's own call has. Neither the area nor the quest's template answer names
the NPC who ends it, so the line names none. The nearby line keeps six
entries but fills them in order with whatever has the character targeted, the
two nearest, then NPCs to act on (a quest to take or hand in, a vendor,
trainer, flight master, innkeeper or banker), then the rest; it was filled by
town guards on nearly every turn of that run. The bag line summarizes — free
slots, grey stacks, the biggest stacks and the uncommon-or-better items —
instead of naming the first eight slots, which never changed.

### The request record and the replay

The fixed loop's `request` record keeps only what nothing else in the
trajectory holds, and points at the rest (`src/request-record.ts`). A request
is `[system prompt, ...message window, fresh user message]`, and of those only
the user message — turn number, notices, HUD, events, scratchpad — is new each
turn. The window is a slice of messages already on the file: each assistant
message is its `response` record's `message`, each tool message its
`tool_result` / `snippet_result` record's `text`, with the `tool_call_id`
read positionally off the response it answers. So the record carries:

```json
{"ts":…,"t":"request","turn":30,"adapter":"openai-compatible:…","slim":2,
 "systemHash":"sha256:…16 hex","window":{"from":24,"to":49,"fromTurn":13,"cap":4000,"fold":24},
 "user":"[turn 30]\n\n…","requestHash":"sha256:…64 hex",
 "messageCount":27,"systemChars":15012,"promptChars":59321}
```

- `user` is the fresh user message, verbatim.
- `window` is `[from, to)` into this process segment's history; `to` is the
  history's length, so `to: 0` opens a segment (a resumed run starts with an
  empty history), read off the writer's own state rather than inferred from
  `resume` or `meta` records. `fromTurn` is the turn whose response opens the
  window; `cap` is the per-message cap it was cut with; `fold` is how many of
  the window's messages, from its start, lie in its folded part ("The context,
  the prompt and the scratchpad tools"). It counts from `from`, not from the
  history's start, because the viewer walks a window back from its request and
  holds nothing below it, and the replay takes it as recorded, never
  recomputed.
- `systemText` — the system prompt itself — rides on a segment's first request,
  and again whenever its hash changes; `systemHash` is `promptHash()`, the
  function the comparability tuple stamps, so it equals the run's
  `comparability.promptHash`. The text is recorded rather than regenerated from
  `prompt.ts` because the prompt moves on and a trajectory has to replay into
  what *its* build sent, across any number of resumes onto newer builds.
- `requestHash` is sha256 of `JSON.stringify(messages)` exactly as handed to
  the adapter — the bytes of the request body's `messages`. The tool list and
  whatever the adapter adds around the messages are outside it, as they were
  outside the full record.
- The counts are what a reader used to compute off the message array.

The writer rebuilds each request from its own history before writing it slim,
and if the rebuild would not reproduce the bytes it writes the whole message
array instead (with `slimFallback` naming why) plus a `harness` record of kind
`request_replay_mismatch`: a slim record is only written when it is known to
replay. A build that changes how a request is put together from these parts
(the cap's suffix, the fold's line or its constants, the message shapes)
writes a new `slim` version and keeps this one's rebuild: `slim: 1`, written
before the fold, has no `fold` and rebuilds as a window with nothing folded.

`src/replay.ts` rebuilds every slim request of a run from the trajectory alone,
streaming the file, and checks each against `requestHash`; a mismatch is
reported with its line, segment and turn and exits non-zero, because it is a
harness bug or an edited record. Records that carry their whole message array
— every fixed-loop request written before the slim shape, and every
claude-code, codex and pi request, whose context the CLI owns and which keep
`messages: [user]` as before — are counted, not rebuilt. A file can hold both:
a run that started before the slim shape and resumed after it has full records
then slim ones, and every reader takes either (`viewer/tail.ts` reads a
slim record's stored counts, and its raw view rebuilds the request through the
same code). Old trajectories are never rewritten.

Tool results and the context message are scrubbed of the secrets the
trajectory scrubs (`Trajectory.redact`) before a request is built ("The
sandbox"), so a request and its record carry the same `[redacted]`. A
registered secret that reached a message any other way would fail the replay
of every request whose prompt held it: the record has `[redacted]` where the
request had the secret. That was already true of a full record, which could
not reproduce those bytes either.

## The program loop

The program loop is the harness's loop (`docs/METHODOLOGY.md`). Every launch
writes its loop into the config (`loop`, `launchLoopOf`): `--loop` and
`--yield` when given, else the driver's default (`defaultLoopOf`):

| Driver | Default | Why |
|---|---|---|
| `openai` (the fixed loop) | `program`, `yield` on | the one form that sleeps on the fixed loop |
| `claude-code` | `program`, `yield` on | its one turn can run for hours, so `yield` is its sleep within it |
| `codex` | `program`, `yield` on | the same tool surface as the other drivers; its turn-end pause sleeps too |
| `pi` | `snippet` | its adapter has no sleep yet |
| `stub`, `reference` | `snippet` | not a model; the reference's route needs bindings that persist |
| `module` | `program`, `yield` on | not a model; it plays its seed on the surface the seeded arm's model has, and its turns are `yield`s |

A fan-out run takes its driver's default like a solo run: one program drives
every character (the paragraph that opens "At fan-out", below).

The snippet loop is kept as the legacy arm of probe campaigns: a model
driver runs it only on `--episode probing`, and a scored, freeplay or
unnamed episode on it is refused at launch and again on resume
(`loopLaunchRefusal`, in `run.ts`), the stub and the reference excepted. A
config stored before the loop was written down has none, and was the snippet
loop. Scored episodes run on the program loop, refused there only while
`SCORED_EPISODES_WAIT` holds them (none today). The program loop itself is
refused on pi and on a route driver
(`programLoopRefusal`, `DriverEntry.programLoop`; a campaign pair is refused
the same way). Together these mean pi runs only as probe campaign squares
for now.

A `--continue-from` on the program loop carries the predecessor's
`program/files/`, `memory.json` among them, and not its versions or registry
(`carryProgramFiles`): the stack loads the carried files at the sandbox's
first start and starts no routine, and the continued session's note says so
(`PROGRAM_CONTINUE_KEPT`). A snippet-loop predecessor has no files, and the
note says the files start empty (`PROGRAM_CONTINUE_EMPTY`).

The sandbox then hosts the model's program (the stack's
`SandboxHostOptions.program`, wrath-mcp `docs/ARCHITECTURE.md`, "A program"):
a file workspace in the run directory's `program/`, rooted at `main.ts`, whose
exported async functions are routines the stack runs and tracks. The model is served
the stack's `programTools` (the one-off `run_snippet`, four file tools, two
routine tools) in place of the core `run_snippet`, and a second prompt body
built from the snippet one by exact replacements (`prompt.ts`), so everything
else it is told is the snippet loop's bytes.

A reply with no tool call sleeps instead of being re-prompted after the step
interval (`src/wake.ts`). A wake is a routine ending, the first error of a
signature since a load, the first refusal of a signature in the run (a save
re-arms none, so a combat routine's ordinary refusals do not wake it after
every edit; later ones are counted in the next wake; a move the code itself
replaced or stopped, the long-route note on a move that went ahead and a call
the character's death refused or cut short are no refusals, and the stack
sends none for them, operator 2026-11-18), a `wake(reason)` call,
any character's death, the event
stream closing, a sandbox restart, a harness notice, or a routine running hot
(more than `HOT_PER_MINUTE`, sixty, refusals and errors in a minute while the
model sleeps, measured from the repeat counts the sleep drains at the stack's
beat, once per start of that routine, operator 2026-11-20); each reason opens a
window and the sleep ends at the first to close: two seconds, so a cascade is
one wake, and ten for a death or a refusal (`WAKE_SETTLE_MS`), so a wipe's
deaths and refusals that land together are one wake; each counts from when
the sleep learned of the reason. The step interval is the floor and five
minutes, or a `yield`'s own seconds, the cap, which no window moves.
Level-ups, quest completions and worn gear crossing into low or broken do not
wake; the next wake reports them (`worn down since you slept: …`, measured
against what the last wake reported, at the HUD durability line's
thresholds). `--yield true` adds a `yield` tool held open the same
way inside a turn, whose result is the wake. What a wake shows is facts only,
rendered by a pure function (`renderWake`) and scrubbed of the run's secrets:
every routine as it stands, new errors with the model's own file lines,
refusals with their hints (at fan-out each names the character whose client
was refused, `[Alfa, Bravo]` after the status, as the stack's hint lines
do), moves that replaced one another, `wake` calls, what
changed for the character, and the routines' last console entries (at most
20, in at most 2,000 characters, since one log call can print an object over
many lines). The header states the episode clock against its limit,
`[wake 3 · slept 4m05s · time 0h36m of 4h · woke for: …]`, minutes rounded
down, on a run whose prompt states its clock (`wakeClockLimit`: an eval, a
task episode, a probe with an objective; never freeplay or a probe without
one), read from `Watchdogs.elapsedMs`, the clock `episode-limit` ends the run
on, which a resume continues from the pause's mark (`ProgramWake.useClock`,
operator 2026-12-07). A routine row that ended more than five minutes ago, once a
kept block or a routine tool showed it ended, is counted on one line
(`freshRoutines`, `ROUTINE_ROW_STALE_MS`). Two lines are on the failure path
only. For a single character:
a wake that carries a death says `last death: killed by <last hitter>, took
N in the 10s before: …`, from a latch the child keeps apart from the snippet
delta's drain (`SnippetDeltaRecorder.takeDeath`, `SandboxHost.deathCause`)
and worded by the same `damageTaken`. The world's damage to the character
(`SMSG_ENVIRONMENTAL_DAMAGE_LOG`, another's ignored) counts in that window
only, named by its kind (fatigue, drowning, falling, lava, slime, fire), so a
drowning reads `last death: killed by drowning, took 920 in the 10s before:
drowning 920 (drowning ×5)`; and a block no HUD rides with (a
`yield` result on claude-code and codex, `hud: false`) says
`character: ghost, died 5m10s ago` (or dead) and the HUD's own durability
line when worn gear is broken or low. A ghost's line, there and on the HUD,
ends with `hostile within 20y of your corpse: <name> L<level> ×n, …` (at most
four names, then `+N more`), or `no hostile in view within 20y of your
corpse` from within the 39-yard reclaim range, where the core has sent a
ghost everything within sight of its corpse, and only when every living
creature there has its reaction and position served; further off an empty
list says nothing (`corpseHostiles`, operator, 2026-11-20). A turn's message and every fixed-loop
request carry a fresh HUD, so their blocks leave the condition out. At
fan-out each line names its character: a `deaths:` block with one line per
character that died since the last wake, from its own seat's latch
(`SandboxHost.deathCause(character)`), `characters: Alfa ghost, died 3m10s
ago; …` where no HUD follows (the roll-up names the dead), and each
character's durability line on every block, read from its seat
(`worn_durability`, `SandboxHost.wornDurabilityAll`), since the roll-up
carries no gear. A routine's error or returned value is shown whole once; a later
routine line refers to it (`(value shown before)`). The stack's program host
keeps that ledger for its own tool results and the wake alike; a wake marks
what it showed only when its block stays in the conversation (a `yield`
result, a CLI turn's message, not the fixed loop's turn-end message), and
the ledger is cleared when the conversation lost it (a CLI compaction, a
codex thread change or a new claude-code session, a fixed-loop trim, a
routine result the fixed loop's window cut) and in a new process. After a
turn-end sleep it opens every request of that wake, right after `[turn N]`;
after a `yield` it is the tool's result and is not repeated. A `yield`'s
result also carries the harness notices queued for the next turn message,
the driver's and the sandbox's, after the block in that message's `[harness
notices]` form (`ProgramWake.yieldAnswer`): on claude-code the next message
can be hours away. They leave the queue with it, so the next message does
not repeat them, and their reasons no longer wake. What the model
has already been told wakes no later sleep, and still shows in the next wake:
a refusal whose hint a tool result carried (the stack hands the runner each
result's hints as it is built, `onHintsDelivered`; matched by signature, so a
refusal that lands after the drain still wakes, and one whose fact lands late
does not, for the rest of the run), a death a `dead` hint reported, a routine end
the routine tools' lines showed (that run as ended, or a newer run of its
name, matched by the run's start; a routine that ends a millisecond after the
`start_routine` that answered "running 0s" still wakes; one that ended
before the answer is shown ended in it), and a `wake(reason)`
from a run those lines showed as over or replaced. `read_file` and `yield` results are exempt from
the window's 4,000-character message cap (`WINDOW_UNCAPPED_TOOLS`): a file is
bounded by the 32,000-character file cap, and a wake by its own caps. A
`read_file` result past the file cap (the SDK reference, `API.md`, read whole)
is cut like any other message.

At fan-out (one agent driving several characters, `fanout-run.ts`) the run has
one workspace and one program, and routines are per character: the list is
the program loop's in its order, with the stack's fan-out `run_snippet` (the
one-off, taking a `character`), `start_routine` and `stop_routine` taking the
character a routine runs for, the fan-out `recent_events` and
`state_summary`, and the three roster tools after (`programFanoutToolList`).
Every routine line, error, refusal and pre-emption names its character. Any
character's death wakes (each record's signals name whose it is), as does any
one's stream closing, and the wake names the character; what changed over a
sleep names only the characters whose level moved. Logging a character out
stops the routines started for it. The prompt body is the program loop's,
unchanged; the session note names the routine tools among those that take a
character.

On the CLI drivers the pause after each turn is the sleep, and the wake
opens the next turn's message; `yield` is held on the MCP call, under a tool
timeout of 600 s (`PROGRAM_TOOL_TIMEOUT_MS`: codex's `tool_timeout_sec`
rather than its 300 s default, claude-code's `MCP_TOOL_TIMEOUT` in the
child's environment, on the program loop only, recorded on the `driver`
record as `mcpToolTimeoutMs`). codex ends its turn every few calls, so its
turn-end sleep fires often. claude-code's CLI closes a turn only when the
model replies with no tool call, and one turn can run for hours, so there
`yield` is the usual sleep. Either sleep also ends on a stop request or a
watchdog verdict, and on both the state ticker counts a restart the
program was blamed for at its next sample rather than at the next turn.

A CLI session keeps what it was sent, so on the program loop the CLI
drivers' turn messages follow a thread context (`ThreadContext`,
`threadContextOf`); the snippet loop and the fixed loop never do. The
scratchpad goes whole only when the thread does not already hold it as it
stands (`PadSeen`): the first
message of a thread, the first after a compaction, a turn whose rollout
could not be read or a turn that may not have kept its message (an errored
`result` on claude-code, a `turn.failed` or `error` on codex, a codex thread
whose total went down, `usage_regressed`, so it lost turns), and any after
the pad changed outside the conversation (a snippet's or a routine's write);
after the model's own `write_scratchpad` or
`edit_scratchpad` the thread holds it, and a line with its size stands in its
place. The event window follows the same thread (`EventsSeen`, operator
2026-11-20): when its rendered lines are exactly those the thread's last
message showed, one line, `[events: unchanged since you last saw them in this
conversation, so not repeated]`, stands in their place, and its
`events_served` record has `count` 0 and `unchanged`. Compared as text, not
by the newest seq, so a `stream_gap` or a restart's renumbered ring sends it
whole. Every reset of the pad resets it. The fixed loop never takes this: it keeps no earlier turn's
message, so its every request carries the window whole. On claude-code the
reset comes at the `compact_boundary` envelope itself, since one turn may
hold several compactions, and at a `session_id` other than the one before. A
resumed run's thread is new, so its first message is plain. The message that reaches a thread the
CLI moved to unannounced is the one meant for the old thread: the CLI names
its thread only once the turn has started.

Time asleep is not `idle`, and neither is a few words at every wake: a model
that answers its wakes without acting is idle once it has done so for as
many wakes in a row as fit the idle window at the five-minute cap (four, at
twenty minutes) and has not acted for the whole window, sleep included
(operator, 2026-11-18). Any tool call is acting, `yield` included, and so is a
rise in (level, xp) since the previous sleep, as the state ticker samples it
through the sleep (operator, 2026-11-20). A restart the program is blamed for (a blocked
event loop with no snippet in flight) counts toward `snippet-runaway` as a
snippet's does. A resume finds the workspace where it was, and the stack loads
the program and starts the routines that were running from the top before the
first request.

A probe campaign's arm, off everywhere else (`--wake-on-result true`,
`RunConfig.wakeOnResult`; operator, 2026-12-02, to be measured before it is
any rule): a wake raised while the model is awake does not wait for its next
sleep. The next tool result carries the block at its foot, after the tool's
own text and any hint, whichever tool it is and whether or not it failed
(`callTool`, `ToolContext.resultWake`); `yield`'s result is the wake already
and never carries a second. It is the block a sleep ending at that moment
would return, built by the same code (`ProgramWake.atResult`), with the
harness notices queued for the next turn message after it as a `yield`'s
answer has them, and it takes what a sleep takes, so nothing it showed wakes
a later sleep. A result is never held, so there is no coalescing window and
no settle: a wipe's deaths that land seconds apart can arrive on two results.
Without the arm a CLI turn that polls for an hour and never calls `yield` is
told of a death only by what it happens to read. It needs `--episode probing`
and the program loop, and runs on claude-code and codex: the fixed loop's
window keeps the head of a tool result (`WINDOW_MESSAGE_CHARS`), which would
cut a block at its foot after the wake was taken, so it is refused there
(`wakeOnResultRefusal`), and a campaign pair on any other driver is parked
before it launches. The prompt does not change, so the arm's prefix is the
control's; the tuple carries `wakeOnResult` as a key.

A probe campaign's arm may also start the workspace seeded (`--seed
<id>@<hash12>`, `RunConfig.seed`, `seed.ts`; docs/RUNBOOK.md, "Seeded
workspaces"): the fleet writes the module from the config store beside the
run as `seed.json`, the launch checks it against the ref, and a fresh launch
copies the seed's files into the workspace
before the sandbox's first start, as a continuation's carried files are,
and starts that sandbox before the first request, so the stack loads them as
version 1 (cause `carried`) and starts nothing. The first turn's harness
notices end with one `session_note` naming the files and whether they
loaded (`workspaceFilesNote`), and a failed load's wake line names them as
the files the workspace started with. It needs `--episode probing`, the
program loop and one character (`seedRefusal`); a resume keeps the seed and
never copies again. The prompt does not change; the tuple carries `seed`
(`id` and `hash`) as its last key, absent on every unseeded run.

Records: `wake` per sleep (`via` `turn-end` or `yield`, `turn`, `fired`,
`sleptMs`, `maxMs`, the `reasons`, the rendered `block`) and, on the
`wakeOnResult` arm, per block a tool result carried (`via` `tool-result`,
`sleptMs` 0, the `tool`, numbered in the same sequence), `deploy` per load, `routine` per routine
end, restart, `wake` call and pre-emption, and `program_error` per fresh error
or refusal and per repeat count at each wake. A repeat record (`kind`
`repeat`, its `signature` and `count`) counts the further occurrences between
`since` (the previous wake, or the process's start) and `at` (this wake), not
a running total. `bun wb inspect requests` reads
wakes per hour, requests per wake (on codex, responses per wake too) and the
share asleep off the `wake` records of sleeps, and counts the blocks tool
results carried on a row of their own (`wakes on results`), in none of
those figures; `bun wb inspect messages` sizes each
turn's message by part and prints the wake blocks, marking those a tool
result carried. `loop` and `yield` are
config keys written at every launch, and comparability keys on the program
loop only: a snippet-loop tuple stamps neither, as every tuple before them
did. The scheduler counts a run toward its entry's target only when its tuple
names the loop and `yield` the entry now launches (`countsTowardTarget`), so
the snippet-loop runs of the same series are history, never copies.

## The sandbox

One long-lived Bun child process per session, holding one SDK client: the
stack's child runtime (`wrath-mcp/mcp/src/sandbox/child.ts`) started by the runner's
entry (`src/sandbox/entry.ts`) with the benchmark's extension installed
(`src/sandbox/child-extension.ts`). Snippets share it: top-level bindings
persist (`wrath-mcp/mcp/src/sandbox/rewrite.ts` has the exact semantics), and
`setInterval` routines keep running between snippets. The ambient surface is
the stack's, documented once in the child runtime's header and told to the
model in the system prompt; the extension adds nothing a snippet can reach
but the pinned start's guard.

The pinned start's guard (`src/sandbox/pinned-start.ts`): the SDK creates
any valid race and class it is given, and the runner's tools never see a
createSession a snippet or a routine makes, so on a run with a pinned start
the runner's host lays the pin in the child's mirror (`pinStart`) and the
extension wraps that client's `createSession`. A call that gives a race or
class other than the pin's is refused before anything is sent, with an error
opening `pinned_start:` that names both pairs, and while the host holds the
pin the snippet result carries the pin's sentence as a note
(`pinnedStartNote` in `src/run.ts`, as a chosen
start's refused pair gets `invalidStartNote`). A matching call, one that names
neither (a login), and every call once the client has a character in the world
go through as before; once the loop first sees a character the host takes the
pin away (`releasePin`), so a respawned child carries no guard. Fan-out, a
staged character, a continuation and a model that chooses its start are never
pinned. The guard is in the shared sandbox, so it holds on every driver. A
value that is no id (`"1"`, `"human"`, `null`) is left to the SDK's own
`invalid_race`/`invalid_class`. It keeps a compliant model on its start and
is no boundary: a snippet could reach the unwrapped method through the
client's prototype. The host writes the pin file only when it changes, through
a rename, since `start()` runs on nearly every sandbox call.

Timeouts, precisely: a snippet that exceeds the per-snippet timeout is
abandoned but the runtime survives; a snippet that blocks the event loop gets
the process killed and respawned, and the state loss is surfaced to the model
as a harness notice. The client's query answers are not part of that loss:
the host keeps them and seeds each new child before it is ready
(`wrath-mcp/mcp/src/sandbox/client-cache.ts`, `docs/ARCHITECTURE.md` "Persistence").
Repeats trip the `snippet-runaway` watchdog. The abandon
message also says what the snippet was awaiting when the abandoning wait can
say it: how far an awaited `moveTo` had walked, or that an awaited `sleep` was
asked for at least the time the snippet had left — with the ceiling, and that
it could never finish inside the snippet. Neither wait is shortened or refused
for it; the note explains.

The action log: the child's fetch (the one it hands the SDK client) notes
every `POST /action` with the module's answer and the cache names for its ids,
grouped by the snippet whose async context dispatched it, and pushes the notes
to the host — before the snippet's result, before a pong, and on a 60s timer
while no snippet runs. The host links them to the tool call (`EvalLink`:
the caller's `dispatchTs` as `callTs`, and the turn) and writes them into the
session record's `calls` stream as `actions` rows. The SDK's
client-parity queries, fired from the event fold outside every snippet, are
marked `auto`. Record-only; why and the size are in `docs/ARCHITECTURE.md`,
"The action log".

Confinement is the stack's: the child is exec'd under a Linux Landlock ruleset
the kernel enforces whatever API a snippet uses (reads of what it needs to run
and nothing else, TCP only to the module URL's port, no executable but the
interpreter), with a seccomp filter beside it (no socket but TCP, unix stream
pairs and, to resolve a module host name, UDP) and resource limits (a 1 GiB
file size, no core dumps), and it fails closed on a kernel without Landlock's
TCP rules (Linux 6.7+) or a container that refuses `PR_SET_SECCOMP`. The rules live in one place, `confinementPlan` in
`wrath-mcp/mcp/src/sandbox/confine.ts`, whose header says why each is there;
wrath-mcp's
[`docs/ARCHITECTURE.md`](https://github.com/Shard/wrath-mcp/blob/master/docs/ARCHITECTURE.md#the-sandbox),
"The sandbox", is the overview. The process scopes (Linux 6.12+) are
announced on stderr when missing rather than fatal: the fleet's kernel has
them, CI's may not. The runner adds one readable directory: its host's copy,
under the temp directory, of the runner modules the entry and extension load
(`childMirror`, `src/sandbox/host.ts`). It is a copy because Bun lists every
directory it loads a module from and the ones above it, so loading them in
place would need `runner/` readable, and a grant on a directory covers
everything beneath it: the runner's source and the private build inputs the
release image lays in `src/reference/` and `src/modules/`. None of `runner/` is
readable from a snippet. What the kernel rules leave open, a
port that is not tied to a host and every non-TCP socket, is the deployment's
network policy to close (`docs/RUNBOOK.md`, "Network policy").

The session secret in what a snippet prints: the child holds the run's leased
secret (`WRATHBENCH_SECRET`) and a snippet can print it. The model reads
`[redacted]` where it was. Every tool result, on every driver, and every
turn's context message is scrubbed against the secrets registered with the
trajectory before the model reads it (the dispatcher in `wrath-mcp/mcp/src/tools.ts`,
`ContextBuilder.build`). That covers a secret a snippet returned, logged or
threw, the crash notice's stderr tail, a chat line that echoed it and the
scratchpad. The model loses nothing by it: the SDK holds the secret, and the
model never has to type it. The record of each result is that same text.
Everywhere else the runner writes the secret, it is `[redacted]` too:
- The trajectory scrubs every record against the same list
  (`leaseRunSecret` registers this one before the child exists).
- The host pipes the child's stdout and stderr and writes them to its own a
  line at a time with the secret replaced (`wrath-mcp/mcp/src/redact.ts`), so neither the
  job log nor the pod log carries it. It folds that log copy after the scrub:
  a line repeated back to back is written once and then as a count
  (`wrath-mcp/mcp/src/sandbox/log-fold.ts`), because a model's loop printing one line forever is
  what filled a job log to gigabytes. The stderr tail a crash notice quotes to
  the model is read before the fold, as the child wrote it.
- It scrubs the stderr tail the crash notice quotes before cutting it.
- It scrubs what a snippet writes to the scratchpad before storing it, so the
  pad the model is shown is the pad `edit_scratchpad` matches against.

That scrub is also what keeps the secret out of the CLI drivers' own session
files: the claude-code transcript under `<run-dir>/claude-config/projects/`
and the Codex rollout under `$CODEX_HOME/sessions/`. Those files hold the
CLI's record of each tool result and of each prompt, and the CLI writes them,
not the runner. What the runner reads back from them (a compaction summary)
reaches only the trajectory, scrubbed, and the files are never rewritten
(a Codex rollout is deleted once its thread is done with; "The codex driver", above). Neither CLI holds the secret in its environment (`childEnv` is an
allowlist, and the MCP server runs in the runner), so what the model is sent
was the only way in.

What no scrub catches is a piece of the secret: where a cut the child makes
before the host sees the text falls inside it (a logged line or a returned
value past 4,000 characters), or where a snippet prints it in parts. The
secret authenticates only its own run's session. A termination revokes it
(`releaseSessionSecret`); a pause does not, so a paused run's copy stays valid
until the resume re-leases the token, which rotates it.

## Watchdogs

Named termination reasons, thresholds in `src/config.ts`, with each episode's
own in `src/episodes.ts`: `idle`
(no model output, or on the program loop wakes answered with neither a tool
call nor level/xp progress for the same window), `no-xp` (no level/XP progress once progress was first
observed; off by default and on every episode, so only a run or a campaign
definition that names a threshold has it), `episode-limit`, `snippet-runaway`, plus the config ceilings
`turn-limit` (driver turns) and `tool-call-limit` (tool calls per episode).
`environment-defect` is never auto-detected — it is applied by a human via
`classify.ts` after reading the trajectory. Model-API quota exhaustion is a
*pause* (`quota-exhausted`), not a termination: the run resumes when the budget
does. So is any HTTP 429 that survives the retries (`rate-limited`), whatever
the response body says — except OpenCode Go's `GoUsageLimitError`, its spent
allowance, which is `quota-exhausted`. A fixed-loop run on a Go allowance (a Go
base, on an `opencode-go` credential with a usage budget; `src/opencode-go.ts`) reads Go's usage endpoint at most
once a minute, never waiting on it at a turn: a spent allowance's pause waits
for the spent window's reset, and a freeplay run stops at its turn boundary at
the freeplay threshold (`subscription-budget`), as on the CLI subscriptions
(docs/RUNBOOK.md, "Credentials").

Where they are checked depends on who owns the tool loop. The fixed loop checks
them once per turn, which is once per tool batch, and throughout a
program-loop sleep. The CLI drivers (claude-code, codex, pi) check them at
every tool dispatch and on a 5s timer, because one of
their turns can run for tens of minutes (see Drivers above).

### Winding a claude-code episode down, rather than killing it

Under `claude-code` the whole episode is usually ONE CLI turn, and the metered
cost and the turn clock exist in exactly one place: the stream-json `result`
envelope that closes it. Killing the CLI the moment a watchdog fired threw both
away — 6 of 9 runs in one batch fell back to `tokens.source: "snapshot"` (the
API's `message_start` figures, ~300× low; each message's finished output
count is now recorded from its own stream event, see "How it drives") with no
cost at all. So a watchdog or the tool-call ceiling firing mid-turn
records the termination and then *winds down* instead of signalling: every
further tool call is refused with an error telling the model the episode is over
and to stop calling tools — nothing is dispatched, so no observation or action
reaches the game after the termination — while the driver reads the CLI's stream
for a bounded grace (`windDownGraceMs`, default 90s) in the hope of that
`result`. It ends on the `result`, on the CLI exiting, or on the grace expiring,
and a single `wind-down` trajectory record says which and how long it waited. The grace is not playtime: the `termination` record that
closes the active segment was written before the wind-down began. An operator
stop or pause still kills immediately — that is intent, not a measurement
opportunity.

## Tests

`bun run test runner/` from the repo root (CLAUDE.md, "How to work") — needs
one `bun install --frozen-lockfile` at the root first: that links
the wiki workspace package, and without it anything importing
`@wrathbench/wiki/bundle` (searchmemo, wiki, tools) fails with a bare
module-resolution error that reads like a missing dump but is not. The
claude-code driver is tested against a scripted fake `claude` on PATH (`test/fixtures/fake-claude.ts`, which really
speaks MCP back through the bridge). No live stack, no real CLI, no
subscription quota. The codex driver has the same arrangement
(`test/fixtures/fake-codex.ts`, which exits per turn and honours `exec resume`,
plus `test/fixtures/codex-exec-sample.jsonl`, real event lines captured from
codex-cli 0.153.4). The live check is the stub run above, executed inside the
compose runner service.
