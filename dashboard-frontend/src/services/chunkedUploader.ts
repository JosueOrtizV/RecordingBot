import { API_BASE, fetchApi } from '../api/client';

const MAX_INLINE_AUDIO_FOR_TRANSCRIBE = 70 * 1024 * 1024; // 70 MiB
const MAX_CHUNK_RETRIES = 3;

export interface UploadProgress {
  phase: 'initializing' | 'uploading' | 'triggering_ai' | 'completed';
  percent: number;
  uploadedBytes: number;
  totalBytes: number;
  recordingId?: string;
}

export interface UploadMediaOptions {
  title: string;
  fileBlob: Blob;
  audioBlob?: Blob | null;
  fileName?: string;
  mimeType?: string;
  audioMimeType?: string;
  recordingMode: 'video' | 'audio';
  source: 'browser_capture' | 'manual_upload';
  meetingUrl?: string;
  durationSeconds?: number;
  transcribeWithAi: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: UploadProgress) => void;
}

export interface UploadMediaResult {
  recordingId: string;
  driveFileId?: string;
  driveUrl?: string;
  status: string;
}

async function uploadChunkWithRetry(
  url: string,
  chunk: Blob,
  headers: Record<string, string>,
  signal?: AbortSignal
): Promise<any> {
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= MAX_CHUNK_RETRIES; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers,
        body: chunk,
        credentials: 'include',
        signal,
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `Error HTTP ${res.status} al subir bloque`);
      }
      return data;
    } catch (err: any) {
      if (signal?.aborted) throw err;
      lastError = err;
      if (attempt < MAX_CHUNK_RETRIES) {
        await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt - 1)));
      }
    }
  }
  throw lastError || new Error('No se pudo subir el bloque después de varios reintentos.');
}

/**
 * Upload a captured recording or manual file to Google Drive through dashboard-api in 8 MiB chunks,
 * then trigger Gemini Files API transcription + minutes generation if requested.
 */
export async function uploadMediaToRecordingBot(
  options: UploadMediaOptions
): Promise<UploadMediaResult> {
  const {
    title,
    fileBlob,
    audioBlob,
    fileName,
    mimeType,
    audioMimeType,
    recordingMode,
    source,
    meetingUrl,
    durationSeconds,
    transcribeWithAi,
    signal,
    onProgress,
  } = options;

  const totalBytes = fileBlob.size;
  const effectiveMime = mimeType || fileBlob.type || (recordingMode === 'audio' ? 'audio/webm' : 'video/webm');

  onProgress?.({
    phase: 'initializing',
    percent: 0,
    uploadedBytes: 0,
    totalBytes,
  });

  const initRes = await fetchApi<{ recordingId: string; chunkSize: number }>('/api/recordings/local/init', {
    method: 'POST',
    signal,
    body: JSON.stringify({
      title,
      mimeType: effectiveMime,
      fileSize: totalBytes,
      fileName,
      recordingMode,
      source,
      meetingUrl,
      durationSeconds,
      transcribeWithAi,
    }),
  });

  const { recordingId, chunkSize } = initRes;
  let offset = 0;
  let finalResponse: any = null;

  try {
    while (offset < totalBytes) {
      if (signal?.aborted) {
        throw new Error('Subida cancelada por el usuario.');
      }

      const endExclusive = Math.min(offset + chunkSize, totalBytes);
      const endByte = endExclusive - 1;
      const chunk = fileBlob.slice(offset, endExclusive);
      const isLast = endExclusive >= totalBytes;

      const headers: Record<string, string> = {
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes ${offset}-${endByte}/${totalBytes}`,
        'X-Chunk-Start': String(offset),
        'X-Chunk-End': String(endByte),
      };

      if (isLast) {
        if (durationSeconds && durationSeconds > 0) {
          headers['X-Duration-Seconds'] = String(Math.round(durationSeconds));
        }
        headers['X-Transcribe-Ai'] = String(transcribeWithAi);
      }

      finalResponse = await uploadChunkWithRetry(
        `${API_BASE}/api/recordings/local/${recordingId}/chunk`,
        chunk,
        headers,
        signal
      );

      offset = endExclusive;
      const percent = Math.min(99, Math.round((offset / totalBytes) * 100));
      onProgress?.({
        phase: 'uploading',
        percent,
        uploadedBytes: offset,
        totalBytes,
        recordingId,
      });
    }

    if (transcribeWithAi) {
      onProgress?.({
        phase: 'triggering_ai',
        percent: 99,
        uploadedBytes: totalBytes,
        totalBytes,
        recordingId,
      });

      const sendInlineAudio = audioBlob && audioBlob.size > 0 && audioBlob.size <= MAX_INLINE_AUDIO_FOR_TRANSCRIBE;
      const transcribeHeaders: Record<string, string> = {};
      if (sendInlineAudio) {
        const cleanAudioMime = (audioMimeType || audioBlob.type || 'audio/webm').split(';')[0].trim();
        transcribeHeaders['Content-Type'] = cleanAudioMime || 'audio/webm';
        transcribeHeaders['X-Audio-Mime'] = cleanAudioMime || 'audio/webm';
      }

      const transcribeRes = await fetch(`${API_BASE}/api/recordings/local/${recordingId}/transcribe`, {
        method: 'POST',
        headers: transcribeHeaders,
        body: sendInlineAudio ? audioBlob : undefined,
        credentials: 'include',
        signal,
      });

      if (!transcribeRes.ok) {
        const errData = await transcribeRes.json().catch(() => ({}));
        console.warn('Transcription trigger warning:', errData);
      }
    }

    onProgress?.({
      phase: 'completed',
      percent: 100,
      uploadedBytes: totalBytes,
      totalBytes,
      recordingId,
    });

    return {
      recordingId,
      driveFileId: finalResponse?.driveFileId,
      driveUrl: finalResponse?.driveUrl,
      status: finalResponse?.status || (transcribeWithAi ? 'processing' : 'completed'),
    };
  } catch (err) {
    if (signal?.aborted) {
      await fetchApi(`/api/recordings/local/${recordingId}/abort`, { method: 'DELETE' }).catch(() => {});
    }
    throw err;
  }
}

export async function triggerRecordingTranscription(recordingId: string): Promise<void> {
  await fetchApi(`/api/recordings/local/${recordingId}/transcribe`, {
    method: 'POST',
  });
}
