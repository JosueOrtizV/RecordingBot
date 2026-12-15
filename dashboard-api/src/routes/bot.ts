import { Router, Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { requireAuth } from '../middleware/auth.js';
import { query } from '../db.js';
import { config } from '../config.js';
import { pushMeetingJob, getQueueStats, removePendingMeetingJob } from '../services/redisService.js';
import {
  getStoredBotGoogleAuth,
  saveBotGoogleAuth,
  verifyInternalBotAuthSecret,
} from '../services/botGoogleAuth.js';

const router = Router();

function normalizeMeetingUrl(url: string): string {
  const clean = url.trim();
  const match = clean.match(/(?:meet\.google\.com\/(?:meet\/)?|^)([a-z]{3}-[a-z]{4}-[a-z]{3})/i);
  if (match) {
    return `https://meet.google.com/${match[1].toLowerCase()}`;
  }
  return clean.split('?')[0].split('#')[0].replace(/\/+$/, '');
}

// POST /api/bot/join
router.post('/join', requireAuth, async (req: Request, res: Response) => {
  try {
    const user = req.user!;
    const { url, meetingTitle, recordingMode } = req.body;

    if (!url || typeof url !== 'string') {
      res.status(400).json({ error: 'La URL de la reunión es requerida.' });
      return;
    }

    const cleanUrl = url.trim();
    const canonicalUrl = normalizeMeetingUrl(cleanUrl);
    const meetRegex = /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/i;
    if (!meetRegex.test(canonicalUrl)) {
      res.status(400).json({ error: 'URL de Google Meet inválida. Formato esperado: https://meet.google.com/xxx-xxxx-xxx' });
      return;
    }

    // Check if the current user already has an active or pending bot for this meeting
    const userExisting = await query(
      `SELECT id, status, meeting_title, recording_mode
       FROM recordings
       WHERE user_id = $1
         AND meeting_url LIKE $2
         AND status IN ('pending', 'recording', 'processing')`,
      [user.id, `${canonicalUrl}%`]
    );

    if (userExisting.rows.length > 0) {
      res.status(409).json({
        error: 'Ya tienes un bot en camino o grabando esta reunión.',
        botId: userExisting.rows[0].id,
      });
      return;
    }

    // Fetch user settings and tokens
    const userRes = await query('SELECT name, google_tokens, bot_display_name FROM users WHERE id = $1', [user.id]);
    const settingsRes = await query('SELECT * FROM user_settings WHERE user_id = $1', [user.id]);

    const userRow = userRes.rows[0] || {};
    const defaultBotName = userRow.name ? `${userRow.name}'s Notetaker` : config.botDisplayName;
    const googleTokens = userRow.google_tokens;
    const botDisplayName = userRow.bot_display_name || defaultBotName;
    const settings = settingsRes.rows[0] || {};

    const mode = recordingMode || (settings.enable_video ? 'video' : (settings.enable_audio ? 'audio' : 'transcript_only'));
    let title = meetingTitle?.trim();
    if (!title) {
      const titleRes = await query(
        `SELECT title FROM scheduled_meetings
         WHERE meet_url LIKE $1
           AND start_time >= NOW() - INTERVAL '3 hours'
           AND start_time <= NOW() + INTERVAL '2 hours'
           AND title IS NOT NULL AND length(title) > 0
         ORDER BY start_time DESC
         LIMIT 1`,
        [`${canonicalUrl}%`]
      );
      if (titleRes.rows.length > 0 && titleRes.rows[0].title) {
        title = titleRes.rows[0].title;
      } else {
        title = 'Reunión On-Demand (Panel)';
      }
    }

    // Check if ANOTHER user already has an active or pending recording for this canonical URL (Deduplication)
    const existingRecordingRes = await query(
      `SELECT id, user_id, owner_user_id, dedup_group_id, recording_mode, status, meeting_title
       FROM recordings
       WHERE meeting_url LIKE $1
         AND status IN ('pending', 'recording', 'processing')
       ORDER BY created_at ASC
       LIMIT 1`,
      [`${canonicalUrl}%`]
    );

    if (existingRecordingRes.rows.length > 0) {
      const existing = existingRecordingRes.rows[0];
      const dedupGroupId = existing.dedup_group_id || uuidv4();
      const primaryOwnerId = existing.owner_user_id || existing.user_id;

      // If existing recording didn't have dedup_group_id yet, update it now
      if (!existing.dedup_group_id) {
        await query(
          `UPDATE recordings
           SET dedup_group_id = $1, owner_user_id = $2
           WHERE id = $3`,
          [dedupGroupId, primaryOwnerId, existing.id]
        );
      }

      // Pre-create recording entry linked to this dedup group for the joining user
      const newRecordId = uuidv4();
      await query(
        `INSERT INTO recordings (
           id, user_id, owner_user_id, meeting_title, meeting_url,
           recording_mode, status, dedup_group_id, started_at, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW())`,
        [
          newRecordId,
          user.id,
          primaryOwnerId,
          title,
          canonicalUrl,
          existing.recording_mode,
          existing.status,
          dedupGroupId,
        ]
      );

      const stats = await getQueueStats();

      res.status(200).json({
        success: true,
        botId: newRecordId,
        dedup: true,
        message: 'Ya hay un bot grabando esta reunión. Tu cuenta fue enlazada a la grabación compartida sin duplicar bots.',
        queueDepth: stats.pending,
        estimatedWait: '0 min (Grabando)',
      });
      return;
    }

    // Check server capacity before enqueuing a new bot
    const maxConcurrent = process.env.MAX_CONCURRENT_JOBS ? Number(process.env.MAX_CONCURRENT_JOBS) : 4;
    const activeRes = await query(
      `SELECT COUNT(*) as count FROM recordings WHERE status IN ('pending', 'recording', 'processing')`
    );
    const totalActive = parseInt(activeRes.rows[0]?.count || '0', 10);
    if (totalActive >= maxConcurrent + 6) {
      res.status(429).json({
        error: 'El servidor se encuentra a máxima capacidad en este momento. Por favor espera a que concluyan algunas reuniones antes de despachar más bots.',
      });
      return;
    }

    // Check if other teammates have this meeting scheduled in their calendar around now (-3h to +1h)
    const scheduledTeammatesRes = await query(
      `SELECT DISTINCT sm.user_id, sm.title, sm.calendar_event_id, u.name, u.email
       FROM scheduled_meetings sm
       JOIN users u ON u.id = sm.user_id
       WHERE sm.meet_url LIKE $1
         AND sm.user_id != $2
         AND u.is_active = true
         AND sm.start_time >= NOW() - INTERVAL '3 hours'
         AND sm.start_time <= NOW() + INTERVAL '1 hour'`,
      [`${canonicalUrl}%`, user.id]
    );

    const hasTeammates = scheduledTeammatesRes.rows.length > 0;
    const dedupGroupId = hasTeammates ? uuidv4() : null;

    const botId = uuidv4();
    const eventId = `manual_${botId.substring(0, 8)}`;

    // Create recording entry in DB for the requester
    await query(
      `INSERT INTO recordings (
         id, user_id, owner_user_id, meeting_title, meeting_url,
         calendar_event_id, recording_mode, status, dedup_group_id, started_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, NOW())`,
      [botId, user.id, user.id, title, canonicalUrl, eventId, mode, dedupGroupId]
    );

    // Pre-create linked recording entries for any teammates who also had this meeting scheduled
    if (hasTeammates) {
      for (const teammate of scheduledTeammatesRes.rows) {
        const teammateRecordId = uuidv4();
        await query(
          `INSERT INTO recordings (
             id, user_id, owner_user_id, meeting_title, meeting_url,
             calendar_event_id, recording_mode, status, dedup_group_id, started_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, NOW())`,
          [
            teammateRecordId,
            teammate.user_id,
            user.id, // Requester is the Drive owner
            teammate.title || title,
            canonicalUrl,
            teammate.calendar_event_id || eventId,
            mode,
            dedupGroupId,
          ]
        );
      }
    }

    // Build payload for Redis consumer
    const jobPayload = {
      provider: 'google',
      url: canonicalUrl,
      name: hasTeammates ? 'RecordingBot · Notetaker' : botDisplayName,
      botId,
      eventId,
      userId: user.id,
      dedupGroupId,
      teamId: 'recording-bot',
      timezone: config.timezone,
      meetingTitle: title,
      recordingMode: mode,
      userTokens: googleTokens, // Pass OAuth tokens directly for Drive upload
      driveFolderName: settings.drive_folder_name || 'RecordingBot',
      startTime: new Date().toISOString(),
    };

    await pushMeetingJob(jobPayload);

    const stats = await getQueueStats();

    const teammateNames = scheduledTeammatesRes.rows.map((t: any) => t.name || t.email).join(', ');
    const responseMsg = hasTeammates
      ? `Bot despachado exitosamente. La grabación se sincronizará automáticamente en los paneles de: ${teammateNames}.`
      : 'Bot despachado exitosamente hacia la reunión.';

    res.status(202).json({
      success: true,
      botId,
      message: responseMsg,
      queueDepth: stats.pending,
      estimatedWait: stats.pending <= 1 ? '0 min (Iniciando)' : `~${stats.pending * 2} min (En cola)`,
    });
  } catch (err: any) {
    console.error('Error in manual bot join:', err);
    res.status(500).json({ error: err.message || 'Error al despachar el bot' });
  }
});

// GET /api/bot/status
router.get('/status', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id;
    const stats = await getQueueStats();

    // Check all active recordings from DB for global capacity calculation
    let allActiveRes = await query(
      `SELECT r.id, r.meeting_title, r.meeting_url, r.recording_mode, r.status, r.started_at, r.created_at, r.dedup_group_id, r.user_id, u.name as user_name
       FROM recordings r
       JOIN users u ON u.id = r.user_id
       WHERE r.status IN ('pending', 'recording', 'paused', 'processing')
         AND COALESCE(r.source, 'bot') = 'bot'
       ORDER BY r.started_at DESC`
    );

    // Reconcile zombie/orphaned recordings if worker restarted
    const meetingBotUrl = process.env.MEETING_BOT_URL || 'http://meeting-bot:3000';
    try {
      if (allActiveRes.rows.some((r: any) => ['recording', 'paused'].includes(r.status))) {
        const activeResp = await fetch(`${meetingBotUrl}/bot/active`, { signal: AbortSignal.timeout(1200) });
        if (activeResp.ok) {
          const activeData: any = await activeResp.json();
          const liveBotIds = new Set<string>((activeData.activeBots || []).map((b: any) => b.botId));
          const liveDedupGroupIds = new Set<string>();
          const liveMeetingUrls = new Set<string>();
          for (const r of allActiveRes.rows) {
            if (liveBotIds.has(r.id)) {
              if (r.dedup_group_id) liveDedupGroupIds.add(r.dedup_group_id);
              if (r.meeting_url) liveMeetingUrls.add(normalizeMeetingUrl(r.meeting_url));
            }
          }

          let hadZombies = false;
          for (const r of allActiveRes.rows) {
            if (['recording', 'paused'].includes(r.status)) {
              const ageMs = Date.now() - new Date(r.started_at || r.created_at).getTime();
              const isGroupAlive = Boolean(r.dedup_group_id && liveDedupGroupIds.has(r.dedup_group_id));
              const isUrlAlive = Boolean(r.meeting_url && liveMeetingUrls.has(normalizeMeetingUrl(r.meeting_url)));
              // If older than 180s and neither this recording nor its dedup group/meeting URL is alive in meeting-bot worker
              if (ageMs > 180_000 && !liveBotIds.has(r.id) && !isGroupAlive && !isUrlAlive) {
                hadZombies = true;
                await query(
                  `UPDATE recordings
                   SET status = 'failed',
                       error_message = 'Interrumpida por reinicio del servidor',
                       completed_at = NOW()
                   WHERE id = $1`,
                  [r.id]
                );
              }
            }
          }

          if (hadZombies) {
            allActiveRes = await query(
              `SELECT r.id, r.meeting_title, r.meeting_url, r.recording_mode, r.status, r.started_at, r.created_at, r.dedup_group_id, r.user_id, u.name as user_name
               FROM recordings r
               JOIN users u ON u.id = r.user_id
               WHERE r.status IN ('pending', 'recording', 'paused', 'processing')
                 AND COALESCE(r.source, 'bot') = 'bot'
               ORDER BY r.started_at DESC`
            );
          }
        }
      }
    } catch {
      // Worker offline or busy, continue
    }

    const allActiveRows = allActiveRes.rows;
    // Only return active recordings belonging to the current authenticated user (for privacy)
    const userActiveRows = allActiveRows.filter((r) => r.user_id === userId);

    const videoCount = allActiveRows.filter((r) => r.recording_mode === 'video').length;
    const audioCount = allActiveRows.filter((r) => r.recording_mode === 'audio').length;
    const textCount = allActiveRows.filter((r) => r.recording_mode === 'transcript_only').length;

    // Load calculation (100 = full capacity)
    const loadPercentage = Math.min(100, (videoCount * 45) + (audioCount * 15) + (textCount * 10));
    const availableVideoSlots = Math.max(0, videoCount < 2 && loadPercentage <= 55 ? (2 - videoCount) : 0);
    const availableAudioSlots = Math.max(0, Math.floor((100 - loadPercentage) / 15));

    const maxConcurrent = process.env.MAX_CONCURRENT_JOBS ? Number(process.env.MAX_CONCURRENT_JOBS) : 4;

    let statusLabel = 'Óptima';
    if (loadPercentage >= 90) statusLabel = 'Capacidad Máxima';
    else if (loadPercentage >= 50) statusLabel = 'Moderada';

    res.json({
      workers: {
        total: maxConcurrent,
        active: allActiveRows.length,
        idle: Math.max(0, maxConcurrent - allActiveRows.length),
      },
      capacity: {
        loadPercentage,
        videoCount,
        audioCount,
        textCount,
        maxVideo: 2,
        maxAudio: maxConcurrent,
        availableVideoSlots,
        availableAudioSlots: Math.min(availableAudioSlots, Math.max(0, maxConcurrent - allActiveRows.length)),
        statusLabel,
      },
      queue: stats,
      activeRecordings: userActiveRows,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/bot/active
router.get('/active', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id;
    const activeRes = await query(
      `SELECT id, meeting_title, meeting_url, recording_mode, status, started_at
       FROM recordings
       WHERE user_id = $1 AND status IN ('pending', 'recording', 'paused', 'processing')
       ORDER BY started_at DESC`,
      [userId]
    );

    res.json({ active: activeRes.rows });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/bot/recordings/:id/stop
router.post('/recordings/:id/stop', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id;
    const recordingId = req.params.id;
    const { save = true } = req.body;

    // 1. Verify recording exists and belongs to user
    const recRes = await query(
      `SELECT id, user_id, owner_user_id, status, meeting_title, calendar_event_id, dedup_group_id
       FROM recordings
       WHERE id = $1`,
      [recordingId]
    );

    if (recRes.rows.length === 0) {
      res.status(404).json({ error: 'Grabación no encontrada.' });
      return;
    }

    const rec = recRes.rows[0];

    // Ownership check
    if (rec.user_id !== userId) {
      res.status(403).json({ error: 'No tienes permiso para detener esta grabación.' });
      return;
    }

    // Check if already finished
    if (rec.status === 'completed' || rec.status === 'failed' || rec.status === 'cancelled') {
      res.status(400).json({ error: `La grabación ya se encuentra finalizada (${rec.status}).` });
      return;
    }

    // Handle deduplicated shared meetings
    if (rec.dedup_group_id) {
      const groupActiveRes = await query(
        `SELECT id, user_id, owner_user_id FROM recordings
         WHERE dedup_group_id = $1 AND status IN ('pending', 'recording')`,
        [rec.dedup_group_id]
      );

      const isMultipleActiveUsers = groupActiveRes.rows.length > 1;
      const isPendingLobby = rec.status === 'pending';
      const isManualOwner = Boolean(
        rec.owner_user_id &&
        rec.owner_user_id === userId &&
        String(rec.calendar_event_id || '').startsWith('manual_')
      );

      // If user wants to discard without saving (!save) AND other users are still in the meeting,
      // only unlink this user if the bot is already recording AND this user did not manually dispatch the bot.
      // If the bot is still in 'pending' (lobby) or the manual owner cancels it, stop the bot completely.
      if (!save && isMultipleActiveUsers && !isPendingLobby && !isManualOwner) {
        await query(
          `UPDATE recordings
           SET status = 'cancelled',
               error_message = 'Cancelada por el usuario (los demás continúan grabando)',
               completed_at = NOW()
           WHERE id = $1`,
          [rec.id]
        );

        res.json({
          success: true,
          message: 'Tu cuenta ha sido desvinculada de la grabación compartida. El bot continúa grabando para los demás participantes.',
        });
        return;
      }
    }

    let targetBotId = rec.id;

    // If this is a secondary user in a dedup group, find the primary botId
    if (rec.dedup_group_id && rec.owner_user_id && rec.owner_user_id !== rec.user_id) {
      const primaryRes = await query(
        `SELECT id FROM recordings WHERE user_id = $1 AND dedup_group_id = $2 LIMIT 1`,
        [rec.owner_user_id, rec.dedup_group_id]
      );
      if (primaryRes.rows.length > 0) {
        targetBotId = primaryRes.rows[0].id;
      }
    }

    // Check if truly pending in Redis queue
    const removedFromPending = await removePendingMeetingJob(targetBotId);
    if (removedFromPending) {
      await query(
        `UPDATE recordings
         SET status = 'cancelled',
             error_message = 'Cancelada por el usuario antes de iniciar',
             completed_at = NOW()
         WHERE id = $1`,
        [rec.id]
      );

      if (rec.dedup_group_id) {
        await query(
          `UPDATE recordings
           SET status = 'cancelled',
               error_message = 'Cancelada por el usuario antes de iniciar',
               completed_at = NOW()
           WHERE dedup_group_id = $1 AND status IN ('pending', 'recording')`,
          [rec.dedup_group_id]
        );
      }

      res.json({
        success: true,
        message: 'La reunión estaba en cola y ha sido cancelada exitosamente.',
      });
      return;
    }

    // Case: Bot is active in meeting-bot
    const meetingBotUrl = process.env.MEETING_BOT_URL || 'http://meeting-bot:3000';

    try {
      await fetch(`${meetingBotUrl}/bot/${targetBotId}/stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ save: Boolean(save) }),
      });
    } catch (botErr) {
      console.error('[Bot Stop] Could not reach meeting-bot HTTP server:', botErr);
    }

    // If discarding without saving, update DB status to cancelled immediately
    if (!save) {
      await query(
        `UPDATE recordings
         SET status = 'cancelled',
             error_message = 'Cancelada por el usuario durante la llamada',
             completed_at = NOW()
         WHERE id = $1`,
        [rec.id]
      );

      if (rec.dedup_group_id) {
        await query(
          `UPDATE recordings
           SET status = 'cancelled',
               error_message = 'Cancelada por el anfitrión durante la llamada',
               completed_at = NOW()
           WHERE dedup_group_id = $1 AND status IN ('pending', 'recording')`,
          [rec.dedup_group_id]
        );
      }

      res.json({
        success: true,
        message: 'Grabación cancelada. El bot ha salido de la llamada y los archivos fueron descartados.',
      });
      return;
    }

    // If saving, transition status to 'processing' immediately so the dashboard displays "Procesando..." instantly
    await query(
      `UPDATE recordings
       SET status = 'processing'
       WHERE id = $1 AND status IN ('pending', 'recording', 'paused')`,
      [rec.id]
    );

    if (rec.dedup_group_id) {
      await query(
        `UPDATE recordings
         SET status = 'processing'
         WHERE dedup_group_id = $1 AND status IN ('pending', 'recording', 'paused')`,
        [rec.dedup_group_id]
      );
    }

    res.json({
      success: true,
      message: 'Detención solicitada. El bot está guardando y procesando la reunión para Google Drive.',
    });
  } catch (err: any) {
    console.error('Error stopping recording:', err);
    res.status(500).json({ error: err?.message || 'Error al detener grabación.' });
  }
});

// POST /api/bot/recordings/:id/pause
router.post('/recordings/:id/pause', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id;
    const recordingId = req.params.id;

    const recRes = await query(
      `SELECT id, user_id, owner_user_id, status, dedup_group_id FROM recordings WHERE id = $1`,
      [recordingId]
    );

    if (recRes.rows.length === 0) {
      res.status(404).json({ error: 'Grabación no encontrada.' });
      return;
    }

    const rec = recRes.rows[0];
    if (rec.user_id !== userId) {
      res.status(403).json({ error: 'No tienes permiso para pausar esta grabación.' });
      return;
    }

    if (rec.status !== 'recording') {
      res.status(400).json({ error: `No se puede pausar una grabación en estado '${rec.status}'.` });
      return;
    }

    const meetingBotUrl = process.env.MEETING_BOT_URL || 'http://meeting-bot:3000';
    let targetBotId = rec.id;
    if (rec.dedup_group_id && rec.owner_user_id && rec.owner_user_id !== rec.user_id) {
      const primaryRes = await query(
        `SELECT id FROM recordings WHERE user_id = $1 AND dedup_group_id = $2 LIMIT 1`,
        [rec.owner_user_id, rec.dedup_group_id]
      );
      if (primaryRes.rows.length > 0) targetBotId = primaryRes.rows[0].id;
    }

    try {
      const resp = await fetch(`${meetingBotUrl}/bot/${targetBotId}/pause`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      if (!resp.ok) {
        const errorData = (await resp.json().catch(() => ({}))) as any;
        res.status(resp.status).json({ error: errorData.error || 'No se pudo pausar el bot' });
        return;
      }
    } catch (botErr: any) {
      console.error('[Bot Pause] Could not reach meeting-bot HTTP server:', botErr);
      res.status(502).json({ error: 'No se pudo comunicar con el bot activo.' });
      return;
    }

    // Update status in DB
    if (rec.dedup_group_id) {
      await query(
        `UPDATE recordings SET status = 'paused' WHERE dedup_group_id = $1 AND status = 'recording'`,
        [rec.dedup_group_id]
      );
    } else {
      await query(`UPDATE recordings SET status = 'paused' WHERE id = $1`, [rec.id]);
    }

    res.json({ success: true, message: 'Grabación pausada exitosamente.' });
  } catch (err: any) {
    console.error('Error pausing recording:', err);
    res.status(500).json({ error: err?.message || 'Error al pausar grabación.' });
  }
});

// POST /api/bot/recordings/:id/resume
router.post('/recordings/:id/resume', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id;
    const recordingId = req.params.id;

    const recRes = await query(
      `SELECT id, user_id, owner_user_id, status, dedup_group_id FROM recordings WHERE id = $1`,
      [recordingId]
    );

    if (recRes.rows.length === 0) {
      res.status(404).json({ error: 'Grabación no encontrada.' });
      return;
    }

    const rec = recRes.rows[0];
    if (rec.user_id !== userId) {
      res.status(403).json({ error: 'No tienes permiso para reanudar esta grabación.' });
      return;
    }

    if (rec.status !== 'paused') {
      res.status(400).json({ error: `La grabación no se encuentra pausada (estado: '${rec.status}').` });
      return;
    }

    const meetingBotUrl = process.env.MEETING_BOT_URL || 'http://meeting-bot:3000';
    let targetBotId = rec.id;
    if (rec.dedup_group_id && rec.owner_user_id && rec.owner_user_id !== rec.user_id) {
      const primaryRes = await query(
        `SELECT id FROM recordings WHERE user_id = $1 AND dedup_group_id = $2 LIMIT 1`,
        [rec.owner_user_id, rec.dedup_group_id]
      );
      if (primaryRes.rows.length > 0) targetBotId = primaryRes.rows[0].id;
    }

    try {
      const resp = await fetch(`${meetingBotUrl}/bot/${targetBotId}/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      if (!resp.ok) {
        const errorData = (await resp.json().catch(() => ({}))) as any;
        res.status(resp.status).json({ error: errorData.error || 'No se pudo reanudar el bot' });
        return;
      }
    } catch (botErr: any) {
      console.error('[Bot Resume] Could not reach meeting-bot HTTP server:', botErr);
      res.status(502).json({ error: 'No se pudo comunicar con el bot activo.' });
      return;
    }

    // Update status in DB
    if (rec.dedup_group_id) {
      await query(
        `UPDATE recordings SET status = 'recording' WHERE dedup_group_id = $1 AND status = 'paused'`,
        [rec.dedup_group_id]
      );
    } else {
      await query(`UPDATE recordings SET status = 'recording' WHERE id = $1`, [rec.id]);
    }

    res.json({ success: true, message: 'Grabación reanudada exitosamente.' });
  } catch (err: any) {
    console.error('Error resuming recording:', err);
    res.status(500).json({ error: err?.message || 'Error al reanudar grabación.' });
  }
});

/**
 * POST /api/bot/internal/google-auth-report
 * Endpoint interno para que meeting-bot reporte expiración o cookies refrescadas.
 */
router.post('/internal/google-auth-report', async (req: Request, res: Response) => {
  try {
    if (!verifyInternalBotAuthSecret(req.header('x-internal-secret'))) {
      res.status(401).json({ error: 'Acceso interno no autorizado.' });
      return;
    }

    const { sessionStatus, encryptedStorageState, accountName, accountEmail, lastError } = req.body || {};
    const current = await getStoredBotGoogleAuth();
    if (!current.encryptedStorageState && sessionStatus === 'expired') {
      res.json({ ok: true, ignored: true });
      return;
    }

    const patch: Record<string, any> = {};
    if (sessionStatus === 'active' || sessionStatus === 'expired' || sessionStatus === 'error') {
      patch.sessionStatus = sessionStatus;
    }
    if (typeof encryptedStorageState === 'string' && encryptedStorageState.length > 0) {
      patch.encryptedStorageState = encryptedStorageState;
      patch.lastRefreshedAt = new Date().toISOString();
    }
    if (typeof accountName === 'string' && accountName.trim()) {
      patch.accountName = accountName.trim();
    }
    if (typeof accountEmail === 'string' && accountEmail.trim()) {
      patch.accountEmail = accountEmail.trim();
    }
    if (sessionStatus === 'active') {
      patch.lastVerifiedAt = new Date().toISOString();
      patch.lastError = null;
    } else if (typeof lastError === 'string') {
      patch.lastError = lastError.slice(0, 300);
    }

    await saveBotGoogleAuth(patch, null);
    res.json({ ok: true });
  } catch (err: any) {
    console.error('[Internal BotAuth Report] Error:', err);
    res.status(500).json({ error: 'Error al guardar reporte de sesión del bot.' });
  }
});

export default router;
