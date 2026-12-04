/**
 * Generated SQL must execute, not just contain the right substrings.
 *
 * The other SQL tests assert with `toContain`, which still passes when a
 * statement has trailing garbage. generateMigration() shipped an enum
 * `ADD COLUMN ... CHECK (...)))` with an unbalanced paren for that reason.
 * These tests run every generated statement against a real in-memory SQLite
 * database (node:sqlite, built into Node >= 22.5).
 */

import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineContract } from '../src/core/define.js';
import { generateMigration, generateSQL } from '../src/generators/sql.js';
import { extractColumns } from '../src/introspect/zod-walker.js';
import type { ContractDefinition } from '../src/core/define.js';
import { RecipeContract } from '../src/examples/recipe.contract.js';
import {
  UserContract,
  EntitlementContract,
  MediaAssetContract,
  CognitiveActContract,
  CcTaskContract,
} from '../src/index.js';

type Db = { exec(sql: string): void; prepare(sql: string): { all(): unknown[]; run(...args: unknown[]): unknown } };

// Loaded through createRequire so Vite's resolver never has to know about
// the node:sqlite builtin.
let DatabaseSync: (new (path: string) => Db) | undefined;
try {
  DatabaseSync = createRequire(import.meta.url)('node:sqlite').DatabaseSync;
} catch {
  DatabaseSync = undefined;
}

const describeSqlite = DatabaseSync ? describe : describe.skip;

function freshDb(): Db {
  return new DatabaseSync!(':memory:');
}

const CONTRACTS: ContractDefinition[] = [
  RecipeContract,
  UserContract,
  EntitlementContract,
  MediaAssetContract,
  CognitiveActContract,
  CcTaskContract,
] as ContractDefinition[];

const TaskContract = defineContract({
  name: 'Task',
  version: '1.0.0',
  description: 'Enum column added by migration',
  schema: z.object({
    id: z.string().uuid(),
    title: z.string(),
    status: z.enum(['open', 'in_progress', 'done']),
  }),
  operations: {},
  surfaces: { db: { table: 'tasks' } },
  authority: {},
});

describeSqlite('generated SQL executes in SQLite', () => {
  for (const contract of CONTRACTS) {
    it(`generateSQL(${contract.name}) executes`, () => {
      const db = freshDb();
      expect(() => db.exec(generateSQL(contract))).not.toThrow();
    });

    it(`generateMigration(${contract.name}) from a bare primary-key table executes`, () => {
      const db = freshDb();
      const table = contract.surfaces.db?.table ?? contract.name.toLowerCase();
      const pk = extractColumns(contract.schema).find(c => c.isPrimaryKey)?.name ?? 'id';
      db.exec(`CREATE TABLE ${table} (${pk} TEXT PRIMARY KEY);`);
      expect(() => db.exec(generateMigration(contract, { existingColumns: [pk] }))).not.toThrow();
    });
  }

  it('an enum column added by migration keeps its CHECK constraint', () => {
    const migration = generateMigration(TaskContract, { existingColumns: ['id', 'title'] });
    expect(migration).toContain(
      "ALTER TABLE tasks ADD COLUMN status TEXT CHECK (status IN ('open', 'in_progress', 'done'));",
    );

    const db = freshDb();
    db.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL);');
    db.exec(migration);

    db.prepare("INSERT INTO tasks (id, title, status) VALUES ('a', 't', 'open')").run();
    expect(() =>
      db.prepare("INSERT INTO tasks (id, title, status) VALUES ('b', 't', 'archived')").run(),
    ).toThrow(/CHECK constraint failed/);
  });
});
