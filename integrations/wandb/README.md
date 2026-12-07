# Weights & Biases, offline

Logs WrathBench's exported runs as W&B runs in a local directory. It sits
outside every workspace: the harness does not depend on it, and its one
dependency, `wandb`, is pinned in the script's inline metadata, so `uv`
installs it into its own cache and no Bun workspace gains anything.

```
bun wb export runs --runs data/runs --out data/export/runs.jsonl
uv run integrations/wandb/wandb_offline.py data/export/runs.jsonl
```

Add `bun wb export series <run-id>… --out data/export/series.jsonl`, then
`--series data/export/series.jsonl`, to log those runs' level and xp as
history. The export's filters (`--model`, `--episode`, `--series`, `--since`,
`--until`) choose the rows; `docs/RUN-EXPORT.md` is what a row means.

Each row becomes one W&B run. Its id and name are the WrathBench run id, its
group is the model's canonical id and its job type the episode. The model,
harness, episode and campaign stamps go in its config, and the verdict,
counted-or-not, scores, cost, tokens and turns go in its summary. History
plots against elapsed minutes. The W&B step is only each point's index,
because W&B requires the step to increase.

The adapter is always offline. It writes `data/wandb/wandb/offline-run-*`
(change the location with `--dir`) and nothing else, and it needs no account
or network. It reads `wrathbench.run/1` rows and refuses any other schema.

It also leaves the machine out: no git state, code, console capture,
requirements file, host metadata or system metrics, and a fixed hostname. A
later upload therefore carries the rows and nothing about where they were
logged.

Uploading is a separate, deliberate step, and it is yours:
`wandb sync data/wandb/wandb/offline-run-*`. Running the adapter again writes
fresh directories under the same run ids, so sync only the newest set.

Written against `wandb` 0.31.3. Only the Python SDK is used here. The SDK's
own offline mode does what is needed, and running it through `uv` keeps it
out of the Bun lockfile.
