import { createHash, timingSafeEqual } from 'node:crypto';
import express, { type Express, type RequestHandler } from 'express';
import { z } from 'zod';
import { findUserByName } from './auth.js';
import { listAccounts } from './store.js';
import { runnerSocket } from './runners.js';

const image = z.object({
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
  base64: z.string().min(4).max(8 * 1024 * 1024).regex(/^[A-Za-z0-9+/]+={0,2}$/),
}).strict();
const images = z.array(image).min(2).max(20).refine(items =>
  items.reduce((size, item) => size + item.base64.length, 0) <= 8 * 1024 * 1024);
const modelId = z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/).refine(value => value !== 'default');
const modelSelection = { selectedModel: modelId.optional() };
const request = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('extractRequirements'), prompt: z.string().trim().min(1).max(30_000), ...modelSelection }).strict(),
  z.object({ operation: z.literal('draftRequirement'), prompt: z.string().trim().min(1).max(30_000), ...modelSelection }).strict(),
  z.object({ operation: z.literal('evaluatePhoto'), prompt: z.string().trim().min(1).max(30_000),
    image: image.optional(), images: images.optional(), ...modelSelection }).strict(),
]).refine(job => job.operation !== 'evaluatePhoto' || Boolean(job.image) !== Boolean(job.images));
const digest = (text: string) => createHash('sha256').update(text).digest();
const reply = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), result: z.record(z.unknown()) }),
  z.object({ ok: z.literal(false) }),
]);

function modelProfile(kind: 'creation' | 'photo') {
  const creation = kind === 'creation';
  const value = (creation ? process.env.QUESTCONTROL_CREATION_MODEL : process.env.QUESTCONTROL_MODEL)?.trim();
  const defaultModel = value && modelId.safeParse(value).success ? value : null;
  const allow = creation ? process.env.QUESTCONTROL_CREATION_MODELS : process.env.QUESTCONTROL_PHOTO_MODELS;
  const models = [...new Set([...(defaultModel ? [defaultModel] : []),
    ...(allow || '').split(',').map(item => item.trim()).filter(item => modelId.safeParse(item).success),
  ])];
  const accountId = (creation ? process.env.QUESTCONTROL_CREATION_ACCOUNT_ID : '') || process.env.QUESTCONTROL_ACCOUNT_ID;
  return { defaultModel, models, accountId, reasoning: creation
    ? process.env.QUESTCONTROL_CREATION_REASONING?.trim() || undefined : 'medium' };
}

const requireServiceToken: RequestHandler = (req, res, next) => {
  const token = process.env.QUESTCONTROL_SERVICE_TOKEN || '';
  const supplied = /^Bearer (\S+)$/.exec(req.get('Authorization') || '')?.[1] || '';
  res.set('Cache-Control', 'no-store');
  if (token.length < 32 || !supplied || !timingSafeEqual(digest(supplied), digest(token))) {
    res.status(401).json({ error: 'UNAUTHORIZED' });
    return;
  }
  next();
};

export function mountQuestControlInference(app: Express) {
  let active = 0;
  app.get('/api/service/questcontrol/models', requireServiceToken, (_req, res) => {
    const creation = modelProfile('creation');
    const photo = modelProfile('photo');
    res.json({
      creation: { defaultModel: creation.defaultModel, models: creation.models },
      photo: { defaultModel: photo.defaultModel, models: photo.models },
    });
  });
  app.post('/api/service/questcontrol/infer', requireServiceToken, express.json({ limit: '9mb' }), async (req, res) => {
    const parsed = request.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'INVALID_INFERENCE_REQUEST' }); return; }
    const { selectedModel, ...job } = parsed.data;
    const profile = modelProfile(job.operation === 'evaluatePhoto' ? 'photo' : 'creation');
    if (selectedModel && !profile.models.includes(selectedModel)) {
      res.status(409).json({ error: 'MODEL_NOT_ALLOWED' }); return;
    }
    const model = selectedModel || profile.defaultModel;
    const { accountId, reasoning } = profile;
    if (!model || !accountId) { res.status(503).json({ error: 'INFERENCE_NOT_CONFIGURED' }); return; }
    if (active >= 2) { res.status(429).json({ error: 'INFERENCE_BUSY' }); return; }
    active++;
    try {
      const user = await findUserByName(process.env.QUESTCONTROL_ACCOUNT_USER || process.env.ADMIN_USER || 'admin');
      const account = user && (await listAccounts(user.id)).find(item => item.id === accountId && item.provider === 'codex');
      const socket = account?.runnerId ? runnerSocket(account.runnerId) : undefined;
      if (!socket) { res.status(503).json({ error: 'INFERENCE_RUNNER_OFFLINE' }); return; }
      const response = reply.safeParse(await socket.timeout(135_000).emitWithAck('questcontrol:infer', {
        ...job, accountId, model, ...(reasoning ? { reasoning } : {}),
      }));
      if (!response.success || !response.data.ok) { res.status(502).json({ error: 'INFERENCE_FAILED' }); return; }
      res.json({ result: response.data.result });
    } catch {
      res.status(503).json({ error: 'INFERENCE_UNAVAILABLE' });
    } finally {
      active--;
    }
  });
}
