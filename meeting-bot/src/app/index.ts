import express from 'express';
import client from 'prom-client';
import config, { NODE_ENV } from '../config';
import mainDebug from '../test/debug';
import googleRouter from './google';
import microsoftRouter from './microsoft';
import zoomRouter from './zoom';
import { globalJobStore } from '../lib/globalJobStore';
import { RedisConsumerService } from '../connect/RedisConsumerService';
import { activeBotRegistry } from '../lib/activeBots';
import {
  cancelInteractiveGoogleLogin,
  getInteractiveGoogleLoginState,
  performInteractiveGoogleLoginAction,
  startInteractiveGoogleLogin,
  verifyGoogleStorageStateOnMeet,
  verifyInternalBotAuthSecret,
} from '../services/botGoogleAuth';

const app = express();

app.use(express.json({ limit: '5mb' }));

// Initialize Redis consumer service
export const redisConsumerService = new RedisConsumerService();

let isbusy = 0;
let gracefulShutdown = 0;

app.get('/isbusy', async (req, res) => {
  // Use the job store's isBusy status
  const jobStoreBusy = globalJobStore.isBusy() ? 1 : 0;
  return res.status(200).json({ success: true, data: jobStoreBusy });
});

app.get('/health', async (req, res) => {
  // Simple health check endpoint for Docker
  return res.status(200).json({ 
    status: 'healthy', 
    timestamp: new Date().toISOString(),
    uptime: process.uptime()
  });
});

// Create a Gauge metric for busy status (0 or 1)
const busyStatus = new client.Gauge({
  name: 'isbusy',
  help: 'busy status of the pod (1 = busy, 0 = available)'
});

const isavailable = new client.Gauge({
  name: 'isavailable',
  help: 'available status of the pod (1 = available, 0 = busy)'
});

app.get('/metrics', async (req, res) => {
  // Use the job store's isBusy status for metrics
  const jobStoreBusy = globalJobStore.isBusy() ? 1 : 0;
  busyStatus.set(jobStoreBusy);
  isavailable.set(1 - jobStoreBusy);
  res.set('Content-Type', client.register.contentType);
  res.end(await client.register.metrics());
});

app.get('/debug', async (req, res, next) => {
  if (NODE_ENV === 'development') {
    next();
  }
  else {
    res.status(500).send({});
  }
}, async (req, res) => {
  await mainDebug('baf14', 'https://www.github.com');
  res.status(200).send({});
});

app.use('/google', googleRouter);
app.use('/microsoft', microsoftRouter);
app.use('/zoom', zoomRouter);

// Endpoint to list currently active bot IDs
app.get('/bot/active', (req, res) => {
  const activeBots = activeBotRegistry.getAll().map(b => ({
    botId: b.botId,
    meetingTitle: b.meetingTitle,
    url: b.url,
    userId: b.userId,
    isPaused: b.isPaused ? b.isPaused() : false,
  }));
  res.json({ activeBots });
});

// Endpoint to stop a live bot
app.post('/bot/:botId/stop', async (req, res) => {
  const { botId } = req.params;
  const { save = true } = req.body;

  console.log(`[HTTP /bot/${botId}/stop] Received stop request. Save: ${save}`);

  if (!activeBotRegistry.has(botId)) {
    return res.status(404).json({
      success: false,
      error: 'Bot no encontrado o ya concluyó su llamada.',
    });
  }

  try {
    const result = await activeBotRegistry.stopBot(botId, save === true);
    return res.status(200).json(result);
  } catch (err: any) {
    console.error(`[HTTP /bot/${botId}/stop] Error stopping bot:`, err);
    return res.status(500).json({
      success: false,
      error: err?.message || 'Error al detener bot',
    });
  }
});

// Endpoint to pause a live bot
app.post('/bot/:botId/pause', async (req, res) => {
  const { botId } = req.params;
  console.log(`[HTTP /bot/${botId}/pause] Received pause request.`);

  if (!activeBotRegistry.has(botId)) {
    return res.status(404).json({
      success: false,
      error: 'Bot no encontrado o ya concluyó su llamada.',
    });
  }

  try {
    const result = await activeBotRegistry.pauseBot(botId);
    return res.status(result.success ? 200 : 400).json(result);
  } catch (err: any) {
    console.error(`[HTTP /bot/${botId}/pause] Error pausing bot:`, err);
    return res.status(500).json({
      success: false,
      error: err?.message || 'Error al pausar bot',
    });
  }
});

// Endpoint to resume a live bot
app.post('/bot/:botId/resume', async (req, res) => {
  const { botId } = req.params;
  console.log(`[HTTP /bot/${botId}/resume] Received resume request.`);

  if (!activeBotRegistry.has(botId)) {
    return res.status(404).json({
      success: false,
      error: 'Bot no encontrado o ya concluyó su llamada.',
    });
  }

  try {
    const result = await activeBotRegistry.resumeBot(botId);
    return res.status(result.success ? 200 : 400).json(result);
  } catch (err: any) {
    console.error(`[HTTP /bot/${botId}/resume] Error resuming bot:`, err);
    return res.status(500).json({
      success: false,
      error: err?.message || 'Error al reanudar bot',
    });
  }
});

// Internal endpoint to verify Google Meet session cookies from dashboard-api Admin panel
app.post('/internal/google-auth/verify', async (req, res) => {
  if (!verifyInternalBotAuthSecret(req.header('x-internal-secret'))) {
    return res.status(401).json({ error: 'Unauthorized internal request' });
  }
  const { encryptedStorageState } = req.body || {};
  if (!encryptedStorageState || typeof encryptedStorageState !== 'string') {
    return res.status(400).json({ error: 'Missing encryptedStorageState' });
  }

  try {
    const result = await verifyGoogleStorageStateOnMeet(encryptedStorageState);
    return res.status(200).json(result);
  } catch (err: any) {
    const status = err?.statusCode === 409 ? 409 : 500;
    return res.status(status).json({ error: err?.message || 'Verification failed' });
  }
});

// Interactive remote Chrome login endpoints (driven by Admin UI inside VPS Chrome)
app.post('/internal/google-auth/login/start', async (req, res) => {
  if (!verifyInternalBotAuthSecret(req.header('x-internal-secret'))) {
    return res.status(401).json({ error: 'Unauthorized internal request' });
  }
  try {
    const result = await startInteractiveGoogleLogin();
    return res.status(200).json(result);
  } catch (err: any) {
    const status = err?.statusCode === 409 ? 409 : 500;
    return res.status(status).json({ error: err?.message || 'Failed starting remote login' });
  }
});

app.get('/internal/google-auth/login/:sessionId/state', async (req, res) => {
  if (!verifyInternalBotAuthSecret(req.header('x-internal-secret'))) {
    return res.status(401).json({ error: 'Unauthorized internal request' });
  }
  try {
    const result = await getInteractiveGoogleLoginState(String(req.params.sessionId));
    return res.status(200).json(result);
  } catch (err: any) {
    const status = err?.statusCode === 404 ? 404 : 500;
    return res.status(status).json({ error: err?.message || 'Failed inspecting remote login state' });
  }
});

app.post('/internal/google-auth/login/:sessionId/action', async (req, res) => {
  if (!verifyInternalBotAuthSecret(req.header('x-internal-secret'))) {
    return res.status(401).json({ error: 'Unauthorized internal request' });
  }
  try {
    const result = await performInteractiveGoogleLoginAction(String(req.params.sessionId), req.body || {});
    return res.status(200).json(result);
  } catch (err: any) {
    const status = err?.statusCode === 404 ? 404 : 500;
    return res.status(status).json({ error: err?.message || 'Failed performing remote login action' });
  }
});

app.delete('/internal/google-auth/login/:sessionId', async (req, res) => {
  if (!verifyInternalBotAuthSecret(req.header('x-internal-secret'))) {
    return res.status(401).json({ error: 'Unauthorized internal request' });
  }
  await cancelInteractiveGoogleLogin(String(req.params.sessionId));
  return res.status(200).json({ ok: true });
});

export const setGracefulShutdown = (val: number) =>
  gracefulShutdown = val;

export const getGracefulShutdown = () => gracefulShutdown;

export const setIsBusy = (val: number) =>
  isbusy = val;

export const getIsBusy = () => isbusy;

// Start Redis consumer service only if Redis is enabled
if (config.isRedisEnabled) {
  redisConsumerService.start().catch((error) => {
    console.error('Failed to start Redis consumer service:', error);
  });
} else {
  console.info('Redis consumer service not started - Redis is disabled');
}

export default app;
