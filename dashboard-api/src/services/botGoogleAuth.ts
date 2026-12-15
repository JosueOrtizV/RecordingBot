import crypto from 'crypto';
import { config } from '../config.js';
import { query } from '../db.js';
import { getRedisClient } from './redisService.js';

export type BotGoogleAuthMode = 'authenticated' | 'anonymous';
export type BotSessionStatus = 'unconfigured' | 'active' | 'expired' | 'error';

export interface StoredBotGoogleAuth {
  mode: BotGoogleAuthMode;
  fallbackEnabled: boolean;
  sessionStatus: BotSessionStatus;
  accountName: string | null;
  accountEmail: string | null;
  encryptedStorageState: string | null;
  lastVerifiedAt: string | null;
  lastRefreshedAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

export interface AdminBotAuthView {
  mode: BotGoogleAuthMode;
  fallbackEnabled: boolean;
  sessionStatus: BotSessionStatus;
  accountName: string | null;
  accountEmail: string | null;
  hasSession: boolean;
  lastVerifiedAt: string | null;
  lastRefreshedAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

export interface PublicBotAuthSummary {
  mode: BotGoogleAuthMode;
  fallbackEnabled: boolean;
  accountName: string | null;
  hasActiveAccount: boolean;
}

export interface PlaywrightCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'Strict' | 'Lax' | 'None';
}

export interface PlaywrightStorageState {
  cookies: PlaywrightCookie[];
  origins: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }>;
}

const SYSTEM_SETTINGS_KEY = 'google_meet_bot_auth';
export const BOT_GOOGLE_AUTH_REDIS_KEY = 'recordingbot:bot:google_auth_config';

function getEncryptionSecret(): string {
  return process.env.BOT_AUTH_ENCRYPTION_KEY || config.jwtSecret;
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

export function encryptStorageState(state: PlaywrightStorageState): string {
  const key = deriveAesKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(state), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${authTag.toString('base64')}.${encrypted.toString('base64')}`;
}

export function decryptStorageState(payload: string): PlaywrightStorageState {
  const parts = payload.split('.');
  if (parts.length !== 3) {
    throw new Error('Formato de sesión cifrada inválido.');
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
  return JSON.parse(decrypted.toString('utf8')) as PlaywrightStorageState;
}

function defaultBotGoogleAuth(): StoredBotGoogleAuth {
  return {
    mode: 'anonymous',
    fallbackEnabled: true,
    sessionStatus: 'unconfigured',
    accountName: null,
    accountEmail: null,
    encryptedStorageState: null,
    lastVerifiedAt: null,
    lastRefreshedAt: null,
    lastError: null,
    updatedAt: new Date().toISOString(),
  };
}

function normalizeSameSite(raw?: unknown): 'Strict' | 'Lax' | 'None' {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'strict') return 'Strict';
  if (val === 'none' || val === 'no_restriction' || val === 'unspecified') return 'None';
  return 'Lax';
}

function normalizeExpires(raw?: unknown): number {
  if (raw === undefined || raw === null || raw === -1) return -1;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return -1;
  // Convert ms timestamps to unix seconds if needed
  return num > 1e12 ? Math.floor(num / 1000) : Math.floor(num);
}

/**
 * Accepts either a Playwright storageState JSON ({ cookies: [...] })
 * or a Chrome extension cookie export array ([{ name, value, domain, ... }]).
 */
export function normalizeGoogleStorageState(rawInput: unknown): PlaywrightStorageState {
  let parsed: any = rawInput;
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (!trimmed) {
      throw new Error('El contenido JSON de la sesión está vacío.');
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('El texto proporcionado no es un JSON válido.');
    }
  }

  let rawCookies: any[] = [];
  let rawOrigins: any[] = [];

  if (Array.isArray(parsed)) {
    rawCookies = parsed;
  } else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.cookies)) {
    rawCookies = parsed.cookies;
    if (Array.isArray(parsed.origins)) {
      rawOrigins = parsed.origins;
    }
  } else {
    throw new Error(
      'Formato no reconocido. Sube un archivo storageState.json ({ "cookies": [...] }) o un arreglo de cookies exportado desde Chrome.'
    );
  }

  const normalizedCookies: PlaywrightCookie[] = rawCookies
    .filter((c) => c && typeof c.name === 'string' && typeof c.value === 'string' && typeof c.domain === 'string')
    .filter((c) => {
      const d = c.domain.toLowerCase();
      return (
        d.includes('google.com') ||
        d.includes('googleusercontent.com') ||
        d.includes('gstatic.com') ||
        d.includes('youtube.com')
      );
    })
    .map((c) => {
      const sameSite = normalizeSameSite(c.sameSite);
      const secure = sameSite === 'None' ? true : Boolean(c.secure ?? true);
      return {
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: typeof c.path === 'string' && c.path ? c.path : '/',
        expires: normalizeExpires(c.expires ?? c.expirationDate),
        httpOnly: Boolean(c.httpOnly),
        secure,
        sameSite,
      };
    });

  if (normalizedCookies.length === 0) {
    throw new Error('No se encontraron cookies de Google (*.google.com) en el JSON proporcionado.');
  }

  const coreCookieNames = new Set([
    'SID',
    'SAPISID',
    'HSID',
    'SSID',
    'APISID',
    '__Secure-1PSID',
    '__Secure-3PSID',
    '__Secure-1PAPISID',
    '__Secure-3PAPISID',
  ]);
  const hasCoreAuthCookie = normalizedCookies.some((c) => coreCookieNames.has(c.name) && c.value.length > 0);
  if (!hasCoreAuthCookie) {
    throw new Error(
      'Las cookies subidas no contienen una sesión autenticada de Google (faltan SID/SAPISID/__Secure-1PSID). Asegúrate de haber iniciado sesión en meet.google.com antes de exportar.'
    );
  }

  const normalizedOrigins = rawOrigins
    .filter((o) => o && typeof o.origin === 'string' && Array.isArray(o.localStorage))
    .map((o) => ({
      origin: o.origin,
      localStorage: o.localStorage.filter(
        (item: any) => item && typeof item.name === 'string' && typeof item.value === 'string'
      ),
    }));

  return {
    cookies: normalizedCookies,
    origins: normalizedOrigins,
  };
}

export async function getStoredBotGoogleAuth(): Promise<StoredBotGoogleAuth> {
  try {
    const res = await query('SELECT value FROM system_settings WHERE key = $1', [SYSTEM_SETTINGS_KEY]);
    if (res.rows.length === 0) {
      return defaultBotGoogleAuth();
    }
    return {
      ...defaultBotGoogleAuth(),
      ...(res.rows[0].value || {}),
    };
  } catch (err) {
    console.warn('[BotGoogleAuth] Failed reading system_settings, using default:', err);
    return defaultBotGoogleAuth();
  }
}

export function toAdminBotAuthView(stored: StoredBotGoogleAuth): AdminBotAuthView {
  return {
    mode: stored.mode,
    fallbackEnabled: stored.fallbackEnabled,
    sessionStatus: stored.sessionStatus,
    accountName: stored.accountName,
    accountEmail: stored.accountEmail,
    hasSession: Boolean(stored.encryptedStorageState),
    lastVerifiedAt: stored.lastVerifiedAt,
    lastRefreshedAt: stored.lastRefreshedAt,
    lastError: stored.lastError,
    updatedAt: stored.updatedAt,
  };
}

export function toPublicBotAuthSummary(stored: StoredBotGoogleAuth): PublicBotAuthSummary {
  return {
    mode: stored.mode,
    fallbackEnabled: stored.fallbackEnabled,
    accountName: stored.accountName,
    hasActiveAccount: Boolean(stored.encryptedStorageState) && stored.sessionStatus === 'active',
  };
}

export async function syncBotGoogleAuthToRedis(stored: StoredBotGoogleAuth): Promise<void> {
  const payload = JSON.stringify({
    mode: stored.mode,
    fallbackEnabled: stored.fallbackEnabled,
    sessionStatus: stored.sessionStatus,
    accountName: stored.accountName,
    accountEmail: stored.accountEmail,
    encryptedStorageState: stored.encryptedStorageState,
    updatedAt: stored.updatedAt,
  });
  await getRedisClient().set(BOT_GOOGLE_AUTH_REDIS_KEY, payload);
}

export async function saveBotGoogleAuth(
  patch: Partial<StoredBotGoogleAuth>,
  updatedBy?: string | null
): Promise<StoredBotGoogleAuth> {
  const current = await getStoredBotGoogleAuth();
  const next: StoredBotGoogleAuth = {
    ...current,
    ...patch,
    updatedAt: new Date().toISOString(),
  };

  await query(
    `INSERT INTO system_settings (key, value, updated_at, updated_by)
     VALUES ($1, $2::jsonb, NOW(), $3)
     ON CONFLICT (key) DO UPDATE SET
       value = EXCLUDED.value,
       updated_at = NOW(),
       updated_by = COALESCE($3, system_settings.updated_by)`,
    [SYSTEM_SETTINGS_KEY, JSON.stringify(next), updatedBy || null]
  );

  await syncBotGoogleAuthToRedis(next);
  return next;
}

export async function initializeBotGoogleAuthSync(): Promise<void> {
  const stored = await getStoredBotGoogleAuth();
  await syncBotGoogleAuthToRedis(stored);
  console.log(
    `[Dashboard-API] Bot Google Auth synced to Redis (mode=${stored.mode}, status=${stored.sessionStatus}, fallback=${stored.fallbackEnabled})`
  );
}
