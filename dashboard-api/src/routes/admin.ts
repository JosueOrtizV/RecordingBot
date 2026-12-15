import { Router, Request, Response } from 'express';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { query } from '../db.js';
import {
  encryptStorageState,
  getInternalBotAuthSecret,
  getStoredBotGoogleAuth,
  normalizeGoogleStorageState,
  saveBotGoogleAuth,
  toAdminBotAuthView,
} from '../services/botGoogleAuth.js';

const router = Router();

// Apply auth + admin verification to all admin routes
router.use(requireAuth, requireAdmin);

/**
 * GET /api/admin/users
 * Devuelve el listado completo de usuarios registrados con métricas agregadas operativas.
 * PRIVACIDAD POR DISEÑO: No expone títulos de reuniones, archivos en Drive ni transcripciones.
 */
router.get('/users', async (req: Request, res: Response) => {
  try {
    const usersRes = await query(`
      SELECT 
        u.id, 
        u.email, 
        u.name, 
        u.picture_url, 
        u.bot_display_name, 
        COALESCE(u.role, 'user') AS role, 
        u.is_active, 
        u.created_at, 
        u.last_login_at,
        COUNT(r.id) FILTER (WHERE r.status = 'completed') AS total_recordings,
        COALESCE(SUM(r.duration_seconds) FILTER (WHERE r.status = 'completed'), 0) AS total_duration_seconds
      FROM users u
      LEFT JOIN recordings r ON r.user_id = u.id
      GROUP BY u.id
      ORDER BY u.created_at ASC
    `);

    const users = usersRes.rows.map((row) => ({
      id: row.id,
      email: row.email,
      name: row.name,
      pictureUrl: row.picture_url,
      botDisplayName: row.bot_display_name,
      role: row.role,
      isActive: Boolean(row.is_active),
      createdAt: row.created_at,
      lastLoginAt: row.last_login_at,
      totalRecordings: parseInt(row.total_recordings, 10) || 0,
      totalDurationSeconds: parseInt(row.total_duration_seconds, 10) || 0,
    }));

    res.json({ users });
  } catch (err: any) {
    console.error('Error fetching admin users:', err);
    res.status(500).json({ error: 'Error al obtener la lista de usuarios.' });
  }
});

/**
 * GET /api/admin/stats
 * Resumen global del estado del sistema y recursos.
 */
router.get('/stats', async (_req: Request, res: Response) => {
  try {
    const statsRes = await query(`
      SELECT 
        COUNT(u.id) AS total_users,
        COUNT(u.id) FILTER (WHERE u.is_active = true) AS active_users,
        COUNT(u.id) FILTER (WHERE u.is_active = false) AS suspended_users,
        COUNT(u.id) FILTER (WHERE u.role = 'admin') AS admin_users
      FROM users u
    `);

    const recordingsRes = await query(`
      SELECT 
        COUNT(id) AS total_recordings,
        COALESCE(SUM(duration_seconds), 0) AS total_duration_seconds
      FROM recordings
      WHERE status = 'completed'
    `);

    const userStats = statsRes.rows[0];
    const recStats = recordingsRes.rows[0];

    res.json({
      totalUsers: parseInt(userStats.total_users, 10) || 0,
      activeUsers: parseInt(userStats.active_users, 10) || 0,
      suspendedUsers: parseInt(userStats.suspended_users, 10) || 0,
      adminUsers: parseInt(userStats.admin_users, 10) || 0,
      totalRecordings: parseInt(recStats.total_recordings, 10) || 0,
      totalDurationSeconds: parseInt(recStats.total_duration_seconds, 10) || 0,
    });
  } catch (err: any) {
    console.error('Error fetching admin stats:', err);
    res.status(500).json({ error: 'Error al obtener estadísticas globales.' });
  }
});

/**
 * PATCH /api/admin/users/:id/status
 * Activa o suspende una cuenta de usuario.
 */
router.patch('/users/:id/status', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { isActive } = req.body;

    if (typeof isActive !== 'boolean') {
      res.status(400).json({ error: 'El campo isActive debe ser un booleano (true/false).' });
      return;
    }

    // Prevent self-deactivation
    if (req.user!.id === id && !isActive) {
      res.status(400).json({ error: 'No puedes desactivar tu propia cuenta de administrador.' });
      return;
    }

    const checkRes = await query('SELECT id, email, name, role FROM users WHERE id = $1', [id]);
    if (checkRes.rows.length === 0) {
      res.status(404).json({ error: 'Usuario no encontrado.' });
      return;
    }

    const targetUser = checkRes.rows[0];

    // Update status
    await query(
      'UPDATE users SET is_active = $1, updated_at = NOW() WHERE id = $2',
      [isActive, id]
    );

    console.log(`[Admin] User ${targetUser.email} status changed to isActive=${isActive} by admin ${req.user!.email}`);

    res.json({
      success: true,
      message: `Cuenta de ${targetUser.name || targetUser.email} ${isActive ? 'activada' : 'suspendida'} exitosamente.`,
      isActive,
    });
  } catch (err: any) {
    console.error('Error updating user status:', err);
    res.status(500).json({ error: 'Error al actualizar el estado del usuario.' });
  }
});

/**
 * PATCH /api/admin/users/:id/role
 * Cambia el rol de un usuario entre 'admin' y 'user'.
 */
router.patch('/users/:id/role', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { role } = req.body;

    if (role !== 'admin' && role !== 'user') {
      res.status(400).json({ error: 'Rol inválido. Los roles permitidos son "admin" o "user".' });
      return;
    }

    // Prevent self-demotion to avoid losing all admins
    if (req.user!.id === id && role !== 'admin') {
      res.status(400).json({ error: 'No puedes revocar tus propios privilegios de administrador.' });
      return;
    }

    const checkRes = await query('SELECT id, email, name, role FROM users WHERE id = $1', [id]);
    if (checkRes.rows.length === 0) {
      res.status(404).json({ error: 'Usuario no encontrado.' });
      return;
    }

    const targetUser = checkRes.rows[0];

    await query(
      'UPDATE users SET role = $1, updated_at = NOW() WHERE id = $2',
      [role, id]
    );

    console.log(`[Admin] User ${targetUser.email} role changed to ${role} by admin ${req.user!.email}`);

    res.json({
      success: true,
      message: `Rol de ${targetUser.name || targetUser.email} actualizado a ${role}.`,
      role,
    });
  } catch (err: any) {
    console.error('Error updating user role:', err);
    res.status(500).json({ error: 'Error al actualizar el rol del usuario.' });
  }
});

async function runLiveSessionVerification(
  encryptedStorageState: string,
  updatedBy?: string | null
): Promise<{
  ok: boolean;
  valid: boolean;
  sessionStatus: 'active' | 'expired' | 'error';
  accountName: string | null;
  accountEmail: string | null;
  message: string;
}> {
  const meetingBotUrl = process.env.MEETING_BOT_URL || 'http://meeting-bot:3000';
  try {
    const resp = await fetch(`${meetingBotUrl}/internal/google-auth/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Secret': getInternalBotAuthSecret(),
      },
      body: JSON.stringify({ encryptedStorageState }),
    });
    const data = (await resp.json().catch(() => ({}))) as any;

    if (!resp.ok) {
      return {
        ok: false,
        valid: false,
        sessionStatus: 'error',
        accountName: null,
        accountEmail: null,
        message: data.error || `Error de verificación (${resp.status})`,
      };
    }

    const sessionStatus: 'active' | 'expired' = data.valid ? 'active' : 'expired';
    const nextEncrypted =
      typeof data.encryptedStorageState === 'string' && data.encryptedStorageState
        ? data.encryptedStorageState
        : encryptedStorageState;

    await saveBotGoogleAuth(
      {
        sessionStatus,
        accountName: data.accountName || null,
        accountEmail: data.accountEmail || null,
        encryptedStorageState: nextEncrypted,
        lastVerifiedAt: new Date().toISOString(),
        ...(data.valid ? { lastRefreshedAt: new Date().toISOString(), lastError: null } : { lastError: data.message || 'Sesión expirada en Google Meet' }),
      },
      updatedBy
    );

    return {
      ok: true,
      valid: Boolean(data.valid),
      sessionStatus,
      accountName: data.accountName || null,
      accountEmail: data.accountEmail || null,
      message: data.message || (data.valid ? 'Sesión verificada y activa.' : 'La sesión expiró o requiere iniciar sesión nuevamente.'),
    };
  } catch (err: any) {
    return {
      ok: false,
      valid: false,
      sessionStatus: 'error',
      accountName: null,
      accountEmail: null,
      message: err?.message || 'No se pudo contactar a meeting-bot para verificar la sesión.',
    };
  }
}

/**
 * GET /api/admin/bot-auth
 * Devuelve el estado de la cuenta Google global del bot (sin exponer cookies ni secretos).
 */
router.get('/bot-auth', async (_req: Request, res: Response) => {
  try {
    const stored = await getStoredBotGoogleAuth();
    res.json({ botAuth: toAdminBotAuthView(stored) });
  } catch (err: any) {
    console.error('Error fetching bot auth config:', err);
    res.status(500).json({ error: 'Error al obtener la configuración de acceso del bot.' });
  }
});

/**
 * PUT /api/admin/bot-auth/config
 * Cambia el modo global ('authenticated' | 'anonymous') y si se usa respaldo automático.
 */
router.put('/bot-auth/config', async (req: Request, res: Response) => {
  try {
    const { mode, fallbackEnabled } = req.body;
    const current = await getStoredBotGoogleAuth();

    if (mode !== undefined && mode !== 'authenticated' && mode !== 'anonymous') {
      res.status(400).json({ error: 'Modo inválido. Debe ser "authenticated" o "anonymous".' });
      return;
    }

    const nextMode = mode ?? current.mode;
    if (nextMode === 'authenticated' && !current.encryptedStorageState) {
      res.status(400).json({
        error: 'Primero conecta una sesión de Google del bot antes de activar el modo Con Cuenta.',
      });
      return;
    }

    const nextFallback =
      typeof fallbackEnabled === 'boolean' ? fallbackEnabled : current.fallbackEnabled;

    const updated = await saveBotGoogleAuth(
      {
        mode: nextMode,
        fallbackEnabled: nextFallback,
      },
      req.user!.id
    );

    console.log(
      `[Admin] Bot Google Auth config updated by ${req.user!.email}: mode=${updated.mode}, fallback=${updated.fallbackEnabled}`
    );

    res.json({
      success: true,
      botAuth: toAdminBotAuthView(updated),
    });
  } catch (err: any) {
    console.error('Error updating bot auth config:', err);
    res.status(500).json({ error: 'Error al guardar la configuración del bot.' });
  }
});

/**
 * POST /api/admin/bot-auth/session
 * Sube un JSON de storageState / cookies de Chrome, lo cifra con AES-256-GCM y lo verifica en Meet.
 */
router.post('/bot-auth/session', async (req: Request, res: Response) => {
  try {
    const { sessionJson, accountLabel, activateMode, verifyNow } = req.body;
    const normalized = normalizeGoogleStorageState(sessionJson);
    const encrypted = encryptStorageState(normalized);

    const shouldVerify = verifyNow !== false;
    const initialMode = activateMode === false ? (await getStoredBotGoogleAuth()).mode : 'authenticated';

    let saved = await saveBotGoogleAuth(
      {
        mode: initialMode,
        encryptedStorageState: encrypted,
        sessionStatus: 'active',
        accountName: typeof accountLabel === 'string' && accountLabel.trim() ? accountLabel.trim() : null,
        lastError: null,
        lastRefreshedAt: new Date().toISOString(),
      },
      req.user!.id
    );

    let verification: Awaited<ReturnType<typeof runLiveSessionVerification>> | null = null;
    if (shouldVerify) {
      verification = await runLiveSessionVerification(encrypted, req.user!.id);
      if (verification.ok && !verification.valid) {
        // Keep anonymous fallback safe if uploaded cookies were already expired
        saved = await saveBotGoogleAuth(
          {
            mode: 'anonymous',
            sessionStatus: 'expired',
            lastError: verification.message,
          },
          req.user!.id
        );
      } else {
        saved = await getStoredBotGoogleAuth();
      }
    }

    res.json({
      success: true,
      botAuth: toAdminBotAuthView(saved),
      verification,
    });
  } catch (err: any) {
    console.error('Error saving bot Google session:', err);
    res.status(400).json({ error: err?.message || 'No se pudo procesar la sesión de Google proporcionada.' });
  }
});

/**
 * POST /api/admin/bot-auth/verify
 * Prueba en vivo la sesión almacenada dentro de un slot libre de chrome-cdp.
 */
router.post('/bot-auth/verify', async (req: Request, res: Response) => {
  try {
    const current = await getStoredBotGoogleAuth();
    if (!current.encryptedStorageState) {
      res.status(400).json({ error: 'No hay ninguna sesión de Google guardada para verificar.' });
      return;
    }

    const verification = await runLiveSessionVerification(current.encryptedStorageState, req.user!.id);
    const updated = await getStoredBotGoogleAuth();

    if (!verification.ok) {
      res.status(409).json({
        error: verification.message,
        botAuth: toAdminBotAuthView(updated),
      });
      return;
    }

    res.json({
      success: true,
      verification,
      botAuth: toAdminBotAuthView(updated),
    });
  } catch (err: any) {
    console.error('Error verifying bot Google session:', err);
    res.status(500).json({ error: 'Error al verificar la sesión del bot en Google Meet.' });
  }
});

/**
 * DELETE /api/admin/bot-auth/session
 * Elimina la sesión Google del bot y vuelve a modo Sin Cuenta (Anónimo).
 */
router.delete('/bot-auth/session', async (req: Request, res: Response) => {
  try {
    const updated = await saveBotGoogleAuth(
      {
        mode: 'anonymous',
        sessionStatus: 'unconfigured',
        accountName: null,
        accountEmail: null,
        encryptedStorageState: null,
        lastVerifiedAt: null,
        lastRefreshedAt: null,
        lastError: null,
      },
      req.user!.id
    );

    console.log(`[Admin] Bot Google session disconnected by ${req.user!.email}`);

    res.json({
      success: true,
      botAuth: toAdminBotAuthView(updated),
    });
  } catch (err: any) {
    console.error('Error disconnecting bot Google session:', err);
    res.status(500).json({ error: 'Error al desconectar la cuenta del bot.' });
  }
});

async function handleRemoteLoginStateResponse(data: any, adminUserId: string) {
  if (data?.status === 'completed' && data?.encryptedStorageState) {
    const saved = await saveBotGoogleAuth(
      {
        mode: 'authenticated',
        sessionStatus: 'active',
        accountName: data.accountName || 'Cuenta Google Conectada',
        accountEmail: data.accountEmail || null,
        encryptedStorageState: data.encryptedStorageState,
        lastVerifiedAt: new Date().toISOString(),
        lastRefreshedAt: new Date().toISOString(),
        lastError: null,
      },
      adminUserId
    );
    return {
      status: 'completed' as const,
      botAuth: toAdminBotAuthView(saved),
    };
  }
  return data;
}

/**
 * POST /api/admin/bot-auth/login/start
 * Inicia una sesión interactiva de navegador en el servidor (sin IP jump ni cookies externas).
 */
router.post('/bot-auth/login/start', async (_req: Request, res: Response) => {
  const meetingBotUrl = process.env.MEETING_BOT_URL || 'http://meeting-bot:3000';
  try {
    const resp = await fetch(`${meetingBotUrl}/internal/google-auth/login/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Secret': getInternalBotAuthSecret(),
      },
    });
    const data = (await resp.json().catch(() => ({}))) as any;
    res.status(resp.status).json(data);
  } catch (err: any) {
    res.status(502).json({ error: err?.message || 'No se pudo iniciar el navegador remoto del bot.' });
  }
});

/**
 * GET /api/admin/bot-auth/login/:sessionId/state
 */
router.get('/bot-auth/login/:sessionId/state', async (req: Request, res: Response) => {
  const meetingBotUrl = process.env.MEETING_BOT_URL || 'http://meeting-bot:3000';
  const sessionId = String(req.params.sessionId);
  try {
    const resp = await fetch(`${meetingBotUrl}/internal/google-auth/login/${encodeURIComponent(sessionId)}/state`, {
      headers: { 'X-Internal-Secret': getInternalBotAuthSecret() },
    });
    const data = (await resp.json().catch(() => ({}))) as any;
    if (!resp.ok) {
      res.status(resp.status).json(data);
      return;
    }
    res.json(await handleRemoteLoginStateResponse(data, req.user!.id));
  } catch (err: any) {
    res.status(502).json({ error: err?.message || 'No se pudo consultar el navegador remoto.' });
  }
});

/**
 * POST /api/admin/bot-auth/login/:sessionId/action
 */
router.post('/bot-auth/login/:sessionId/action', async (req: Request, res: Response) => {
  const meetingBotUrl = process.env.MEETING_BOT_URL || 'http://meeting-bot:3000';
  const sessionId = String(req.params.sessionId);
  try {
    const resp = await fetch(`${meetingBotUrl}/internal/google-auth/login/${encodeURIComponent(sessionId)}/action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Secret': getInternalBotAuthSecret(),
      },
      body: JSON.stringify(req.body || {}),
    });
    const data = (await resp.json().catch(() => ({}))) as any;
    if (!resp.ok) {
      res.status(resp.status).json(data);
      return;
    }
    res.json(await handleRemoteLoginStateResponse(data, req.user!.id));
  } catch (err: any) {
    res.status(502).json({ error: err?.message || 'Error enviando acción al navegador remoto.' });
  }
});

/**
 * DELETE /api/admin/bot-auth/login/:sessionId
 */
router.delete('/bot-auth/login/:sessionId', async (req: Request, res: Response) => {
  const meetingBotUrl = process.env.MEETING_BOT_URL || 'http://meeting-bot:3000';
  const sessionId = String(req.params.sessionId);
  try {
    await fetch(`${meetingBotUrl}/internal/google-auth/login/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
      headers: { 'X-Internal-Secret': getInternalBotAuthSecret() },
    });
  } catch {
    // Ignore close failure
  }
  res.json({ ok: true });
});

export default router;
