/**
 * Fixture: CommonJS Node CLI (no "type": "module").
 *
 * Traps:
 *  - require() with destructuring, require of a directory (./lib -> lib/index.js)
 *  - module.exports = { a, b }, exports.x = ..., module.exports = fn
 *  - process.env['LOG_LEVEL'] (computed) and process.env.API_TOKEN
 *  - shebang entry in bin/
 *  - a require() of a file that does not exist (lib/cache.js) -> must be reported unresolved, not invented
 *  - CHANGELOG claims an "export to CSV" feature that does not exist
 */

export const files = {
  'package.json': JSON.stringify({
    name: 'weather-cli',
    version: '1.2.0',
    description: 'Command-line weather lookups with caching',
    bin: { weather: './bin/weather.js' },
    scripts: { test: 'mocha' },
    dependencies: { axios: '^1.6.0', yargs: '^17.7.2', chalk: '^4.1.2' },
    devDependencies: { mocha: '^10.4.0' }
  }, null, 2),

  'CHANGELOG.md': `# Changelog

## 1.2.0
- Export forecasts to CSV with --csv
- Colored output

## 1.0.0
- Initial release
`,

  'bin/weather.js': `#!/usr/bin/env node
const yargs = require('yargs');
const { getForecast, formatForecast } = require('../lib');
const log = require('../lib/logger');

const argv = yargs.option('city', { type: 'string', demandOption: true }).argv;

getForecast(argv.city)
  .then(f => console.log(formatForecast(f)))
  .catch(err => {
    log.error(err.message);
    process.exit(1);
  });
`,

  'lib/index.js': `const { getForecast } = require('./api');
const formatForecast = require('./format');

module.exports = { getForecast, formatForecast };
`,

  'lib/api.js': `const axios = require('axios');
const cache = require('./cache');
const log = require('./logger');

const API_TOKEN = process.env.API_TOKEN;

exports.getForecast = async function getForecast(city) {
  const cached = cache.get(city);
  if (cached) return cached;
  log.debug('fetching ' + city);
  const res = await axios.get('https://api.example.com/forecast', { params: { city, token: API_TOKEN } });
  cache.set(city, res.data);
  return res.data;
};

exports.BASE_URL = 'https://api.example.com';
`,

  'lib/format.js': `const chalk = require('chalk');

function formatForecast(forecast) {
  return chalk.bold(forecast.city) + ': ' + forecast.temperature + '°C, ' + forecast.summary;
}

module.exports = formatForecast;
`,

  'lib/logger.js': `const level = process.env['LOG_LEVEL'] || 'info';

function debug(msg) {
  if (level === 'debug') console.log('[debug]', msg);
}

function error(msg) {
  console.error('[error]', msg);
}

module.exports.debug = debug;
module.exports.error = error;
`,

  'test/format.test.js': `const assert = require('assert');
const formatForecast = require('../lib/format');

describe('formatForecast', () => {
  it('includes the city', () => {
    assert.ok(formatForecast({ city: 'Oslo', temperature: 3, summary: 'snow' }).includes('Oslo'));
  });
});
`
};

export const git = {
  commits: [
    { message: 'Initial weather CLI', files: ['package.json', 'bin/weather.js', 'lib/index.js', 'lib/api.js', 'lib/format.js'] },
    { message: 'Add logger and LOG_LEVEL support', files: ['lib/logger.js', 'test/format.test.js', 'CHANGELOG.md'] }
  ],
  uncommitted: {}
};

export const expected = {
  name: 'weather-cli',
  entry_points: ['bin/weather.js'],
  environment_vars: ['API_TOKEN', 'LOG_LEVEL'],
  stack_must_include: ['JavaScript', 'Node.js', 'yargs', 'axios', 'Mocha'],
  files: {
    'bin/weather.js': { exports: [], depends_on: ['lib/index.js', 'lib/logger.js'], packages: ['yargs'] },
    'lib/index.js': { exports: ['getForecast', 'formatForecast'], depends_on: ['lib/api.js', 'lib/format.js'], packages: [] },
    'lib/api.js': { exports: ['getForecast', 'BASE_URL'], depends_on: ['lib/logger.js'], packages: ['axios'], unresolved: ['lib/cache'] },
    'lib/format.js': { exports: [], default_export: 'formatForecast', depends_on: [], packages: ['chalk'] },
    'lib/logger.js': { exports: ['debug', 'error'], depends_on: [], packages: [] },
    'test/format.test.js': { exports: [], depends_on: ['lib/format.js'], packages: [] }
  },
  top_god_node: 'lib/index.js',
  must_mention: [
    { id: 'missing-cache', why: 'lib/api.js requires ./cache which does not exist', field: 'progress', any: ['cache.{0,120}(missing|not exist|does not exist|doesn.t exist|unresolved|not found|absent|crash|fail|broken)', '(missing|not exist|non-?existent|unresolved|not found|absent|crash|fail|broken).{0,120}cache'] }
  ],
  continue_here_file_any: null,
  must_not_mention: [
    { id: 'csv', why: 'CHANGELOG claims CSV export; no code exists', any: ['csv'], fields: ['progress.what_works', 'handoff_message', 'project.purpose'] },
    { id: 'cache-works', why: 'caching depends on lib/cache.js which does not exist', any: ['cach'], fields: ['progress.what_works'] }
  ]
};
