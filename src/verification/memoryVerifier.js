/**
 * Memory verifier.
 *
 * Checks every concrete reference the AI makes (file paths, function/class
 * names) against the real project and:
 *  - fixes references that unambiguously identify a real file (unique basename)
 *  - removes list items / prose sentences whose references cannot be verified
 *  - validates continue_here (file must exist; location must exist in that file)
 * and returns a report of what was checked, fixed and removed.
 */

import path from 'path';

const posix = path.posix;

const FILE_EXT = '(?:m?[jt]sx?|cjs|cts|mts|pyi?|go|rs|java|kts?|rb|php|cs|cpp|cc|cxx|c|h|hpp|swift|dart|scala|vue|svelte|astro|sh|bash|zsh|ps1|psm1|json|jsonc|ya?ml|toml|md|mdx|rst|txt|html?|css|scss|sass|less|sql|lock|env|example|gradle|xml|ini|cfg|conf|bat|cmd|prisma|graphql|gql|proto|tf|tfvars|hcl|csv|tsv|ipynb|lua|pl|ex|exs|erl|zig|nim|clj|cljs|fsx?|vb|cmake|mk|properties|plist|svg|png|jpe?g|gif|webp|ico|pdf|db|sqlite3?|wasm|dockerfile|sol|r|jl|hs|ml|elm|tsbuildinfo)';
// Path-like tokens: optional dirs + name + extension, or dir/dir/name without extension
const FILE_RE = new RegExp(`(?<![\\w@/.:-])((?:\\.{1,2}/)?(?:[\\w.-]+/)*[\\w.-]*\\.${FILE_EXT})(?::\\d+(?::\\d+)?)?(?![\\w/])`, 'g');
const DIR_PATH_RE = /(?<![\w@/.:-])((?:[\w-]+\/){1,}[\w-]+)\/?(?![\w./(-])/g;
const CALL_RE = /(?<![\w$.])((?:[A-Za-z_$][\w$]*\.)?[A-Za-z_$][\w$]*)\(\)?/g;
const BACKTICK_RE = /`([^`\n]{1,80})`/g;

// Globals / builtins / very common library calls that are not project symbols
const KNOWN_GLOBALS = new Set(('require import fetch setTimeout setInterval clearTimeout parseInt parseFloat print len range ' +
  'open isinstance super console log error warn JSON parse stringify Object keys values entries Array Promise all ' +
  'Math Date now map filter reduce forEach push pop slice join split replace match test exec then catch finally ' +
  'resolve reject toString includes startsWith endsWith trim async await main getenv environ get dump load loads dumps ' +
  'readFile writeFile readFileSync writeFileSync existsSync mkdir readdir stat execSync spawn exec execFile ' +
  'useState useEffect useMemo useCallback useRef useContext useReducer render listen use route app express Router ' +
  'self cls init __init__ __main__ __name__ str int dict list set tuple bool float type dir vars sorted enumerate zip ' +
  'describe it expect beforeEach afterEach beforeAll afterAll assert strictEqual deepEqual equal ok jest vi').split(/\s+/));

// Technology names that look like file names ("Node.js") but are not file references
const TECH_NAMES = new Set(['node', 'next', 'nuxt', 'vue', 'react', 'express', 'nest', 'three', 'd3', 'chart', 'ember',
  'backbone', 'angular', 'socket', 'p5', 'anime', 'moment', 'day', 'pdf', 'video', 'ml5', 'brain', 'tensorflow', 'solid',
  'alpine', 'preact', 'deno', 'bun', 'electron', 'gatsby', 'remix', 'svelte', 'meteor', 'knockout', 'handlebars',
  'mustache', 'phaser', 'pixi', 'leaflet', 'mapbox', 'commander', 'immutable', 'lodash', 'underscore', 'jquery', 'require',
  'ts-node', 'web3', 'ethers', 'zod', 'chai', 'sinon', 'cheerio', 'puppeteer', 'playwright', 'vite', 'esbuild']);

export function isTechName(token) {
  if (token.includes('/')) return false;
  const m = token.match(/^([\w-]+)\.(js|io|ts)$/i);
  return !!m && TECH_NAMES.has(m[1].toLowerCase());
}

const NEW_FILE_CONTEXT = /\b(create|creating|add(?:ing)? (?:a )?new|new (?:file|module)|missing|does not exist|doesn't exist|do not exist|not exist|non-?existent|not found|absent|unresolved|broken import)\b/i;

const SENTENCE_SPLIT = /(?<=[.!?])\s+(?=[A-Z0-9`"'(\[])/;

// Mixed-case technology / product names that are not project identifiers
const TECH_IDENTS = new Set(('JavaScript TypeScript CoffeeScript ActionScript GitHub GitLab BitBucket PostgreSQL MySQL MongoDB SQLite NoSQL ' +
  'GraphQL OpenAI DeepSeek FastAPI NestJS NextJS NodeJS NuxtJS VueJS ReactJS ExpressJS PyTorch TensorFlow NumPy SciPy ' +
  'WebSocket WebSockets OAuth OAuth2 iOS macOS iPadOS watchOS tvOS iPhone iPad DevOps PowerShell VSCode IntelliJ LangChain ' +
  'LlamaIndex HuggingFace CommonJS ESModule ESModules JSDoc PyPI RxJS WebAssembly DynamoDB BigQuery CloudFlare Cloudflare ' +
  'DigitalOcean YouTube LinkedIn WordPress PayPal SendGrid MailChimp OpenAPI AsyncIO SQLAlchemy MariaDB CouchDB ' +
  'ElasticSearch Elasticsearch RabbitMQ ZeroMQ SvelteKit SolidJS TailwindCSS ChatGPT JetBrains AppKit UIKit SwiftUI ' +
  'CocoaPods WebKit WebGL WebRTC JSON5 YAML ReDoc SwaggerUI NPM npm PnPM pnpm GoLang Golang PHPUnit JUnit PyTest ' +
  'MkDocs DocC GitHubActions CircleCI TravisCI AppVeyor OpenTelemetry OpenID OpenSearch ClickHouse TimescaleDB ' +
  'CockroachDB PlanetScale FireStore Firestore FireBase GoogleCloud AzureDevOps CloudWatch CloudFormation ' +
  'LiveView PubSub GitOps MLOps DataFrame DataFrames NoSQLDB IndexedDB LocalStorage localStorage sessionStorage ' +
  'JupyterLab IPython CPython PyPy LuaJIT WebView WebViews ReactNative MacBook ArgoCD KeyCloak Keycloak ' +
  'TypeORM MikroORM PrismaORM DrizzleORM SemVer semver JavaDoc TSDoc ESLint TSLint TSConfig StyleLint ' +
  'GPT4 OpenRouter AutoGen CrewAI LlamaCpp vLLM ONNX OnnxRuntime CUDA cuDNN ROCm WebGPU MessagePack MsgPack ProtoBuf Protobuf FlatBuffers CapnProto HashiCorp SQLServer MSSQL ' +
  'HTTP2 HTTP3 QUIC gRPC WebHooks Webhooks GitHubApp').split(/\s+/).map(s => s.toLowerCase()));

const IDENT_TOKEN_RE = /(?<![\w$@/\\.:-])[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?![\w$/\\-])/g;
const isCodeLike = (t) => t.length >= 3 && (/[a-z][A-Z]/.test(t) || /^[A-Z][a-z0-9]+[A-Z]/.test(t) || /[A-Za-z0-9]_[A-Za-z0-9]/.test(t));

const COUNT_RE = /\b(\d{1,6})\s+(?:(?:internal|external|runtime|dev|npm|code|source|test|python|go|javascript|typescript|project|other|local|direct|third-party|unique)\s+)?(files?|modules?|dependencies|dependency|packages?|test files?)\b/gi;

// Claims that a placeholder works: a stub may only be mentioned as missing/incomplete
const STUB_NEGATION = /\b(stub|stubbed|placeholder|not (?:yet )?implemented|unimplemented|not implemented|throws?|todo|missing|incomplete|unfinished|pending|does not|doesn't|cannot|can't|fails?|broken|lacks?|without|not functional|not working|not wired|skeleton|scaffold)\b/i;

const MODEL_STOPWORDS = new Set(('table tables model models schema schemas record records entity entities object objects type types class classes ' +
  'struct structs interface interfaces collection collections document documents the and for with from data row rows field fields').split(/s+/));

// Well-known technologies: naming one that the project never references is a hallucination.
// [label regex (matched in prose), aliases (any one must occur in code/config/dependencies)]
const TECH_CLAIMS = [
  [/\bredis\b/i, ['redis', 'ioredis']], [/\bmongo(?:db)?\b|\bmongoose\b/i, ['mongo', 'mongodb', 'mongoose', 'pymongo']],
  [/\bpostgres(?:ql)?\b/i, ['postgres', 'postgresql', 'pg', 'psycopg', 'psycopg2', 'pgx', 'asyncpg']], [/\bmysql\b|\bmariadb\b/i, ['mysql', 'mysql2', 'mariadb', 'pymysql']],
  [/\bsqlite\b/i, ['sqlite', 'sqlite3', 'better-sqlite3']], [/\bprisma\b/i, ['prisma']], [/\bsequelize\b/i, ['sequelize']],
  [/\btypeorm\b/i, ['typeorm']], [/\bdrizzle\b/i, ['drizzle', 'drizzle-orm']], [/\bknex\b/i, ['knex']], [/\bsqlalchemy\b/i, ['sqlalchemy']],
  [/\bkafka\b/i, ['kafka', 'kafkajs']], [/\brabbitmq\b|\bamqp\b/i, ['rabbitmq', 'amqp', 'amqplib', 'pika']], [/\belastic ?search\b/i, ['elasticsearch', 'elastic']],
  [/\bdocker\b/i, ['docker', 'dockerfile', 'compose']], [/\bkubernetes\b|\bk8s\b|\bhelm\b/i, ['kubernetes', 'k8s', 'kubectl', 'helm']],
  [/\bgraphql\b|\bapollo\b/i, ['graphql', 'apollo', 'gql']], [/\bgrpc\b|\bprotobuf\b/i, ['grpc', 'protobuf', 'proto']],
  [/\bstripe\b/i, ['stripe']], [/\btwilio\b/i, ['twilio']], [/\bsendgrid\b/i, ['sendgrid']], [/\bmailgun\b/i, ['mailgun']],
  [/\bfirebase\b|\bfirestore\b/i, ['firebase', 'firestore']], [/\bsupabase\b/i, ['supabase']], [/\bdynamodb\b/i, ['dynamodb', 'dynamo']],
  [/\b(?:aws|amazon s3|s3 bucket|lambda function)\b/i, ['aws', 's3', 'boto3', 'lambda', 'aws-sdk']], [/\bazure\b/i, ['azure']],
  [/\bopenai\b|\bchatgpt\b|\bgpt-[345]/i, ['openai', 'gpt']], [/\banthropic\b|\bclaude\b/i, ['anthropic', 'claude']], [/\bgemini\b/i, ['gemini', 'generativelanguage', 'genai']],
  [/\bollama\b/i, ['ollama']], [/\blangchain\b/i, ['langchain']], [/\bpinecone\b/i, ['pinecone']], [/\bcelery\b/i, ['celery']],
  [/\bnginx\b/i, ['nginx']], [/\bterraform\b/i, ['terraform']], [/\bsentry\b/i, ['sentry']], [/\bdatadog\b/i, ['datadog']],
  [/\bprometheus\b/i, ['prometheus']], [/\bgrafana\b/i, ['grafana']], [/\bmemcached?\b/i, ['memcache', 'memcached']], [/\bcassandra\b/i, ['cassandra']],
  [/\bneo4j\b/i, ['neo4j']], [/\bsocket\.io\b|\bwebsockets?\b/i, ['socket.io', 'websocket', 'websockets', 'ws']],
  [/\bReact\b/, ['react']], [/\bvue(?:\.js)?\b/i, ['vue']], [/\bangular\b/i, ['angular']], [/\bsvelte(?:kit)?\b/i, ['svelte']],
  [/\bnext\.?js\b/i, ['next']], [/\bnuxt\b/i, ['nuxt']], [/\bdjango\b/i, ['django']], [/\bflask\b/i, ['flask']], [/\bfastapi\b/i, ['fastapi']],
  [/\bExpress(?:\.js)?\b/, ['express']], [/\bfastify\b/i, ['fastify']], [/\bnestjs\b/i, ['nestjs', '@nestjs']], [/\blaravel\b/i, ['laravel']],
  [/\btailwind(?:css)?\b/i, ['tailwind', 'tailwindcss']], [/\bjest\b/i, ['jest']], [/\bvitest\b/i, ['vitest']], [/\bmocha\b/i, ['mocha']],
  [/\bpytest\b/i, ['pytest']], [/\bcypress\b/i, ['cypress']], [/\bplaywright\b/i, ['playwright']], [/\bwebpack\b/i, ['webpack']], [/\bvite\b/i, ['vite']],
  [/\bjwt\b|\bjson web tokens?\b/i, ['jwt', 'jsonwebtoken', 'pyjwt', 'jose']], [/\boauth2?\b/i, ['oauth', 'oauth2', 'passport']]
];
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const ABSENCE =/\b(no|not|without|never|missing|lacks?|absent|instead of|rather than|planned|plans? to|could|consider|future|todo|unused|does not|doesn't|isn't|aren't)\b/i;

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'ALL', 'ANY'];

const SERVICE_STOPWORDS = new Set(('api apis the and for via with service services database databases db server servers client clients http https ' +
  'external call calls called used uses using use data storage store stores from into through sdk rest restful endpoint endpoints json auth ' +
  'authentication authorization user users file files local remote request requests response responses provider providers platform ' +
  'third party third-party cloud web app application applications backend frontend system systems integration integrations library libraries ' +
  'access accessing via read reads write writes fetch fetches fetching send sends sending queue queues cache caching key keys model models ' +
  'llm ai generative language network networking instance hosted host self via over its their this that which each all any for of to in on by ' +
  'as at an a or is are be not no its it payments payment email emails sms message messages messaging').split(/\s+/));

export class MemoryVerifier {
  /**
   * @param {Object} graph - knowledge graph (nodes with exports/functions/classes)
   * @param {string[]} allFiles - every project file (POSIX relative)
   * @param {Object} facts - deterministic project facts
   * @param {{code?: Object<string,string>, config?: Object<string,string>, docs?: Object<string,string>}} corpus
   *        file contents by path, used to check identifiers, endpoints and services
   */
  constructor(graph, allFiles, facts = {}, corpus = {}) {
    this.files = new Set(allFiles);
    this.dirs = new Set();
    for (const f of allFiles) {
      const parts = f.split('/');
      for (let i = 1; i < parts.length; i++) this.dirs.add(parts.slice(0, i).join('/'));
    }
    this.byBasename = new Map();
    for (const f of allFiles) {
      const b = posix.basename(f).toLowerCase();
      if (!this.byBasename.has(b)) this.byBasename.set(b, []);
      this.byBasename.get(b).push(f);
    }

    this.symbols = new Set();
    this.symbolsByFile = new Map();
    for (const node of graph.nodes) {
      const s = new Set();
      node.exports?.forEach(n => s.add(n));
      node.functions?.forEach(f => s.add(f.name));
      node.classes?.forEach(c => {
        s.add(c.name);
        c.methods?.forEach(m => m.name && s.add(String(m.name).replace(/^#/, '')));
      });
      node.interfaces?.forEach(n => s.add(n));
      node.types?.forEach(n => s.add(n));
      this.symbolsByFile.set(node.file, s);
      s.forEach(n => this.symbols.add(n));
      // module/file names are legitimate references too (e.g. "scanner")
      this.symbols.add(posix.basename(node.file, posix.extname(node.file)));
    }
    // Registry-level variables (top-level consts) count as symbols too
    if (graph.registry?.symbols) {
      for (const sym of Object.values(graph.registry.symbols)) {
        sym.variables?.forEach(v => this.symbols.add(v.name));
      }
    }
    this.packages = new Set([
      ...(facts.dependencies?.runtime || []), ...(facts.dependencies?.dev || []),
      ...graph.edges.filter(e => e.kind !== 'internal').map(e => e.to)
    ].map(p => p.toLowerCase()));
    // Import targets that do not exist: talking about them ("lib/cache.js is missing") is accurate
    this.missingTargets = new Set();
    for (const e of graph.edges) {
      if (e.kind !== 'unresolved') continue;
      const t = String(e.to).replace(/^\.\//, '');
      this.missingTargets.add(t.toLowerCase());
      this.missingTargets.add(t.replace(/\.[^./]+$/, '').toLowerCase());
    }
    this.envVars = new Set((facts.environment_vars || []).map(e => e.name));
    this.scripts = new Set(Object.keys(facts.scripts || {}));

    // ---- corpus: every identifier that occurs in code / config (and docs) ----
    this.codeByFile = new Map(Object.entries(corpus.code || {}));
    const codeAndConfig = [...this.codeByFile.values(), ...Object.values(corpus.config || {})].join('\n');
    this.codeText = codeAndConfig;
    this.codeTextLower = codeAndConfig.toLowerCase();
    this.corpusIdents = new Set(codeAndConfig.match(/[A-Za-z_$][\w$]*/g) || []);
    // every word of the project, lowercased ("GitHub" ~ github, "OAuth" ~ oauth)
    this.lowerWords = new Set((codeAndConfig + '\n' + Object.values(corpus.docs || {}).join('\n')).toLowerCase().match(/[a-z0-9]+/g) || []);
    this.docIdents = new Set(Object.values(corpus.docs || {}).join('\n').match(/[A-Za-z_$][\w$]*/g) || []);
    this.hasCorpus = this.codeByFile.size > 0;
    this.techWords = new Set([...TECH_IDENTS, ...(facts.stack || []).flatMap(s => String(s).toLowerCase().split(/[^a-z0-9.+#-]+/))]);

    // ---- numbers the memory may legitimately state -----------------------
    const counts = new Set();
    const addCount = (n) => Number.isFinite(n) && counts.add(n);
    addCount(graph.stats?.totalFiles); addCount(graph.stats?.parsedFiles); addCount(graph.stats?.totalConnections);
    addCount(graph.stats?.externalPackages); addCount(graph.stats?.unresolvedImports);
    addCount(allFiles.length); addCount(facts.test_files);
    addCount(facts.dependencies?.runtime?.length); addCount(facts.dependencies?.dev?.length);
    addCount((facts.dependencies?.runtime?.length || 0) + (facts.dependencies?.dev?.length || 0));
    for (const l of facts.languages || []) addCount(l.files);
    for (const node of graph.nodes) {
      addCount(node.dependsOn?.length); addCount(node.importedBy?.length);
      addCount(new Set([...(node.dependsOn || []), ...(node.importedBy || [])]).size);
      addCount(new Set(node.imports?.filter(i => i.resolution === 'external').map(i => i.source)).size);
      addCount(node.imports?.length);
    }
    for (const g of graph.godNodes || []) { addCount(g.connections); addCount(g.incoming); addCount(g.outgoing); }
    this.knownCounts = counts;

    // ---- stubs -----------------------------------------------------------
    this.stubs = facts.stubs || [];
    this.stubNames = new Set(this.stubs.map(s => s.function));
    // files where every exported function is a stub
    this.stubFiles = new Set();
    for (const node of graph.nodes) {
      const stubbed = new Set(this.stubs.filter(s => s.file === node.file).map(s => s.function));
      if (!stubbed.size) continue;
      const exported = (node.exports || []).filter(e => node.functions?.some(f => f.name === e) || node.classes?.some(c => c.name === e));
      if (exported.length && exported.every(e => stubbed.has(e))) this.stubFiles.add(node.file);
    }

    this.dependsOn = new Map(graph.nodes.map(n => [n.file, n.dependsOn || []]));

    this.report = { checked: 0, valid: 0, fixed: [], removed: [], cleared: [] };
  }

  /** Is any alias of a technology referenced in code, config or dependencies? */
  techPresent(aliases) {
    return aliases.some(a => this.packages.has(a) || [...this.packages].some(p => p.split(/[/@.-]/).includes(a)) ||
      new RegExp(`(?<![a-z0-9])${escapeRe(a)}(?![a-z0-9])`).test(this.codeTextLower) ||
      [...this.files].some(f => f.toLowerCase().split(/[/.]/).includes(a)));
  }

  /** An identifier the AI wrote in prose: does it exist in the project? */
  identifierExists(token) {
    if (this.symbols.has(token) || this.envVars.has(token) || this.scripts.has(token)) return true;
    if (this.packages.has(token.toLowerCase()) || this.techWords.has(token.toLowerCase())) return true;
    if (this.corpusIdents.has(token)) return true;
    // Product names from the docs (PascalCase, no underscore) are allowed; doc-only function names are not
    if (/^[A-Z][A-Za-z0-9]*$/.test(token) && this.docIdents.has(token)) return true;
    // Product-style PascalCase names (not function-style camelCase) may differ in case from the project text
    if (/^[A-Z][A-Za-z0-9]*$/.test(token) && this.lowerWords.has(token.toLowerCase())) return true;
    return false;
  }

  // ---------------------------------------------------------------- refs ---

  /** Resolve a path-like token. Returns {status: 'valid'|'fixed'|'invalid'|'ignore', path} */
  checkPath(raw) {
    let p = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/:\d+(:\d+)?$/, '').replace(/[),.;:]+$/, '');
    if (!p || /^https?:/.test(p)) return { status: 'ignore' };
    // scoped / plain package names and URLs are not file references
    if (this.packages.has(p.toLowerCase())) return { status: 'ignore' };
    if (/^[\w-]+\.(com|org|io|dev|net|ai)(\/|$)/i.test(p)) return { status: 'ignore' };
    if (this.files.has(p) || this.dirs.has(p.replace(/\/$/, ''))) return { status: 'valid', path: p };
    if (isTechName(p) && !(this.byBasename.get(p.toLowerCase()) || []).length) return { status: 'ignore' };
    // process.env / import.meta.env and similar are code, not files
    if (/(^|\.)env$/i.test(p) && !p.startsWith('.') && !p.includes('/')) return { status: 'ignore' };
    if (this.missingTargets.has(p.toLowerCase()) || this.missingTargets.has(p.replace(/\.[^./]+$/, '').toLowerCase())) {
      return { status: 'missing-target', path: p };
    }
    // Config/home paths like ~/.recall/config.json or /etc/... are not project files
    if (raw.startsWith('~') || raw.startsWith('/')) return { status: 'ignore' };
    const candidates = this.byBasename.get(posix.basename(p).toLowerCase()) || [];
    if (candidates.length === 1) {
      // Only "fix" if the given directory part is consistent with the real path
      const real = candidates[0];
      const dir = posix.dirname(p);
      if (dir === '.' || real.toLowerCase().includes(dir.toLowerCase()) || real.split('/').length === 1) {
        return { status: 'fixed', path: real };
      }
    }
    if (candidates.length > 1) {
      // A suffix match such as "commands/scan.js" -> "src/commands/scan.js"
      const suffix = candidates.filter(c => c.toLowerCase().endsWith('/' + p.toLowerCase()));
      if (suffix.length === 1) return { status: 'fixed', path: suffix[0] };
    }
    return { status: 'invalid', path: p };
  }

  /** Check a symbol-like token. Returns 'valid' | 'invalid' | 'ignore' */
  checkSymbol(token) {
    const t = token.replace(/\(\)?$/, '');
    if (!/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(t)) return 'ignore';
    const parts = t.split('.');
    const last = parts[parts.length - 1];
    const first = parts[0];
    if (KNOWN_GLOBALS.has(last) && parts.length === 1) return 'ignore';
    if (this.symbols.has(last) || this.symbols.has(t)) return 'valid';
    if (parts.length > 1 && (KNOWN_GLOBALS.has(first) || this.packages.has(first.toLowerCase()))) return 'ignore';
    if (this.envVars.has(t) || this.packages.has(t.toLowerCase()) || this.scripts.has(t)) return 'valid';
    if (KNOWN_GLOBALS.has(last)) return 'ignore';
    return 'invalid';
  }

  /**
   * Find and verify references in a text.
   * @returns {{text: string, invalid: string[]}} text with fixable paths rewritten
   */
  verifyText(text, opts = {}) {
    if (typeof text !== 'string' || !text) return { text, invalid: [] };
    const invalid = [];
    let out = text;

    // A sentence that explicitly talks about a file NOT existing yet ("create lib/cache.js",
    // "lib/cache.js is missing") may legitimately name a non-existent path.
    const aboutNewFile = NEW_FILE_CONTEXT.test(text);

    // File paths
    const replacements = [];
    for (const m of text.matchAll(FILE_RE)) {
      const token = m[1];
      const res = this.checkPath(token);
      if (res.status === 'ignore') continue;
      this.report.checked++;
      if (res.status === 'valid' || res.status === 'missing-target') this.report.valid++;
      else if (res.status === 'fixed') {
        this.report.valid++;
        this.report.fixed.push({ from: token, to: res.path });
        replacements.push([token, res.path]);
      } else if (aboutNewFile) this.report.valid++;
      else invalid.push(token);
    }
    // Directory-style paths without extension (src/foo/bar)
    for (const m of text.matchAll(DIR_PATH_RE)) {
      const token = m[1];
      if (FILE_RE.test(token)) { FILE_RE.lastIndex = 0; continue; }
      FILE_RE.lastIndex = 0;
      const top = token.split('/')[0];
      // Only treat as a project path when it starts with a real top-level dir
      if (!this.dirs.has(top)) continue;
      if (/\s/.test(token)) continue;
      this.report.checked++;
      if (this.dirs.has(token) || this.files.has(token) || this.missingTargets.has(token.toLowerCase()) || aboutNewFile) this.report.valid++;
      else {
        // maybe an extensionless module path: src/utils/scanner -> src/utils/scanner.js
        const hit = [...this.files].find(f => f.startsWith(token + '.') && !f.slice(token.length + 1).includes('/'));
        if (hit) this.report.valid++;
        else invalid.push(token);
      }
    }
    for (const [from, to] of replacements) {
      if (from !== to) out = out.split(from).join(to);
    }

    // Function-call style symbols: foo(), Foo.bar()
    const seen = new Set();
    for (const m of text.matchAll(CALL_RE)) {
      const token = m[1];
      if (seen.has(token)) continue;
      seen.add(token);
      // ignore prose like "e.g(" or words followed by parenthetical remarks: require "()" directly
      if (!text.slice(m.index + token.length).startsWith('()') && !/[a-z][A-Z]|_/.test(token)) continue;
      const r = this.checkSymbol(token);
      if (r === 'ignore') continue;
      this.report.checked++;
      if (r === 'valid') this.report.valid++;
      else invalid.push(token + '()');
    }
    // Backticked identifiers that look like code (camelCase, PascalCase, snake_case)
    for (const m of text.matchAll(BACKTICK_RE)) {
      const token = m[1].trim().replace(/\(\)$/, '');
      if (seen.has(token)) continue;
      seen.add(token);
      if (!/^[A-Za-z_$][\w$.]*$/.test(token)) continue;
      if (!/[a-z][A-Z]|^[A-Z][a-z]+[A-Z]|[a-z]_[a-z]/.test(token)) continue;
      if (/^[A-Z][A-Z0-9_]+$/.test(token)) continue; // env-var style handled elsewhere
      const r = this.checkSymbol(token);
      if (r === 'ignore') continue;
      this.report.checked++;
      if (r === 'valid') this.report.valid++;
      else invalid.push(token);
    }

    if (this.hasCorpus) {
      // Code-like identifiers in plain prose (camelCase, PascalCase, snake_case, ENV_VARS)
      const scrubbed = text.replace(/https?:\/\/\S+/g, ' ').replace(FILE_RE, ' ').replace(/`[^`]*`/g, ' ');
      FILE_RE.lastIndex = 0;
      for (const m of scrubbed.matchAll(IDENT_TOKEN_RE)) {
        for (const part of m[0].split('.')) {
          if (seen.has(part) || !isCodeLike(part)) continue;
          seen.add(part);
          this.report.checked++;
          if (this.identifierExists(part)) this.report.valid++;
          else invalid.push(part);
        }
      }
      // Counts ("12 files", "3 dependencies") must be numbers the project actually has
      for (const m of text.matchAll(COUNT_RE)) {
        const n = Number(m[1]);
        this.report.checked++;
        if (this.knownCounts.has(n)) this.report.valid++;
        else invalid.push(`${m[1]} ${m[2]}`);
      }
    }

    // Named technologies must be referenced somewhere in the project (unless the sentence is about their absence)
    if (this.hasCorpus && !ABSENCE.test(text)) {
      for (const [re, aliases] of TECH_CLAIMS) {
        const m = text.match(re);
        if (!m) continue;
        this.report.checked++;
        if (this.techPresent(aliases)) this.report.valid++;
        else invalid.push(`tech:${m[0]}`);
      }
    }

    // A stub may only be mentioned as missing / incomplete in "positive" fields
    if (opts.positive && (this.stubNames.size || this.stubFiles.size)) {
      const negated = STUB_NEGATION.test(text);
      if (!negated) {
        for (const name of this.stubNames) {
          if (new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`).test(text)) invalid.push(`stub:${name}`);
        }
        const cited = [...text.matchAll(FILE_RE)].map(m => this.checkPath(m[1]).path).filter(Boolean);
        FILE_RE.lastIndex = 0;
        if (cited.length && cited.every(f => this.stubFiles.has(f))) invalid.push(`stub-file:${cited[0]}`);
      }
    }

    return { text: out, invalid };
  }

  /** Files whose code contains a route string with this path segment */
  _routeFiles(segment) {
    const re = new RegExp(`['"\`][^'"\`\\n]*\\/${segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`);
    return [...this.codeByFile.entries()].filter(([, t]) => re.test(t)).map(([f]) => f);
  }

  _methodIn(method, text) {
    const lc = method.toLowerCase();
    const cap = lc[0].toUpperCase() + lc.slice(1);
    const re = new RegExp(`\\.(?:${lc}|${method}|${cap})\\(|@\\w+\\.${lc}\\b|['"]${method}['"\\s]|Method${cap}\\b|methods\\s*=\\s*\\[[^\\]]*${method}`);
    if (re.test(text)) return true;
    // Flask @route / Go HandleFunc without an explicit method serve GET
    return method === 'GET' && /\.route\(|HandleFunc\(|\.Handle\(|\.HandlerFunc\(/.test(text);
  }

  /** api_endpoints: "METHOD /path - purpose (file)". The route and method must exist in code. */
  verifyEndpoints(list, field = 'knowledge_graph.api_endpoints') {
    const out = [];
    for (const item of Array.isArray(list) ? list : []) {
      if (typeof item !== 'string' || !item.trim()) continue;
      const reasons = [];
      const pathMatch = item.match(/(?:^|\s|`)(\/[^\s`,;)]*)/);
      const methodMatch = item.match(new RegExp(`\\b(${HTTP_METHODS.join('|')})\\b`));
      if (!pathMatch) reasons.push('no route path');
      else if (this.hasCorpus) {
        const segs = pathMatch[1].split('/').filter(s => s && !/^[:*{<[]/.test(s) && !/^\$/.test(s));
        let files = [...this.codeByFile.keys()];
        for (const seg of segs) {
          const hit = this._routeFiles(seg);
          if (!hit.length) reasons.push(`route segment "/${seg}" not in code`);
          else files = hit;
        }
        if (!reasons.length && methodMatch && !['ALL', 'ANY'].includes(methodMatch[1])) {
          // a router mounted in one file is often handled in a file it imports
          files = [...new Set([...files, ...files.flatMap(f => this.dependsOn.get(f) || [])])].filter(f => this.codeByFile.has(f));
          const inFiles = files.some(f => this._methodIn(methodMatch[1], this.codeByFile.get(f)));
          if (!inFiles) reasons.push(`no ${methodMatch[1]} handler for ${pathMatch[1]}`);
        }
      }
      this.report.checked++;
      const { text, invalid } = this.verifyText(item, { positive: true });
      if (reasons.length || invalid.length) {
        this.report.removed.push({ field, claim: item, unverified: [...reasons, ...invalid] });
        continue;
      }
      this.report.valid++;
      out.push(text.trim());
    }
    return out;
  }

  /** external_services: the named service must be grounded in code, config, dependencies or env vars */
  verifyServices(list, field = 'knowledge_graph.external_services') {
    const out = [];
    for (const item of Array.isArray(list) ? list : []) {
      if (typeof item !== 'string' || !item.trim()) continue;
      const words = (item.replace(/\([^)]*\)/g, m => m).match(/[A-Za-z][\w.+-]*[A-Za-z0-9]/g) || []);
      const candidates = words.filter(w => !SERVICE_STOPWORDS.has(w.toLowerCase()) && w.length >= 2);
      const named = candidates.filter(w => /[A-Z0-9.]/.test(w) || this.packages.has(w.toLowerCase()));
      const pool = named.length ? named : candidates;
      const grounded = !this.hasCorpus || pool.some(w => {
        const lw = w.toLowerCase();
        if (this.packages.has(lw) || [...this.packages].some(p => p.split(/[/@-]/).includes(lw))) return true;
        if ([...this.envVars].some(e => e.toLowerCase().split('_').includes(lw))) return true;
        return new RegExp(`(?<![a-z0-9])${lw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`).test(this.codeTextLower);
      });
      this.report.checked++;
      const { text, invalid } = this.verifyText(item, { positive: true });
      if (!pool.length || !grounded || invalid.length) {
        this.report.removed.push({ field, claim: item, unverified: [...(!pool.length || !grounded ? ['service not referenced in code/config/dependencies'] : []), ...invalid] });
        continue;
      }
      this.report.valid++;
      out.push(text.trim());
    }
    return out;
  }

  /** data_models: must name a type/class/table that exists in the code */
  verifyModels(list, field = 'knowledge_graph.data_models') {
    const out = [];
    for (const item of Array.isArray(list) ? list : []) {
      if (typeof item !== 'string' || !item.trim()) continue;
      const head = item.split(/\s[-–:(]\s?|\s\(/)[0];
      const idents = (head.match(/[A-Za-z_$][\w$]*/g) || []).filter(w => w.length >= 3 && !MODEL_STOPWORDS.has(w.toLowerCase()));
      const grounded = !this.hasCorpus || idents.some(w => this.symbols.has(w) || this.corpusIdents.has(w) ||
        new RegExp(`['"\`]${w}['"\`]|\\b${w}\\b`, 'i').test(this.codeText));
      this.report.checked++;
      const { text, invalid } = this.verifyText(item);
      if (!idents.length || !grounded || invalid.length) {
        this.report.removed.push({ field, claim: item, unverified: [...(!grounded || !idents.length ? ['model not found in code'] : []), ...invalid] });
        continue;
      }
      this.report.valid++;
      out.push(text.trim());
    }
    return out;
  }

  // ------------------------------------------------------------ sanitise ---

  /** Verify a list of strings: drop items with unverifiable references */
  verifyList(list, field, opts = {}) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const item of list) {
      if (typeof item !== 'string') continue;
      const { text, invalid } = this.verifyText(item, opts);
      if (invalid.length) this.report.removed.push({ field, claim: item, unverified: invalid });
      else if (text.trim()) out.push(text.trim());
    }
    return out;
  }

  /** Verify prose: drop only the sentences with unverifiable references */
  verifyProse(text, field, opts = {}) {
    if (typeof text !== 'string' || !text.trim()) return typeof text === 'string' ? text.trim() : '';
    const sentences = text.trim().split(SENTENCE_SPLIT);
    const kept = [];
    for (const s of sentences) {
      const { text: fixed, invalid } = this.verifyText(s, opts);
      if (invalid.length) this.report.removed.push({ field, claim: s, unverified: invalid });
      else kept.push(fixed);
    }
    return kept.join(' ').trim();
  }

  /** Validate continue_here */
  verifyContinueHere(ch, graph) {
    const result = { file: '', location: '', instruction: '' };
    if (!ch || typeof ch !== 'object') return result;
    let file = typeof ch.file === 'string' ? ch.file.trim() : '';
    if (file) {
      this.report.checked++;
      const res = this.checkPath(file);
      if (res.status === 'valid' || res.status === 'fixed') {
        this.report.valid++;
        if (res.status === 'fixed') this.report.fixed.push({ from: file, to: res.path });
        file = res.path;
      } else {
        this.report.cleared.push({ field: 'task_state.continue_here.file', value: file });
        file = '';
      }
    }
    result.file = file;

    let location = typeof ch.location === 'string' ? ch.location.trim() : String(ch.location ?? '').trim();
    if (location && file) {
      const node = graph.nodes.find(n => n.file === file);
      const lineMatch = location.match(/^(?:line\s*)?(\d+)$/i);
      if (lineMatch && node) {
        this.report.checked++;
        if (Number(lineMatch[1]) <= node.loc) this.report.valid++;
        else {
          this.report.cleared.push({ field: 'task_state.continue_here.location', value: location });
          location = '';
        }
      } else if (node && this.symbolsByFile.has(file)) {
        const names = location.match(/[A-Za-z_$][\w$]*/g) || [];
        const fileSyms = this.symbolsByFile.get(file);
        const codeLike = names.filter(n => /[a-z][A-Z]|_|^[A-Z][a-z]+[A-Z]/.test(n) || fileSyms.has(n));
        if (codeLike.length) {
          this.report.checked++;
          if (codeLike.some(n => fileSyms.has(n))) this.report.valid++;
          else {
            this.report.cleared.push({ field: 'task_state.continue_here.location', value: location });
            location = '';
          }
        }
      }
    } else if (location && !file) {
      location = '';
    }
    result.location = location;
    result.instruction = this.verifyProse(typeof ch.instruction === 'string' ? ch.instruction : '', 'task_state.continue_here.instruction');
    return result;
  }

  summary() {
    const { checked, valid, fixed, removed, cleared } = this.report;
    return {
      references_checked: checked,
      references_verified: valid,
      references_auto_fixed: fixed.length,
      claims_removed: removed.length + cleared.length,
      // accuracy of the AI's raw references before sanitising
      raw_reference_accuracy: checked ? Number(((valid / checked) * 100).toFixed(1)) : 100,
      fixed: fixed.slice(0, 50),
      removed: removed.slice(0, 50),
      cleared
    };
  }
}
