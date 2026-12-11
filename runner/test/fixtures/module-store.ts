/**
 * Modules as the config store holds them (`module-defs`, `module-store.ts`):
 * synthetic programs, never a real one.
 */

import type { ModuleDef } from "../../src/module-store";
import { seedDoc, type SeedOptions } from "./seed-modules";

/** A `module-defs` row for module `id` with `files`, hashed as a seed is. */
export function moduleDoc(id: string, files: Record<string, string>, o: SeedOptions & { parent?: string | null; provenance?: Record<string, unknown> } = {}): ModuleDef {
  const { doc } = seedDoc(id, files, o);
  return {
    ...(doc as Pick<ModuleDef, "id" | "hash" | "files" | "memory" | "entry">),
    ...(o.parent !== undefined ? { parent: o.parent } : {}),
    provenance: o.provenance ?? { kind: "hand", author: "operator" },
    publishedAt: 1_700_000_000_000,
  };
}
