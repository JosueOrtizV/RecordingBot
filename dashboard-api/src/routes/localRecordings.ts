import express, { Router, Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { requireAuth } from '../middleware/auth.js';
import { query } from '../db.js';
import { getRedisClient } from '../services/redisService.js';
import {
  fetchDriveFileRange,
  forwardChunkToDrive,
  getDriveFileMetadata,
  initiateDriveResumableUpload,
  normalizeMediaMimeType,
} from '../services/driveUpload.js';
import { generateMeetingMinutes, transcribeMediaWithGemini } from '../services/gemini.js';

const router = Router();

const CHUNK_SIZE_BYTES = 8 * 1024 * 1024; // 8 MiB
const MAX_UPLOAD_SIZE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const UPLOAD_SESSION_TTL_SECONDS = 6 * 3600;

const inFlightTranscriptions = new Set<string>();

interface UploadSession {
  userId: string;
  uploadUri: string;
  mimeType: string;
  fileSize: number;
  fileName: string;
  durationSeconds: number | null;
  transcribeWithAi: boolean;
}

function getExtensionFromMimeOrName(mimeType: string, originalName?: string): string {
  const fromName = originalName?.match(/\.([a-z0-9]{2,5})$/i)?.[1]?.toLowerCase();
  if (fromName) return fromName;

  const clean = normalizeMediaMimeType(mimeType);
  if (clean === 'video/mp4') return 'mp4';
  if (clean === 'video/quicktime') return 'mov';
  if (clean === 'video/webm') return 'webm';
  if (clean === 'audio/mpeg') return 'mp3';
  if (clean === 'audio/mp4') return 'm4a';
  if (clean === 'audio/wav') return 'wav';
  if (clean === 'audio/ogg') return 'ogg';
  if (clean === 'audio/webm') return 'webm';
  return 'webm';
}

function sanitizeTitleForFilename(title: string): string {
  const clean = (title || 'Grabacion')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9 _-]+/g, '')
    .trim()
    .replace(/\s+/g, '_')
    .slice(0, 80);
  return clean || 'Grabacion';
}

function parseByteRange(
  contentRange: string | undefined,
  chunkStartHeader: string | undefined,
  chunkEndHeader: string | undefined,
  totalSize: number
): { start: number; end: number } | null {
  if (contentRange) {
    const match = contentRange.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
    if (match) {
      const start = Number(match[1]);
      const end = Number(match[2]);
      if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end >= start && end < totalSize) {
        return { start, end };
      }
    }
  }
  if (chunkStartHeader !== undefined && chunkEndHeader !== undefined) {
    const start = Number(chunkStartHeader);
    const end = Number(chunkEndHeader);
    if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end >= start && end < totalSize) {
      return { start, end };
    }
  }
  return null;
}

async function runTranscriptionPipeline(params: {
  recordingId: string;
  userId: string;
  meetingTitle: string;
  audioBuffer?: Buffer;
  audioMimeType?: string;
}): Promise<void> {
  const { recordingId, userId, meetingTitle, audioBuffer, audioMimeType } = params;
  inFlightTranscriptions.add(recordingId);

  try {
    const recRes = await query(
      `SELECT id, user_id, owner_user_id, drive_file_id, meeting_title, recording_mode
       FROM recordings
       WHERE id = $1 AND user_id = $2`,
      [recordingId, userId]
    );
    if (recRes.rows.length === 0) return;

    const rec = recRes.rows[0];
    const driveOwnerId = rec.owner_user_id || rec.user_id;

    let totalBytes: number;
    let mimeType: string;
    let displayName: string;
    let readChunk: (startByte: number, endByte: number) => Promise<Buffer>;

    if (audioBuffer && audioBuffer.length > 0) {
      totalBytes = audioBuffer.length;
      mimeType = normalizeMediaMimeType(audioMimeType || 'audio/webm');
      displayName = `${sanitizeTitleForFilename(meetingTitle)}_audio`;
      readChunk = async (startByte: number, endByte: number) =>
        audioBuffer.subarray(startByte, endByte + 1);
    } else if (rec.drive_file_id) {
      const meta = await getDriveFileMetadata(driveOwnerId, rec.drive_file_id);
      totalBytes = meta.size;
      mimeType = meta.mimeType;
      displayName = meta.name;
      readChunk = async (startByte: number, endByte: number) =>
        fetchDriveFileRange(driveOwnerId, rec.drive_file_id, startByte, endByte);
    } else {
      throw new Error('No se encontró audio local ni archivo en Google Drive para transcribir.');
    }

    const transcriptText = await transcribeMediaWithGemini({
      totalBytes,
      mimeType,
      displayName,
      meetingTitle: rec.meeting_title || meetingTitle,
      readChunk,
    });

    await query(
      `UPDATE recordings SET transcript_text = $1 WHERE id = $2`,
      [transcriptText, recordingId]
    );

    const settingsRes = await query(
      'SELECT minutes_prompt FROM user_settings WHERE user_id = $1',
      [userId]
    );
    const customPrompt = settingsRes.rows[0]?.minutes_prompt || undefined;

    let minutesText: string | null = null;
    try {
      minutesText = await generateMeetingMinutes({
        transcript: transcriptText,
        meetingTitle: rec.meeting_title || meetingTitle,
        customPrompt,
      });
    } catch (minErr: any) {
      console.warn(`[LocalRecording:${recordingId}] Transcript saved, minutes generation failed:`, minErr?.message);
    }

    await query(
      `UPDATE recordings
       SET ai_minutes_text = COALESCE($1, ai_minutes_text),
           status = 'completed',
           error_message = NULL,
           completed_at = COALESCE(completed_at, NOW())
       WHERE id = $2`,
      [minutesText, recordingId]
    );
  } catch (err: any) {
    console.error(`[LocalRecording:${recordingId}] Transcription pipeline failed:`, err);
    await query(
      `UPDATE recordings
       SET status = CASE WHEN drive_file_id IS NOT NULL THEN 'completed' ELSE 'failed' END,
           error_message = $1,
           completed_at = COALESCE(completed_at, NOW())
       WHERE id = $2`,
      [`Transcripción IA pendiente: ${err?.message || 'Error desconocido'}`, recordingId]
    );
  } finally {
    inFlightTranscriptions.delete(recordingId);
  }
}

// POST /api/recordings/local/init
router.post('/init', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id;
    const {
      title,
      mimeType,
      fileSize,
      fileName: originalName,
      recordingMode,
      source,
      meetingUrl,
      durationSeconds,
      transcribeWithAi = true,
    } = req.body || {};

    const numericSize = Number(fileSize);
    if (!Number.isFinite(numericSize) || numericSize <= 0 || numericSize > MAX_UPLOAD_SIZE_BYTES) {
      res.status(400).json({ error: 'Tamaño de archivo inválido (máximo permitido: 2 GB).' });
      return;
    }

    const cleanMode = recordingMode === 'audio' ? 'audio' : 'video';
    const cleanSource = source === 'manual_upload' ? 'manual_upload' : 'browser_capture';
    const cleanTitle = (typeof title === 'string' && title.trim().length > 0)
      ? title.trim().slice(0, 400)
      : (cleanSource === 'manual_upload' ? 'Grabación Subida' : 'Grabación de Respaldo');
    const cleanMime = normalizeMediaMimeType(String(mimeType || ''), originalName);
    const ext = getExtensionFromMimeOrName(cleanMime, originalName);

    const dateStamp = new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', '-');
    const prefix = cleanSource === 'manual_upload' ? 'Upload' : 'Respaldo';
    const driveFileName = `[${prefix}]_${sanitizeTitleForFilename(cleanTitle)}_${dateStamp}.${ext}`;

    const uploadUri = await initiateDriveResumableUpload(userId, {
      fileName: driveFileName,
      mimeType: cleanMime,
      fileSize: numericSize,
    });

    const recordingId = uuidv4();
    const numericDuration = durationSeconds && Number(durationSeconds) > 0 ? Math.round(Number(durationSeconds)) : null;

    await query(
      `INSERT INTO recordings (
         id, user_id, owner_user_id, meeting_title, meeting_url,
         recording_mode, source, status, duration_seconds, started_at, created_at
       )
       VALUES ($1, $2, $2, $3, $4, $5, $6, 'uploading', $7, NOW(), NOW())`,
      [
        recordingId,
        userId,
        cleanTitle,
        typeof meetingUrl === 'string' && meetingUrl.trim() ? meetingUrl.trim() : null,
        cleanMode,
        cleanSource,
        numericDuration,
      ]
    );

    const session: UploadSession = {
      userId,
      uploadUri,
      mimeType: cleanMime,
      fileSize: numericSize,
      fileName: driveFileName,
      durationSeconds: numericDuration,
      transcribeWithAi: Boolean(transcribeWithAi),
    };

    const redis = getRedisClient();
    await redis.set(
      `local_upload:${recordingId}`,
      JSON.stringify(session),
      'EX',
      UPLOAD_SESSION_TTL_SECONDS
    );

    res.status(201).json({
      recordingId,
      chunkSize: CHUNK_SIZE_BYTES,
      fileName: driveFileName,
    });
  } catch (err: any) {
    console.error('[LocalRecording:Init] Error:', err);
    res.status(500).json({ error: err?.message || 'Error al iniciar la subida a Google Drive.' });
  }
});

// PUT /api/recordings/local/:id/chunk
router.put(
  '/:id/chunk',
  requireAuth,
  express.raw({ type: 'application/octet-stream', limit: '10mb' }),
  async (req: Request, res: Response) => {
    try {
      const userId = req.user!.id;
      const recordingId = String(req.params.id);
      const chunkBuffer = req.body;

      if (!Buffer.isBuffer(chunkBuffer) || chunkBuffer.length === 0) {
        res.status(400).json({ error: 'El bloque de archivo está vacío o tiene formato inválido.' });
        return;
      }

      const redis = getRedisClient();
      const rawSession = await redis.get(`local_upload:${recordingId}`);
      if (!rawSession) {
        res.status(404).json({ error: 'La sesión de subida expiró o no existe.' });
        return;
      }

      const session = JSON.parse(rawSession) as UploadSession;
      if (session.userId !== userId) {
        res.status(403).json({ error: 'No tienes permiso sobre esta grabación.' });
        return;
      }

      const range = parseByteRange(
        req.headers['content-range'] as string | undefined,
        req.headers['x-chunk-start'] as string | undefined,
        req.headers['x-chunk-end'] as string | undefined,
        session.fileSize
      );

      if (!range) {
        res.status(400).json({ error: 'Encabezado Content-Range inválido o fuera de rango.' });
        return;
      }

      const expectedLength = range.end - range.start + 1;
      if (chunkBuffer.length !== expectedLength) {
        res.status(400).json({
          error: `Longitud del bloque (${chunkBuffer.length}) no coincide con Content-Range (${expectedLength}).`,
        });
        return;
      }

      const result = await forwardChunkToDrive(
        session.uploadUri,
        chunkBuffer,
        range.start,
        range.end,
        session.fileSize,
        session.mimeType
      );

      if (!result.done) {
        await redis.expire(`local_upload:${recordingId}`, UPLOAD_SESSION_TTL_SECONDS);
        res.json({
          done: false,
          uploadedRange: result.uploadedRange,
        });
        return;
      }

      const headerDuration = Number(req.headers['x-duration-seconds']);
      const finalDuration = Number.isFinite(headerDuration) && headerDuration > 0
        ? Math.round(headerDuration)
        : session.durationSeconds;

      const transcribeFlagHeader = req.headers['x-transcribe-ai'];
      const shouldTranscribe = transcribeFlagHeader !== undefined
        ? transcribeFlagHeader === 'true'
        : session.transcribeWithAi;

      const nextStatus = shouldTranscribe ? 'processing' : 'completed';

      await query(
        `UPDATE recordings
         SET drive_file_id = $1,
             drive_url = $2,
             duration_seconds = COALESCE($3, duration_seconds),
             status = $4,
             completed_at = NOW()
         WHERE id = $5 AND user_id = $6`,
        [result.fileId, result.webViewLink, finalDuration, nextStatus, recordingId, userId]
      );

      await redis.del(`local_upload:${recordingId}`);

      res.json({
        done: true,
        recordingId,
        driveFileId: result.fileId,
        driveUrl: result.webViewLink,
        status: nextStatus,
      });
    } catch (err: any) {
      console.error(`[LocalRecording:${req.params.id}] Chunk error:`, err);
      res.status(err?.status && err.status >= 400 ? err.status : 500).json({
        error: err?.message || 'Error al transferir bloque a Google Drive.',
      });
    }
  }
);

// POST /api/recordings/local/:id/transcribe
router.post(
  '/:id/transcribe',
  requireAuth,
  express.raw({ type: ['audio/*', 'video/*', 'application/octet-stream'], limit: '80mb' }),
  async (req: Request, res: Response) => {
    try {
      const userId = req.user!.id;
      const recordingId = String(req.params.id);

      const recRes = await query(
        `SELECT id, user_id, meeting_title, drive_file_id, status
         FROM recordings
         WHERE id = $1 AND user_id = $2`,
        [recordingId, userId]
      );

      if (recRes.rows.length === 0) {
        res.status(404).json({ error: 'Grabación no encontrada.' });
        return;
      }

      const rec = recRes.rows[0];
      if (inFlightTranscriptions.has(recordingId)) {
        res.status(202).json({ accepted: true, status: 'processing', alreadyRunning: true });
        return;
      }

      const bodyBuffer = Buffer.isBuffer(req.body) && req.body.length > 0 ? req.body : undefined;
      if (!bodyBuffer && !rec.drive_file_id) {
        res.status(400).json({ error: 'No hay audio adjunto ni archivo guardado en Google Drive para transcribir.' });
        return;
      }

      await query(
        `UPDATE recordings SET status = 'processing', error_message = NULL WHERE id = $1 AND user_id = $2`,
        [recordingId, userId]
      );

      const audioMimeType = (req.headers['x-audio-mime'] as string) || (req.headers['content-type'] as string);

      void runTranscriptionPipeline({
        recordingId,
        userId,
        meetingTitle: rec.meeting_title || 'Grabación Local',
        audioBuffer: bodyBuffer,
        audioMimeType,
      });

      res.status(202).json({
        accepted: true,
        recordingId,
        status: 'processing',
      });
    } catch (err: any) {
      console.error(`[LocalRecording:${req.params.id}] Transcribe trigger error:`, err);
      res.status(500).json({ error: err?.message || 'Error al iniciar la transcripción IA.' });
    }
  }
);

// DELETE /api/recordings/local/:id/abort
router.delete('/:id/abort', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id;
    const recordingId = req.params.id;

    const recRes = await query(
      'SELECT id, drive_file_id, status FROM recordings WHERE id = $1 AND user_id = $2',
      [recordingId, userId]
    );

    if (recRes.rows.length === 0) {
      res.status(404).json({ error: 'Grabación no encontrada.' });
      return;
    }

    const redis = getRedisClient();
    await redis.del(`local_upload:${recordingId}`);

    if (!recRes.rows[0].drive_file_id && recRes.rows[0].status === 'uploading') {
      await query('DELETE FROM recordings WHERE id = $1 AND user_id = $2', [recordingId, userId]);
    }

    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Error al cancelar la subida.' });
  }
});

export default router;
