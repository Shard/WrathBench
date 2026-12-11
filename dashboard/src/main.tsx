/* Entry point. Routing only — every page is lazy so the first paint is small. */

import { Navigate, Route, Router, useLocation, useParams } from "@solidjs/router";
import { lazy } from "solid-js";
import { render } from "solid-js/web";
import { Layout } from "./components/Layout";
import "./styles.css";
// The inspector's views' own rules, after the shell they sit in.
import "@wrathbench/inspector/views/views.css";
import { SNAPSHOT_MODE, api } from "./api/client";
import { routePreloads } from "./lib/routepreload";
import { enableWowhead } from "@wrathbench/inspector/views/wowhead";

/**
 * Cloudflare Web Analytics, public site only. The beacon is cookieless and the
 * token is per-hostname, so it is injected here rather than in index.html: the
 * same dist is served by the private viewer, which should report nothing. The
 * token is the deployment's, fed at build time as `VITE_CF_ANALYTICS_TOKEN`
 * (`infra/deploy-dashboard.sh`); a build without one sends no beacon.
 */
const CF_ANALYTICS_TOKEN = String(import.meta.env["VITE_CF_ANALYTICS_TOKEN"] ?? "").trim();
if (SNAPSHOT_MODE && CF_ANALYTICS_TOKEN !== "") {
  const beacon = document.createElement("script");
  beacon.type = "module";
  beacon.src = "https://static.cloudflareinsights.com/beacon.min.js";
  beacon.dataset["cfBeacon"] = JSON.stringify({ token: CF_ANALYTICS_TOKEN });
  document.head.append(beacon);
}

/*
 * Item, spell and quest icons and names from Wowhead's tooltip script, on
 * both builds: the inspector's views ask for it only where a page allows it.
 */
enableWowhead();

const Home = lazy(() => import("./pages/Home"));
const Fleet = lazy(() => import("./pages/Fleet"));
const RunDetail = lazy(() => import("./pages/RunDetail"));
const Character = lazy(() => import("./pages/Character"));
const Party = lazy(() => import("./pages/Party"));
const MapPage = lazy(() => import("./pages/MapPage"));
const Runs = lazy(() => import("./pages/Runs"));
const Ladder = lazy(() => import("./pages/Ladder"));
const About = lazy(() => import("./pages/About"));
const Models = lazy(() => import("./pages/Models"));
const Campaigns = lazy(() => import("./pages/Campaigns"));
/*
 * The module ladder: private, so the public build has no route to it at all,
 * and the shell mounts it only against a private viewer (`isPrivatePage`).
 * Read off the build flag itself rather than `SNAPSHOT_MODE`, which is
 * computed at run time: Vite writes the flag in as a literal, so the public
 * bundle folds this to null and carries no chunk of the page.
 */
const Modules = import.meta.env.VITE_WRATHBENCH_SNAPSHOT_BASE ? null : lazy(() => import("./pages/Modules"));
/* Operator-only; the page itself withholds on the public build. */
const Admin = lazy(() => import("./pages/Config"));
const NotFound = lazy(() => import("./pages/NotFound"));

/** `/results` was renamed `/runs`. A redirect, so a bookmarked link still lands. */
function ResultsRedirect() {
  const location = useLocation();
  return <Navigate href={`/runs${location.search}`} />;
}

/** The dungeon board became the ladder's Deadmines tab: an old link lands on it, its query (the series pin) along. */
function DungeonsRedirect() {
  const location = useLocation();
  const query = new URLSearchParams(location.search);
  query.set("episode", "deadmines-solo");
  return <Navigate href={`/ladder?${query.toString()}`} />;
}

/** `/episodes` became `/about`, and its query — the series pin — comes along. */
function EpisodesRedirect() {
  const location = useLocation();
  return <Navigate href={`/about${location.search}`} />;
}

/** `/config` became `/admin`: the section and the query come along. */
function ConfigRedirect() {
  const location = useLocation();
  const params = useParams<{ section?: string }>();
  return <Navigate href={`/admin${params.section !== undefined ? `/${encodeURIComponent(params.section)}` : ""}${location.search}`} />;
}

/* Each route starts its page's first requests as soon as it matches (`lib/routepreload.ts`). */
const preload = routePreloads(api);

const root = document.getElementById("root");
if (root === null) throw new Error("no #root");

render(
  () => (
    <Router root={Layout}>
      <Route path="/" component={Home} preload={preload.home} />
      <Route path="/fleet" component={Fleet} preload={preload.fleet} />
      <Route path="/run/:id" component={RunDetail} />
      {/* One character across its attempts. The id is any run in the chain. */}
      <Route path="/character/:id" component={Character} preload={preload.character} />
      {/* One party attempt: its member runs together. The id is the stamp's party id. */}
      <Route path="/party/:id" component={Party} />
      <Route path="/map" component={MapPage} preload={preload.map} />
      <Route path="/runs" component={Runs} preload={preload.runs} />
      {/* The results page became the runs page; old links keep their query. */}
      <Route path="/results" component={ResultsRedirect} />
      <Route path="/ladder" component={Ladder} preload={preload.ladder} />
      {/* The dungeon board's page became the ladder's Deadmines tab; old links still land. */}
      <Route path="/dungeons" component={DungeonsRedirect} />
      <Route path="/about" component={About} preload={preload.about} />
      {/* The episodes page became the about page; old links still land. */}
      <Route path="/episodes" component={EpisodesRedirect} />
      <Route path="/models" component={Models} preload={preload.models} />
      <Route path="/campaigns" component={Campaigns} preload={preload.campaigns} />
      {/* One campaign version: the index row's own page. */}
      <Route path="/campaigns/:id/:version" component={Campaigns} preload={preload.campaigns} />
      {Modules !== null && <Route path="/modules/:ref?" component={Modules} />}
      <Route path="/admin/:section?" component={Admin} />
      {/* The config page became the admin page; old links land on the same section. Admin-gated alike (`isAdminPage`). */}
      <Route path="/config/:section?" component={ConfigRedirect} />
      <Route path="*" component={NotFound} />
    </Router>
  ),
  root,
);
