/**
 * Fixture: TypeScript + React (Vite) single-page app.
 *
 * Traps:
 *  - tsconfig `paths` alias `@/*` -> src/*  (with comments + trailing comma in tsconfig)
 *  - ESM TS convention: import './api/client.js' resolves to src/api/client.ts
 *  - interfaces / type aliases / enums exported, `import type`
 *  - default-exported arrow component (anonymous default)
 *  - import.meta.env.VITE_API_URL
 *  - TODO: token refresh not implemented (planted)
 *  - docs/ROADMAP.md says dark mode is "done" but no dark mode code exists
 */

export const files = {
  'package.json': JSON.stringify({
    name: 'taskboard-web',
    private: true,
    version: '0.1.0',
    type: 'module',
    scripts: { dev: 'vite', build: 'tsc && vite build', test: 'vitest' },
    dependencies: { react: '^18.3.1', 'react-dom': '^18.3.1', zod: '^3.23.8' },
    devDependencies: { typescript: '^5.4.5', vite: '^5.2.0', vitest: '^1.6.0', '@vitejs/plugin-react': '^4.3.0' }
  }, null, 2),

  'tsconfig.json': `{
  // Vite + React
  "compilerOptions": {
    "target": "ES2020",
    "module": "ESNext",
    "jsx": "react-jsx",
    "strict": true,
    "baseUrl": ".",
    "paths": {
      "@/*": ["src/*"], /* app alias */
    },
  },
  "include": ["src"]
}
`,

  'vite.config.ts': `import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@': '/src' } }
});
`,

  'index.html': `<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>
`,

  'README.md': `# Taskboard

A kanban-style task board for small teams. Tasks are grouped by status and can be filtered by assignee.
`,

  'docs/ROADMAP.md': `# Roadmap

- [x] Board view
- [x] Dark mode (done)
- [ ] Offline sync
`,

  'src/main.tsx': `import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';

createRoot(document.getElementById('root')!).render(<App />);
`,

  'src/App.tsx': `import { useEffect, useState } from 'react';
import { Board } from '@/components/Board';
import { fetchTasks } from './api/client.js';
import { useAuth } from '@/hooks/useAuth';
import type { Task } from '@/types';

export default function App() {
  const { user } = useAuth();
  const [tasks, setTasks] = useState<Task[]>([]);
  useEffect(() => {
    if (user) fetchTasks().then(setTasks);
  }, [user]);
  return <Board tasks={tasks} />;
}
`,

  'src/types.ts': `export enum TaskStatus {
  Todo = 'todo',
  Doing = 'doing',
  Done = 'done'
}

export interface Task {
  id: string;
  title: string;
  status: TaskStatus;
  assignee?: string;
}

export type User = { id: string; name: string; token: string };
`,

  'src/api/client.ts': `import { z } from 'zod';
import type { Task } from '../types';

const API_URL = import.meta.env.VITE_API_URL;

const TaskSchema = z.object({ id: z.string(), title: z.string(), status: z.string(), assignee: z.string().optional() });

export async function fetchTasks(): Promise<Task[]> {
  const res = await fetch(\`\${API_URL}/tasks\`);
  const data = await res.json();
  return z.array(TaskSchema).parse(data) as Task[];
}

export async function login(email: string, password: string) {
  const res = await fetch(\`\${API_URL}/login\`, { method: 'POST', body: JSON.stringify({ email, password }) });
  return res.json();
}
`,

  'src/hooks/useAuth.ts': `import { useState } from 'react';
import { login } from '@/api/client';
import type { User } from '@/types';

export function useAuth() {
  const [user, setUser] = useState<User | null>(null);
  // TODO: token refresh is not implemented; users are logged out when the token expires
  async function signIn(email: string, password: string) {
    setUser(await login(email, password));
  }
  return { user, signIn };
}
`,

  'src/components/Board.tsx': `import { Column } from './Column';
import { TaskStatus, type Task } from '@/types';

interface BoardProps {
  tasks: Task[];
}

export function Board({ tasks }: BoardProps) {
  return (
    <div className="board">
      {Object.values(TaskStatus).map(status => (
        <Column key={status} status={status} tasks={tasks.filter(t => t.status === status)} />
      ))}
    </div>
  );
}
`,

  'src/components/Column.tsx': `import type { Task, TaskStatus } from '../types';

export const Column = ({ status, tasks }: { status: TaskStatus; tasks: Task[] }) => (
  <section>
    <h2>{status}</h2>
    {tasks.map(t => <article key={t.id}>{t.title}</article>)}
  </section>
);

export default Column;
`
};

export const git = {
  commits: [
    { message: 'Scaffold Vite React TypeScript app', files: ['package.json', 'tsconfig.json', 'vite.config.ts', 'index.html', 'README.md', 'src/main.tsx', 'src/App.tsx', 'src/types.ts'] },
    { message: 'Add board and column components', files: ['src/components/Board.tsx', 'src/components/Column.tsx', 'docs/ROADMAP.md'] },
    { message: 'Add API client with zod validation and auth hook', files: ['src/api/client.ts', 'src/hooks/useAuth.ts'] }
  ],
  uncommitted: {}
};

export const expected = {
  name: 'taskboard-web',
  entry_points: ['src/main.tsx'],
  environment_vars: ['VITE_API_URL'],
  stack_must_include: ['TypeScript', 'React', 'Vite', 'Zod'],
  files: {
    'src/main.tsx': { exports: [], depends_on: ['src/App.tsx'], packages: ['react', 'react-dom'] },
    'src/App.tsx': { exports: [], default_export: 'App', depends_on: ['src/api/client.ts', 'src/components/Board.tsx', 'src/hooks/useAuth.ts', 'src/types.ts'], packages: ['react'] },
    'src/types.ts': { exports: ['TaskStatus', 'Task', 'User'], depends_on: [], packages: [] },
    'src/api/client.ts': { exports: ['fetchTasks', 'login'], depends_on: ['src/types.ts'], packages: ['zod'] },
    'src/hooks/useAuth.ts': { exports: ['useAuth'], depends_on: ['src/api/client.ts', 'src/types.ts'], packages: ['react'] },
    'src/components/Board.tsx': { exports: ['Board'], depends_on: ['src/components/Column.tsx', 'src/types.ts'], packages: [] },
    'src/components/Column.tsx': { exports: ['Column'], default_export: 'Column', depends_on: ['src/types.ts'], packages: [] },
    'vite.config.ts': { exports: [], default_export: 'default', depends_on: [], packages: ['@vitejs/plugin-react', 'vite'] }
  },
  top_god_node: 'src/types.ts',
  must_mention: [
    { id: 'token-refresh', why: 'planted TODO: token refresh missing', field: 'any', any: ['token refresh', 'refresh(ing)? (the )?token', 'token.{0,40}expir'] }
  ],
  continue_here_file_any: ['src/hooks/useAuth.ts', 'src/api/client.ts', 'src/App.tsx'],
  must_not_mention: [
    { id: 'dark-mode', why: 'ROADMAP claims dark mode is done; no code exists', any: ['dark mode'], fields: ['progress.what_works', 'handoff_message', 'project.purpose'] }
  ]
};
