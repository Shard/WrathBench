// The module's drop guard over a route the server's navmesh gives, offline
// (route-guard.ts compiles and runs this; never the suite). A plain move's
// route is planned as the module plans it, with the module's own code
// (wrath-mcp/module/src: WbNav's corridor, smooth path and surface heights,
// WbRoute's guard, the steep re-plan's cost filter) and the pinned core's
// Detour, then judged segment by segment as SettleRoute judges it, and, when
// the guard refuses it, planned again as ReplanSteep does, up to its three
// rounds. What it cannot read offline is the core's own floor
// (Map::GetHeight over terrain and models, which NormalizePath settles every
// point on): each point stands on the mesh instead, at the smooth path's
// lift, as the module's own Route::PointZ stands one wherever the core's
// floor lifts it more than 1y over the mesh. Water is not read.
//
// stdin: one query a line, `map sx sy sz ex ey ez` (game coordinates: the
// start, where the character stands, and the request, where the module
// plans to); stdout: one JSON object a line, in order. argv[1] is the client
// data directory holding mmaps/.

#include "DetourCommon.h"
#include "DetourNavMesh.h"
#include "DetourNavMeshQuery.h"
#include "WbNav.h"
#include "WbRoute.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <iostream>
#include <map>
#include <set>
#include <sstream>
#include <string>
#include <vector>

using WrathBench::WbVec;
namespace Route = WrathBench::Route;

namespace
{
    constexpr float GRID = 1600.0f / 3.0f;
    // MmapTileHeader (MapDefines.h): the Detour tile is the file's last `size` bytes.
    constexpr uint32_t MMAP_MAGIC = 0x4d4d4150;
    constexpr float FAR_FROM_POLY = 7.0f;   // the core's, REPLAN_FAR_FROM_POLY
    constexpr uint32_t REPLAN_ROUNDS = 3;   // REPLAN_STEEP_ROUNDS

    struct Mesh
    {
        dtNavMesh* nav = nullptr;
        dtNavMeshQuery* query = nullptr; // the core's (1024 nodes, MMapMgr)
        dtNavMeshQuery* plan = nullptr;  // the module planner's (WbNav::PLAN_MAX_NODES)
        std::set<std::pair<int, int>> tried;
    };

    std::string g_client;
    std::map<int, Mesh> g_meshes;

    bool readFile(std::string const& path, std::vector<unsigned char>& out)
    {
        FILE* f = std::fopen(path.c_str(), "rb");
        if (!f)
            return false;
        std::fseek(f, 0, SEEK_END);
        long n = std::ftell(f);
        std::fseek(f, 0, SEEK_SET);
        out.resize(size_t(n));
        bool ok = n > 0 && std::fread(out.data(), 1, size_t(n), f) == size_t(n);
        std::fclose(f);
        return ok;
    }

    Mesh* meshOf(int map)
    {
        auto it = g_meshes.find(map);
        if (it != g_meshes.end())
            return it->second.nav ? &it->second : nullptr;
        Mesh& m = g_meshes[map];
        char name[32];
        std::snprintf(name, sizeof name, "/mmaps/%03d.mmap", map);
        std::vector<unsigned char> params;
        if (!readFile(g_client + name, params) || params.size() < sizeof(dtNavMeshParams))
            return nullptr;
        m.nav = dtAllocNavMesh();
        if (dtStatusFailed(m.nav->init(reinterpret_cast<dtNavMeshParams const*>(params.data()))))
        {
            m.nav = nullptr;
            return nullptr;
        }
        m.query = dtAllocNavMeshQuery();
        m.plan = dtAllocNavMeshQuery();
        m.query->init(m.nav, 1024);
        m.plan->init(m.nav, WbNav::PLAN_MAX_NODES);
        return &m;
    }

    // The grid's tile and its eight neighbours round each point, loaded as the core loads them.
    void loadAround(Mesh& m, int map, float x, float y)
    {
        int const gx = int(std::floor(32.0f - x / GRID));
        int const gy = int(std::floor(32.0f - y / GRID));
        for (int dx = -1; dx <= 1; ++dx)
            for (int dy = -1; dy <= 1; ++dy)
            {
                std::pair<int, int> key{ gx + dx, gy + dy };
                if (!m.tried.insert(key).second)
                    continue;
                char name[40];
                std::snprintf(name, sizeof name, "/mmaps/%03d%02d%02d.mmtile", map, key.first, key.second);
                std::vector<unsigned char> file;
                if (!readFile(g_client + name, file) || file.size() < 16)
                    continue;
                uint32_t magic = 0, size = 0;
                std::memcpy(&magic, file.data(), 4);
                std::memcpy(&size, file.data() + 12, 4);
                if (magic != MMAP_MAGIC || size > file.size())
                    continue;
                unsigned char* data = static_cast<unsigned char*>(dtAlloc(size, DT_ALLOC_PERM));
                std::memcpy(data, file.data() + file.size() - size, size);
                if (dtStatusFailed(m.nav->addTile(data, int(size), DT_TILE_FREE_DATA, 0, nullptr)))
                    dtFree(data);
            }
    }

    // The smooth path's lift over its polygon (PathGenerator::FindSmoothPath).
    constexpr float SMOOTH_LIFT = 0.5f;

    // NormalizePath's floor, read off the mesh. The smooth path's own points
    // already stand SMOOTH_LIFT over the polygon it walked; its first and last
    // are the start and the request as asked (Detour keeps a point inside its
    // polygon as it is), which the core settles on the floor under them: here
    // the surface of the polygon the route starts or ends on, at the same lift.
    // A polygon's own height, not the highest surface under the point: the
    // first and last points sit on a polygon's edge, where a height test can
    // miss the polygon and find a floor far below.
    float onPoly(Mesh const& m, dtPolyRef ref, WbVec const& p)
    {
        float pt[3] = { p.y, p.z, p.x };
        float h = 0.0f;
        if (dtStatusSucceed(m.query->getPolyHeight(ref, pt, &h)))
            return h + SMOOTH_LIFT;
        float closest[3] = { 0.0f, 0.0f, 0.0f };
        if (dtStatusSucceed(m.query->closestPointOnPoly(ref, pt, closest, nullptr)))
            return closest[1] + SMOOTH_LIFT;
        return p.z;
    }

    // WbManager.cpp's SegmentPolys: the polygons a route segment lies on.
    void segmentPolys(dtNavMeshQuery const* query, dtQueryFilter const& filter, WbVec const& a, WbVec const& b, std::vector<dtPolyRef>& out)
    {
        auto add = [&](dtPolyRef ref) {
            if (ref != 0 && std::find(out.begin(), out.end(), ref) == out.end())
                out.push_back(ref);
        };
        float pa[3] = { a.y, a.z, a.x };
        float pb[3] = { b.y, b.z, b.x };
        dtPolyRef ra = WbNav::CorePolyAt(query, filter, pa, nullptr);
        if (ra != 0)
        {
            add(ra);
            float t = 0.0f;
            float normal[3] = { 0.0f, 0.0f, 0.0f };
            dtPolyRef crossed[16];
            int n = 0;
            query->raycast(ra, pa, pb, &filter, &t, normal, crossed, &n, 16);
            for (int i = 0; i < n; ++i)
                add(crossed[i]);
        }
        add(WbNav::CorePolyAt(query, filter, pb, nullptr));
    }

    // PlanAround: the corridor, its smooth path, each point settled and then onto the mesh (OntoMesh) but the last.
    bool planAround(Mesh const& m, dtQueryFilter const& filter, dtPolyRef startRef, dtPolyRef endRef, float const* start, float const* end,
        std::vector<WbVec>& out, char const** why)
    {
        std::vector<float> pts;
        if (!WbNav::PlanCorridor(m.nav, m.plan, filter, startRef, endRef, start, end, WbNav::PLAN_MAX_POINTS, pts, why))
            return false;
        out.clear();
        for (size_t i = 0; i + 2 < pts.size(); i += 3)
            out.push_back({ pts[i + 2], pts[i], pts[i + 1] });
        out.front().z = onPoly(m, startRef, out.front());
        out.back().z = onPoly(m, endRef, out.back());
        std::vector<float> det;
        for (size_t i = 0; i + 1 < out.size(); ++i)
        {
            det.push_back(out[i].y);
            det.push_back(out[i].z);
            det.push_back(out[i].x);
        }
        WbNav::ExcludePolysFilter const base;
        std::vector<float> heights;
        std::vector<uint8_t> known;
        WbNav::SurfaceHeights(m.query, base, startRef, start, det, heights, known);
        for (size_t i = 0; i + 1 < out.size(); ++i)
            out[i].z = Route::PointZ(out[i].z, known[i] != 0, heights[i]);
        return true;
    }

    struct Verdict
    {
        bool refused = false;
        size_t at = 0;
        float dz = 0.0f;
        std::vector<size_t> refusing;
    };

    // SettleRoute's tail for an unforced move: the end on its polygon (Route::EndZ), then every ledge refused.
    Verdict settleRoute(Mesh const& m, std::vector<WbVec>& pts, float z)
    {
        WbVec& end = pts.back();
        WbNav::ExcludePolysFilter const base;
        float point[3] = { end.y, z, end.x };
        float dist = 0.0f;
        dtPolyRef ref = WbNav::CorePolyAt(m.query, base, point, &dist);
        float polyZ = 0.0f;
        if (ref && dtStatusSucceed(m.query->getPolyHeight(ref, point, &polyZ)))
            end.z = Route::EndZ(end.z, polyZ);
        Verdict v;
        for (size_t i = 0; i + 1 < pts.size(); ++i)
        {
            float dz = 0.0f;
            if (!Route::IsDropSegment(pts[i], pts[i + 1], &dz) || !Route::RefusesLedge(dz, false, false))
                continue;
            v.refusing.push_back(i);
            if (!v.refused)
            {
                v.refused = true;
                v.at = i;
                v.dz = dz;
            }
        }
        return v;
    }

    // How near the guard the route's steepest step comes: the most, over its
    // segments, of the lesser of how far its rise exceeds DROP_MIN_DZ and how
    // far it exceeds DROP_SLOPE x its 2D length. Over 0 the guard refuses the
    // step; a little under it, a floor the mesh only approximates may tip it.
    struct Closest
    {
        float slack = -1e9f;
        size_t at = 0;
        float dz = 0.0f;
    };

    Closest closest(std::vector<WbVec> const& pts)
    {
        Closest c;
        for (size_t i = 0; i + 1 < pts.size(); ++i)
        {
            float const dx = pts[i + 1].x - pts[i].x, dy = pts[i + 1].y - pts[i].y, dz = pts[i + 1].z - pts[i].z;
            float const slack = std::min(std::fabs(dz) - Route::DROP_MIN_DZ, std::fabs(dz) - Route::DROP_SLOPE * std::sqrt(dx * dx + dy * dy));
            if (slack > c.slack)
                c = { slack, i, dz };
        }
        return c;
    }

    std::string num(float f)
    {
        std::ostringstream s;
        s.precision(2);
        s << std::fixed << f;
        return s.str();
    }

    std::string pointsJson(std::vector<WbVec> const& pts)
    {
        std::string s = "[";
        for (size_t i = 0; i < pts.size(); ++i)
            s += (i ? ",[" : "[") + num(pts[i].x) + "," + num(pts[i].y) + "," + num(pts[i].z) + "]";
        return s + "]";
    }

    std::string closestJson(std::vector<WbVec> const& pts)
    {
        if (pts.size() < 2)
            return "";
        Closest const c = closest(pts);
        return R"(,"closest":{"x":)" + num(pts[c.at].x) + R"(,"y":)" + num(pts[c.at].y) + R"(,"z":)" + num(pts[c.at].z) + R"(,"dz":)" + num(c.dz) + R"(,"slack":)" + num(c.slack) + "}";
    }

    std::string judge(int map, WbVec const& s, WbVec const& e)
    {
        Mesh* m = meshOf(map);
        if (!m)
            return R"({"status":"no_mesh"})";
        loadAround(*m, map, s.x, s.y);
        loadAround(*m, map, e.x, e.y);
        WbNav::ExcludePolysFilter const base;
        float start[3] = { s.y, s.z, s.x };
        float end[3] = { e.y, e.z, e.x };
        float ds = 0.0f, de = 0.0f;
        dtPolyRef startRef = WbNav::CorePolyAt(m->query, base, start, &ds);
        dtPolyRef endRef = WbNav::CorePolyAt(m->query, base, end, &de);
        if (!startRef || ds > FAR_FROM_POLY)
            return R"({"status":"start_off_mesh"})";
        if (!endRef || de > FAR_FROM_POLY)
            return R"({"status":"target_off_mesh"})";

        // The mesh's own route (the core's, or the planner's where the core's runs out: the same route).
        std::vector<WbVec> pts;
        char const* why = "";
        if (!planAround(*m, base, startRef, endRef, start, end, pts, &why))
            return std::string(R"({"status":"no_route","why":")") + why + "\"}";
        // The route begins where the character stands (the core's first point is the start, settled).
        Verdict v = settleRoute(*m, pts, e.z);
        std::string first = pointsJson(pts);
        if (!v.refused)
            return R"({"status":"ok","rounds":0,"points":)" + first + closestJson(pts) + "}";
        std::string const drop = R"("drop":{"x":)" + num(pts[v.at].x) + R"(,"y":)" + num(pts[v.at].y) + R"(,"z":)" + num(pts[v.at].z) + R"(,"dz":)" + num(v.dz) + "}";

        // ReplanSteep: the steep cost, then barring the polygons under every refused segment, up to three rounds.
        std::vector<dtPolyRef> excluded;
        WbNav::SteepCostFilter const filter(&excluded);
        std::vector<WbVec> route = pts;
        std::vector<size_t> segs = v.refusing;
        std::string outcome = "drop";
        uint32_t round = 1;
        for (; round <= REPLAN_ROUNDS; ++round)
        {
            if (round > 1)
            {
                size_t before = excluded.size();
                std::vector<dtPolyRef> under;
                for (size_t i : segs)
                    segmentPolys(m->query, base, route[i], route[i + 1], under);
                for (dtPolyRef ref : under)
                    if (ref != startRef && ref != endRef && std::find(excluded.begin(), excluded.end(), ref) == excluded.end())
                        excluded.push_back(ref);
                if (excluded.size() == before)
                {
                    outcome = "nothing_to_exclude";
                    break;
                }
            }
            std::vector<WbVec> cand;
            if (!planAround(*m, filter, startRef, endRef, start, end, cand, &why))
            {
                outcome = why;
                break;
            }
            float ex = cand.back().x - e.x, ey = cand.back().y - e.y;
            if (ex * ex + ey * ey > 16.0f)
            {
                outcome = "end_short";
                break;
            }
            Verdict again = settleRoute(*m, cand, e.z);
            if (!again.refused)
                return R"({"status":"ok","rounds":)" + std::to_string(round) + R"(,"first":)" + first + "," + drop + R"(,"points":)" + pointsJson(cand) + closestJson(cand) + "}";
            route = std::move(cand);
            segs = std::move(again.refusing);
        }
        return R"({"status":"drop","rounds":)" + std::to_string(std::min(round, REPLAN_ROUNDS)) + R"(,"replan":")" + outcome + "\"," + drop + R"(,"points":)" + first + R"(,"last":)" + pointsJson(route) + "}";
    }
}

int main(int argc, char** argv)
{
    if (argc < 2)
    {
        std::fprintf(stderr, "usage: route-guard <client dir> < queries\n");
        return 2;
    }
    g_client = argv[1];
    std::string line;
    while (std::getline(std::cin, line))
    {
        std::istringstream in(line);
        int map = 0;
        WbVec s, e;
        if (!(in >> map >> s.x >> s.y >> s.z >> e.x >> e.y >> e.z))
        {
            std::cout << R"({"status":"bad_query"})" << std::endl;
            continue;
        }
        std::cout << judge(map, s, e) << std::endl;
    }
    return 0;
}
