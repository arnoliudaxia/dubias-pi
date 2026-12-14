#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { delimiter, join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { generateChallenges } from './vendor/challenge-browser.js';

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const UPSTREAM = '06e0758ee15309c7581ef76c3698e4b24609f548';
const FPD_VERSION = '0.0.1797250112898';
const THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const USAGE = `Usage: dubias-pi --provider NAME --model ID [--thinking off] [--out NEW_DIRECTORY]

Makes 3 independent Pi model requests (may consume quota), then scores locally.
  --timeout-ms N    Per-request process deadline (default 120000)
  --pi-entry FILE   Explicit Node entrypoint for Pi
  --fpd-entry FILE  Override the packaged scorer with a Node entrypoint
  --help            Show usage`;

const nodeEntry = (path) => {
  const entry = resolve(path);
  if (!existsSync(entry) || !statSync(entry).isFile()) throw new Error(`Not a file: ${entry}`);
  return [process.execPath, entry];
};

function findPi(entry) {
  if (entry) return nodeEntry(entry);
  if (process.platform !== 'win32') return ['pi'];
  // Bypass .cmd shims: pass the multilingual prompt as one argv item, not through cmd.exe.
  for (const dir of (process.env.Path ?? process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const base = dir.replace(/^"|"$/g, '');
    const exe = resolve(base, 'pi.exe');
    const launcher = resolve(base, 'pi-launcher.js');
    if (existsSync(exe)) return [exe];
    if (existsSync(launcher)) return nodeEntry(launcher);
  }
  throw new Error('Pi launcher not found on PATH. Pass --pi-entry with its Node entrypoint.');
}

function child(command, args, timeout) {
  const [bin, ...prefix] = command;
  const pending = run(bin, [...prefix, ...args], { encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  // Pi print mode reads piped stdin through EOF even when the prompt comes from argv.
  pending.child.stdin?.end();
  return pending;
}

function childStatus(error) {
  if (error.killed) return 'process timed out or was terminated';
  return `process failed (${error.code ?? error.signal ?? 'unknown'})`;
}

function readAnswer(stdout) {
  const events = stdout.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
  const message = events.findLast((event) => event.type === 'message_end' && event.message?.role === 'assistant')?.message;
  if (!message) throw new Error('no final assistant message in Pi JSON output');
  if (message.stopReason !== 'stop') throw new Error(`Pi did not complete normally (${message.stopReason ?? 'unknown'})`);
  const text = message.content.filter((block) => block.type === 'text').map((block) => block.text).join('');
  if (!text.trim()) throw new Error('empty assistant answer');
  return text;
}

async function sample(pi, options, { prompt, expected_count }, timeout) {
  let stdout;
  try {
    ({ stdout } = await child(pi, [
      '--offline', '--provider', options.provider, '--model', options.model, '--thinking', options.thinking,
      '--no-session', '--no-tools', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates',
      '--no-context-files', '--system-prompt', 'Follow the user instructions directly.', '--mode', 'json', '-p', '--', prompt,
    ], timeout));
  } catch (error) {
    throw new Error(`Pi ${childStatus(error)}`);
  }
  let text;
  try { text = readAnswer(stdout); }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error('invalid Pi JSON event stream');
    throw error;
  }
  return { text, expected_count };
}

async function main() {
  const { values: options } = parseArgs({ options: {
    provider: { type: 'string' }, model: { type: 'string' }, thinking: { type: 'string', default: 'off' },
    out: { type: 'string' }, 'timeout-ms': { type: 'string', default: '120000' },
    'pi-entry': { type: 'string' }, 'fpd-entry': { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (options.help) return console.log(USAGE);
  if (!options.provider?.trim() || !options.model?.trim()) throw new Error('--provider and --model are required. See --help.');
  if (!THINKING.includes(options.thinking)) throw new Error(`--thinking must be one of: ${THINKING.join(', ')}`);
  const timeout = Number(options['timeout-ms']);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 2147483647) throw new Error('Invalid --timeout-ms.');
  const pi = findPi(options['pi-entry']);
  let fpdEntry = options['fpd-entry'];
  if (!fpdEntry) {
    try { fpdEntry = require.resolve('lmfpd/bin/fpd.js'); }
    catch { throw new Error('Missing fpd. Reinstall the package, or run npm ci in the source directory.'); }
  }
  const fpd = nodeEntry(fpdEntry);
  const out = options.out ? resolve(options.out) : await mkdtemp(resolve('dubias-run-'));
  if (options.out) await mkdir(out);
  const save = (name, value) => writeFile(join(out, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  console.error(`Run directory: ${out}`);
  const challenges = generateChallenges(3);
  await save('challenges.json', challenges);
  const results = await Promise.allSettled(challenges.map((challenge) => sample(pi, options, challenge, timeout)));
  const answers = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
  const samples = results.map((result, i) => ({
    id: challenges[i].id, expected_count: challenges[i].expected_count,
    ...(result.status === 'fulfilled' ? { status: 'answered' } : { status: 'failed', error: result.reason.message }),
  }));
  for (const [i, result] of samples.entries()) if (result.error) console.error(`Pi challenge ${i + 1}: ${result.error}`);
  await save('answers.json', answers);
  await save('run.json', {
    upstream_commit: UPSTREAM, scorer: options['fpd-entry'] ? { entry: resolve(options['fpd-entry']) } : { version: FPD_VERSION },
    provider: options.provider, model: options.model, thinking: options.thinking, samples,
  });
  if (!answers.length) throw new Error('All three Pi requests failed; scoring skipped.');
  const scorePath = join(out, 'answers.json');
  let stdout, scorerError;
  try {
    ({ stdout } = await child(fpd, ['--input', scorePath, '--json', '--no-update-check'], 60_000));
  } catch (error) {
    stdout = error.stdout;
    scorerError = childStatus(error);
  }
  let score;
  try { score = JSON.parse(stdout); }
  catch { throw new Error(`fpd did not return a JSON report${scorerError ? `: ${scorerError}` : ''}.`); }
  await save('score.json', score);
  if (scorerError) throw new Error(`fpd returned a report but ${scorerError}; see score.json.`);
  const analysis = score.analysis ?? score.rounds?.at(-1)?.analysis;
  console.log(JSON.stringify({
    out, answers: answers.length, used_outputs: analysis?.used_outputs ?? null,
    prediction: analysis?.prediction ?? null, probability: analysis?.probability ?? null,
    top3: analysis?.results?.slice(0, 3) ?? [],
  }, null, 2));
}

main().catch((error) => {
  console.error(`dubias-pi: ${error.message}`);
  process.exitCode = 1;
});
