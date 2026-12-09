# Images

The Dockerfiles behind every WrathBench container, used by both the compose quickstart and the Helm chart. There are two:

- `server.Dockerfile` builds AzerothCore from the pinned submodule (`deps/azerothcore`, see `infra/PINS.md`) with `wrath-mcp/module/` copied in as `modules/mod-wrathbench`, and produces the worldserver, authserver and database-import images. The rest of this file is about it.
- `runner.Dockerfile` builds the runner image: pinned Bun, git, the Claude Code, Codex and pi CLIs, and the repository itself baked in, since a cluster has no bind mount to supply it. Its header comment says why each of those is there; `infra/docker/runner.Dockerfile.dockerignore` is its ignore list.

Build context for both is the repository root.

## Targets

| Target | Tag | Contents |
|---|---|---|
| `worldserver` | `wrathbench/worldserver` | worldserver binary with mod-wrathbench statically linked, confs |
| `authserver` | `wrathbench/authserver` | authserver binary, confs |
| `db-import` | `wrathbench/db-import` | `dbimport` plus the SQL tree, for database bootstrap, with `infra/sql/db_world/` (our world-data fixes, `infra/PINS.md`) as the core's custom world updates |

## Build

From the repository root:

```sh
docker build --target worldserver -t wrathbench/worldserver -f infra/docker/server.Dockerfile \
  --build-arg WRATHBENCH_BUILD="$(git describe --tags --always --dirty)" .   # without the arg, /health.build = "unknown"
docker build --target authserver  -t wrathbench/authserver  -f infra/docker/server.Dockerfile .
docker build --target db-import   -t wrathbench/db-import   -f infra/docker/server.Dockerfile .
```

These build from the working tree and are for local use. Images that get pushed come from `infra/build-images.sh`, which builds from a `git archive` of the commit and runs `infra/image-guard.sh` on each image before pushing it.

All targets share one `build` stage, so after the first (~30-60 min) build the others are assembly-only. Object files live in a BuildKit ccache cache mount; editing `wrath-mcp/module/` and rebuilding recompiles only what changed. `docker builder prune` discards that cache and forces a cold build.

## Layout inside the images

Stock AzerothCore layout (kept identical to upstream on purpose):

- Binaries: `/azerothcore/env/dist/bin/` (on `PATH`)
- Reference confs: `/azerothcore/env/ref/etc/` — `worldserver.conf.dist`, `authserver.conf.dist`, `dbimport.conf.dist`, and `modules/mod_wrathbench.conf.dist`
- Live confs: `/azerothcore/env/dist/etc/` (a volume; the entrypoint copies ref confs in on first start and materialises `$ACORE_COMPONENT.conf` from its `.dist`)
- Server data directory (dbc/maps/vmaps/mmaps): `/azerothcore/env/dist/data/`, mounted at runtime from `data/client`; not part of the image
- Entrypoint: `/azerothcore/entrypoint.sh` (upstream's, with its two `cp -n` spelled `cp --update=none` at build so coreutils 9.4 stops warning on every boot), runs as user `acore` (uid 1000)

Verifying the module is present: `worldserver --version`-level boot is not needed; the CMake configure output lists `mod-wrathbench` under the worldserver module graph, and on a real boot the world log prints `mod-wrathbench loaded`.
