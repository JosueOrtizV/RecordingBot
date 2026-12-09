import { google } from 'googleapis';
import { getUserDriveFolderId, getUserOAuth2Client } from './googleAuth.js';

export interface InitDriveUploadParams {
  fileName: string;
  mimeType: string;
  fileSize: number;
}

export interface DriveChunkResult {
  done: boolean;
  uploadedRange?: string | null;
  fileId?: string;
  webViewLink?: string;
}

/**
 * Normalize browser/uploaded MIME types by stripping codec suffixes and mapping aliases
 * so Google Drive and Gemini Files API accept them reliably.
 */
export function normalizeMediaMimeType(mimeType: string, fileName?: string): string {
  const base = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (base === 'audio/mp3') return 'audio/mpeg';
  if (base === 'audio/x-m4a' || base === 'audio/m4a') return 'audio/mp4';
  if (base === 'audio/x-wav' || base === 'audio/wave') return 'audio/wav';
  if (base === 'video/x-matroska') return 'video/webm';
  if (base) return base;

  const lower = (fileName || '').toLowerCase();
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.m4a')) return 'audio/mp4';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.ogg')) return 'audio/ogg';
  return 'application/octet-stream';
}

/**
 * Start a Google Drive resumable upload session using the authenticated user's OAuth tokens.
 */
export async function initiateDriveResumableUpload(
  userId: string,
  params: InitDriveUploadParams
): Promise<string> {
  const auth = await getUserOAuth2Client(userId);
  const tokenRes = await auth.getAccessToken();
  const accessToken = tokenRes?.token;
  if (!accessToken) {
    throw new Error('No se pudo obtener un token válido de Google Drive para este usuario.');
  }

  const folderId = await getUserDriveFolderId(userId);
  const cleanMime = normalizeMediaMimeType(params.mimeType, params.fileName);

  const metadata: Record<string, any> = {
    name: params.fileName,
  };
  if (folderId) {
    metadata.parents = [folderId];
  }

  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,webViewLink',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': cleanMime,
        'X-Upload-Content-Length': String(params.fileSize),
      },
      body: JSON.stringify(metadata),
    }
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => res.statusText);
    throw new Error(`Error al iniciar subida en Google Drive (${res.status}): ${errText}`);
  }

  const uploadUri = res.headers.get('location');
  if (!uploadUri) {
    throw new Error('Google Drive no devolvió la URL de sesión resumible (Location header).');
  }

  return uploadUri;
}

/**
 * Forward a single binary chunk to an active Google Drive resumable upload session.
 */
export async function forwardChunkToDrive(
  uploadUri: string,
  chunkBuffer: Buffer,
  startByte: number,
  endByte: number,
  totalSize: number,
  mimeType: string
): Promise<DriveChunkResult> {
  const cleanMime = normalizeMediaMimeType(mimeType);
  const res = await fetch(uploadUri, {
    method: 'PUT',
    headers: {
      'Content-Length': String(chunkBuffer.length),
      'Content-Range': `bytes ${startByte}-${endByte}/${totalSize}`,
      'Content-Type': cleanMime,
    },
    body: new Uint8Array(chunkBuffer),
    signal: AbortSignal.timeout(120000),
  });

  // 308 Resume Incomplete means Google Drive accepted the chunk and awaits the next range
  if (res.status === 308) {
    return {
      done: false,
      uploadedRange: res.headers.get('range'),
    };
  }

  if (res.status === 200 || res.status === 201) {
    const data: any = await res.json().catch(() => ({}));
    const fileId = data.id;
    if (!fileId) {
      throw new Error('Google Drive finalizó la subida pero no devolvió el fileId.');
    }
    return {
      done: true,
      fileId,
      webViewLink: data.webViewLink || `https://drive.google.com/file/d/${fileId}/view`,
    };
  }

  const errText = await res.text().catch(() => res.statusText);
  const err = new Error(`Error al subir bloque a Google Drive (${res.status}): ${errText}`) as Error & {
    status?: number;
  };
  err.status = res.status;
  throw err;
}

/**
 * Fetch metadata (size, mimeType) and read an arbitrary byte range from a Drive file
 * so large files can be transferred to Gemini in 8 MiB chunks without touching VPS disk.
 */
export async function getDriveFileMetadata(
  userId: string,
  fileId: string
): Promise<{ size: number; mimeType: string; name: string }> {
  const auth = await getUserOAuth2Client(userId);
  const drive = google.drive({ version: 'v3', auth });
  const meta = await drive.files.get({
    fileId,
    fields: 'id, name, mimeType, size',
  });

  const size = Number(meta.data.size || 0);
  if (!size || Number.isNaN(size)) {
    throw new Error('El archivo en Google Drive no reporta un tamaño válido.');
  }

  return {
    size,
    mimeType: normalizeMediaMimeType(meta.data.mimeType || '', meta.data.name || ''),
    name: meta.data.name || 'recording',
  };
}

export async function fetchDriveFileRange(
  userId: string,
  fileId: string,
  startByte: number,
  endByte: number
): Promise<Buffer> {
  const auth = await getUserOAuth2Client(userId);
  const tokenRes = await auth.getAccessToken();
  const accessToken = tokenRes?.token;
  if (!accessToken) {
    throw new Error('No se pudo obtener token OAuth para leer archivo desde Google Drive.');
  }

  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Range: `bytes=${startByte}-${endByte}`,
      },
      signal: AbortSignal.timeout(120000),
    }
  );

  if (!res.ok && res.status !== 206) {
    const errText = await res.text().catch(() => res.statusText);
    throw new Error(`Error leyendo bloque de Drive (${res.status}): ${errText}`);
  }

  const arrayBuf = await res.arrayBuffer();
  return Buffer.from(arrayBuf);
}
