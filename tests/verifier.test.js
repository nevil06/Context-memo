import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { scanProject } from '../src/utils/scanner.js';
import { buildKnowledgeGraphV2 } from '../src/utils/graphBuilderV2.js';
import { computeProjectFacts, detectStubs } from '../src/analysis/projectFacts.js';
import { MemoryVerifier } from '../src/verification/memoryVerifier.js';
import { corpusFromFiles } from '../src/analysis/memoryBuilder.js';
import { materialiseFixture } from './helpers/project.js';

let v;
let facts;

before(async () => {
  const { dir } = await materialiseFixture('node-api-esm');
  const files = await scanProject(false, dir);
  const graph = await buildKnowledgeGraphV2(dir, files.code, { allFiles: files.all, saveRegistry: false });
  facts = computeProjectFacts(dir, files, graph);
  v = new MemoryVerifier(graph, files.all, facts, corpusFromFiles(files));
});

const ok = (text, opts) => assert.deepEqual(v.verifyText(text, opts).invalid, [], `expected valid: ${text}`);
const bad = (text, opts) => assert.notDeepEqual(v.verifyText(text, opts).invalid, [], `expected invalid: ${text}`);

describe('stub detection', () => {
  test('finds chargeCard() and nothing else in the fixture', () => {
    assert.deepEqual(facts.stubs.map(s => `${s.file}:${s.function}`), ['src/services/payments.js:chargeCard']);
  });
  test('language coverage', () => {
    const files = { code: [
      { path: 'a.py', fullContent: 'def refund(order):\n    """Refund an order."""\n    raise NotImplementedError\n\ndef ok():\n    return 1\n' },
      { path: 'b.go', fullContent: 'package x\n\nfunc Sync() error {\n\tpanic("not implemented")\n}\n' },
      { path: 'c.rs', fullContent: 'fn export_csv() {\n    todo!()\n}\n' },
      { path: 'd.ts', fullContent: 'export const send = async (x: number) => {\n  throw new Error("TODO: not implemented");\n};\n' },
      { path: 'e.js', fullContent: 'function real() {\n  const a = 1;\n  const b = 2;\n  doThings(a, b);\n  throw new Error("not implemented for legacy mode");\n}\n' }
    ] };
    const got = detectStubs(files, { nodes: [] }).map(s => `${s.file}:${s.function}`);
    assert.deepEqual(got, ['a.py:refund', 'b.go:Sync', 'c.rs:export_csv', 'd.ts:send'], 'a real function that throws in one branch is not a stub');
  });
  test('abstract methods, unsupported operations, overridden methods and tests are not stubs', () => {
    const files = { code: [
      // Django-style abstract method (multi-line message)
      { path: 'base.py', fullContent: 'class ListFilter:\n    def has_output(self):\n        raise NotImplementedError(\n            "subclasses of ListFilter must provide a has_output() method"\n        )\n' },
      // intentionally unsupported operation
      { path: 'anon.py', fullContent: 'class AnonymousUser:\n    def save(self):\n        raise NotImplementedError("Django doesn\'t provide a DB representation for AnonymousUser.")\n' },
      // python @abstractmethod
      { path: 'abc_base.py', fullContent: 'from abc import abstractmethod\nclass Store:\n    @abstractmethod\n    def put(self, k):\n        raise NotImplementedError\n' },
      // method overridden elsewhere in the project (polymorphism)
      { path: 'shape.js', fullContent: 'class Shape {\n  area() {\n    throw new Error("not implemented");\n  }\n}\n' },
      { path: 'square.js', fullContent: 'class Square extends Shape {\n  area() {\n    return this.s * this.s;\n  }\n}\n' },
      // TypeScript abstract
      { path: 'repo.ts', fullContent: 'export abstract class Repo {\n  abstract find(id: string): Promise<unknown>;\n  load(): void {\n    throw new Error("abstract: not implemented");\n  }\n}\n' },
      // a test double
      { path: 'test/client.spec.ts', fullContent: 'function unwrap() {\n  throw new Error("not implemented");\n}\n' },
      // a real stub survives
      { path: 'export.py', fullContent: 'def export_csv(rows):\n    raise NotImplementedError("CSV export is not implemented yet")\n' }
    ] };
    const graph = { nodes: [
      { file: 'shape.js', functions: [], classes: [{ name: 'Shape', methods: [{ name: 'area', line: 2 }] }] },
      { file: 'square.js', functions: [], classes: [{ name: 'Square', methods: [{ name: 'area', line: 2 }] }] }
    ] };
    const got = detectStubs(files, graph).map(s => `${s.file}:${s.function}`);
    assert.deepEqual(got, ['export.py:export_csv']);
  });
});

describe('references in prose', () => {
  test('real files, functions and identifiers pass', () => {
    ok('calculateTotal() in src/services/cart.js applies the discount twice.');
    ok('requireAuth verifies the JWT using JWT_SECRET.');
    ok('The router mounts usersRouter and ordersRouter.');
    ok('Built with Express, PostgreSQL and JavaScript on Node.js.');
  });
  test('hallucinated files, functions and identifiers fail', () => {
    bad('Sessions are cached in src/cache/sessionCache.js.');
    bad('validateCartItems() sanitizes payloads.');
    bad('The ordersController handles refunds.');
    bad('Set REDIS_URL to enable caching.');
    bad('Payments use the stripe_client module.');
  });
  test('doc-only function names are rejected, doc product names are allowed', () => {
    bad('Refunds go through processRefund.');
    ok('Shopfront API exposes users and orders.');
  });
  test('path auto-fix keeps unique suffix matches', () => {
    const { text, invalid } = v.verifyText('See routes/users.js for profiles.');
    assert.deepEqual(invalid, []);
    assert.match(text, /src\/routes\/users\.js/);
  });
});

describe('counts', () => {
  test('only real counts survive', () => {
    ok(`The project has ${facts.dependencies.runtime.length} runtime dependencies.`);
    ok('src/db/index.js is imported by 3 files.');
    bad('The project has 42 files.');
    bad('It uses 17 packages.');
  });
});

describe('stubs in positive claims', () => {
  test('a stub may not be described as working', () => {
    bad('Card payments work via chargeCard().', { positive: true });
    bad('Stripe checkout is implemented in src/services/payments.js.', { positive: true });
    ok('chargeCard() in src/services/payments.js is a stub that throws.', { positive: true });
    ok('Card payments via chargeCard() are not implemented yet.', { positive: true });
    // negative fields may mention stubs freely
    ok('chargeCard() needs a real Stripe integration.');
  });
});

describe('endpoints / services / models', () => {
  test('endpoints: path + method must exist (across mounted routers)', () => {
    const out = v.verifyEndpoints([
      'GET /api/users/:id - fetch a user (src/routes/users.js)',
      'POST /api/orders - create an order (src/routes/orders.js)',
      'GET /api/orders - list orders',
      'POST /api/orders/:id/refund - refund placeholder (src/routes/orders.js)',
      'DELETE /api/users/:id - delete a user',
      'GET /api/products - list products',
      'GET /health - health check',
      'Users can be fetched'
    ]);
    assert.deepEqual(out, [
      'GET /api/users/:id - fetch a user (src/routes/users.js)',
      'POST /api/orders - create an order (src/routes/orders.js)',
      'GET /api/orders - list orders',
      'POST /api/orders/:id/refund - refund placeholder (src/routes/orders.js)'
    ]);
  });
  test('services must be grounded in code/config/deps/env', () => {
    const out = v.verifyServices([
      'PostgreSQL via pg (src/db/index.js)',
      'Redis cache for sessions',
      'Twilio SMS notifications',
      'Stripe payments (src/services/payments.js)',
      'Stripe (not yet implemented; STRIPE_SECRET_KEY reserved)'
    ]);
    assert.deepEqual(out, ['PostgreSQL via pg (src/db/index.js)', 'Stripe (not yet implemented; STRIPE_SECRET_KEY reserved)']);
  });
  test('data models must exist in code', () => {
    const out = v.verifyModels(['users table - accounts (src/db/index.js)', 'Invoice - billing record', 'DISCOUNTS - discount codes map (src/services/utils/index.js)']);
    assert.deepEqual(out, ['users table - accounts (src/db/index.js)', 'DISCOUNTS - discount codes map (src/services/utils/index.js)']);
  });
});

describe('continue_here', () => {
  test('non-existent location is cleared, real one kept', () => {
    const graph = { nodes: [...v.symbolsByFile.keys()].map(file => ({ file, loc: 50 })) };
    assert.equal(v.verifyContinueHere({ file: 'src/services/cart.js', location: 'calculateTotal', instruction: 'Fix it.' }, graph).location, 'calculateTotal');
    assert.equal(v.verifyContinueHere({ file: 'src/services/cart.js', location: 'refundOrder', instruction: 'x' }, graph).location, '');
    assert.equal(v.verifyContinueHere({ file: 'src/nope.js', location: 'x', instruction: 'x' }, graph).file, '');
  });
});

describe('technology claims', () => {
  test('a named technology must be referenced by the project', () => {
    bad('Sessions are stored in Redis.');
    bad('Data access uses Prisma ORM.');
    bad('Events are published to Kafka.');
    ok('Data is stored in PostgreSQL through pg.');
    ok('JWT tokens are verified with jsonwebtoken.');
    ok('The project does not use Redis.');
    ok('Stripe payments are planned but not implemented.');
  });
  test('unknown file extensions are still checked', () => {
    bad('Models are defined in schema.prisma.');
    bad('The schema lives in api/schema.graphql.');
    ok('Configuration examples are in .env.example.');
  });
});

describe('product names vs code identifiers', () => {
  test('PascalCase product names are accepted case-insensitively; camelCase functions are not', () => {
    ok('Request bodies can be MessagePack encoded.');
    ok('Code is hosted on GitHub.');
    bad('Refunds are handled by refundOrder.');
    bad('The ShippingService computes rates.');
  });
});
