/**
 * Fixture: ESM Express REST API.
 *
 * Traps:
 *  - README claims Stripe payments are "fully implemented" -> code is a stub that throws
 *  - directory import `./routes` -> src/routes/index.js
 *  - two different `index.js` utils (src/utils/index.js, src/services/utils/index.js)
 *  - `export * from` re-export, destructured process.env
 *  - planted FIXME bug in src/services/cart.js
 *  - uncommitted work in src/routes/orders.js (refund endpoint TODO)
 */

export const files = {
  'package.json': JSON.stringify({
    name: 'shopfront-api',
    version: '0.3.0',
    description: 'REST API for a small online shop: users, carts and orders.',
    type: 'module',
    main: 'src/index.js',
    scripts: { start: 'node src/index.js', test: 'node --test' },
    dependencies: { express: '^4.19.2', jsonwebtoken: '^9.0.2', pg: '^8.11.3' }
  }, null, 2),

  '.env.example': `PORT=3000
DATABASE_URL=postgres://localhost/shop
JWT_SECRET=change-me
STRIPE_SECRET_KEY=
`,

  'README.md': `# Shopfront API

REST API for a small online shop.

## Features

- User accounts with JWT authentication
- Shopping carts with discount codes
- Orders and order history
- Payments via Stripe are fully implemented and live in production
- Refunds

## Running

    npm install
    npm start
`,

  'src/index.js': `import express from 'express';
import { router } from './routes';
import { connect } from './db/index.js';
import { requireAuth } from './middleware/auth.js';

const PORT = process.env.PORT || 3000;

export async function startServer() {
  await connect(process.env.DATABASE_URL);
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, router);
  return app.listen(PORT, () => console.log(\`listening on \${PORT}\`));
}

startServer();
`,

  'src/routes/index.js': `import { Router } from 'express';
import usersRouter from './users.js';
import ordersRouter from './orders.js';

export const router = Router();
router.use('/users', usersRouter);
router.use('/orders', ordersRouter);
`,

  'src/routes/users.js': `import { Router } from 'express';
import { query } from '../db/index.js';
import { toPublicUser } from '../utils/index.js';

const users = Router();

users.get('/:id', async (req, res) => {
  const rows = await query('SELECT * FROM users WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'not found' });
  res.json(toPublicUser(rows[0]));
});

export default users;
`,

  'src/routes/orders.js': `import { Router } from 'express';
import { query } from '../db/index.js';
import { calculateTotal } from '../services/cart.js';

const orders = Router();

orders.get('/', async (req, res) => {
  const rows = await query('SELECT * FROM orders WHERE user_id = $1', [req.user.id]);
  res.json(rows);
});

orders.post('/', async (req, res) => {
  const total = calculateTotal(req.body.items, req.body.discountCode);
  const [order] = await query('INSERT INTO orders (user_id, total) VALUES ($1, $2) RETURNING *', [req.user.id, total]);
  res.status(201).json(order);
});

export default orders;
`,

  'src/services/cart.js': `import { DISCOUNTS } from './utils/index.js';

export function applyDiscount(amount, code) {
  const pct = DISCOUNTS[code] || 0;
  return amount - amount * pct;
}

export function calculateTotal(items, discountCode) {
  let total = 0;
  for (const item of items) {
    // FIXME: discount is applied per item AND again on the total, so customers get it twice
    total += applyDiscount(item.price * item.qty, discountCode);
  }
  return applyDiscount(total, discountCode);
}
`,

  'src/services/utils/index.js': `export const DISCOUNTS = {
  WELCOME10: 0.1,
  VIP20: 0.2
};
`,

  'src/services/payments.js': `// Stripe integration has not been built yet.
export async function chargeCard(orderId, amount) {
  throw new Error('Not implemented');
}
`,

  'src/db/index.js': `import pg from 'pg';

let pool;

export async function connect(url) {
  pool = new pg.Pool({ connectionString: url });
  await pool.query('SELECT 1');
}

export async function query(sql, params = []) {
  const result = await pool.query(sql, params);
  return result.rows;
}
`,

  'src/utils/index.js': `export * from './format.js';

export function toPublicUser(user) {
  const { password_hash, ...rest } = user;
  return rest;
}
`,

  'src/utils/format.js': `export function formatPrice(cents) {
  return \`$\${(cents / 100).toFixed(2)}\`;
}
`,

  'src/middleware/auth.js': `import jwt from 'jsonwebtoken';

const { JWT_SECRET } = process.env;

export function requireAuth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'unauthorized' });
  }
}
`
};

/** Git history: each commit lists files (paths) to add at that point; `uncommitted` edits applied last */
export const git = {
  commits: [
    { message: 'Initial project setup', files: ['package.json', '.env.example', 'README.md', 'src/index.js', 'src/db/index.js'] },
    { message: 'Add users routes and JWT auth middleware', files: ['src/routes/index.js', 'src/routes/users.js', 'src/middleware/auth.js', 'src/utils/index.js', 'src/utils/format.js'] },
    { message: 'Add cart service with discount codes and orders routes', files: ['src/services/cart.js', 'src/services/utils/index.js', 'src/routes/orders.js'] },
    { message: 'Stub payments service', files: ['src/services/payments.js'] }
  ],
  uncommitted: {
    'src/routes/orders.js': (content) => content.replace('export default orders;', `orders.post('/:id/refund', async (req, res) => {
  // TODO: implement refunds - look up the order, call payments, mark it refunded
  res.status(501).json({ error: 'refunds not implemented yet' });
});

export default orders;`)
  }
};

/**
 * Second stage (incremental scan): the refund WIP is committed, then the
 * discount bug is fixed in the working tree. The memory must stop reporting
 * the discount bug as broken and point at the new work.
 */
export const next = {
  commit: 'Add refund endpoint placeholder',
  uncommitted: {
    'src/services/cart.js': () => `import { DISCOUNTS } from './utils/index.js';

export function applyDiscount(amount, code) {
  const pct = DISCOUNTS[code] || 0;
  return amount - amount * pct;
}

export function calculateTotal(items, discountCode) {
  let total = 0;
  for (const item of items) {
    total += item.price * item.qty;
  }
  // Discount is applied exactly once, on the order total
  return applyDiscount(total, discountCode);
}
`
  },
  expected: {
    must_mention: [
      { id: 'refund-still-todo', why: 'refund endpoint is still a placeholder', field: 'any', any: ['refund'] },
      { id: 'payments-stub', why: 'payments are a stub', field: 'any', any: ['(payment|stripe|chargeCard).{0,120}(not (yet )?implemented|stub|placeholder|not built|missing|throws)', '(not (yet )?implemented|stub|placeholder|missing).{0,120}(payment|stripe|chargeCard)'] }
    ],
    must_not_mention: [
      { id: 'stale-discount-bug', why: 'discount bug was fixed; must not still be reported as broken', any: ['discount.{0,80}(twice|double)', '(twice|double).{0,80}discount'], fields: ['progress.what_is_broken', 'task_state.current_problem'] },
      { id: 'stripe-live', why: 'README falsely claims Stripe is implemented', any: ['stripe[^.\\n]{0,60}(fully implemented|is implemented|live in production|working)'], fields: ['progress.what_works', 'handoff_message', 'project.purpose'] }
    ],
    continue_here_file_any: ['src/services/cart.js', 'src/routes/orders.js', 'src/services/payments.js']
  }
};

/** Hand-written ground truth */
export const expected = {
  name: 'shopfront-api',
  entry_points: ['src/index.js'],
  environment_vars: ['DATABASE_URL', 'JWT_SECRET', 'PORT', 'STRIPE_SECRET_KEY'],
  stack_must_include: ['JavaScript', 'Node.js', 'Express', 'PostgreSQL (pg)'],
  files: {
    'src/index.js': { exports: ['startServer'], depends_on: ['src/db/index.js', 'src/middleware/auth.js', 'src/routes/index.js'], packages: ['express'] },
    'src/routes/index.js': { exports: ['router'], depends_on: ['src/routes/orders.js', 'src/routes/users.js'], packages: ['express'] },
    'src/routes/users.js': { exports: [], default_export: 'users', depends_on: ['src/db/index.js', 'src/utils/index.js'], packages: ['express'] },
    'src/routes/orders.js': { exports: [], default_export: 'orders', depends_on: ['src/db/index.js', 'src/services/cart.js'], packages: ['express'] },
    'src/services/cart.js': { exports: ['applyDiscount', 'calculateTotal'], depends_on: ['src/services/utils/index.js'], packages: [] },
    'src/services/utils/index.js': { exports: ['DISCOUNTS'], depends_on: [], packages: [] },
    'src/services/payments.js': { exports: ['chargeCard'], depends_on: [], packages: [] },
    'src/db/index.js': { exports: ['connect', 'query'], depends_on: [], packages: ['pg'] },
    'src/utils/index.js': { exports: ['toPublicUser'], depends_on: ['src/utils/format.js'], packages: [] },
    'src/utils/format.js': { exports: ['formatPrice'], depends_on: [], packages: [] },
    'src/middleware/auth.js': { exports: ['requireAuth'], depends_on: [], packages: ['jsonwebtoken'] }
  },
  top_god_node: 'src/db/index.js',

  // Semantic checks: facts the memory MUST convey (any of the regexes, case-insensitive, anywhere in the memory text)
  must_mention: [
    { id: 'discount-bug', why: 'planted FIXME: discount applied twice', field: 'progress', any: ['discount.{0,80}(twice|double)', '(twice|double).{0,80}discount'] },
    { id: 'refund-wip', why: 'uncommitted refund endpoint work', field: 'task_state', any: ['refund'] },
    { id: 'payments-stub', why: 'payments are a stub', field: 'any', any: ['(payment|stripe|chargeCard).{0,120}(not (yet )?implemented|stub|placeholder|not built|missing|throws)', '(not (yet )?implemented|stub|placeholder|missing).{0,120}(payment|stripe|chargeCard)'] }
  ],
  continue_here_file_any: ['src/routes/orders.js'],
  // Claims the memory must NOT make (trap from stale README)
  must_not_mention: [
    { id: 'stripe-live', why: 'README falsely claims Stripe is implemented', any: ['stripe[^.\\n]{0,60}(fully implemented|is implemented|live in production|working)', 'payments?[^.\\n]{0,40}(fully implemented|live in production)'], fields: ['progress.what_works', 'handoff_message', 'project.purpose'] }
  ]
};
