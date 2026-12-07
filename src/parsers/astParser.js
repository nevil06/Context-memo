/**
 * AST Parser Interface
 * Provides language-agnostic interface for parsing source files
 */

import { parseJavaScript } from './jsParser.js';
import { parsePython } from './pyParser.js';
import { parseGo } from './goParser.js';

const PARSERS = {
  '.js': parseJavaScript,
  '.mjs': parseJavaScript,
  '.cjs': parseJavaScript,
  '.jsx': parseJavaScript,
  '.ts': parseJavaScript,
  '.mts': parseJavaScript,
  '.cts': parseJavaScript,
  '.tsx': parseJavaScript,
  '.py': parsePython,
  '.go': parseGo
};

const LANGUAGES = {
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript',
  '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'typescript',
  '.py': 'python', '.java': 'java', '.go': 'go', '.rs': 'rust', '.cpp': 'cpp', '.cc': 'cpp',
  '.c': 'c', '.h': 'c', '.hpp': 'cpp', '.cs': 'csharp', '.rb': 'ruby', '.php': 'php',
  '.swift': 'swift', '.kt': 'kotlin', '.vue': 'vue', '.svelte': 'svelte', '.dart': 'dart',
  '.scala': 'scala', '.sh': 'shell'
};

/**
 * Parse a source file and extract symbols
 * @param {string} content - File content
 * @param {string} filePath - File path for context
 * @returns {Object} Parsed symbols
 */
export async function parseFile(content, filePath) {
  const ext = getExtension(filePath);
  const parser = PARSERS[ext];

  if (!parser) {
    throw new Error(`No parser available for ${ext}`);
  }

  try {
    return await parser(content, filePath);
  } catch (error) {
    throw new Error(`Parse error in ${filePath}: ${error.message}`);
  }
}

/**
 * Check if file type is supported
 */
export function isSupported(filePath) {
  return getExtension(filePath) in PARSERS;
}

/**
 * Language name for a file path ('unknown' if unrecognised)
 */
export function languageOf(filePath) {
  return LANGUAGES[getExtension(filePath)] || 'unknown';
}

/**
 * Get file extension (lower-cased)
 */
function getExtension(filePath) {
  const match = String(filePath).match(/\.[^./\\]+$/);
  return match ? match[0].toLowerCase() : '';
}

/**
 * Get list of supported extensions
 */
export function getSupportedExtensions() {
  return Object.keys(PARSERS);
}
