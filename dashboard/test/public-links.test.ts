/**
 * The public build must offer a reader nothing that only the private viewer
 * can answer.
 *
 * The snapshot build is served from a bucket of static JSON: there is no live
 * `/api`, no SSE tail, no raw trajectory line, and no window but the one
 * published tail per run. Every control that needs one of those is guarded by
 * `SNAPSHOT_MODE` somewhere in `dashboard/src`, and a guard is easy to lose in
 * a refactor — the page still compiles, still renders, and only a public
 * reader sees the dead end. So this suite reads the sources and pins the
 * guards themselves.
 *
 * It is deliberately a source check rather than a render check: the failure
 * being caught is "somebody removed the guard", which no fixture render of the
 * private build would notice. The repo's GitHub link is behind
 * `VITE_WRATHBENCH_REPO_URL` (`repo-link.test.ts`).
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dir, "..", "src");

function sources(dir: string = SRC): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith(".ts") || name.endsWith(".tsx") ? [path] : [];
  });
}

function read(rel: string): string {
  return readFileSync(join(SRC, rel), "utf8");
}

describe("nothing a public reader clicks needs the live viewer", () => {
  test("the raw-line link renders nothing in the public build", () => {
    const src = read("components/FeedRows.tsx");
    // The one anchor at `rawPath` lives in `RawLink`, which bails first.
    expect(src).toMatch(/function RawLink\([^)]*\)[^{]*\{\s*if \(SNAPSHOT_MODE\) return null;/);
    // And it is the only place the raw path is built into a link.
    const users = sources().filter((p) => !p.endsWith(join("api", "client.ts")) && readFileSync(p, "utf8").includes("rawPath("));
    expect(users.map((p) => p.slice(SRC.length + 1))).toEqual(["components/FeedRows.tsx"]);
  });

  test("no EventSource is opened against a bucket", () => {
    const src = read("pages/RunDetail.tsx");
    expect(src).toMatch(/if \(SNAPSHOT_MODE\) return;\s*\n\s*stop = subscribeTail\(/);
  });

  /*
   * Config drafts (GitHub issue #66). The /admin page is a lazy route in both
   * builds, so its chunk ships in the public bundle; what keeps drafts out of
   * the public site is that nothing there can reach them. The server side —
   * a public handle 404s every draft route and the publisher renders none —
   * is pinned in viewer/test/viewer-config-drafts.test.ts.
   */
  test("the public build's client has no draft surface, and the page never asks for one there", () => {
    // The client a public build reads with names no config route at all.
    const snapshot = read("api/snapshot-client.ts");
    expect(snapshot.includes("proposed")).toBe(false);
    expect(snapshot.includes("/api/config")).toBe(false);
    // The draft routes are spelled in the config client and nowhere else.
    const spelled = sources().filter((p) => readFileSync(p, "utf8").includes("/api/config/proposed"));
    expect(spelled.map((p) => p.slice(SRC.length + 1))).toEqual(["api/config-client.ts"]);
    // And the one page that calls them loads nothing in the public build ...
    const page = read("pages/Config.tsx");
    expect(page).toMatch(/onMount\(\(\) => \{\s*if \(SNAPSHOT_MODE\) return;\s*void reload\(\);/);
    // ... and renders the draft section only inside the private-build guard.
    const guard = page.indexOf("when={!SNAPSHOT_MODE");
    expect(guard).toBeGreaterThan(0);
    expect(page.slice(guard, guard + 300)).toContain("fallback={<p class=\"dim\">{SNAPSHOT_WITHHELD_TEXT}</p>}");
    const drafts = page.indexOf("<Drafts ");
    expect(drafts).toBeGreaterThan(guard);
    const callers = sources().filter((p) => /configApi\.(drafts|fetchDrafts|ignoreDraft|unignoreDraft|promoteDraft)\(/.test(readFileSync(p, "utf8")));
    expect(callers.map((p) => p.slice(SRC.length + 1))).toEqual(["pages/Config.tsx"]);
  });

  /*
   * The module ladder is private (viewer/api-modules.ts): the public build
   * has no route to it, no nav item for it, and a client that refuses its
   * reads. The server side is pinned in viewer/test/viewer-modules.test.ts,
   * viewer-public-mode.test.ts and seed-withhold-site.test.ts.
   */
  test("the public build has no module ladder: no route, no nav item, a client that refuses it", async () => {
    // The route is registered only in the private build.
    const main = read("main.tsx");
    // On the build flag as Vite writes it in, so the public bundle folds it to null and emits no chunk of the page.
    expect(main).toMatch(/const Modules = import\.meta\.env\.VITE_WRATHBENCH_SNAPSHOT_BASE \? null : lazy\(\(\) => import\("\.\/pages\/Modules"\)\);/);
    expect(main).toContain('{Modules !== null && <Route path="/modules/:ref?" component={Modules} />}');
    expect(main.match(/pages\/Modules/g)?.length).toBe(1);
    // Only the live client spells its routes; the snapshot client asks the bucket for nothing of it.
    const spelled = sources().filter((p) => readFileSync(p, "utf8").includes("/api/modules"));
    expect(spelled.map((p) => p.slice(SRC.length + 1))).toEqual(["api/client.ts"]);
    const snapshot = read("api/snapshot-client.ts");
    expect(snapshot).not.toMatch(/snap<Module/);
    // And refuses both reads with the 403 a public viewer gives.
    const { createSnapshotClient } = await import("../src/api/snapshot-client");
    const fetched: string[] = [];
    const client = createSnapshotClient("https://bucket.example", { fetch: (async (u: string) => {
      fetched.push(String(u));
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch });
    await expect(client.modules()).rejects.toMatchObject({ status: 403 });
    await expect(client.module("x@0123456789ab")).rejects.toMatchObject({ status: 403 });
    expect(fetched).toEqual([]);
    // The nav item is there only on a private site: the snapshot build never is one.
    const { navItems, privateSite } = await import("../src/lib/nav");
    expect(privateSite(true, { publicMode: false })).toBe(false);
    expect(privateSite(false, { publicMode: true })).toBe(false);
    expect(privateSite(false, undefined)).toBe(false);
    expect(navItems({ admin: false, privateSite: false }).some((n) => n.href === "/modules")).toBe(false);
    expect(navItems({ admin: true, privateSite: false }).some((n) => n.href === "/modules")).toBe(false);
    expect(navItems({ admin: false, privateSite: true }).some((n) => n.href === "/modules")).toBe(true);
  });

  /*
   * The arena ladder is private the same way, as a tab of a page the public
   * site has: no chunk, no chip, and an address that reads as the default tier.
   */
  test("the public build has no arena tab: no chunk of the board, no chip, a client that refuses it", async () => {
    const page = read("pages/Ladder.tsx");
    expect(page).toMatch(/const ArenaBoard = import\.meta\.env\.VITE_WRATHBENCH_SNAPSHOT_BASE \? null : lazy\(\(\) => import\("\.\.\/components\/ArenaBoard"\)\);/);
    const importers = sources().filter((p) => /components\/ArenaBoard"|\.\/ArenaBoard"/.test(readFileSync(p, "utf8")));
    expect(importers.map((p) => p.slice(SRC.length + 1))).toEqual(["pages/Ladder.tsx"]);
    // Both the chip and the board wait on a private viewer having said so.
    expect(page).toContain("const arenaServed = (): boolean => ArenaBoard !== null && privateSite(SNAPSHOT_MODE, feeds.info.latest);");
    expect(page.match(/<Show when=\{arenaServed\(\)\}/g)?.length).toBe(2);
    const spelled = sources().filter((p) => readFileSync(p, "utf8").includes("/api/arena"));
    expect(spelled.map((p) => p.slice(SRC.length + 1))).toEqual(["api/client.ts"]);
    expect(read("api/snapshot-client.ts")).not.toMatch(/snap<Arena/);
    const { createSnapshotClient } = await import("../src/api/snapshot-client");
    const fetched: string[] = [];
    const client = createSnapshotClient("https://bucket.example", { fetch: (async (u: string) => {
      fetched.push(String(u));
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch });
    await expect(client.arena()).rejects.toMatchObject({ status: 403 });
    expect(fetched).toEqual([]);
    const { episodeParam } = await import("../src/lib/episodes");
    expect(episodeParam("arena")).toBe("e90");
  });

  /*
   * Nor a match's replay or a run's link to it: the map page is the public
   * site's too, so `?match=` there names nothing, and `lib/match.ts` is in
   * neither page's static imports, which would put it in the public bundle.
   */
  test("the public build has no match replay: no chunk of it, no link to it, and the parameter reads as nothing", () => {
    const map = read("pages/MapPage.tsx");
    expect(map).toContain('const loadMatchReplay = import.meta.env.VITE_WRATHBENCH_SNAPSHOT_BASE ? null : () => import("../lib/match");');
    expect(map).toMatch(/const matchId = [^\n]*loadMatchReplay !== null && /);
    const run = read("pages/RunDetail.tsx");
    expect(run).toContain('const ArenaMatchLink = import.meta.env.VITE_WRATHBENCH_SNAPSHOT_BASE ? null : lazy(() => import("../components/ArenaMatchLink"));');
    expect(run).toMatch(/<Show when=\{ArenaMatchLink !== null && [^\n]*privateSite\(SNAPSHOT_MODE, feeds\.info\.latest\)\}>/);
    const statics = (what: RegExp): string[] => sources().filter((p) => what.test(readFileSync(p, "utf8"))).map((p) => p.slice(SRC.length + 1));
    expect(statics(/^import (?!type )[^;]*lib\/match"|^import (?!type )[^;]*"\.\/match"/m)).toEqual(["components/ArenaMatchLink.tsx"]);
    expect(statics(/^import (?!type )[^;]*ArenaMatchLink"/m)).toEqual([]);
    expect(statics(/matchReplayHref\(/).sort()).toEqual(["components/ArenaBoard.tsx", "components/ArenaMatchLink.tsx", "lib/party.ts"]);
  });

  test("no page links at the API, opens a window, or offers a download", () => {
    for (const path of sources()) {
      const src = readFileSync(path, "utf8");
      const where = path.slice(SRC.length + 1);
      // `/api/...` belongs to the client layer, which the snapshot build
      // replaces wholesale; a page that spelled one would bypass it.
      if (where !== "api/client.ts") {
        expect(`${where}: ${src.includes('href="/api')}`).toBe(`${where}: false`);
      }
      expect(`${where}: ${/\bwindow\.open\(/.test(src)}`).toBe(`${where}: false`);
      // A download would be a file the bucket does not hold.
      expect(`${where}: ${/\bdownload\b\s*(=|:)/.test(src)}`).toBe(`${where}: false`);
    }
  });
});
