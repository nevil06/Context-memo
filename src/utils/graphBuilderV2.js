/**
 * Graph Builder V2 - AST-Powered
 *
 * Builds a deterministic knowledge graph of the project:
 *  - one node per code file (any language; symbol extraction for JS/TS/Python)
 *  - one edge per (importer, dependency) pair, where internal edges ONLY point
 *    to files that exist in the project (see analysis/importResolver.js)
 *  - god nodes ranked by real internal connectivity
 */

import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { parseFile, isSupported, languageOf } from '../parsers/astParser.js';
import { createRegistry } from '../registry/symbolRegistry.js';
import { ImportResolver } from '../analysis/importResolver.js';
import { toPosix } from './scanner.js';

export function hashContent(content) {
  return crypto.createHash('md5').update(content).digest('hex');
}

const baseName = (file) => path.posix.basename(file, path.posix.extname(file));

/**
 * Build knowledge graph
 * @param {string} projectRoot
 * @param {Array<{path, fullPath, fullContent?}>} files - code files
 * @param {{allFiles?: string[], saveRegistry?: boolean}} options
 */
export async function buildKnowledgeGraphV2(projectRoot, files, options = {}) {
  const nodes = [];
  const edgeMap = new Map();
  const fileHashes = {};
  const registry = createRegistry();
  const parseErrors = [];

  const codePaths = files.map(f => toPosix(f.path));
  const resolver = new ImportResolver(projectRoot, options.allFiles || codePaths);

  for (const file of files) {
    const filePath = toPosix(file.path);
    let content = file.fullContent;
    if (typeof content !== 'string') {
      try {
        content = await fs.readFile(file.fullPath || path.join(projectRoot, filePath), 'utf8');
      } catch {
        continue;
      }
    }
    const hash = hashContent(content);
    fileHashes[filePath] = hash;

    const node = {
      id: filePath,
      file: filePath,
      type: 'module',
      language: languageOf(filePath),
      parsed: false,
      hash,
      exports: [],
      functions: [],
      classes: [],
      imports: [],
      interfaces: [],
      types: [],
      envVars: [],
      loc: content.split('\n').length
    };

    if (isSupported(filePath)) {
      try {
        const symbols = await parseFile(content, filePath);
        node.parsed = true;
        node.exports = symbols.exports.map(e => e.name);
        // Named exports vs. the default export (an agent must import them differently)
        node.namedExports = symbols.exports.filter(e => e.type !== 'default').map(e => e.name).filter(n => n !== 'default');
        const def = symbols.exports.find(e => e.type === 'default');
        if (def) node.defaultExport = def.name;
        node.functions = symbols.functions.map(f => ({ name: f.name, params: f.params, line: f.line, async: !!f.async }));
        node.classes = symbols.classes.map(c => ({ name: c.name, methods: c.methods, line: c.line }));
        node.interfaces = symbols.interfaces?.map(i => i.name) || [];
        node.types = symbols.types?.map(t => t.name) || [];
        node.envVars = symbols.envVars || [];

        // Resolve every import against the real file set
        const resolvedImports = [];
        for (const imp of symbols.imports) {
          const targets = node.language === 'python'
            ? resolver.resolvePython(imp.source, filePath, imp.items)
            : node.language === 'go'
              ? resolver.resolveGo(imp.source)
              : [resolver.resolveJs(imp.source, filePath)];
          for (const t of targets) {
            resolvedImports.push({ ...imp, specifier: imp.source, source: t.target, resolution: t.kind });
            const key = `${filePath}\u0000${t.target}`;
            const items = imp.items.map(item => item.name || item.imported).filter(Boolean);
            if (edgeMap.has(key)) {
              const e = edgeMap.get(key);
              for (const it of items) if (!e.items.includes(it)) e.items.push(it);
            } else {
              edgeMap.set(key, {
                from: filePath,
                to: t.target,
                type: 'imports',
                kind: t.kind,
                items,
                line: imp.line
              });
            }
          }
        }
        node.imports = resolvedImports;
        registry.addFile(filePath, { ...symbols, imports: resolvedImports });
      } catch (error) {
        parseErrors.push({ file: filePath, error: error.message });
      }
    }

    nodes.push(node);
  }

  const edges = [...edgeMap.values()];
  const connectionCounts = calculateConnections(nodes, edges);
  for (const node of nodes) {
    const c = connectionCounts[node.id];
    node.importedBy = c.importers;
    node.dependsOn = c.dependencies;
  }

  const godNodes = identifyGodNodes(nodes, connectionCounts);

  if (options.saveRegistry !== false) {
    await registry.save();
  }

  const internalEdges = edges.filter(e => e.kind === 'internal');
  const languages = {};
  for (const n of nodes) languages[n.language] = (languages[n.language] || 0) + 1;

  return {
    nodes,
    edges,
    godNodes,
    fileHashes,
    registry,
    parseErrors,
    stats: {
      totalFiles: nodes.length,
      parsedFiles: nodes.filter(n => n.parsed).length,
      totalConnections: internalEdges.length,
      externalPackages: new Set(edges.filter(e => e.kind === 'external').map(e => e.to)).size,
      unresolvedImports: edges.filter(e => e.kind === 'unresolved').length,
      avgConnections: nodes.length ? Number((internalEdges.length / nodes.length).toFixed(2)) : 0,
      languages,
      ...registry.getStats()
    }
  };
}

/**
 * Unique internal neighbours per node
 */
function calculateConnections(nodes, edges) {
  const counts = {};
  for (const node of nodes) {
    counts[node.id] = { importers: [], dependencies: [] };
  }
  for (const edge of edges) {
    if (edge.kind !== 'internal' || edge.from === edge.to) continue;
    if (counts[edge.from] && !counts[edge.from].dependencies.includes(edge.to)) counts[edge.from].dependencies.push(edge.to);
    if (counts[edge.to] && !counts[edge.to].importers.includes(edge.from)) counts[edge.to].importers.push(edge.from);
  }
  for (const id in counts) {
    counts[id].importers.sort();
    counts[id].dependencies.sort();
    counts[id].incoming = counts[id].importers.length;
    counts[id].outgoing = counts[id].dependencies.length;
    counts[id].total = counts[id].incoming + counts[id].outgoing;
  }
  return counts;
}

/**
 * God nodes: most connected files in the internal dependency graph.
 * Ranked by total unique internal connections, ties broken by fan-in.
 */
function identifyGodNodes(nodes, connectionCounts) {
  return nodes
    .map(node => ({ node, c: connectionCounts[node.id] }))
    .filter(({ c }) => c.total > 0)
    .sort((a, b) => b.c.total - a.c.total || b.c.incoming - a.c.incoming || a.node.file.localeCompare(b.node.file))
    .slice(0, 5)
    .map(({ node, c }) => ({
      name: baseName(node.file),
      file: node.file,
      connections: c.total,
      incoming: c.incoming,
      outgoing: c.outgoing,
      exports: node.exports,
      functions: node.functions.length,
      classes: node.classes.length,
      why_critical: generateCriticalityReason(c)
    }));
}

function listPreview(files, max = 4) {
  const names = files.slice(0, max).map(f => f);
  return files.length > max ? `${names.join(', ')}, +${files.length - max} more` : names.join(', ');
}

/**
 * Deterministic, verifiable explanation of why a node is central
 */
function generateCriticalityReason(c) {
  const parts = [];
  if (c.incoming > 0) parts.push(`imported by ${c.incoming} project file${c.incoming === 1 ? '' : 's'} (${listPreview(c.importers)})`);
  if (c.outgoing > 0) parts.push(`imports ${c.outgoing} project file${c.outgoing === 1 ? '' : 's'}`);
  return parts.join('; ');
}

/**
 * Detect changed files by content hash
 * @param {Object} previousHashes - path -> md5
 * @param {Array<{path, fullPath, fullContent?}>} currentFiles
 */
export async function detectChangedFilesV2(previousHashes, currentFiles) {
  const changed = [];
  const added = [];
  const removed = [];
  const currentHashes = {};

  // Normalise legacy Windows-style keys from older versions
  const prev = {};
  for (const [k, v] of Object.entries(previousHashes || {})) prev[toPosix(k)] = v;

  for (const file of currentFiles) {
    const filePath = toPosix(file.path);
    let content = file.fullContent;
    if (typeof content !== 'string') {
      try {
        content = await fs.readFile(file.fullPath, 'utf8');
      } catch {
        continue;
      }
    }
    const hash = hashContent(content);
    currentHashes[filePath] = hash;
    if (!prev[filePath]) added.push(filePath);
    else if (prev[filePath] !== hash) changed.push(filePath);
  }

  for (const filePath in prev) {
    if (!currentHashes[filePath]) removed.push(filePath);
  }

  return {
    changed,
    added,
    removed,
    currentHashes,
    hasChanges: changed.length > 0 || added.length > 0 || removed.length > 0
  };
}

/**
 * Compact graph summary for prompts
 */
export function buildGraphSummaryV2(graph) {
  return {
    stats: {
      totalFiles: graph.stats.totalFiles,
      internalConnections: graph.stats.totalConnections,
      languages: graph.stats.languages
    },
    godNodes: graph.godNodes.map(node => ({
      file: node.file,
      connections: node.connections,
      why_critical: node.why_critical
    }))
  };
}
