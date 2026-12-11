#!/usr/bin/env bash
#
# Build every WrathBench image at one immutable tag and, optionally, push it.
#
#   ./infra/build-images.sh                      # build all four, local tags
#   ./infra/build-images.sh --push               # ... and push them
#   ./infra/build-images.sh --registry registry.example/wrathbench
#   ./infra/build-images.sh --tag v0.6.0         # override the computed tag
#   ./infra/build-images.sh --only runner        # one image (repeatable)
#   ./infra/build-images.sh --only viewer        # the slim viewer image, built only when named
#   ./infra/build-images.sh --commit <sha> --tag <tag>   # a named commit (k8s-release.sh)
#   ./infra/build-images.sh --private-dir <dir>  # where the reference program comes from
#   ./infra/build-images.sh --without-reference  # a runner image without it (local, or a public registry)
#   ./infra/build-images.sh --probe <name> --only runner --push   # a probe image (below)
#
# The tag is `git describe --tags --always` of the working tree, and the tree
# must be clean: on Kubernetes the tag IS the pin (GitHub issue 7 — no `latest`,
# no branch tag, no mutable default may become the deployment source), and a
# tag built from uncommitted work is a pin that points at nothing. Since the
# images are built from the commit (below), uncommitted edits would simply be
# left out of them, which is the other reason a dirty tree is refused.
# --allow-dirty builds the commit anyway: the edits are NOT in the images, the
# tag carries `-dirty`, and a `-dirty` tag is never pushed.
#
# Every image is built from a `git archive` of the commit, unpacked into a
# temporary directory, never from the working tree, so an untracked or ignored
# file in the checkout cannot reach an image whatever the ignore files say.
# Submodules are not in that archive. Every image needs the agent stack, the
# wrath-mcp submodule, and the server images also need AzerothCore; each is
# exported the same way from the submodule commit the commit pins (AzerothCore
# only the paths server.Dockerfile copies, AC_PATHS below; wrath-mcp whole, and
# only from a commit on wrath-mcp's master). Each image is then
# scanned by infra/image-guard.sh before anything is pushed; one it refuses is
# untagged and stops the run.
#
# The slim viewer image (infra/docker/viewer.Dockerfile, `wrathbench-viewer`)
# is built only when named with --only viewer, never by default, so a release
# builds and pushes the same four images it always has. It is for a deployment
# that is only a viewer (the chart's values-viewer-only.yaml); it never
# carries the reference program (its ignore file drops it from the context).
#
# The same tag becomes:
#   - the four image tags (and the viewer's, when it is built),
#   - `image.tag` in the chart's values (infra/chart/wrathbench),
#   - WRATHBENCH_BUILD on the worldserver (the module's /health `build` field),
#   - WRATHBENCH_BUILD_VERSION in the runner image and, via the chart,
#     WRATHBENCH_HARNESS_VERSION on every trajectory it produces.
# One string, so the deployed revision, the server identity and the harness
# stamp on a run all agree and are reviewable.
#
# The runner image also carries the scripted reference program, which is kept
# out of the public repository (docs/RUNBOOK.md, "The scripted reference
# run"). It comes from the operator's private checkout — WRATHBENCH_PRIVATE_DIR
# or --private-dir, default /home/mark/git/wrathbench-private — exported the
# same way as everything else: a `git archive` of that checkout's HEAD, only
# reference/src/, laid at runner/src/reference/ in the context (gitignored in
# this repository, so no commit can carry it). A runner build that cannot find
# it stops before anything is built: a release never ships without it
# silently. --without-reference builds an image without it (a reference
# launch there refuses in one line): a local one, or a branch image for a
# public registry host, the only place it may be pushed. An image carrying the
# program is never pushed to a public registry host; it goes only to the
# operator's own registry.
#
# The seeds a probe's workspace may start with (runner/src/seed.ts, docs/RUNBOOK.md
# "Seeded workspaces") come along with the program, from the same private HEAD:
# its modules/, when it has one, laid at runner/src/modules/ (gitignored here
# too). They are optional: a build whose private checkout has none carries
# none, and a --seed launch in it refuses in one line. The module proposer's
# instructions (runner/src/module-brief.ts) come the same way: its
# module-proposer/, when it has one, laid at runner/src/module-proposer/
# (gitignored); without it a proposer pod in the image refuses in one line.
# --without-reference carries none of them.
#
# --probe <name> builds an image for a probe campaign arm from a branch that is
# not deployable: its stack pin may be on ANY branch of wrath-mcp's origin
# (as last fetched into wrath-mcp/), not only master, so the image is
# still reproducible from the public stack. Everything else holds: the tree
# must be clean (--allow-dirty is refused with it), the image guard runs, and
# a push goes only to the operator's own registry, never a public host, with
# or without the reference program. The tag is forced to
# probe-<name>-<12-hex commit> (--tag is refused with it), and that prefix is
# the probe's alone: a build without --probe refuses a probe- tag, and so does
# infra/k8s-release.sh, so a probe image can be pinned by an arm and never
# become a release or the chart's image.tag.

set -Eeuo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# The repository whose commit is built. Overridable only so the tests can point
# it at a throwaway one.
REPO_ROOT="${WRATHBENCH_BUILD_REPO_ROOT:-$(cd -- "${SCRIPT_DIR}/.." && pwd)}"
IMAGE_GUARD="${SCRIPT_DIR}/image-guard.sh"

REGISTRY="${WRATHBENCH_REGISTRY:-harbor.local/wrathbench}"
TAG=""
COMMIT=""
PUSH=0
ALLOW_DIRTY=0
ONLY=()
PRIVATE_DIR="${WRATHBENCH_PRIVATE_DIR:-/home/mark/git/wrathbench-private}"
WITHOUT_REFERENCE=0
PROBE=""
PROBE_SET=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --registry) REGISTRY="$2"; shift 2 ;;
    --tag) TAG="$2"; shift 2 ;;
    --commit) COMMIT="$2"; shift 2 ;;
    --only) ONLY+=("$2"); shift 2 ;;
    --push) PUSH=1; shift ;;
    --allow-dirty) ALLOW_DIRTY=1; shift ;;
    --private-dir) PRIVATE_DIR="$2"; shift 2 ;;
    --without-reference) WITHOUT_REFERENCE=1; shift ;;
    --probe) PROBE="${2:-}"; PROBE_SET=1; shift 2 ;;
    -h|--help) sed -n '2,82p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "build-images: unknown flag $1" >&2; exit 2 ;;
  esac
done

cd "${REPO_ROOT}"

say() { echo "[$(date +%H:%M:%S)] build-images: $*"; }
die() { echo "[$(date +%H:%M:%S)] build-images: $*" >&2; exit 1; }

if [[ "${PROBE_SET}" -eq 1 ]]; then
  [[ "${PROBE}" =~ ^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$ ]] || die "--probe takes a short lowercase name (letters, digits, inner hyphens; got $(printf %q "${PROBE}"))"
  [[ -z "${TAG}" ]] || die "--probe sets the tag itself (probe-${PROBE}-<commit>); drop --tag"
  [[ "${ALLOW_DIRTY}" -eq 0 ]] || die "--probe refuses --allow-dirty: a probe image is pushed and pinned, so it is built from a clean commit and a merged-or-pushed stack"
elif [[ "${TAG}" == probe-* ]]; then
  die "a probe- tag is made only by --probe <name>; a release or chart tag never starts with probe-"
fi

# The commit every image is built from: HEAD, or --commit. k8s-release.sh
# passes the commit its tag describes, so a commit landing in the checkout
# mid-release cannot change what that tag's images contain. The computed tag
# describes HEAD, so another commit needs its own --tag.
SHA="$(git rev-parse --verify --quiet "${COMMIT:-HEAD}^{commit}")" || die "${COMMIT:-HEAD} does not name a commit"
if [[ -n "${COMMIT}" && -z "${TAG}" && "${SHA}" != "$(git rev-parse HEAD)" ]]; then
  die "--commit ${COMMIT} is not HEAD and the computed tag would describe HEAD; pass --tag as well"
fi

# Tracked changes only. An untracked scratch file is not part of the tree the
# tag names, and `git describe --dirty` agrees — it is what makes the tag
# reproducible from the SHA.
tree_dirty() { ! { git diff --quiet && git diff --cached --quiet; }; }

if tree_dirty; then
  if [[ "${ALLOW_DIRTY}" -eq 0 ]]; then
    die "the working tree has uncommitted changes; commit them or pass --allow-dirty (a dirty tag must never be deployed)"
  fi
  say "WARNING: --allow-dirty — the uncommitted changes are NOT in these images (they are built from ${SHA}); the -dirty tag is never pushed"
fi

if [[ -n "${PROBE}" ]]; then
  TAG="probe-${PROBE}-${SHA:0:12}"
elif [[ -z "${TAG}" ]]; then
  TAG="$(git describe --tags --always $(tree_dirty && echo --dirty) 2>/dev/null || echo unknown)"
fi
[[ "${TAG}" != "unknown" && -n "${TAG}" ]] || die "could not compute a tag from git"
[[ "${TAG}" != "latest" ]] || die "'latest' is not an immutable tag and is refused (GitHub issue 7)"

say "tag ${TAG} (source ${SHA}) -> ${REGISTRY}/<name>:${TAG}"

# --only takes either spelling: `worldserver` or `wrathbench-worldserver`.
# The short one is what an operator types; the long one is the image name.
wants() {
  [[ "${#ONLY[@]}" -eq 0 ]] && return 0
  local w short="${1#wrathbench-}"
  for w in "${ONLY[@]}"; do
    [[ "${w}" == "$1" || "${w#wrathbench-}" == "${short}" ]] && return 0
  done
  return 1
}
wants_server() { wants wrathbench-worldserver || wants wrathbench-authserver || wants wrathbench-db-import; }
# Named with --only, not merely included by an empty --only: the viewer image is opt-in.
named() {
  local w short="${1#wrathbench-}"
  for w in "${ONLY[@]}"; do
    [[ "${w}" == "$1" || "${w#wrathbench-}" == "${short}" ]] && return 0
  done
  return 1
}

# ------------------------------------------------- the reference program
#
# Checked before anything is exported or built, so a missing program costs
# nothing. REF_SHA is the private commit the program is taken from; empty when
# none is (a server-only build, or --without-reference).
REF_SHA=""
REF_SRC="reference/src"
# The seeds, beside it in the same checkout (optional).
MODULES_SRC="modules"
# The module proposer's instructions, beside them (optional).
PROPOSER_SRC="module-proposer"
# A public registry host never receives the program: the hosted registries by
# name, and a first component with no dot, no port and not localhost, which
# docker reads as a Docker Hub namespace. Everything else is the operator's
# own registry, where a pushed runner image always carries it.
registry_host="${REGISTRY%%/*}"
public_registry=0
case "${registry_host}" in
  ghcr.io|docker.io|index.docker.io|registry-1.docker.io|quay.io|public.ecr.aws|gcr.io|*.gcr.io|*.pkg.dev|registry.gitlab.com) public_registry=1 ;;
  localhost|*.*|*:*) ;;
  *) public_registry=1 ;;
esac
if [[ -n "${PROBE}" && "${PUSH}" -eq 1 && "${public_registry}" -eq 1 ]]; then
  die "refusing to push a probe image to ${registry_host}, a public registry host; a probe image goes only to the operator's own registry"
fi
if wants wrathbench-runner; then
  if [[ "${PUSH}" -eq 1 && "${public_registry}" -eq 1 && "${WITHOUT_REFERENCE}" -eq 0 ]]; then
    die "refusing to push a runner image carrying the private reference program to ${registry_host}, a public registry host; a branch image there is built with --without-reference"
  fi
  if [[ "${WITHOUT_REFERENCE}" -eq 1 ]]; then
    if [[ "${PUSH}" -eq 1 && "${public_registry}" -eq 0 ]]; then
      die "refusing --without-reference with --push to ${REGISTRY}: a runner image pushed to the release registry always carries the scripted reference program"
    fi
    say "WARNING: --without-reference — this runner image has no scripted reference program; a --driver reference launch in it refuses"
  else
    real="$(cd "${PRIVATE_DIR}" 2>/dev/null && pwd -P || true)"
    top="$(git -C "${PRIVATE_DIR}" rev-parse --show-toplevel 2>/dev/null || true)"
    if [[ -z "${real}" || "${top}" != "${real}" ]] || ! git -C "${PRIVATE_DIR}" cat-file -e "HEAD:${REF_SRC}/index.ts" 2>/dev/null; then
      die "the scripted reference program is not at ${PRIVATE_DIR}/${REF_SRC}/index.ts (committed, in the private checkout's HEAD). A release runner image always carries it. Point WRATHBENCH_PRIVATE_DIR (or --private-dir) at the operator's private checkout, or pass --without-reference for a local image that is never pushed."
    fi
    # Tracked changes only, as for this tree: an untracked file is not in the commit.
    for private_src in "${REF_SRC}" "${MODULES_SRC}" "${PROPOSER_SRC}"; do
      if [[ -n "$(git -C "${PRIVATE_DIR}" status --porcelain --untracked-files=no -- "${private_src}")" ]]; then
        if [[ "${ALLOW_DIRTY}" -eq 0 ]]; then
          die "${PRIVATE_DIR}/${private_src} has uncommitted changes; commit them (the runner image takes it from the private HEAD) or pass --allow-dirty"
        fi
        say "WARNING: --allow-dirty — uncommitted changes under ${PRIVATE_DIR}/${private_src} are NOT in the runner image"
      fi
    done
    REF_SHA="$(git -C "${PRIVATE_DIR}" rev-parse HEAD)"
    say "reference program: ${PRIVATE_DIR}/${REF_SRC} at ${REF_SHA}"
  fi
fi

# ------------------------------------------------------------- the context
#
# The build context is the commit, exported, never the working tree. Both
# `-f` paths point INSIDE the export too: BuildKit reads the ignore file beside
# the Dockerfile it is given, so a working-tree `-f` would pick up an
# uncommitted ignore file.
CONTEXT="$(mktemp -d "${TMPDIR:-/tmp}/wrathbench-build.XXXXXX")"
trap 'rm -rf "${CONTEXT}"' EXIT
say "exporting ${SHA} (git archive, tracked files only) to ${CONTEXT}"
git archive --format=tar "${SHA}" | tar -xf - -C "${CONTEXT}"

# What the server images take from AzerothCore: exactly the deps/azerothcore
# sources server.Dockerfile COPYs (infra/build-images.test.ts holds the two
# lists together). Upstream tracks far more than this, its own agent settings
# among it, and none of that has any business in a build context.
AC_PATHS=(CMakeLists.txt conf deps src modules apps/docker/entrypoint.sh data)

# The submodule's tree is not in the superproject's archive, so it is exported
# from the submodule's own repository, at the commit ${SHA} pins (never the
# submodule checkout's HEAD, which can be anywhere). An uninitialised
# deps/azerothcore is an empty directory inside the superproject, where
# `git -C` would quietly find the wrong repository, hence the toplevel check.
export_azerothcore() {
  local sub="${REPO_ROOT}/deps/azerothcore" mode type ac_sha rest real top
  read -r mode type ac_sha rest <<< "$(git ls-tree "${SHA}" deps/azerothcore)"
  [[ "${mode:-}" == "160000" && "${type:-}" == "commit" ]] || die "${SHA} pins no deps/azerothcore submodule"
  real="$(cd "${sub}" 2>/dev/null && pwd -P || true)"
  top="$(git -C "${sub}" rev-parse --show-toplevel 2>/dev/null || true)"
  if [[ -z "${real}" || "${top}" != "${real}" ]] || ! git -C "${sub}" cat-file -e "${ac_sha}^{commit}" 2>/dev/null; then
    die "AzerothCore ${ac_sha} (the submodule commit ${SHA} pins) is not available in deps/azerothcore; run: git submodule update --init deps/azerothcore"
  fi
  say "exporting AzerothCore ${ac_sha} (${AC_PATHS[*]}) to deps/azerothcore/"
  git -C "${sub}" archive --format=tar --prefix=deps/azerothcore/ "${ac_sha}" -- "${AC_PATHS[@]}" | tar -xf - -C "${CONTEXT}"
}

# The agent stack (module/, sdk/, mcp/) is the wrath-mcp submodule, and every
# image needs it: the runner runs its sdk/ and mcp/ workspaces, the server
# images compile its module/. Exported like AzerothCore, from the submodule's
# own repository at the commit ${SHA} pins, but whole: Bun reads the stack's
# root manifests (package.json, tsconfig.base.json) when it resolves the
# workspaces, and the per-image ignore files drop what an image does not want.
#
# The pin must be on wrath-mcp's master (origin/master as last fetched into
# wrath-mcp/), so every image that can be deployed is reproducible from the
# public stack (infra/PINS.md). A pin
# still under review builds only under --allow-dirty, for a local image: such
# images are never pushed (below). Under --probe the pin may be on any branch
# of wrath-mcp's origin (refs/remotes/origin/*), so the image is still
# reproducible from the public stack.
STACK_SHA=""
STACK_UNMERGED=0
STACK_BRANCHES=(master)
stack_pin_merged() {
  local sub="$1" branch
  for branch in "${STACK_BRANCHES[@]}"; do
    git -C "${sub}" merge-base --is-ancestor "${STACK_SHA}" "origin/${branch}" 2>/dev/null && return 0
  done
  return 1
}
stack_pin_pushed() {
  [[ -n "$(git -C "$1" for-each-ref --contains "${STACK_SHA}" --format='%(refname)' refs/remotes/origin/ 2>/dev/null)" ]]
}
export_wrath_mcp() {
  local sub="${REPO_ROOT}/wrath-mcp" mode type rest real top
  read -r mode type STACK_SHA rest <<< "$(git ls-tree "${SHA}" wrath-mcp)"
  [[ "${mode:-}" == "160000" && "${type:-}" == "commit" ]] || die "${SHA} pins no wrath-mcp submodule"
  real="$(cd "${sub}" 2>/dev/null && pwd -P || true)"
  top="$(git -C "${sub}" rev-parse --show-toplevel 2>/dev/null || true)"
  if [[ -z "${real}" || "${top}" != "${real}" ]] || ! git -C "${sub}" cat-file -e "${STACK_SHA}^{commit}" 2>/dev/null; then
    die "wrath-mcp ${STACK_SHA} (the submodule commit ${SHA} pins) is not available in wrath-mcp/; run: git submodule update --init wrath-mcp"
  fi
  if [[ -n "${PROBE}" ]]; then
    stack_pin_pushed "${sub}" || die "wrath-mcp ${STACK_SHA} is on no branch of wrath-mcp's origin (refs/remotes/origin/* in wrath-mcp/): a probe image pins a pushed stack commit. Push the stack branch, then run: git -C wrath-mcp fetch origin"
    stack_pin_merged "${sub}" || say "probe: wrath-mcp ${STACK_SHA} is on a branch of wrath-mcp's origin, not on its master"
  elif ! stack_pin_merged "${sub}"; then
    if [[ "${ALLOW_DIRTY}" -eq 0 ]]; then
      die "wrath-mcp ${STACK_SHA} is not on wrath-mcp's master (origin/master in wrath-mcp/): a deployable image pins a merged stack commit. Merge the stack change first, then run: git -C wrath-mcp fetch origin master (--allow-dirty builds a local image that is never pushed)"
    fi
    STACK_UNMERGED=1
    say "WARNING: --allow-dirty — wrath-mcp ${STACK_SHA} is not on wrath-mcp's master; these images are never pushed"
  fi
  say "exporting wrath-mcp ${STACK_SHA} to wrath-mcp/"
  git -C "${sub}" archive --format=tar --prefix=wrath-mcp/ "${STACK_SHA}" | tar -xf - -C "${CONTEXT}"
}
export_wrath_mcp
if wants_server; then export_azerothcore; fi

# The program's place is gitignored in this repository, so a commit that
# tracks something there is a mistake, never a second source of the program.
export_reference() {
  local dest="${CONTEXT}/runner/src/reference"
  [[ ! -e "${dest}" ]] || die "${SHA} tracks runner/src/reference/, the private reference program's place; it must stay untracked"
  mkdir -p "${dest}"
  say "exporting the reference program (private ${REF_SHA}, ${REF_SRC} only) to runner/src/reference/"
  git -C "${PRIVATE_DIR}" archive --format=tar "${REF_SHA}:${REF_SRC}" | tar -xf - -C "${dest}"
}
if [[ -n "${REF_SHA}" ]]; then export_reference; fi

# The seeds' place is gitignored in this repository too. A private checkout
# with no modules/ carries none: a --seed launch in the image refuses plainly.
export_modules() {
  local dest="${CONTEXT}/runner/src/modules"
  [[ ! -e "${dest}" ]] || die "${SHA} tracks runner/src/modules/, the private seeds' place; it must stay untracked"
  if ! git -C "${PRIVATE_DIR}" cat-file -e "${REF_SHA}:${MODULES_SRC}" 2>/dev/null; then
    say "no seeds: the private checkout has no ${MODULES_SRC}/, so a --seed launch in this runner image refuses"
    return 0
  fi
  mkdir -p "${dest}"
  say "exporting the seeds (private ${REF_SHA}, ${MODULES_SRC} only) to runner/src/modules/"
  git -C "${PRIVATE_DIR}" archive --format=tar "${REF_SHA}:${MODULES_SRC}" | tar -xf - -C "${dest}"
}
if [[ -n "${REF_SHA}" ]]; then export_modules; fi

# The proposer's instructions' place is gitignored too. A private checkout
# with no module-proposer/ carries none: a proposer pod in the image refuses
# plainly (runner/src/module-propose.ts).
export_proposer() {
  local dest="${CONTEXT}/runner/src/module-proposer"
  [[ ! -e "${dest}" ]] || die "${SHA} tracks runner/src/module-proposer/, the private proposer instructions' place; it must stay untracked"
  if ! git -C "${PRIVATE_DIR}" cat-file -e "${REF_SHA}:${PROPOSER_SRC}" 2>/dev/null; then
    say "no proposer instructions: the private checkout has no ${PROPOSER_SRC}/, so a module proposer pod in this runner image refuses"
    return 0
  fi
  mkdir -p "${dest}"
  say "exporting the proposer instructions (private ${REF_SHA}, ${PROPOSER_SRC} only) to runner/src/module-proposer/"
  git -C "${PRIVATE_DIR}" archive --format=tar "${REF_SHA}:${PROPOSER_SRC}" | tar -xf - -C "${dest}"
}
if [[ -n "${REF_SHA}" ]]; then export_proposer; fi

# Every image is scanned before anything is pushed (infra/image-guard.sh). A
# refused image loses its tag here, so it cannot be pushed by hand either.
guard() {
  if ! "${IMAGE_GUARD}" "$1"; then
    docker image rm "$1" >/dev/null 2>&1 || true
    die "image-guard refused $1; its tag is removed and nothing was pushed"
  fi
}

BUILT=()

# The three AzerothCore targets share one `build` stage, so after the first the
# others are assembly only. The ccache cache mount lives in the Dockerfile
# (infra/docker/server.Dockerfile), shared with compose builds on the same daemon.
build_server_target() {
  local target="$1" name="$2" ref="${REGISTRY}/$2:${TAG}"
  wants "${name}" || return 0
  say "building ${ref} (server.Dockerfile target ${target})"
  docker build \
    --target "${target}" \
    --build-arg "WRATHBENCH_BUILD=${TAG}" \
    --build-arg "USER_ID=${WRATHBENCH_UID:-1000}" \
    --build-arg "GROUP_ID=${WRATHBENCH_GID:-1000}" \
    -t "${ref}" -f "${CONTEXT}/infra/docker/server.Dockerfile" "${CONTEXT}"
  guard "${ref}"
  BUILT+=("${ref}")
}

build_runner() {
  local ref="${REGISTRY}/wrathbench-runner:${TAG}"
  wants "wrathbench-runner" || return 0
  say "building ${ref} (runner.Dockerfile, repo baked in)"
  local label=()
  if [[ -n "${REF_SHA}" ]]; then label=(--label "wrathbench.reference=${REF_SHA}"); fi
  docker build \
    --build-arg "WRATHBENCH_BUILD_VERSION=${TAG}" \
    --build-arg "WRATHBENCH_STACK_COMMIT=${STACK_SHA}" \
    "${label[@]}" \
    -t "${ref}" -f "${CONTEXT}/infra/docker/runner.Dockerfile" "${CONTEXT}"
  guard "${ref}"
  BUILT+=("${ref}")
}

build_viewer() {
  local ref="${REGISTRY}/wrathbench-viewer:${TAG}"
  named "wrathbench-viewer" || return 0
  say "building ${ref} (viewer.Dockerfile)"
  docker build -t "${ref}" -f "${CONTEXT}/infra/docker/viewer.Dockerfile" "${CONTEXT}"
  guard "${ref}"
  BUILT+=("${ref}")
}

build_server_target worldserver wrathbench-worldserver
build_server_target authserver  wrathbench-authserver
build_server_target db-import   wrathbench-db-import
build_runner
build_viewer

[[ "${#BUILT[@]}" -gt 0 ]] || die "--only ${ONLY[*]} matched no image; names are worldserver, authserver, db-import, runner, viewer"

say "built, and passed the image guard:"
for ref in "${BUILT[@]}"; do
  printf '  %-52s %s  %s\n' "${ref}" \
    "$(docker image inspect -f '{{.Id}}' "${ref}" | cut -c8-19)" \
    "$(docker image inspect -f '{{.Size}}' "${ref}" | awk '{printf "%.2f GB", $1/1073741824}')"
done

if [[ "${PUSH}" -eq 1 ]]; then
  if tree_dirty && [[ "${ALLOW_DIRTY}" -eq 1 ]]; then
    die "refusing to push a --allow-dirty tag"
  fi
  if [[ "${STACK_UNMERGED}" -eq 1 ]]; then
    die "refusing to push images built from wrath-mcp ${STACK_SHA}, which is not on wrath-mcp's master"
  fi
  for ref in "${BUILT[@]}"; do
    say "pushing ${ref}"
    docker push "${ref}"
  done
  if [[ -n "${PROBE}" ]]; then
    say "pushed ${#BUILT[@]} probe image(s) at ${TAG}; pin an arm to one by digest, never the chart's image.tag:"
    for ref in "${BUILT[@]}"; do
      say "  $(docker image inspect -f '{{join .RepoDigests "\n"}}' "${ref}" | grep -F "${ref%:*}@" | head -n1 || true)"
    done
  else
    say "pushed ${#BUILT[@]} image(s) at ${TAG}; set image.tag=${TAG} in the cluster repo"
  fi
else
  say "not pushed (--push to push). image.tag for the chart: ${TAG}"
fi
