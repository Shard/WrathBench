/**
 * The quickstart's sqlite override (infra/compose.sqlite.yml): ClickHouse
 * never starts, the collector waits on nothing, and every service compose.yml
 * gives ClickHouse coordinates gets an empty CLICKHOUSE_URL and the one
 * sqlite file instead, at the path the chart uses; the two whose repository
 * mount is read-only get `data/store` mounted writable. Read as raw YAML, the
 * way compose reads it, so a service renamed in compose.yml shows here.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Service = { environment?: Record<string, string>; volumes?: string[]; profiles?: string[]; depends_on?: unknown };
const load = (name: string): { services: Record<string, Service> } => Bun.YAML.parse(readFileSync(join(import.meta.dir, name), "utf8")) as { services: Record<string, Service> };
const base = load("compose.yml");
const sqlite = load("compose.sqlite.yml");
const STORE_DB = "/wrathbench/data/store/store.sqlite";

describe("the compose quickstart on the sqlite store", () => {
  test("ClickHouse is behind a profile, and the collector no longer waits for it", () => {
    expect(sqlite.services["clickhouse"]!.profiles).toEqual(["clickhouse"]);
    expect(base.services["collector"]!.depends_on).toHaveProperty("clickhouse");
    expect(sqlite.services["collector"]!.depends_on).toEqual({});
  });

  test("every service compose.yml points at ClickHouse is pointed at the file instead", () => {
    const pointed = Object.entries(base.services)
      .filter(([, s]) => (s.environment?.["CLICKHOUSE_URL"] ?? "") !== "")
      .map(([name]) => name)
      .sort();
    expect(pointed).toEqual(["collector", "publisher", "runner"]);
    for (const name of pointed) {
      const env = sqlite.services[name]!.environment!;
      expect(env["CLICKHOUSE_URL"], name).toBe("");
      expect(env["WRATHBENCH_STORE_DB"], name).toBe(STORE_DB);
      // A read-only repository mount needs the store's directory mounted on its own, writable.
      const repoReadOnly = (base.services[name]!.volumes ?? []).includes("..:/wrathbench:ro");
      expect((sqlite.services[name]!.volumes ?? []).includes("../data/store:/wrathbench/data/store"), name).toBe(repoReadOnly);
    }
  });
});
