// Runs every case through the real model and the real rules, and compares field by field.
// Usage: npm run eval              English cases, once
//        npm run eval -- es        Spanish cases
//        npm run eval -- en 3      three times each, to see which cases are unstable
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';

const require = createRequire(import.meta.url);
const language = process.argv[2] ?? 'en';
if (!['en', 'es'].includes(language)) throw new Error('Usage: npm run eval -- [en|es] [repeats]');
const business = require(`../profiles/${language}.json`);
const { buildRequest } = require('../src/request.js');
const { decide } = require('../src/decide.js');

const cases = JSON.parse(readFileSync(new URL(`./cases.${language}.json`, import.meta.url), 'utf8'));
const repeats = Math.max(1, Number(process.argv[3]) || 1);
const client = new Anthropic();
const jobs = cases.flatMap((c) => Array.from({ length: repeats }, () => c));
const fields = {};
const failures = [];
const usage = { input: 0, output: 0 };
let passed = 0;

// Unit conversions may round differently, so sizes match within one centimetre.
const same = (a, b) => (typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) <= 1 : Object.is(a, b));

async function runCase({ id, messages, expect }) {
  const response = await client.beta.messages.create({
    ...buildRequest(messages, business),
    betas: ['server-side-fallback-2026-07-01'],
  });
  usage.input += response.usage.input_tokens;
  usage.output += response.usage.output_tokens;

  const result = decide({ response, messages, name: '', business });
  const actual = { ...result.facts, route: result.route };
  const wrong = [];
  for (const [field, expected] of Object.entries(expect)) {
    fields[field] ??= { ok: 0, total: 0 };
    fields[field].total += 1;
    if (same(actual[field], expected)) fields[field].ok += 1;
    else wrong.push(`${field}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual[field])}`);
  }
  if (wrong.length === 0) passed += 1;
  else failures.push(`${id}\n  ${wrong.join('\n  ')}${result.dropped.length ? `\n  dropped: ${result.dropped.join(', ')}` : ''}`);
}

const queue = [...jobs];
await Promise.all(Array.from({ length: 4 }, async () => {
  while (queue.length) await runCase(queue.shift());
}));

console.log(`Cases passed: ${passed}/${jobs.length}\n`);
console.table(Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, `${v.ok}/${v.total}`])));
if (failures.length) console.log(`\nFailures:\n${failures.join('\n')}`);
console.log(`\nTokens: ${usage.input} in, ${usage.output} out`);
process.exitCode = failures.length ? 1 : 0;
