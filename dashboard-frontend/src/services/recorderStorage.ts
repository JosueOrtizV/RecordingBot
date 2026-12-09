const DB_NAME = 'recordingbot_local_backup';
const DB_VERSION = 1;
const SESSIONS_STORE = 'sessions';
const CHUNKS_STORE = 'chunks';

export interface LocalBackupSession {
  id: string;
  title: string;
  mode: 'video' | 'audio';
  mimeType: string;
  audioMimeType?: string;
  meetingUrl?: string;
  transcribeWithAi: boolean;
  startedAt: number;
  durationSeconds: number;
  status: 'recording' | 'pending_upload';
}

interface StoredChunk {
  id?: number;
  recordingId: string;
  kind: 'main' | 'audio';
  index: number;
  blob: Blob;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(SESSIONS_STORE)) {
        db.createObjectStore(SESSIONS_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(CHUNKS_STORE)) {
        const store = db.createObjectStore(CHUNKS_STORE, { keyPath: 'id', autoIncrement: true });
        store.createIndex('byRecording', 'recordingId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function createLocalSession(session: LocalBackupSession): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(SESSIONS_STORE, 'readwrite');
    tx.objectStore(SESSIONS_STORE).put(session);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

export async function appendLocalChunk(
  recordingId: string,
  kind: 'main' | 'audio',
  index: number,
  blob: Blob
): Promise<void> {
  if (!blob || blob.size === 0) return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(CHUNKS_STORE, 'readwrite');
    tx.objectStore(CHUNKS_STORE).add({ recordingId, kind, index, blob } satisfies StoredChunk);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

export async function updateLocalSession(
  id: string,
  patch: Partial<Pick<LocalBackupSession, 'durationSeconds' | 'status' | 'title'>>
): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(SESSIONS_STORE, 'readwrite');
    const store = tx.objectStore(SESSIONS_STORE);
    const getReq = store.get(id);
    getReq.onsuccess = () => {
      const current = getReq.result as LocalBackupSession | undefined;
      if (current) {
        store.put({ ...current, ...patch });
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

export async function getRecoverableSessions(): Promise<Array<LocalBackupSession & { estimatedBytes: number }>> {
  const db = await openDb();
  try {
    const sessions = await new Promise<LocalBackupSession[]>((resolve, reject) => {
      const tx = db.transaction(SESSIONS_STORE, 'readonly');
      const req = tx.objectStore(SESSIONS_STORE).getAll();
      req.onsuccess = () => resolve((req.result as LocalBackupSession[]) || []);
      req.onerror = () => reject(req.error);
    });

    const results: Array<LocalBackupSession & { estimatedBytes: number }> = [];
    for (const session of sessions) {
      const chunks = await new Promise<StoredChunk[]>((resolve, reject) => {
        const tx = db.transaction(CHUNKS_STORE, 'readonly');
        const idx = tx.objectStore(CHUNKS_STORE).index('byRecording');
        const req = idx.getAll(session.id);
        req.onsuccess = () => resolve((req.result as StoredChunk[]) || []);
        req.onerror = () => reject(req.error);
      });

      const estimatedBytes = chunks
        .filter((c) => c.kind === 'main')
        .reduce((sum, c) => sum + (c.blob?.size || 0), 0);

      if (estimatedBytes > 0) {
        results.push({ ...session, estimatedBytes });
      }
    }

    return results.sort((a, b) => b.startedAt - a.startedAt);
  } finally {
    db.close();
  }
}

export async function getSessionBlobs(id: string): Promise<{
  session: LocalBackupSession | null;
  mainBlob: Blob | null;
  audioBlob: Blob | null;
}> {
  const db = await openDb();
  try {
    const session = await new Promise<LocalBackupSession | null>((resolve, reject) => {
      const tx = db.transaction(SESSIONS_STORE, 'readonly');
      const req = tx.objectStore(SESSIONS_STORE).get(id);
      req.onsuccess = () => resolve((req.result as LocalBackupSession) || null);
      req.onerror = () => reject(req.error);
    });

    if (!session) {
      return { session: null, mainBlob: null, audioBlob: null };
    }

    const chunks = await new Promise<StoredChunk[]>((resolve, reject) => {
      const tx = db.transaction(CHUNKS_STORE, 'readonly');
      const idx = tx.objectStore(CHUNKS_STORE).index('byRecording');
      const req = idx.getAll(id);
      req.onsuccess = () => resolve((req.result as StoredChunk[]) || []);
      req.onerror = () => reject(req.error);
    });

    const mainParts = chunks
      .filter((c) => c.kind === 'main')
      .sort((a, b) => a.index - b.index)
      .map((c) => c.blob);
    const audioParts = chunks
      .filter((c) => c.kind === 'audio')
      .sort((a, b) => a.index - b.index)
      .map((c) => c.blob);

    const mainBlob = mainParts.length > 0 ? new Blob(mainParts, { type: session.mimeType }) : null;
    const audioBlob = audioParts.length > 0
      ? new Blob(audioParts, { type: session.audioMimeType || 'audio/webm' })
      : null;

    return { session, mainBlob, audioBlob };
  } finally {
    db.close();
  }
}

export async function deleteLocalSession(id: string): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([SESSIONS_STORE, CHUNKS_STORE], 'readwrite');
    tx.objectStore(SESSIONS_STORE).delete(id);

    const chunksStore = tx.objectStore(CHUNKS_STORE);
    const idx = chunksStore.index('byRecording');
    const cursorReq = idx.openKeyCursor(IDBKeyRange.only(id));
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor) {
        chunksStore.delete(cursor.primaryKey);
        cursor.continue();
      }
    };

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}
