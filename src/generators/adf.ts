/**
 * ADF generator — renders a contract as a Charter ADF on-demand context module.
 *
 * ADF (Agent Data Format, https://github.com/Stackbilt-dev/charter) keeps an AI
 * agent's project context in small `.ai/*.adf` modules. An on-demand module
 * loads only when a task mentions one of its trigger keywords. generateADF()
 * turns one contract into such a module — its fields, API routes, operations,
 * state machine, authority rules and invariants — plus the trigger keywords and
 * the ready-to-paste `ON_DEMAND` line for `.ai/manifest.adf`.
 *
 * Pure function: returns strings, writes no files, and depends on nothing
 * from Charter. Output is deterministic for a given contract (declaration
 * order is kept).
 *
 * The contract is validated first. Every problem found is reported in a single
 * thrown Error, so a contract with missing or inconsistent metadata never
 * produces a module that would mislead an agent.
 */

import type {
  AuthRequirement,
  ContractDefinition,
  ContractOperation,
} from '../core/define.js';
import { extractColumns, extractEnums, toSnakeCase } from '../introspect/zod-walker.js';
import type { ColumnDef } from '../introspect/zod-walker.js';
import { columnDefinition, normalizeColumnOverrides } from './sql.js';

export interface ADFModule {
  /** Suggested file name under `.ai/`, e.g. `cc-task.adf` for `CcTask`. */
  filename: string;
  /** The module text, ADF 0.1, ending with a newline. */
  content: string;
  /**
   * Trigger keywords, in the form Charter matches: letters and digits only,
   * because Charter strips every other character from a task's words before
   * matching (`cc_tasks` in a task becomes `cctasks`). Derived from the
   * contract name, the table and the API base path.
   */
  triggers: string[];
  /** The `ON_DEMAND` list item for `.ai/manifest.adf`, without the leading `- `. */
  manifestEntry: string;
}

const NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/;
const TABLE_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const AUTH_KINDS = new Set(['public', 'authenticated', 'owner', 'role']);

/**
 * Render a contract as a Charter ADF on-demand module.
 *
 * @throws Error listing every validation problem when the contract's metadata
 *   is missing or inconsistent: a bad name or empty version or description, a
 *   schema with no fields, a malformed authority rule, a state machine whose
 *   field, initial state or transitions don't line up with the schema, its
 *   own states and the operations, or invariants that name unknown operations.
 */
export function generateADF(contract: ContractDefinition): ADFModule {
  const columns = validate(contract);

  const table = contract.surfaces.db?.table ?? `${toSnakeCase(contract.name)}s`;
  const basePath = contract.surfaces.api?.basePath || undefined;
  const routes = contract.surfaces.api?.routes ?? {};
  const routeNames = Object.keys(routes);
  const operations = Object.entries(contract.operations);
  const opNames = operations.map(([name]) => name);

  const triggers = triggerTokens([
    contract.name,
    table,
    ...(basePath ? [basePath, basePath.split('/').filter(Boolean).at(-1) ?? ''] : []),
  ]);
  const filename = `${toSnakeCase(contract.name).replace(/_/g, '-')}.adf`;

  const sections: string[] = [];
  sections.push(`🎯 TASK: ${oneLine(`${contract.name} contract v${contract.version}: ${contract.description}`)}`);

  sections.push(
    list('📋 CONTEXT', [
      `entity: ${contract.name}`,
      `version: ${contract.version}`,
      `table: ${table}`,
      ...(basePath ? [`api base path: ${basePath}`] : []),
      'source of truth: the defineContract() call; change the contract, then regenerate SQL, routes, SDK and this module',
    ]),
  );

  const uniqueCols = new Set(contract.surfaces.db?.uniqueColumns ?? []);
  const overrides = normalizeColumnOverrides(contract.surfaces.db?.columnOverrides);
  sections.push(list('🧾 FIELDS', columns.map((c) => renderColumn(c, uniqueCols, overrides))));

  if (routeNames.length > 0) {
    sections.push(
      list(
        '🌐 API',
        Object.entries(routes).map(([name, r]) => `${name}: ${r.method.toUpperCase()} ${joinPath(basePath ?? '', r.path)}`),
      ),
    );
  }

  if (operations.length > 0) {
    sections.push(list('⚙️ OPERATIONS', operations.map(([name, op]) => renderOperation(name, op, routeNames.includes(name)))));
  }

  if (contract.states) {
    const { field, initial, transitions } = contract.states;
    const listed = new Set(Object.keys(transitions));
    const unlistedTargets = unique([
      ...Object.values(transitions).flatMap((ops) => Object.values(ops).filter((to): to is string => to !== null)),
      ...Object.values(contract.operations).flatMap((op) => (op.transition?.to !== undefined ? [op.transition.to] : [])),
    ]).filter((state) => !listed.has(state));
    sections.push(
      list('🔄 STATES', [
        `field: ${field}`,
        `initial: ${initial}`,
        ...Object.entries(transitions).map(([state, ops]) => {
          const moves = Object.entries(ops).map(([op, to]) => `${op} -> ${to ?? '(deleted)'}`);
          return `${state}: ${moves.length > 0 ? moves.join(', ') : '(terminal)'}`;
        }),
        ...unlistedTargets.map((state) => `${state}: (terminal)`),
        ...stateMismatches(contract),
      ]),
    );
  }

  // toHonoRouter and generateRoutes apply authority by ROUTE name only. A
  // route with no rule is mounted without an auth check; a rule on a name that
  // is not a route is not applied by this package. An agent must see both.
  const authorityNames = unique([...routeNames, ...opNames, ...Object.keys(contract.authority)]);
  const authorityLines = authorityNames.map((name) => {
    const rule = own(contract.authority, name);
    const isRoute = routeNames.includes(name);
    if (!rule) {
      return isRoute
        ? `${name}: no rule declared, so toHonoRouter mounts this route without an auth check`
        : `${name}: no rule declared`;
    }
    if (isRoute) return `${name}: ${renderAuth(rule)}`;
    const why = opNames.includes(name) ? 'no route has this name' : 'matches no route or operation';
    return `${name}: ${renderAuth(rule)} (declared only: ${why}, so toHonoRouter and generateRoutes do not enforce it)`;
  });
  if (authorityLines.length > 0) {
    sections.push(list('🔐 AUTHORITY [load-bearing]', authorityLines));
  }

  const invariants = contract.invariants ?? [];
  if (invariants.length > 0) {
    sections.push(
      list(
        '⚠️ CONSTRAINTS [load-bearing]',
        invariants.map(
          (inv) =>
            `${inv.name}: ${inv.description} (applies to: ${inv.appliesTo.join(', ')}; ` +
            'not checked by toHonoRouter or generateRoutes, so the handler must enforce it)',
        ),
      ),
    );
  }

  const content = `ADF: 0.1\n\n${sections.join('\n\n')}\n`;
  const manifestEntry = `${filename} (Triggers on: ${triggers.join(', ')})`;
  return { filename, content, triggers, manifestEntry };
}

// ── Validation ───────────────────────────────────────────────────────────

function validate(contract: ContractDefinition): ColumnDef[] {
  if (!contract || typeof contract !== 'object') {
    throw new Error('generateADF: expected a contract object');
  }
  const label = typeof contract.name === 'string' && contract.name ? contract.name : '(unnamed)';
  const problems: string[] = [];

  if (typeof contract.name !== 'string' || !NAME_RE.test(contract.name)) {
    problems.push('name must be an identifier (letters, digits, underscore; starting with a letter), as generateRoutes and generateSDK use it in TypeScript names');
  }
  if (typeof contract.version !== 'string' || !/^\S+$/.test(contract.version)) {
    problems.push(`version must be a non-empty string without spaces, got ${JSON.stringify(contract.version)}`);
  }
  if (typeof contract.description !== 'string' || contract.description.trim() === '') {
    problems.push('description must be a non-empty string');
  }

  let columns: ColumnDef[] = [];
  let schemaError = false;
  try {
    columns = contract.schema ? extractColumns(contract.schema) : [];
  } catch (err) {
    schemaError = true;
    problems.push(`schema could not be read: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (columns.length === 0 && !schemaError) {
    problems.push('schema must be a Zod object with at least one field');
  }

  const operations = contract.operations;
  if (!operations || typeof operations !== 'object') {
    problems.push('operations must be an object');
  }
  const opNames = new Set(Object.keys(operations ?? {}));

  const authority = contract.authority;
  if (!authority || typeof authority !== 'object') {
    problems.push('authority must be an object');
  } else {
    for (const [name, rule] of Object.entries(authority)) {
      problems.push(...authRuleProblems(name, rule));
    }
  }

  const surfaces = contract.surfaces;
  if (!surfaces || typeof surfaces !== 'object') {
    problems.push('surfaces must be an object');
  } else {
    if (surfaces.db && !TABLE_RE.test(surfaces.db.table ?? '')) {
      problems.push(`surfaces.db.table must be an identifier, got ${JSON.stringify(surfaces.db.table)}`);
    }
    const basePath = surfaces.api?.basePath;
    if (surfaces.api && basePath !== '' && (typeof basePath !== 'string' || !basePath.startsWith('/'))) {
      problems.push(`surfaces.api.basePath must be empty or start with "/", got ${JSON.stringify(basePath)}`);
    }
  }

  if (contract.states) {
    const { field, initial, transitions } = contract.states;
    const columnNames = new Set(columns.map((c) => c.name));
    if (typeof field !== 'string' || !columnNames.has(toSnakeCase(field))) {
      problems.push(`states.field "${String(field)}" is not a schema field`);
    }
    if (!transitions || typeof transitions !== 'object') {
      problems.push('states.transitions must be an object');
    } else {
      // The states are the state field's enum values when it is an enum (so a
      // terminal state may be left out of transitions, and every key must be
      // a value); otherwise exactly the keys of transitions.
      const enums = columns.length > 0 ? extractEnums(contract.schema) : {};
      const fieldKey = toSnakeCase(String(field));
      const enumValues = Object.prototype.hasOwnProperty.call(enums, fieldKey) ? enums[fieldKey] : undefined;
      const listed = Object.keys(transitions);
      const states = new Set(enumValues ?? listed);
      if (enumValues) {
        for (const key of listed) {
          if (!states.has(key)) problems.push(`states.transitions key "${key}" is not a value of the ${String(field)} enum`);
        }
      }
      if (typeof initial !== 'string' || !states.has(initial)) {
        problems.push(`states.initial "${String(initial)}" is not a state`);
      }
      for (const [state, ops] of Object.entries(transitions)) {
        if (!ops || typeof ops !== 'object') {
          problems.push(`states.transitions.${state} must be an object of operation -> state`);
          continue;
        }
        for (const [op, to] of Object.entries(ops)) {
          if (!opNames.has(op)) problems.push(`states.transitions.${state} names unknown operation "${op}"`);
          if (to !== null && !states.has(to)) {
            problems.push(`states.transitions.${state}.${op} targets unknown state "${String(to)}"`);
          }
        }
      }
      for (const [name, op] of Object.entries(operations ?? {})) {
        const t = op?.transition;
        if (!t || t.to === undefined) continue;
        if (!states.has(t.to)) problems.push(`operations.${name}.transition.to "${t.to}" is not a state`);
        for (const from of Array.isArray(t.from) ? t.from : [t.from]) {
          if (!states.has(from)) problems.push(`operations.${name}.transition.from "${from}" is not a state`);
        }
      }
    }
  }

  (contract.invariants ?? []).forEach((inv, i) => {
    if (!inv || typeof inv.name !== 'string' || inv.name.trim() === '') {
      problems.push(`invariants[${i}] needs a name`);
    }
    if (!inv || typeof inv.description !== 'string' || inv.description.trim() === '') {
      problems.push(`invariants[${i}] needs a description`);
    }
    if (!inv || !Array.isArray(inv.appliesTo)) {
      problems.push(`invariants[${i}].appliesTo must be an array of operation names`);
      return;
    }
    for (const op of inv.appliesTo) {
      if (!opNames.has(op)) problems.push(`invariants[${i}] applies to unknown operation "${op}"`);
    }
  });

  if (problems.length > 0) {
    throw new Error(`generateADF(${label}): invalid contract:\n- ${problems.join('\n- ')}`);
  }
  return columns;
}

/**
 * toHonoRouter and generateRoutes guard state with each operation's
 * transition and never read states.transitions, so list every place the two
 * disagree; an agent must not trust the map alone.
 */
function stateMismatches(contract: ContractDefinition): string[] {
  const states = contract.states;
  if (!states) return [];
  const out: string[] = [];
  const note = 'generated routes follow the operation';
  for (const [name, op] of Object.entries(contract.operations)) {
    const t = op.transition;
    if (!t || t.to === undefined) continue;
    const from = Array.isArray(t.from) ? t.from : [t.from];
    if (from.length === 0) {
      if (t.to !== states.initial) {
        out.push(`mismatch: operation ${name} declares creation in state ${t.to}, but states.initial is ${states.initial}`);
      }
      continue;
    }
    for (const f of from) {
      const mapped = own(own(states.transitions, f) ?? {}, name);
      if (mapped === undefined) {
        out.push(`mismatch: operation ${name} allows ${f} -> ${t.to}, the state map lists no ${name} from ${f}; ${note}`);
      } else if (mapped !== t.to) {
        out.push(`mismatch: state map says ${f}: ${name} -> ${mapped ?? '(deleted)'}, operation says ${t.to}; ${note}`);
      }
    }
  }
  for (const [state, ops] of Object.entries(states.transitions)) {
    for (const [opName, to] of Object.entries(ops ?? {})) {
      const t = own(contract.operations, opName)?.transition;
      if (!t || t.to === undefined) {
        out.push(
          `mismatch: state map lists ${state}: ${opName} -> ${to ?? '(deleted)'}, but operation ${opName} declares no from/to transition, so no generated route enforces this edge`,
        );
        continue;
      }
      const from = Array.isArray(t.from) ? t.from : [t.from];
      if (!from.includes(state)) {
        out.push(`mismatch: state map lists ${state}: ${opName}, but operation ${opName} does not allow it from ${state}; ${note}`);
      }
    }
  }
  return out;
}

/** Own-property lookup, so names like `toString` never resolve to Object.prototype. */
function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function authRuleProblems(name: string, rule: unknown): string[] {
  const r = rule as Partial<{ requires: string; ownerField: unknown; roles: unknown }> | null;
  if (!r || typeof r !== 'object' || typeof r.requires !== 'string' || !AUTH_KINDS.has(r.requires)) {
    return [`authority.${name} must require one of public, authenticated, owner, role`];
  }
  if (r.requires === 'owner' && (typeof r.ownerField !== 'string' || r.ownerField.trim() === '')) {
    return [`authority.${name} requires owner but has no ownerField`];
  }
  if (
    r.requires === 'role' &&
    (!Array.isArray(r.roles) || r.roles.length === 0 || r.roles.some((x) => typeof x !== 'string' || x.trim() === ''))
  ) {
    return [`authority.${name} requires role but has no roles`];
  }
  return [];
}

// ── Rendering helpers ────────────────────────────────────────────────────

/** A list section. Every item is forced onto one line so the module always parses. */
function list(header: string, items: string[]): string {
  return `${header}:\n${items.map((item) => `  - ${oneLine(item)}`).join('\n')}`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/** Charter's matchable form: letters and digits only, de-duplicated case-insensitively. */
function triggerTokens(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const token = value.replace(/[^A-Za-z0-9]/g, '');
    if (token.length < 2 || seen.has(token.toLowerCase())) continue;
    seen.add(token.toLowerCase());
    out.push(token);
  }
  return out;
}

function joinPath(basePath: string, path: string): string {
  if (!path || path === '/') return basePath || '/';
  return `${basePath.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

/**
 * The column exactly as generateSQL defines it, then its CHECK constraint, then
 * a reference note. References are informational only: generateSQL writes them
 * as comments, not FOREIGN KEY constraints.
 */
function renderColumn(
  c: ColumnDef,
  uniqueCols: ReadonlySet<string>,
  overrides: Record<string, { default?: string }>,
): string {
  const parts = [columnDefinition(c, uniqueCols, overrides)];
  if (c.checkConstraint) parts.push(c.checkConstraint);
  if (c.isRef && c.refTable) {
    parts.push(`refers to ${c.refTable}(${c.refField ?? 'id'}), informational only (no FOREIGN KEY constraint)`);
  }
  return parts.join('; ');
}

function renderOperation(name: string, op: ContractOperation, routed: boolean): string {
  const parts: string[] = [];
  const t = op.transition;
  if (t) {
    if (t.to !== undefined) {
      const from = Array.isArray(t.from) ? t.from : [t.from];
      // `from: []` marks the creating operation. Neither router creates through
      // it: a route whose operation has a transition goes to the transition
      // handler, which loads an existing row by :id. Hence "declares", and the
      // warning below when such an operation is mounted as a route.
      if (from.length === 0) {
        parts.push(`declares creation in state ${t.to}`);
        if (routed) {
          parts.push(
            'its route goes to the transition handler, whose state check can never pass with an empty from, so it rejects every request; create through a handler you write',
          );
        }
      } else {
        parts.push(`moves ${from.join(' | ')} -> ${t.to}`);
      }
    }
    const writes = Object.keys(t.writes ?? {});
    if (writes.length > 0) parts.push(`writes ${writes.join(', ')}`);
    if (t.guard) parts.push('guarded');
  }
  parts.push(op.output === 'self' ? 'returns the entity' : 'returns a custom shape');
  if (op.emits && op.emits.length > 0) parts.push(`emits ${op.emits.join(', ')}`);
  return `${name}: ${parts.join('; ')}`;
}

function renderAuth(rule: AuthRequirement): string {
  switch (rule.requires) {
    case 'public':
      return 'public';
    case 'authenticated':
      return 'any authenticated caller';
    case 'owner':
      return `owner only (field ${rule.ownerField})`;
    case 'role':
      return `role ${rule.roles.join(' or ')}`;
  }
}
