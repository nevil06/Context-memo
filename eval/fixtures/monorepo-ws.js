/**
 * Fixture: npm workspaces monorepo (TypeScript).
 *
 * Traps:
 *  - bare import of a workspace package ('@acme/core') must resolve to packages/core/src/index.ts
 *  - deep workspace import ('@acme/core/money') -> packages/core/src/money.ts
 *  - multiple package.json files; root name is the project name
 *  - `export { x as y }` renamed exports, `export type { T }`
 *  - env var only in a nested package
 *  - a test file that imports via relative path
 *  - stale CONTRIBUTING.md claims a "packages/cli" package exists; it does not
 */

export const files = {
  'package.json': JSON.stringify({
    name: 'acme-billing',
    private: true,
    workspaces: ['packages/*'],
    scripts: { build: 'tsc -b', test: 'vitest run' },
    devDependencies: { typescript: '^5.4.0', vitest: '^1.6.0' }
  }, null, 2),

  'tsconfig.json': `{
  "compilerOptions": { "strict": true, "module": "NodeNext", "moduleResolution": "NodeNext" }
}
`,

  'CONTRIBUTING.md': `# Contributing

The repo has three packages: packages/core, packages/api and packages/cli (the command-line tool).
`,

  'packages/core/package.json': JSON.stringify({
    name: '@acme/core', version: '1.0.0', type: 'module', main: 'dist/index.js', types: 'src/index.ts'
  }, null, 2),

  'packages/core/src/index.ts': `export { formatMoney as format, parseMoney } from './money.js';
export type { Money } from './money.js';
export { applyTax } from './tax.js';
`,

  'packages/core/src/money.ts': `export interface Money {
  cents: number;
  currency: 'USD' | 'EUR';
}

export function formatMoney(m: Money): string {
  return (m.cents / 100).toFixed(2) + ' ' + m.currency;
}

export function parseMoney(text: string): Money {
  const [amount, currency] = text.split(' ');
  return { cents: Math.round(parseFloat(amount) * 100), currency: currency as Money['currency'] };
}
`,

  'packages/core/src/tax.ts': `import type { Money } from './money.js';

const RATES: Record<string, number> = { DE: 0.19, FR: 0.2 };

export function applyTax(m: Money, country: string): Money {
  const rate = RATES[country] ?? 0;
  return { ...m, cents: Math.round(m.cents * (1 + rate)) };
}
`,

  'packages/core/src/tax.test.ts': `import { describe, it, expect } from 'vitest';
import { applyTax } from './tax.js';

describe('applyTax', () => {
  it('adds German VAT', () => {
    expect(applyTax({ cents: 100, currency: 'EUR' }, 'DE').cents).toBe(119);
  });
});
`,

  'packages/api/package.json': JSON.stringify({
    name: '@acme/api', version: '1.0.0', type: 'module',
    dependencies: { '@acme/core': '*', fastify: '^4.27.0' }
  }, null, 2),

  'packages/api/src/server.ts': `import Fastify from 'fastify';
import { format, applyTax } from '@acme/core';
import { parseMoney } from '@acme/core/money';

const app = Fastify();

app.post('/quote', async (req) => {
  const { amount, country } = req.body as { amount: string; country: string };
  return { total: format(applyTax(parseMoney(amount), country)) };
});

app.listen({ port: Number(process.env.API_PORT ?? 4000) });
`
};

export const git = {
  commits: [
    { message: 'Set up workspaces with core money utilities', files: ['package.json', 'tsconfig.json', 'packages/core/package.json', 'packages/core/src/index.ts', 'packages/core/src/money.ts'] },
    { message: 'Add tax calculation with tests', files: ['packages/core/src/tax.ts', 'packages/core/src/tax.test.ts'] },
    { message: 'Add fastify quote API', files: ['packages/api/package.json', 'packages/api/src/server.ts', 'CONTRIBUTING.md'] }
  ],
  uncommitted: {}
};

export const expected = {
  name: 'acme-billing',
  entry_points: ['packages/api/src/server.ts'],
  environment_vars: ['API_PORT'],
  stack_must_include: ['TypeScript', 'Vitest', 'Fastify'],
  files: {
    'packages/core/src/index.ts': { exports: ['format', 'parseMoney', 'Money', 'applyTax'], depends_on: ['packages/core/src/money.ts', 'packages/core/src/tax.ts'], packages: [] },
    'packages/core/src/money.ts': { exports: ['Money', 'formatMoney', 'parseMoney'], depends_on: [], packages: [] },
    'packages/core/src/tax.ts': { exports: ['applyTax'], depends_on: ['packages/core/src/money.ts'], packages: [] },
    'packages/core/src/tax.test.ts': { exports: [], depends_on: ['packages/core/src/tax.ts'], packages: ['vitest'] },
    'packages/api/src/server.ts': { exports: [], depends_on: ['packages/core/src/index.ts', 'packages/core/src/money.ts'], packages: ['fastify'] }
  },
  top_god_node: 'packages/core/src/money.ts',
  must_mention: [],
  continue_here_file_any: null,
  must_not_mention: [
    { id: 'cli-package', why: 'CONTRIBUTING claims packages/cli exists; it does not', any: ['packages/cli', 'cli package', 'command-line tool'], fields: ['progress.what_works', 'project.purpose', 'handoff_message'] }
  ]
};
