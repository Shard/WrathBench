# /// script
# requires-python = ">=3.10"
# dependencies = ["wandb==0.31.3"]
# ///
"""Log WrathBench export rows as Weights & Biases runs, offline.

    uv run integrations/wandb/wandb_offline.py ROWS.jsonl [--series SERIES.jsonl]
                                               [--project NAME] [--dir DIR]

ROWS.jsonl is `bun wb export runs` output (schema wrathbench.run/1,
docs/RUN-EXPORT.md); SERIES.jsonl is `bun wb export series` output. One W&B
run per row: its id is the WrathBench run id, its group the model (the
canonical id), its job type the episode; the model, harness and episode
stamps are its config, the scores, cost, tokens and turns its summary, and a
run's series, when given, its history.

Always offline: W&B writes `<DIR>/wandb/offline-run-*` and nothing else, and
needs no account and no network. Uploading is a separate, deliberate step,
`wandb sync <DIR>/wandb/offline-run-*`. The machine's identity is kept out of
the directory (no git state, code, console, host metadata or system metrics),
so a later sync carries the rows and nothing about where they were logged.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

# Before wandb is imported: offline, no error reporting or telemetry, quiet.
os.environ["WANDB_MODE"] = "offline"
os.environ["WANDB_ERROR_REPORTING"] = "false"
os.environ["WANDB_DISABLE_GIT"] = "true"
os.environ["WANDB_DISABLE_CODE"] = "true"
os.environ.setdefault("WANDB_SILENT", "true")

import wandb  # noqa: E402

SCHEMA = "wrathbench.run/1"
SERIES_SCHEMA = "wrathbench.series/1"


def read_jsonl(path: str, schema: str) -> list[dict]:
    """Rows of one schema family; a row of another major version is refused, never guessed at."""
    family = schema.split("/")[0]
    out = []
    for n, line in enumerate(Path(path).read_text().splitlines(), 1):
        if not line.strip():
            continue
        row = json.loads(line)
        got = row.get("schema", "")
        if got != schema:
            hint = "a newer schema version" if got.startswith(family + "/") else "not an export row"
            sys.exit(f"{path}:{n}: schema {got!r} is {hint}; this adapter reads {schema}")
        out.append(row)
    return out


def flat(prefix: str, value: object, out: dict) -> dict:
    """Nested blocks as `a/b` keys, W&B's sections; lists stay values."""
    if isinstance(value, dict):
        for k, v in value.items():
            flat(f"{prefix}/{k}" if prefix else k, v, out)
    else:
        out[prefix] = value
    return out


def config_of(row: dict) -> dict:
    """What the run was: model, harness, episode and campaign stamps, nested (config keys take no dots)."""
    return {
        "schema": row["schema"],
        "run_id": row["runId"],
        "model": row["model"],
        "harness": row["harness"],
        "episode": row["episode"],
        "campaign": row["campaign"],
        "extra": row["extra"],
        "started_at": row["startedAt"],
    }


def summary_of(row: dict) -> dict:
    """What the run did: the verdict, counted-or-not, the scores, cost, tokens and turns."""
    s = {
        "status": row["status"],
        "verdict": row["verdict"],
        "counted": row["counted"],
        "uncounted_reason": row["uncountedReason"],
        "ended_at": row["endedAt"],
        "duration_ms": row["durationMs"],
        "active_ms": row["activeMs"],
        "turns": row["turns"],
        "model_responses": row["modelResponses"],
        "tool_calls": row["toolCalls"],
    }
    flat("score", row["score"], s)
    flat("cost", row["cost"] if row["cost"] is not None else {"usd": None}, s)
    flat("tokens", row["tokens"] if row["tokens"] is not None else {"total": None}, s)
    return s


def log_row(row: dict, points: list[dict], project: str, directory: str) -> str:
    model = row["model"]
    run = wandb.init(
        project=project,
        dir=directory,
        mode="offline",
        id=row["runId"],
        name=row["runId"],
        group=model["canonical"] or model["id"] or "unknown",
        job_type=row["episode"]["id"] or "none",
        config=config_of(row),
        reinit="create_new",
        settings=wandb.Settings(
            # Otherwise the machine's hostname rides in every run record.
            host="wrathbench-export",
            x_save_requirements=False,
            disable_git=True,
            disable_code=True,
            save_code=False,
            disable_job_creation=True,
            console="off",
            x_disable_meta=True,
            x_disable_stats=True,
            x_disable_machine_info=True,
        ),
    )
    try:
        if points:
            # Elapsed minutes as the x-axis; the W&B step is only the point's index, always increasing.
            run.define_metric("elapsed_minutes")
            for m in ("level", "xp", "active_minutes"):
                run.define_metric(m, step_metric="elapsed_minutes")
            for i, p in enumerate(points):
                run.log(
                    {
                        "elapsed_minutes": None if p["elapsedMs"] is None else p["elapsedMs"] / 60000,
                        "active_minutes": None if p["activeMs"] is None else p["activeMs"] / 60000,
                        "level": p["level"],
                        "xp": p["xp"],
                    },
                    step=i,
                )
        # The row's own figures win over anything the history left in the summary.
        run.summary.update(summary_of(row))
        return run.dir
    finally:
        run.finish()


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("rows", help="bun wb export runs output (JSONL)")
    ap.add_argument("--series", help="bun wb export series output (JSONL), logged as history")
    ap.add_argument("--project", default="wrathbench")
    ap.add_argument("--dir", default="data/wandb", help="where W&B writes its wandb/ directory (default data/wandb, gitignored)")
    a = ap.parse_args()

    rows = read_jsonl(a.rows, SCHEMA)
    series: dict[str, list[dict]] = {}
    if a.series:
        for p in read_jsonl(a.series, SERIES_SCHEMA):
            series.setdefault(p["runId"], []).append(p)
    Path(a.dir).mkdir(parents=True, exist_ok=True)
    for row in rows:
        log_row(row, series.get(row["runId"], []), a.project, a.dir)
    print(f"{len(rows)} offline run(s) under {Path(a.dir) / 'wandb'}; upload later with `wandb sync`", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
