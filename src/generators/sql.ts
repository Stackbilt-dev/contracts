/**
 * D1 Migration Generator
 *
 * Reads a contract definition and emits CREATE TABLE DDL with:
 * - Column types derived from Zod schema
 * - CHECK constraints from enums
 * - Foreign key references from ref() calls
 * - Indexes from surfaces.db.indexes
 * - DEFAULT values from Zod defaults
 * - NOT NULL from non-optional fields
 *
 * Output is valid SQLite/D1 SQL. tests/sql-executes.test.ts runs it against
 * node:sqlite, including migrations applied to tables that already hold rows.
 */

import type { ContractDefinition, DbSurface } from '../core/define.js';
import { extractColumns, toSnakeCase } from '../introspect/zod-walker.js';
import type { ColumnDef } from '../introspect/zod-walker.js';

/**
 * columnOverrides keys are written against the contract's schema field
 * names (commonly camelCase), but ColumnDef.name is always toSnakeCase()'d.
 * Re-key by snake_case so lookups by col.name always match regardless of
 * how the override key was written.
 */
function normalizeColumnOverrides(
  columnOverrides: DbSurface['columnOverrides'],
): Record<string, { default?: string }> {
  const result: Record<string, { default?: string }> = {};
  for (const [key, value] of Object.entries(columnOverrides ?? {})) {
    result[toSnakeCase(key)] = value;
  }
  return result;
}

export interface SQLGeneratorOptions {
  /** Include DROP TABLE IF EXISTS before CREATE */
  dropFirst?: boolean;
  /** Include IF NOT EXISTS on CREATE TABLE */
  ifNotExists?: boolean;
  /** Table name override (defaults to contract surfaces.db.table) */
  tableName?: string;
}

export interface MigrationGeneratorOptions {
  /**
   * Column names currently in the production table (from PRAGMA table_info
   * or your migration ledger). New columns in the contract not in this list
   * will be emitted as ALTER TABLE ADD COLUMN statements.
   */
  existingColumns: string[];
  /**
   * SQL types currently in the production table, keyed by column name — pass
   * PRAGMA table_info's raw `type` field directly (e.g. `INT`, `VARCHAR(255)`,
   * `DATETIME`, `BOOLEAN`). Compared against the contract's derived sqlType
   * via SQLite type affinity, not string equality, so equivalent spellings
   * (`INT` vs `INTEGER`, `VARCHAR(255)` vs `TEXT`) don't false-positive.
   * Optional — when provided for a column present in both the contract and
   * existingColumns, a genuine affinity mismatch emits a warning comment.
   * SQLite has no ALTER COLUMN TYPE, so this is manual-review only, never an
   * emitted statement.
   */
  existingColumnTypes?: Record<string, string>;
  /** Table name override */
  tableName?: string;
}

/**
 * Generate ALTER TABLE migration SQL for an existing production table.
 *
 * Diffs the contract schema against existingColumns and emits:
 * - ALTER TABLE ... ADD COLUMN ... for new columns
 * - Comments for columns present in prod but absent from the contract
 *   (D1 cannot DROP COLUMN; operator must decide manually)
 * - A possible-rename warning when a removed column name closely matches
 *   an added one (heuristic — never auto-renames, always still emits the
 *   ADD COLUMN so the safe path is additive either way)
 * - A type-change warning when existingColumnTypes is provided and a
 *   shared column's production type doesn't match the contract's
 *   (SQLite has no ALTER COLUMN TYPE, so this is manual-review only)
 *
 * Returns an empty migration (comment only) if no new columns are found.
 */
export function generateMigration(
  contract: ContractDefinition,
  options: MigrationGeneratorOptions,
): string {
  const tableName = options.tableName ?? contract.surfaces.db?.table ?? toSnakeCase(contract.name) + 's';
  const columns = extractColumns(contract.schema);
  const colOverrides = normalizeColumnOverrides(contract.surfaces.db?.columnOverrides);
  const existingSet = new Set(options.existingColumns.map(c => c.toLowerCase()));

  const newCols = columns.filter(c => !existingSet.has(c.name.toLowerCase()));
  const contractColSet = new Set(columns.map(c => c.name.toLowerCase()));
  const removedCols = options.existingColumns.filter(c => !contractColSet.has(c.toLowerCase()));

  // Possible-rename detection: pair each removed column with the closest
  // unclaimed new column, if any are within edit-distance range. Heuristic
  // only — always still emits ADD COLUMN for the new name and lists the old
  // name as removed; this only adds a cross-reference comment, no renaming.
  const renameHints = new Map<string, string>(); // newCol.name -> removedCol
  const claimedNewCols = new Set<string>();
  for (const removed of removedCols) {
    let best: { name: string; distance: number } | null = null;
    for (const nc of newCols) {
      if (claimedNewCols.has(nc.name)) continue;
      const distance = levenshteinDistance(removed.toLowerCase(), nc.name.toLowerCase());
      const threshold = Math.max(2, Math.floor(Math.max(removed.length, nc.name.length) * 0.3));
      if (distance <= threshold && (!best || distance < best.distance)) {
        best = { name: nc.name, distance };
      }
    }
    if (best) {
      renameHints.set(best.name, removed);
      claimedNewCols.add(best.name);
    }
  }

  // Type-change detection for columns present in both contract and prod.
  // Compared via SQLite type affinity, not raw string equality — PRAGMA
  // table_info can report INT/BOOLEAN/VARCHAR(255)/DATETIME/etc, all of
  // which are legitimately equivalent to this generator's TEXT/INTEGER/REAL
  // vocabulary and must not be flagged as drift.
  const typeChanges: Array<{ name: string; prodType: string; contractType: string }> = [];
  if (options.existingColumnTypes) {
    for (const col of columns) {
      if (!existingSet.has(col.name.toLowerCase())) continue; // new column, not a change
      const prodType = options.existingColumnTypes[col.name];
      if (prodType && sqliteTypeAffinity(prodType) !== sqliteTypeAffinity(col.sqlType)) {
        typeChanges.push({ name: col.name, prodType, contractType: col.sqlType });
      }
    }
  }

  const lines: string[] = [];
  lines.push(`-- ALTER TABLE migration for ${tableName}`);
  lines.push(`-- Generated from ${contract.name} contract v${contract.version}`);
  lines.push('');

  if (typeChanges.length > 0) {
    lines.push('-- WARNING: possible type changes (SQLite has no ALTER COLUMN TYPE — manual review required):');
    for (const tc of typeChanges) {
      lines.push(`--   ${tc.name}: production is ${tc.prodType}, contract expects ${tc.contractType}`);
    }
    lines.push('');
  }

  if (newCols.length === 0) {
    // renameHints is always empty here — it's only ever populated by pairing
    // a removed column against a *new* one, and there are none in this branch.
    lines.push('-- No new columns detected. Schema is up to date.');
    if (removedCols.length > 0) {
      lines.push('');
      lines.push('-- Columns in prod not in contract (manual review required):');
      for (const col of removedCols) {
        lines.push(`--   ${col} (D1 cannot DROP COLUMN)`);
      }
    }
    return lines.join('\n');
  }

  lines.push('-- New columns to add:');
  for (const col of newCols) {
    let stmt = `ALTER TABLE ${tableName} ADD COLUMN ${col.name} ${col.sqlType}`;

    const override = colOverrides[col.name];
    const defaultExpr = override?.default
      ? override.default
      : col.defaultValue !== null
        ? formatDefault(col.defaultValue, col.sqlType)
        : null;

    // SQLite rejects ADD COLUMN with a non-constant default (CURRENT_TIMESTAMP,
    // a parenthesized expression such as (datetime('now'))) once the table has
    // rows: "Cannot add a column with non-constant default". A migration runs
    // against a populated table by definition, so add the column nullable with
    // no default and backfill the existing rows instead.
    const backfillExpr = defaultExpr !== null && !isConstantDefault(defaultExpr) ? defaultExpr : null;

    if (backfillExpr === null) {
      if (!col.nullable && !col.isPrimaryKey && defaultExpr !== null) {
        // NOT NULL ADD COLUMN requires a DEFAULT; without one, NOT NULL is omitted.
        stmt += ' NOT NULL';
      }
      if (defaultExpr !== null) {
        stmt += ` DEFAULT ${defaultExpr}`;
      }
    }

    if (col.checkConstraint) {
      // checkConstraint is already the complete `CHECK (col IN (...))` clause
      // from the schema walker; append it as is. Re-wrapping it with a greedy
      // regex capture produced an unbalanced `)))` (invalid SQL).
      stmt += ` ${col.checkConstraint}`;
    }

    stmt += ';';
    const renamedFrom = renameHints.get(col.name);
    if (renamedFrom) {
      stmt += ` -- possible rename from '${renamedFrom}'? review before applying`;
    }

    if (backfillExpr !== null) {
      lines.push(
        `-- ${col.name}: SQLite cannot ADD COLUMN with non-constant DEFAULT ${backfillExpr} on a table with rows.`,
        `-- Added nullable with no default; existing rows are backfilled below. New rows get no DB default:`,
        `-- set ${col.name} on insert, or rebuild the table to restore NOT NULL DEFAULT ${backfillExpr}.`,
      );
      lines.push(stmt);
      lines.push(`UPDATE ${tableName} SET ${col.name} = ${backfillExpr} WHERE ${col.name} IS NULL;`);
      continue;
    }

    lines.push(stmt);
  }

  if (removedCols.length > 0) {
    lines.push('');
    lines.push('-- Columns in prod not in contract (no action — D1 cannot DROP COLUMN):');
    for (const col of removedCols) {
      const matchedNewCol = [...renameHints.entries()].find(([, removed]) => removed === col)?.[0];
      const renameNote = matchedNewCol ? ` — possible rename to '${matchedNewCol}'? review before applying` : '';
      lines.push(`--   ${col}${renameNote}`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

/**
 * Generate D1 migration SQL from a contract definition.
 */
export function generateSQL(
  contract: ContractDefinition,
  options: SQLGeneratorOptions = {},
): string {
  const { dropFirst = false, ifNotExists = true } = options;
  const tableName = options.tableName ?? contract.surfaces.db?.table ?? toSnakeCase(contract.name) + 's';
  const columns = extractColumns(contract.schema);
  const uniqueCols = new Set(contract.surfaces.db?.uniqueColumns ?? []);
  const colOverrides = normalizeColumnOverrides(contract.surfaces.db?.columnOverrides);
  const lines: string[] = [];

  // Header comment
  lines.push(`-- Generated from ${contract.name} contract v${contract.version}`);
  lines.push(`-- ${contract.description}`);
  lines.push('');

  if (dropFirst) {
    lines.push(`DROP TABLE IF EXISTS ${tableName};`);
    lines.push('');
  }

  // CREATE TABLE
  const existsClause = ifNotExists ? 'IF NOT EXISTS ' : '';
  lines.push(`CREATE TABLE ${existsClause}${tableName} (`);

  const colDefs: string[] = [];
  const constraints: string[] = [];

  for (const col of columns) {
    colDefs.push(`  ${columnDefinition(col, uniqueCols, colOverrides)}`);

    // CHECK constraint for enums
    if (col.checkConstraint) {
      constraints.push(`  ${col.checkConstraint}`);
    }
  }

  // Timestamp defaults
  const hasCreatedAt = columns.some(c => c.name === 'created_at');
  const hasUpdatedAt = columns.some(c => c.name === 'updated_at');

  // Join columns and constraints
  const allParts = [...colDefs, ...constraints];
  lines.push(allParts.join(',\n'));
  lines.push(');');
  lines.push('');

  // Indexes from surfaces.db.indexes
  const indexes = contract.surfaces.db?.indexes ?? [];
  for (const idx of indexes) {
    // Format: "idx_name(col1, col2)" or raw SQL
    const match = idx.match(/^(\w+)\((.+)\)$/);
    if (match) {
      lines.push(`CREATE INDEX ${existsClause}${match[1]} ON ${tableName}(${match[2]});`);
    } else {
      lines.push(`CREATE INDEX ${existsClause}${idx};`);
    }
  }

  if (indexes.length > 0) {
    lines.push('');
  }

  // Foreign key references (as comments — D1 doesn't enforce FK in all modes)
  const refs = columns.filter(c => c.isRef);
  if (refs.length > 0) {
    lines.push('-- Foreign key references (informational):');
    for (const col of refs) {
      lines.push(`-- ${col.name} → ${col.refTable}(${col.refField})`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * True when a SQL DEFAULT expression is a literal SQLite accepts in
 * ALTER TABLE ADD COLUMN on a populated table: NULL, TRUE/FALSE, a signed
 * number, a single-quoted string or a blob literal, optionally wrapped in
 * parentheses: SQLite accepts `(0)` and `('x')` there. Anything else
 * (CURRENT_TIMESTAMP, CURRENT_DATE, CURRENT_TIME, a function call such as
 * (datetime('now'))) is treated as non-constant.
 */
function isConstantDefault(expr: string): boolean {
  let inner = expr.trim();
  while (wrappedInParens(inner)) inner = inner.slice(1, -1).trim();
  return /^(?:NULL|TRUE|FALSE|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|0x[0-9a-fA-F]+|'(?:[^']|'')*'|[xX]'[0-9a-fA-F]*')$/i.test(
    inner,
  );
}

/** True when the first `(` closes at the last character, so `(1)` but not `(1) + (2)`. */
function wrappedInParens(expr: string): boolean {
  if (!expr.startsWith('(') || !expr.endsWith(')')) return false;
  let depth = 0;
  let inString = false;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === "'") inString = !inString; // '' inside a string toggles twice
    if (inString) continue;
    if (ch === '(') depth++;
    if (ch === ')' && --depth === 0) return i === expr.length - 1;
  }
  return false;
}

/**
 * One column's definition exactly as generateSQL writes it inside
 * CREATE TABLE (without indentation, trailing comma or CHECK constraint).
 * Shared with generateADF so the two never disagree. Module-internal: not
 * re-exported from the package.
 */
export function columnDefinition(
  col: ColumnDef,
  uniqueCols: ReadonlySet<string>,
  colOverrides: Record<string, { default?: string }>,
): string {
  let def = `${col.name} ${col.sqlType}`;

  if (col.isPrimaryKey) {
    def += ' PRIMARY KEY';
  }

  if (!col.nullable && !col.isPrimaryKey) {
    def += ' NOT NULL';
  }

  if (uniqueCols.has(col.name)) {
    def += ' UNIQUE';
  }

  // SQL-expression override takes priority over Zod default
  const override = colOverrides[col.name];
  if (override?.default) {
    def += ` DEFAULT ${override.default}`;
  } else if (col.defaultValue !== null) {
    const val = formatDefault(col.defaultValue, col.sqlType);
    def += ` DEFAULT ${val}`;
  }

  return def;
}

/** Module-internal, shared with generateADF; see columnDefinition. */
export { normalizeColumnOverrides };

function formatDefault(value: string, sqlType: string): string {
  // Zod booleans map to INTEGER (SQLite has no native BOOLEAN type); the
  // convention used everywhere else in this codebase's hand-written D1
  // migrations is the 0/1 literal, not the true/false keyword alias.
  if (value === 'true' || value === 'false') {
    return value === 'true' ? '1' : '0';
  }
  // JSON string values come through as '"value"'
  if (value.startsWith('"') && value.endsWith('"')) {
    return `'${value.slice(1, -1)}'`;
  }
  // Arrays/objects → JSON text
  if (value.startsWith('[') || value.startsWith('{')) {
    return `'${value}'`;
  }
  // Numeric
  if (sqlType === 'INTEGER' || sqlType === 'REAL') {
    return value;
  }
  return `'${value}'`;
}

/**
 * SQLite type affinity rules (https://sqlite.org/datatype3.html#affinity),
 * used to compare a contract's derived sqlType against a raw PRAGMA
 * table_info type string without false-positiving on spelling differences
 * that are equivalent under SQLite's own type system (INT vs INTEGER,
 * VARCHAR(255) vs TEXT, DATETIME vs TEXT, BOOLEAN vs INTEGER, etc).
 */
function sqliteTypeAffinity(declaredType: string): 'INTEGER' | 'TEXT' | 'BLOB' | 'REAL' | 'NUMERIC' {
  const t = declaredType.toUpperCase();
  if (t.includes('INT')) return 'INTEGER';
  if (t.includes('CHAR') || t.includes('CLOB') || t.includes('TEXT')) return 'TEXT';
  if (t.includes('BLOB') || t === '') return 'BLOB';
  if (t.includes('REAL') || t.includes('FLOA') || t.includes('DOUB')) return 'REAL';
  return 'NUMERIC';
}

/** Standard edit-distance, used to heuristically flag possible column renames. */
function levenshteinDistance(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));

  for (let i = 0; i < rows; i++) d[i][0] = i;
  for (let j = 0; j < cols; j++) d[0][j] = j;

  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(
        d[i - 1][j] + 1,
        d[i][j - 1] + 1,
        d[i - 1][j - 1] + cost,
      );
    }
  }

  return d[rows - 1][cols - 1];
}
