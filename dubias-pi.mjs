#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { delimiter, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { generateChallenges } from './vendor/challenge-browser.js';

const require = createRequire(import.meta.url);
const UPSTREAM = '06e0758ee15309c7581ef76c3698e4b24609f548';
const FPD_VERSION = '0.0.1797250112898';
const THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const USAGE = `Usage: dubias-pi --provider NAME --model ID [--thinking off] [--out NEW_DIRECTORY]

Makes 3 independent Pi model requests (may consume quota), then scores locally.
  --timeout-ms N    Per-request process deadline (default 180000)
  --retries N       Extra attempts for a failed request (default 0; each attempt may consume quota)
  --pi-entry FILE   Explicit Node entrypoint for Pi
  --fpd-entry FILE  Override the packaged scorer with a Node entrypoint
  --quiet           Suppress progress and the summary report on stderr
  --help            Show usage`;

const styled = (code) => (text) => (process.stderr.isTTY ? `\u001b[${code}m${text}\u001b[0m` : text);
const bold = styled('1');
const dim = styled('2');
const green = styled('32');
const red = styled('31');
const yellow = styled('33');
const cyan = styled('36');

const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;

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
  return new Promise((settle) => {
    const proc = spawn(bin, [...prefix, ...args], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let done = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
      setTimeout(() => { if (!done) try { proc.kill('SIGKILL'); } catch {} }, 3000);
    }, timeout);
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => { stdout += chunk; });
    proc.stderr.on('data', (chunk) => { stderr += chunk; });
    // Pi print mode reads piped stdin through EOF even when the prompt comes from argv.
    proc.stdin.end();
    const finish = (code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      settle({ stdout, stderr, code, signal, timedOut });
    };
    proc.on('error', (error) => {
      stderr += String(error?.message ?? error);
      finish(null, null);
    });
    proc.on('close', finish);
  });
}

// Surface what Pi actually said instead of a bare exit code.
function piDetail(stderr) {
  const lines = stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const line = lines.find((text) => /error|unknown|not found|unauthori[sz]ed|forbidden|quota|rate limit|ENOENT/i.test(text)) ?? lines.at(-1);
  return (line ?? '').slice(0, 300);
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

const piArgs = (options, prompt) => [
  '--offline', '--provider', options.provider, '--model', options.model, '--thinking', options.thinking,
  '--no-session', '--no-tools', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates',
  '--no-context-files', '--system-prompt', 'Follow the user instructions directly.', '--mode', 'json', '-p', '--', prompt,
];

async function askOnce(pi, options, { prompt, expected_count }, timeout) {
  const started = Date.now();
  const { stdout, stderr, code, signal, timedOut } = await child(pi, piArgs(options, prompt), timeout);
  const elapsed = Date.now() - started;
  if (timedOut) throw new Error(`Pi timed out after ${seconds(elapsed)}; raise --timeout-ms for slower channels`);
  if (code !== 0) {
    const detail = piDetail(stderr);
    throw new Error(`Pi process failed (${code ?? signal ?? 'unknown'})${detail ? `: ${detail}` : ''}`);
  }
  let text;
  try { text = readAnswer(stdout); }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error('invalid Pi JSON event stream');
    throw error;
  }
  return { text, expected_count, elapsed };
}

async function sample(pi, options, challenge, timeout, retries, onDone) {
  const attempts = [];
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const answer = await askOnce(pi, options, challenge, timeout);
      attempts.push({ status: 'answered', elapsed_ms: answer.elapsed });
      onDone(answer, attempts);
      return { ...answer, attempts };
    } catch (error) {
      attempts.push({ status: 'failed', error: error.message });
      if (attempt === retries) {
        onDone(null, attempts, error);
        throw Object.assign(new Error(error.message), { attempts });
      }
      if (!options.quiet) process.stderr.write(dim(`  attempt ${attempt + 1} failed (${error.message}); retrying\n`));
    }
  }
}

function makeProgress(total, quiet) {
  if (quiet || !process.stderr.isTTY) return { set() {}, stop() {} };
  const state = Array.from({ length: total }, () => '…');
  const start = Date.now();
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let frame = 0;
  let width = 0;
  let timer = null;
  const render = () => {
    const line = `${cyan(frames[frame % frames.length])} sampling [${state.join(' ')}] ${dim(seconds(Date.now() - start))}`;
    const pad = ' '.repeat(Math.max(0, width - line.length));
    process.stderr.write(`\r${line}${pad}`);
    width = line.length;
  };
  timer = setInterval(() => {
    frame += 1;
    render();
  }, 100);
  render();
  return {
    set(index, mark) { state[index] = mark; render(); },
    stop() {
      clearInterval(timer);
      process.stderr.write(`\r${' '.repeat(width)}\r`);
    },
  };
}

const bar = (value, max, width = 14) => {
  const filled = max > 0 ? Math.max(1, Math.round((value / max) * width)) : 0;
  return '█'.repeat(filled) + dim('░'.repeat(Math.max(0, width - filled)));
};

const sampleLine = (i, sample) => {
  if (sample.status === 'answered') {
    return `   ${green('✔')} challenge ${i + 1} ${green(seconds(sample.elapsed_ms ?? 0))}`;
  }
  return `   ${red('✖')} challenge ${i + 1} ${red(sample.error)}`;
};

function writeReport({ options, samples, answers, score, out, timeout }) {
  if (options.quiet) return;
  const write = (line = '') => process.stderr.write(`${line}\n`);
  const analysis = score?.analysis ?? score?.rounds?.at(-1)?.analysis;
  write();
  write(bold(' dubias-pi · model fingerprint check '));
  write(dim(` ${options.provider} · ${options.model} · thinking ${options.thinking}`));
  write();
  write(bold(' samples'));
  samples.forEach((sample, i) => write(sampleLine(i, sample)));
  write(`   ${answers.length}/${samples.length} usable answers`);

  if (!analysis) {
    const allTimeouts = samples.every((sample) => /timed out/.test(sample.error ?? ''));
    write();
    write(red(' No usable ranking, scoring skipped.'));
    if (allTimeouts) write(yellow(` All three requests hit the ${seconds(timeout)} deadline; retry with --timeout-ms ${Math.round(timeout * 1.5 / 1000) * 1000}.`));
    else write(dim(` Run one request by hand to see the raw Pi error:\n   pi --offline --provider "${options.provider}" --model "${options.model}" --thinking ${options.thinking} --no-session --no-tools --mode json -p -- "hi"`));
    write(dim(` Output: ${out}`));
    write();
    return;
  }

  const results = analysis.results ?? [];
  const top = results.slice(0, 5);
  const max = top[0]?.score ?? 0;
  write();
  write(bold(' verdict'));
  write(`   most likely ${cyan(bold(analysis.prediction_name ?? analysis.prediction ?? 'unknown'))}${analysis.family_prediction_name ? dim(` (${analysis.family_prediction_name})`) : ''}`);
  if (typeof analysis.probability === 'number') write(`   probability ${bold(`${(analysis.probability * 100).toFixed(1)}%`)} ${dim('(calibrated)')}`);
  else write(`   probability ${yellow('unavailable')} ${dim(`— ${analysis.used_outputs ?? answers.length} answers is not enough for a calibrated probability`)}`);
  write();
  write(bold(' ranking') + dim('  (score = match inside the reference bank, ordering only)'));
  for (const [i, result] of top.entries()) {
    const share = typeof result.probability === 'number' ? dim(`  ${(result.probability * 100).toFixed(1)}%`) : '';
    write(`   ${String(i + 1).padStart(2)}. ${String(result.display_name ?? result.model).padEnd(28)} ${bar(result.score, max)} ${result.score.toFixed(3)}${share}`);
  }

  const configured = results.find((result) => result.model === options.model || result.display_name === options.model);
  write();
  if (configured) {
    const rank = results.indexOf(configured) + 1;
    const same = (analysis.prediction_name ?? analysis.prediction) === configured.model;
    write(` configured model ${bold(options.model)} ranks ${bold(`${rank}/${results.length}`)}${same ? green(' (matches the prediction)') : dim(` (prediction: ${analysis.prediction_name ?? analysis.prediction})`)}`);
  } else {
    write(dim(` configured model ${options.model} is not in the reference bank (new version or alias is normal)`));
  }
  write();
  write(dim(' The result is a ranking inside the reference bank, not proof of identity:'));
  write(dim(' Pi system prompts and channel wrappers can also shift the answers.'));
  if (answers.length < 3) write(dim(' Fewer than 3 usable answers, so no calibrated probability is produced.'));
  write(dim(` Details: ${join(out, 'score.json')}`));

  const hints = [];
  if (samples.some((sample) => /timed out/.test(sample.error ?? ''))) hints.push(`some requests timed out; try --timeout-ms ${Math.round(timeout * 1.5 / 1000) * 1000}`);
  if (answers.length < 3) hints.push('fewer than 3 answers; rerun or pass --retries 1 to cover flaky attempts (each attempt consumes quota)');
  if (hints.length) {
    write();
    write(bold(' next'));
    for (const hint of hints) write(`   · ${hint}`);
  }
  write();
}

async function main() {
  const { values: options } = parseArgs({ options: {
    provider: { type: 'string' }, model: { type: 'string' }, thinking: { type: 'string', default: 'off' },
    out: { type: 'string' }, 'timeout-ms': { type: 'string', default: '180000' }, retries: { type: 'string', default: '0' },
    'pi-entry': { type: 'string' }, 'fpd-entry': { type: 'string' }, quiet: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  } });
  if (options.help) return console.log(USAGE);
  if (!options.provider?.trim() || !options.model?.trim()) throw new Error('--provider and --model are required. See --help.');
  if (!THINKING.includes(options.thinking)) throw new Error(`--thinking must be one of: ${THINKING.join(', ')}`);
  const timeout = Number(options['timeout-ms']);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 2147483647) throw new Error('Invalid --timeout-ms.');
  const retries = Number(options.retries);
  if (!Number.isInteger(retries) || retries < 0) throw new Error('Invalid --retries.');
  options.quiet = options.quiet === true;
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
  if (!options.quiet) console.error(`Run directory: ${out}`);
  const challenges = generateChallenges(3);
  await save('challenges.json', challenges);
  const progress = makeProgress(challenges.length, options.quiet);
  const results = await Promise.allSettled(challenges.map((challenge, index) => sample(
    pi, options, challenge, timeout, retries,
    (answer, attempts) => progress.set(index, answer ? green('✔') : red('✖')),
  )));
  progress.stop();
  const reports = results.map((result, index) => ({
    id: challenges[index].id, expected_count: challenges[index].expected_count,
    ...(result.status === 'fulfilled'
      ? { status: 'answered', elapsed_ms: result.value.elapsed, attempts: result.value.attempts?.length ?? 1 }
      : { status: 'failed', error: result.reason.message, attempts: result.reason.attempts?.length ?? 1 }),
  }));
  const answers = results.flatMap((result) => result.status === 'fulfilled'
    ? [{ text: result.value.text, expected_count: result.value.expected_count }] : []);
  for (const sample of reports) if (sample.error) console.error(`Pi challenge ${reports.indexOf(sample) + 1}: ${sample.error}`);
  await save('answers.json', answers);
  await save('run.json', {
    upstream_commit: UPSTREAM, scorer: options['fpd-entry'] ? { entry: resolve(options['fpd-entry']) } : { version: FPD_VERSION },
    provider: options.provider, model: options.model, thinking: options.thinking, timeout_ms: timeout, retries, samples: reports,
  });

  if (!answers.length) {
    writeReport({ options, samples: reports, answers, score: null, out, timeout });
    throw new Error('All three Pi requests failed; scoring skipped.');
  }

  const scorePath = join(out, 'answers.json');
  const scored = await child(fpd, ['--input', scorePath, '--json', '--no-update-check'], 60_000);
  const scorerError = scored.timedOut
    ? 'process timed out or was terminated'
    : scored.code === 0 ? null : `process failed (${scored.code ?? scored.signal ?? 'unknown'})`;
  let score;
  try { score = JSON.parse(scored.stdout); }
  catch { throw new Error(`fpd did not return a JSON report${scorerError ? `: ${scorerError}` : ''}.`); }
  await save('score.json', score);
  writeReport({ options, samples: reports, answers, score, out, timeout });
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
