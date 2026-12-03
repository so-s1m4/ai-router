import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { Socket } from 'socket.io';

test('QuestControl inference authenticates, scopes and validates service jobs', { timeout: 10_000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'questcontrol-service-test-'));
  const token = 'test-service-token-for-questcontrol-12345';
  const model = 'test-model-6.2';
  const creationModel = 'test-luna-5.6';
  const alternative = 'test-luna-alternative';
  const config = {
    DATA_DIR: root,
    QUESTCONTROL_SERVICE_TOKEN: token,
    QUESTCONTROL_ACCOUNT_USER: 'service-user',
    QUESTCONTROL_ACCOUNT_ID: '',
    QUESTCONTROL_MODEL: model,
    QUESTCONTROL_CREATION_MODEL: creationModel,
    QUESTCONTROL_CREATION_ACCOUNT_ID: '',
    QUESTCONTROL_CREATION_MODELS: alternative,
    QUESTCONTROL_CREATION_REASONING: '',
    QUESTCONTROL_PHOTO_MODELS: '',
  };
  const previous = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
  Object.assign(process.env, config);
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  const { mountQuestControlInference } = await import('./questcontrol-inference.js');
  const { addAccount } = await import('./store.js');
  const { setConnected } = await import('./runners.js');
  await writeFile(path.join(root, 'users.json'), JSON.stringify([
    { id: 'service-owner', username: 'service-user' },
    { id: 'different-owner', username: 'other-user' },
  ]));
  const selected = await addAccount('service-owner', 'codex', 'QuestControl Codex', 'service-runner');
  const offline = await addAccount('service-owner', 'codex', 'Offline Codex', 'offline-runner');
  const wrongProvider = await addAccount('service-owner', 'antigravity', 'Antigravity', 'service-runner');
  const otherOwner = await addAccount('different-owner', 'codex', 'Other Codex', 'service-runner');
  process.env.QUESTCONTROL_ACCOUNT_ID = selected.id;

  const calls: { event: string; payload: unknown }[] = [];
  let respond: () => unknown = () => ({ ok: true, result: { verdict: 'pass' } });
  const socket = {
    connected: true,
    on() {},
    timeout(milliseconds: number) {
      assert.equal(milliseconds, 135_000);
      return {
        async emitWithAck(event: string, payload: unknown) {
          calls.push({ event, payload });
          return respond();
        },
      };
    },
  };
  setConnected('service-runner', socket as unknown as Socket);

  const app = express();
  mountQuestControlInference(app);
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/api/service/questcontrol/infer`;
  const photo = { mimeType: 'image/png', base64: 'YWJjZA==' };
  const body = { operation: 'draftRequirement', prompt: ' Check the speaker. ' };
  async function request(payload: unknown, authorization: string | null = `Bearer ${token}`) {
    const headers = { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) };
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return { status: response.status, body: await response.json() };
  }

  await t.test('missing and incorrect bearer credentials cannot reach the runner', async () => {
    for (const authorization of [null, 'Bearer incorrect', `Basic ${token}`]) {
      assert.deepEqual(await request(body, authorization), { status: 401, body: { error: 'UNAUTHORIZED' } });
    }
    process.env.QUESTCONTROL_SERVICE_TOKEN = 'too-short';
    try {
      assert.equal((await request(body, 'Bearer too-short')).status, 401);
    } finally {
      process.env.QUESTCONTROL_SERVICE_TOKEN = token;
    }
    assert.equal(calls.length, 0);
  });

  await t.test('only the three structured requests can be dispatched', async () => {
    for (const payload of [
      { ...body, model: 'client-model' },
      { ...body, accountId: otherOwner.id },
      { ...body, operation: 'chat' },
      { ...body, image: photo },
      { ...body, prompt: '  ' },
      { ...body, operation: 'evaluatePhoto' },
      { ...body, operation: 'evaluatePhoto', image: { ...photo, mimeType: 'application/pdf' } },
      { ...body, operation: 'evaluatePhoto', image: { ...photo, base64: 'bad#' } },
    ]) {
      assert.deepEqual(await request(payload), { status: 400, body: { error: 'INVALID_INFERENCE_REQUEST' } });
    }
    assert.equal(calls.length, 0);
  });

  await t.test('only the configured user and Codex account can dispatch a request', async () => {
    for (const blocked of [otherOwner, wrongProvider, offline]) {
      process.env.QUESTCONTROL_ACCOUNT_ID = blocked.id;
      assert.deepEqual(await request(body), { status: 503, body: { error: 'INFERENCE_RUNNER_OFFLINE' } });
    }
    process.env.QUESTCONTROL_ACCOUNT_ID = selected.id;
    process.env.QUESTCONTROL_CREATION_MODEL = 'default';
    assert.deepEqual(await request(body), { status: 503, body: { error: 'INFERENCE_NOT_CONFIGURED' } });
    process.env.QUESTCONTROL_CREATION_MODEL = creationModel;
    assert.equal(calls.length, 0);
  });

  await t.test('a valid photo request is routed with its attachment and only server-selected settings', async () => {
    const payload = { ...body, operation: 'evaluatePhoto', image: photo };
    assert.deepEqual(await request(payload), { status: 200, body: { result: { verdict: 'pass' } } });
    assert.deepEqual(calls.at(-1), {
      event: 'questcontrol:infer',
      payload: { ...payload, prompt: 'Check the speaker.', accountId: selected.id, model, reasoning: 'medium' },
    });
    const { image, ...photoRequest } = payload;
    const group = { ...photoRequest, images: [image, { ...image, base64: 'YWJjZA==' }] };
    assert.equal((await request(group)).status, 200);
    assert.deepEqual(calls.at(-1)?.payload, {
      ...group, prompt: 'Check the speaker.', accountId: selected.id, model, reasoning: 'medium',
    });
    assert.equal((await request({ ...group, image })).status, 400);
    const extract = { ...body, operation: 'extractRequirements' };
    assert.equal((await request(extract)).status, 200);
    assert.deepEqual(calls.at(-1)?.payload, {
      ...extract, prompt: 'Check the speaker.', accountId: selected.id, model: creationModel,
    });
  });

  await t.test('the protected catalog separates creation and photo and restricts alternatives', async () => {
    const modelsUrl = url.replace('/infer', '/models');
    assert.equal((await fetch(modelsUrl)).status, 401);
    const response = await fetch(modelsUrl, { headers: { Authorization: `Bearer ${token}` } });
    assert.deepEqual(await response.json(), {
      creation: { defaultModel: creationModel, models: [creationModel, alternative] },
      photo: { defaultModel: model, models: [model] },
    });
    assert.deepEqual(await request({ ...body, selectedModel: model }), {
      status: 409, body: { error: 'MODEL_NOT_ALLOWED' },
    });
    assert.equal((await request({ ...body, selectedModel: alternative })).status, 200);
    assert.deepEqual(calls.at(-1)?.payload, {
      ...body, prompt: 'Check the speaker.', accountId: selected.id, model: alternative,
    });
  });

  await t.test('failed and malformed replies surface a bounded service error', async () => {
    for (const runnerReply of [{ ok: false }, { ok: true, result: [] }, { ok: true }]) {
      respond = () => runnerReply;
      assert.deepEqual(await request(body), { status: 502, body: { error: 'INFERENCE_FAILED' } });
    }
    respond = () => { throw new Error('IPC connection interrupted'); };
    assert.deepEqual(await request(body), { status: 503, body: { error: 'INFERENCE_UNAVAILABLE' } });
  });

  await t.test('at most two requests can be in flight and finished requests release capacity', async () => {
    let twoDispatched!: () => void;
    const bothStarted = new Promise<void>(resolve => { twoDispatched = resolve; });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    let started = 0;
    respond = async () => {
      if (++started === 2) twoDispatched();
      await pending;
      return { ok: true, result: {} };
    };
    const firstTwo = Promise.all([request(body), request(body)]);
    try {
      await bothStarted;
      assert.deepEqual(await request(body), { status: 429, body: { error: 'INFERENCE_BUSY' } });
    } finally {
      finish();
      assert.deepEqual((await firstTwo).map(response => response.status), [200, 200]);
    }
    assert.equal((await request(body)).status, 200);
  });
});
