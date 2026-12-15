import crypto from 'crypto';
import fs from 'fs';
import axios from 'axios';
import config from '../config';
import messageBroker from '../connect/messageBroker';
import { chromeSlotManager } from '../lib/chromeSlotManager';
import { openTemporaryVerificationPage } from '../lib/chromium';

export type BotGoogleAuthMode = 'authenticated' | 'anonymous';
export type BotSessionStatus = 'unconfigured' | 'active' | 'expired' | 'error';

export interface BotGoogleAuthRuntimeConfig {
  mode: BotGoogleAuthMode;
  fallbackEnabled: boolean;
  sessionStatus: BotSessionStatus;
  accountName: string | null;
  accountEmail: string | null;
  storageState: any | null;
}

const BOT_GOOGLE_AUTH_REDIS_KEY = 'recordingbot:bot:google_auth_config';

function getEncryptionSecret(): string {
  return (
    process.env.BOT_AUTH_ENCRYPTION_KEY ||
    process.env.JWT_SECRET ||
    'recordingbot-super-secret-jwt-key-change-in-prod'
  );
}

function deriveAesKey(): Buffer {
  return crypto.createHash('sha256').update(getEncryptionSecret()).digest();
}

export function getInternalBotAuthSecret(): string {
  return crypto
    .createHmac('sha256', getEncryptionSecret())
    .update('recordingbot-internal-bot-auth')
    .digest('hex');
}

export function verifyInternalBotAuthSecret(provided?: string): boolean {
  if (!provided) return false;
  const expected = getInternalBotAuthSecret();
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function encryptStorageState(state: unknown): string {
  const key = deriveAesKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(state), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${authTag.toString('base64')}.${encrypted.toString('base64')}`;
}

export function decryptStorageState(payload: string): any {
  const parts = payload.split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted storage state format');
  }
  const [ivB64, tagB64, dataB64] = parts;
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    deriveAesKey(),
    Buffer.from(ivB64, 'base64')
  );
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64')),
    decipher.final(),
  ]);
  return JSON.parse(decrypted.toString('utf8'));
}

export async function getBotGoogleAuthRuntimeConfig(): Promise<BotGoogleAuthRuntimeConfig> {
  try {
    const raw = await messageBroker.getValue(BOT_GOOGLE_AUTH_REDIS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      let storageState: any = null;
      if (parsed.encryptedStorageState) {
        try {
          storageState = decryptStorageState(parsed.encryptedStorageState);
        } catch (decErr) {
          console.warn('[BotGoogleAuth] Could not decrypt storageState from Redis:', decErr);
        }
      }
      return {
        mode: parsed.mode === 'authenticated' && storageState ? 'authenticated' : 'anonymous',
        fallbackEnabled: parsed.fallbackEnabled !== false,
        sessionStatus: parsed.sessionStatus || (storageState ? 'active' : 'unconfigured'),
        accountName: parsed.accountName || null,
        accountEmail: parsed.accountEmail || null,
        storageState,
      };
    }
  } catch (err) {
    console.warn('[BotGoogleAuth] Failed reading Redis auth config:', err);
  }

  // Fallback for standalone CLI/Docker usage with a mounted storageState JSON file
  if (config.googleChromeStorageStatePath && fs.existsSync(config.googleChromeStorageStatePath)) {
    try {
      const fileState = JSON.parse(fs.readFileSync(config.googleChromeStorageStatePath, 'utf8'));
      return {
        mode: 'authenticated',
        fallbackEnabled: true,
        sessionStatus: 'active',
        accountName: null,
        accountEmail: null,
        storageState: fileState,
      };
    } catch {
      // Ignore invalid standalone file
    }
  }

  return {
    mode: 'anonymous',
    fallbackEnabled: true,
    sessionStatus: 'unconfigured',
    accountName: null,
    accountEmail: null,
    storageState: null,
  };
}

export async function reportBotGoogleAuthUpdate(params: {
  sessionStatus?: 'active' | 'expired' | 'error';
  storageState?: any;
  accountName?: string | null;
  accountEmail?: string | null;
  lastError?: string | null;
}): Promise<void> {
  const dashboardApiUrl = process.env.DASHBOARD_API_URL || 'http://dashboard-api:3002';
  const body: Record<string, any> = {
    sessionStatus: params.sessionStatus,
    accountName: params.accountName,
    accountEmail: params.accountEmail,
    lastError: params.lastError,
  };
  if (params.storageState) {
    body.encryptedStorageState = encryptStorageState(params.storageState);
  }

  await axios.post(`${dashboardApiUrl}/api/bot/internal/google-auth-report`, body, {
    timeout: 8000,
    headers: {
      'Content-Type': 'application/json',
      'X-Internal-Secret': getInternalBotAuthSecret(),
    },
  });
}

export async function verifyGoogleStorageStateOnMeet(encryptedStorageState: string): Promise<{
  valid: boolean;
  accountName: string | null;
  accountEmail: string | null;
  encryptedStorageState?: string;
  message: string;
}> {
  if (chromeSlotManager.getActiveSlotCount() >= chromeSlotManager.getSlotCount()) {
    const busyErr: any = new Error(
      'Todos los slots del bot están ocupados en reuniones activas. Intenta probar la sesión al terminar.'
    );
    busyErr.statusCode = 409;
    throw busyErr;
  }

  const storageState = decryptStorageState(encryptedStorageState);
  const slot = await chromeSlotManager.acquireSlot();
  let page: any = null;

  try {
    page = await openTemporaryVerificationPage(slot.cdpUrl, storageState, 'google-auth-verify');
    await page.goto('https://meet.google.com/?hl=es-MX', { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForTimeout(3500);

    const url = page.url();
    const inspection = await page.evaluate(() => {
      const bodyTxt = (document.body?.innerText || '').trim();
      const bodyLower = bodyTxt.toLowerCase();

      // Inspect top-right Google account button aria-label
      const candidates = Array.from(document.querySelectorAll('a[aria-label], button[aria-label]'));
      let accountLabel = '';
      for (const el of candidates) {
        const label = el.getAttribute('aria-label') || '';
        if (
          /Cuenta de Google|Google Account|Google-Konto/i.test(label) ||
          /@gmail\.com|@[a-z0-9.-]+\.[a-z]{2,}/i.test(label)
        ) {
          accountLabel = label;
          break;
        }
      }

      const hasSignInBtn = Array.from(document.querySelectorAll('a, button')).some((el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const txt = ((el as HTMLElement).innerText || el.textContent || '').trim();
        return /^(Acceder|Iniciar sesión|Sign in)$/i.test(txt);
      });

      const hasAvatarImg = Boolean(
        document.querySelector('img[src*="googleusercontent.com/a/"], img[src*="lh3.googleusercontent.com"]')
      );

      const hasSignedInMeetActions =
        bodyLower.includes('nueva reunión') ||
        bodyLower.includes('new meeting') ||
        bodyLower.includes('ingresa un código') ||
        bodyLower.includes('enter a code');

      return {
        accountLabel,
        hasSignInBtn,
        hasAvatarImg,
        hasSignedInMeetActions,
      };
    });

    const redirectedToLogin = url.includes('accounts.google.com');
    const isAuthenticated =
      !redirectedToLogin &&
      (Boolean(inspection.accountLabel) || inspection.hasAvatarImg) &&
      !inspection.hasSignInBtn;

    let accountName: string | null = null;
    let accountEmail: string | null = null;

    if (inspection.accountLabel) {
      const emailMatch = inspection.accountLabel.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
      if (emailMatch) {
        accountEmail = emailMatch[1];
      }
      // Example: "Cuenta de Google: RecordingBot · Notetaker (josue@gmail.com)"
      const cleaned = inspection.accountLabel
        .replace(/^(Cuenta de Google|Google Account|Google-Konto)\s*:\s*/i, '')
        .replace(/\([^)]*@[^)]*\)/g, '')
        .replace(/[\r\n]+/g, ' ')
        .trim();
      if (cleaned) {
        accountName = cleaned;
      }
    }

    if (!isAuthenticated) {
      return {
        valid: false,
        accountName: null,
        accountEmail: null,
        message: 'La sesión expiró o Google Meet la muestra sin iniciar sesión. Vuelve a exportar las cookies.',
      };
    }

    const refreshedState = await page.context().storageState().catch(() => null);
    return {
      valid: true,
      accountName: accountName || 'Cuenta Google Conectada',
      accountEmail,
      encryptedStorageState: refreshedState ? encryptStorageState(refreshedState) : encryptedStorageState,
      message: `Sesión activa verificada${accountEmail ? ` (${accountEmail})` : ''}.`,
    };
  } finally {
    if (page) {
      const ctx = page.context();
      await page.close().catch(() => {});
      await ctx?.close().catch(() => {});
    }
    chromeSlotManager.releaseSlot(slot);
  }
}
