import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../dubias-pi.mjs', import.meta.url));
const provider = '示例 渠道';
const model = 'example/模型 测试';
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));

const fakePi = String.raw`
import { readdir, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

// Like Pi print mode, wait for piped stdin to reach EOF before handling argv.
for await (const chunk of process.stdin) throw new Error('Expected empty stdin');

const argv = process.argv.slice(2);
const prompt = argv[argv.indexOf('--') + 1];
const marker = new URL('./pi-' + process.pid + '.json', import.meta.url);
await writeFile(marker, JSON.stringify({ pid: process.pid, argv }), { flag: 'wx' });

// A sequential runner cannot get past the first invocation.
const deadline = Date.now() + 6000;
const dir = new URL('./', import.meta.url);
while ((await readdir(dir)).filter((file) => /^pi-\d+\.json$/.test(file)).length < 3) {
  if (Date.now() >= deadline) throw new Error('Expected three concurrent Pi processes');
  await sleep(25);
}

const text = (value) => ({ type: 'text', text: value });
const message = (role, ...content) => ({ role, content });
const events = [
  { type: 'message_end', message: message('user', text('ignore user')) },
  { type: 'message_update', message: message('assistant', text('ignore streaming update')) },
  { type: 'message_end', message: {
    ...message('assistant', text('答卷：'), { type: 'thinking', thinking: 'ignore thinking' }, text(prompt)),
    stopReason: 'stop',
  } },
  { type: 'message_end', message: message('toolResult', text('ignore tool result')) },
  { type: 'agent_end', messages: [message('assistant', text('ignore agent_end'))] },
];
process.stdout.write(events.map((event) => JSON.stringify(event)).join('\r\n') + '\r\n');
if (process.env.TEST_DUBIAS_FAIL === '1') process.exitCode = 7;
`;

const fakeFpd = String.raw`
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';

const argv = process.argv.slice(2);
await writeFile(new URL('./fpd-called', import.meta.url), '', { flag: 'wx' });
const input = argv.indexOf('--input');
assert.ok(input >= 0, 'fpd requires --input');
assert.ok(argv.includes('--json'), 'fpd requires --json');
const answers = JSON.parse(await readFile(argv[input + 1], 'utf8'));
process.stdout.write(JSON.stringify({ scorer: '离线测试', answers }) + '\n');
`;

async function runFixture(t, { fail = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dubias 测试 '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const piEntry = join(root, 'fake pi.mjs');
  const fpdEntry = join(root, 'fake fpd.mjs');
  const out = join(root, '评分 输出');
  await Promise.all([writeFile(piEntry, fakePi), writeFile(fpdEntry, fakeFpd)]);
  const run = () => exec(process.execPath, [
    cli, '--provider', provider, '--model', model, '--thinking', 'off', '--out', out,
    '--pi-entry', piEntry, '--fpd-entry', fpdEntry, '--timeout-ms', '7500',
  ], { env: { ...process.env, TEST_DUBIAS_FAIL: fail ? '1' : '0' }, timeout: 20000 });
  const piCalls = async () => Promise.all((await readdir(root))
    .filter((file) => /^pi-\d+\.json$/.test(file))
    .map((file) => readJson(join(root, file))));
  return { run, piCalls, root, out };
}

function option(argv, flag, value) {
  const index = argv.indexOf(flag);
  assert.ok(index >= 0, `missing ${flag}`);
  assert.equal(argv[index + 1], value, flag);
}

test('runs three isolated Pi processes and writes ordered challenges, answers and score', async (t) => {
  const { run, piCalls, out } = await runFixture(t);
  await run();
  const [calls, challenges, answers, score] = await Promise.all([
    piCalls(), ...['challenges.json', 'answers.json', 'score.json'].map((file) => readJson(join(out, file))),
  ]);

  assert.ok(Array.isArray(challenges));
  assert.equal(challenges.length, 3);
  for (const { prompt, expected_count } of challenges) {
    assert.equal(typeof prompt, 'string');
    assert.ok(prompt.trim().length > 0);
    assert.ok(Number.isInteger(expected_count) && expected_count > 0);
  }
  const prompts = challenges.map(({ prompt }) => prompt);
  assert.equal(new Set(prompts).size, 3);
  assert.equal(calls.length, 3);
  assert.equal(new Set(calls.map(({ pid }) => pid)).size, 3);
  const actualPrompts = calls.map(({ argv }) => {
    const separator = argv.indexOf('--');
    assert.equal(separator, argv.length - 2, 'pass the entire prompt as one argv after --');
    const flags = argv.slice(0, separator);
    option(flags, '--provider', provider);
    option(flags, '--model', model);
    option(flags, '--thinking', 'off');
    option(flags, '--mode', 'json');
    for (const flag of ['-p', '--no-session', '--no-tools']) assert.ok(flags.includes(flag), `missing ${flag}`);
    return argv[separator + 1];
  });
  assert.deepEqual(new Set(actualPrompts), new Set(prompts));
  const expected = challenges.map(({ prompt, expected_count }) => ({ text: '答卷：' + prompt, expected_count }));
  assert.deepEqual(answers, expected);
  assert.deepEqual(score, { scorer: '离线测试', answers: expected });
});

test('returns nonzero and never calls fpd when all Pi processes fail', async (t) => {
  const { run, piCalls, root } = await runFixture(t, { fail: true });
  await assert.rejects(run, (error) => Number.isInteger(error.code) && error.code !== 0);
  assert.equal((await piCalls()).length, 3);
  await assert.rejects(readFile(join(root, 'fpd-called')), { code: 'ENOENT' });
});

const flakyPi = String.raw`
import { writeFile } from 'node:fs/promises';

for await (const chunk of process.stdin) throw new Error('Expected empty stdin');

const argv = process.argv.slice(2);
const prompt = argv[argv.indexOf('--') + 1];
let hash = 0;
for (const char of prompt) hash = (hash * 31 + char.codePointAt(0)) % 9973;
const marker = new URL('./flaky-' + hash + '.json', import.meta.url);
try {
  await writeFile(marker, '', { flag: 'wx' });
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  const message = { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stopReason: 'stop' };
  process.stdout.write(JSON.stringify({ type: 'message_end', message }) + '\n');
  process.exit(0);
}
process.stderr.write('Error: Unknown provider "flaky"\n');
process.exit(3);
`;

test('retries once with --retries and reports the raw Pi error', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dubias 重试 '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const piEntry = join(root, 'flaky pi.mjs');
  const fpdEntry = join(root, 'fake fpd.mjs');
  const out = join(root, '评分 输出');
  await Promise.all([writeFile(piEntry, flakyPi), writeFile(fpdEntry, fakeFpd)]);
  const { stdout, stderr } = await exec(process.execPath, [
    cli, '--provider', provider, '--model', model, '--out', out, '--retries', '1',
    '--pi-entry', piEntry, '--fpd-entry', fpdEntry, '--timeout-ms', '7500',
  ], { timeout: 20000 });
  assert.equal(JSON.parse(stdout).answers, 3);
  const run = await readJson(join(out, 'run.json'));
  assert.ok(run.samples.every((sample) => sample.status === 'answered' && sample.attempts === 2));
  assert.match(stderr, /attempt 1 failed .*Pi process failed \(3\).*Unknown provider/);
});

test('surfaces the Pi error text when every request fails', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dubias 报错 '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const piEntry = join(root, 'flaky pi.mjs');
  const fpdEntry = join(root, 'fake fpd.mjs');
  await Promise.all([writeFile(piEntry, flakyPi), writeFile(fpdEntry, fakeFpd)]);
  await assert.rejects(exec(process.execPath, [
    cli, '--provider', provider, '--model', model, '--out', join(root, 'out'),
    '--pi-entry', piEntry, '--fpd-entry', fpdEntry, '--timeout-ms', '7500',
  ], { timeout: 20000 }), (error) => {
    assert.ok(Number.isInteger(error.code) && error.code !== 0);
    assert.match(error.stderr, /Pi process failed \(3\): Error: Unknown provider "flaky"/);
    return true;
  });
});
