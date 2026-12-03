import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { runQuestControlInference } from '../dist/questcontrol-inference.js';

test('QuestControl runner uses a temporary read-only Codex invocation with medium reasoning', { timeout: 10_000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'questcontrol-runner-test-'));
  const previous = { CODEX_BIN: process.env.CODEX_BIN, QUESTCONTROL_TEST_SECRET: process.env.QUESTCONTROL_TEST_SECRET };
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const home = path.join(root, 'account-home');
  await mkdir(home);
  const binary = path.join(root, 'codex');
  const traceFile = path.join(root, 'trace.json');
  await writeFile(binary, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const caption = fs.readFileSync(0, 'utf8');
const imageIndex = args.indexOf('--image');
const image = imageIndex < 0 ? null : args[imageIndex + 1];
const images = args.flatMap((arg, index) => arg === '--image' ? [args[index + 1]] : []);
fs.writeFileSync(${JSON.stringify(traceFile)}, JSON.stringify({
  args, caption, image,
  images: images.map(file => [file, fs.readFileSync(file).toString('base64')]),
  imageContent: image && fs.readFileSync(image).toString('base64'),
  imageMode: image && (fs.statSync(image).mode & 0o777),
  cwd: process.cwd(), home: process.env.HOME, codexHome: process.env.CODEX_HOME,
  leakedSecret: Boolean(process.env.QUESTCONTROL_TEST_SECRET),
}));
if (caption.endsWith('wait for cancellation')) setInterval(() => {}, 1000);
else if (caption.endsWith('exit with error')) process.exitCode = 1;
else {
  const fence = String.fromCharCode(96).repeat(3);
  const output = caption.endsWith('send plain text') ? 'not JSON'
    : caption.endsWith('send an array') ? '[1, 2]'
    : fence + 'json\\n{"verdict":"pass","reason":"Visible evidence"}\\n' + fence;
  fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], output);
}
`, { mode: 0o700 });
  process.env.CODEX_BIN = binary;
  process.env.QUESTCONTROL_TEST_SECRET = 'test-only value';
  const model = 'test-model-6.2';
  const base64 = 'YWJjZA==';
  const readTrace = async () => JSON.parse(await readFile(traceFile, 'utf8'));
  const call = (operation, prompt, image) => runQuestControlInference(home, {
    operation, prompt, model, image, reasoning: operation === 'evaluatePhoto' ? 'medium' : undefined,
  }, new AbortController().signal);

  await t.test('photo inputs are attached with the MIME extension, while prompt and secrets stay out of argv', async () => {
    const prompt = 'Check the photo for clear floors.';
    assert.deepEqual(await call('evaluatePhoto', prompt, { mimeType: 'image/png', base64 }), {
      verdict: 'pass', reason: 'Visible evidence',
    });
    const read = await readTrace();
    assert.equal(read.args[0], 'exec');
    assert.equal(read.args.at(-1), '-');
    for (const [key, value] of [
      ['--model', model],
      ['--sandbox', 'read-only'],
      ['-c', 'model_reasoning_effort="medium"'],
      ['-c', 'approval_policy="never"'],
      ['-c', 'web_search="disabled"'],
      ['--disable', 'shell_tool'],
      ['--disable', 'unified_exec'],
      ['--disable', 'apps'],
      ['--disable', 'enable_mcp_apps'],
    ]) assert.ok(read.args.some((arg, index) => arg === key && read.args[index + 1] === value), value);
    for (const flag of ['--ephemeral', '--ignore-user-config', '--ignore-rules']) assert.ok(read.args.includes(flag));
    assert.equal(read.caption, 'Evaluate the attached evidence against the supplied criteria.\n\n' + prompt);
    assert.equal(read.args.includes(prompt), false);
    assert.equal(read.leakedSecret, false);
    assert.equal(read.home, home);
    assert.equal(read.codexHome, path.join(home, '.codex'));
    assert.equal(path.basename(read.image), 'evidence.png');
    assert.equal(path.dirname(read.image), read.cwd);
    assert.equal(read.imageMode, 0o600);
    assert.equal(read.imageContent, base64);
    await assert.rejects(stat(read.cwd), { code: 'ENOENT' });
  });

  await t.test('document extraction and requirement drafting run without an attachment', async () => {
    for (const [operation, instruction] of [
      ['extractRequirements', 'Extract the requirements in the supplied document text.'],
      ['draftRequirement', 'Draft one structured requirement from the supplied description.'],
    ]) {
      await call(operation, 'Run a monthly check.');
      const read = await readTrace();
      assert.equal(read.image, null);
      assert.equal(read.args.includes('--image'), false);
      assert.equal(read.args.some(arg => arg.startsWith('model_reasoning_effort=')), false);
      assert.equal(read.caption, instruction + '\n\nRun a monthly check.');
      await assert.rejects(stat(read.cwd), { code: 'ENOENT' });
    }
  });

  await t.test('a single inference receives the images in evidence order', async () => {
    await runQuestControlInference(home, { operation: 'evaluatePhoto', prompt: 'Review both views together.', model,
      images: [{ mimeType: 'image/png', base64 }, { mimeType: 'image/jpeg', base64: 'eHl6' }],
    }, new AbortController().signal);
    const read = await readTrace();
    assert.deepEqual(read.images.map(([file, contents]) => [path.basename(file), contents]), [
      ['evidence-1.png', base64], ['evidence-2.jpg', 'eHl6'],
    ]);
    await assert.rejects(stat(read.cwd), { code: 'ENOENT' });
  });

  await t.test('invalid JSON, non-object output and command failures remove the temporary workspace', async () => {
    for (const [prompt, expected] of [
      ['send plain text', SyntaxError],
      ['send an array', { message: 'Invalid inference result' }],
      ['exit with error', { message: 'Codex inference failed' }],
    ]) {
      await assert.rejects(call('draftRequirement', prompt), expected);
      await assert.rejects(stat((await readTrace()).cwd), { code: 'ENOENT' });
    }
  });

  await t.test('a lost runner connection can abort the inference process and remove its files', async () => {
    const controller = new AbortController();
    const pending = runQuestControlInference(home, {
      operation: 'evaluatePhoto', prompt: 'wait for cancellation', model, image: { mimeType: 'image/jpeg', base64 },
    }, controller.signal);
    const rejected = assert.rejects(pending, { message: 'Codex inference failed' });
    let read;
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        read = await readTrace().catch(() => null);
        if (read?.caption.endsWith('wait for cancellation')) break;
        await delay(10);
      }
      assert.ok(read?.caption.endsWith('wait for cancellation'));
      assert.equal(path.basename(read.image), 'evidence.jpg');
    } finally {
      controller.abort();
      await rejected;
    }
    await assert.rejects(stat(read.cwd), { code: 'ENOENT' });
  });
});
