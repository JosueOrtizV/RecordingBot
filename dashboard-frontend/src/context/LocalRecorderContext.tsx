import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  CaptureHandle,
  startBrowserCapture,
} from '../services/localRecorder';
import {
  appendLocalChunk,
  createLocalSession,
  deleteLocalSession,
  getRecoverableSessions,
  getSessionBlobs,
  LocalBackupSession,
  updateLocalSession,
} from '../services/recorderStorage';
import {
  UploadProgress,
  uploadMediaToRecordingBot,
} from '../services/chunkedUploader';
import { showToast } from '../utils/swal';

export type RecorderState = 'idle' | 'countdown' | 'recording' | 'paused' | 'uploading';

export interface OpenRecorderModalOptions {
  tab?: 'record' | 'upload';
  title?: string;
  meetingUrl?: string;
}

export interface StartRecordingParams {
  title: string;
  mode: 'video' | 'audio';
  includeMic: boolean;
  micDeviceId?: string;
  meetingUrl?: string;
  transcribeWithAi: boolean;
}

export interface UploadFileParams {
  title: string;
  file: File;
  recordingMode: 'video' | 'audio';
  transcribeWithAi: boolean;
}

interface RecoverableItem extends LocalBackupSession {
  estimatedBytes: number;
}

interface LocalRecorderContextValue {
  state: RecorderState;
  countdownValue: number;
  elapsedSeconds: number;
  activeTitle: string;
  activeMode: 'video' | 'audio';
  micMuted: boolean;
  hasMic: boolean;
  audioLevel: number;
  uploadProgress: UploadProgress | null;
  modalOpen: boolean;
  modalTab: 'record' | 'upload';
  prefilledTitle: string;
  prefilledMeetingUrl: string;
  recoverableSessions: RecoverableItem[];
  pipWindow: Window | null;
  pipSupported: boolean;
  openModal: (opts?: OpenRecorderModalOptions) => void;
  closeModal: () => void;
  setModalTab: (tab: 'record' | 'upload') => void;
  startRecordingWithCountdown: (params: StartRecordingParams) => Promise<void>;
  cancelCountdown: () => void;
  pauseRecording: () => void;
  resumeRecording: () => void;
  toggleMicMute: () => void;
  stopRecordingAndUpload: () => Promise<void>;
  uploadManualFile: (params: UploadFileParams) => Promise<void>;
  openPipWindow: () => Promise<boolean>;
  closePipWindow: () => void;
  resumeRecoveredSession: (id: string) => Promise<void>;
  downloadRecoveredSession: (id: string) => Promise<void>;
  discardRecoveredSession: (id: string) => Promise<void>;
}

const LocalRecorderContext = createContext<LocalRecorderContextValue | null>(null);

export const useLocalRecorder = (): LocalRecorderContextValue => {
  const ctx = useContext(LocalRecorderContext);
  if (!ctx) {
    throw new Error('useLocalRecorder debe usarse dentro de LocalRecorderProvider');
  }
  return ctx;
};

export const LocalRecorderProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const navigate = useNavigate();

  const [state, setState] = useState<RecorderState>('idle');
  const [countdownValue, setCountdownValue] = useState<number>(3);
  const [elapsedSeconds, setElapsedSeconds] = useState<number>(0);
  const [activeTitle, setActiveTitle] = useState<string>('');
  const [activeMode, setActiveMode] = useState<'video' | 'audio'>('video');
  const [micMuted, setMicMuted] = useState<boolean>(false);
  const [hasMic, setHasMic] = useState<boolean>(false);
  const [audioLevel, setAudioLevel] = useState<number>(0);
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);

  const [modalOpen, setModalOpen] = useState<boolean>(false);
  const [modalTab, setModalTab] = useState<'record' | 'upload'>('record');
  const [prefilledTitle, setPrefilledTitle] = useState<string>('');
  const [prefilledMeetingUrl, setPrefilledMeetingUrl] = useState<string>('');
  const [recoverableSessions, setRecoverableSessions] = useState<RecoverableItem[]>([]);

  const [pipWindow, setPipWindow] = useState<Window | null>(null);
  const pipSupported = typeof window !== 'undefined' && 'documentPictureInPicture' in window;

  const captureRef = useRef<CaptureHandle | null>(null);
  const activeSessionRef = useRef<LocalBackupSession | null>(null);
  const countdownTimerRef = useRef<number | null>(null);
  const elapsedRef = useRef<number>(0);
  const stoppingRef = useRef<boolean>(false);
  const uploadAbortRef = useRef<AbortController | null>(null);

  const refreshRecoverable = useCallback(async () => {
    try {
      const list = await getRecoverableSessions();
      // Exclude currently active recording session from recovery banner
      const activeId = activeSessionRef.current?.id;
      setRecoverableSessions(list.filter((s) => s.id !== activeId));
    } catch {
      // Ignore IndexedDB unavailability in private mode
    }
  }, []);

  useEffect(() => {
    refreshRecoverable();
  }, [refreshRecoverable]);

  // Warn before leaving page while actively recording or uploading
  useEffect(() => {
    if (state !== 'recording' && state !== 'paused' && state !== 'uploading') return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [state]);

  // Recording clock & audio level meter
  useEffect(() => {
    if (state !== 'recording') return;

    const tick = window.setInterval(() => {
      elapsedRef.current += 1;
      setElapsedSeconds(elapsedRef.current);
      if (activeSessionRef.current && elapsedRef.current % 5 === 0) {
        updateLocalSession(activeSessionRef.current.id, {
          durationSeconds: elapsedRef.current,
        }).catch(() => {});
      }
    }, 1000);

    const meter = window.setInterval(() => {
      if (captureRef.current) {
        setAudioLevel(captureRef.current.getAudioLevel());
      }
    }, 150);

    return () => {
      clearInterval(tick);
      clearInterval(meter);
    };
  }, [state]);

  // Browser tab title indicator while recording/uploading
  useEffect(() => {
    if (state === 'recording') {
      const m = Math.floor(elapsedSeconds / 60).toString().padStart(2, '0');
      const s = (elapsedSeconds % 60).toString().padStart(2, '0');
      document.title = `🔴 ${m}:${s} • RecordingBot`;
    } else if (state === 'paused') {
      document.title = '⏸ En pausa • RecordingBot';
    } else if (state === 'uploading') {
      document.title = `⬆️ ${uploadProgress?.percent ?? 0}% • RecordingBot`;
    } else {
      document.title = 'RecordingBot';
    }
  }, [state, elapsedSeconds, uploadProgress?.percent]);

  const closePipWindow = useCallback(() => {
    setPipWindow((prev) => {
      if (prev && !prev.closed) {
        try {
          prev.close();
        } catch {}
      }
      return null;
    });
  }, []);

  const openPipWindow = useCallback(async (): Promise<boolean> => {
    const dpip = (window as any).documentPictureInPicture;
    if (!dpip?.requestWindow) return false;
    if (pipWindow && !pipWindow.closed) {
      pipWindow.focus();
      return true;
    }

    try {
      const win: Window = await dpip.requestWindow({
        width: 300,
        height: 92,
      });
      win.document.title = 'RecordingBot • Grabando';
      win.document.body.style.margin = '0';
      win.document.body.style.backgroundColor = '#0f172a';
      win.document.body.style.color = '#f8fafc';
      win.document.body.style.fontFamily =
        'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      win.document.body.style.overflow = 'hidden';

      win.addEventListener('pagehide', () => {
        setPipWindow(null);
      });

      setPipWindow(win);
      return true;
    } catch {
      return false;
    }
  }, [pipWindow]);

  const openModal = useCallback((opts?: OpenRecorderModalOptions) => {
    setModalTab(opts?.tab || 'record');
    setPrefilledTitle(opts?.title || '');
    setPrefilledMeetingUrl(opts?.meetingUrl || '');
    setModalOpen(true);
  }, []);

  const closeModal = useCallback(() => {
    if (state === 'countdown') return;
    setModalOpen(false);
  }, [state]);

  const cancelCountdown = useCallback(() => {
    if (countdownTimerRef.current) {
      clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
    setState('idle');
  }, []);

  const finalizeAndUploadSession = useCallback(
    async (
      session: LocalBackupSession,
      mainBlob: Blob,
      audioBlob: Blob | null,
      durationSeconds: number
    ) => {
      setState('uploading');
      setUploadProgress({
        phase: 'initializing',
        percent: 0,
        uploadedBytes: 0,
        totalBytes: mainBlob.size,
      });

      const controller = new AbortController();
      uploadAbortRef.current = controller;

      try {
        const result = await uploadMediaToRecordingBot({
          title: session.title,
          fileBlob: mainBlob,
          audioBlob,
          mimeType: session.mimeType,
          audioMimeType: session.audioMimeType,
          recordingMode: session.mode,
          source: 'browser_capture',
          meetingUrl: session.meetingUrl,
          durationSeconds,
          transcribeWithAi: session.transcribeWithAi,
          signal: controller.signal,
          onProgress: (p) => setUploadProgress(p),
        });

        await deleteLocalSession(session.id).catch(() => {});
        activeSessionRef.current = null;
        await refreshRecoverable();

        setState('idle');
        setUploadProgress(null);
        setModalOpen(false);

        showToast.success(
          'Grabación guardada en Drive',
          session.transcribeWithAi
            ? 'El archivo ya está en Google Drive y Gemini está generando la transcripción y minuta.'
            : 'Tu grabación ya está disponible en Google Drive.'
        );

        window.dispatchEvent(
          new CustomEvent('recordingbot:local-uploaded', { detail: { recordingId: result.recordingId } })
        );
        navigate(`/recordings/${result.recordingId}`);
      } catch (err: any) {
        activeSessionRef.current = null;
        await updateLocalSession(session.id, { status: 'pending_upload', durationSeconds }).catch(() => {});
        await refreshRecoverable();

        setState('idle');
        setUploadProgress(null);
        showToast.error(
          'Error al subir a Drive',
          `${err?.message || 'Falló la subida.'} Tu grabación quedó respaldada localmente en el navegador para reintentar.`
        );
      } finally {
        uploadAbortRef.current = null;
      }
    },
    [navigate, refreshRecoverable]
  );

  const stopRecordingAndUpload = useCallback(async () => {
    if (stoppingRef.current || !captureRef.current || !activeSessionRef.current) return;
    stoppingRef.current = true;

    const handle = captureRef.current;
    const session = activeSessionRef.current;
    const finalDuration = Math.max(1, elapsedRef.current);

    closePipWindow();

    try {
      const { mainBlob, audioBlob, mainMimeType, audioMimeType } = await handle.stop();
      captureRef.current = null;
      setAudioLevel(0);

      session.mimeType = mainMimeType;
      session.audioMimeType = audioMimeType;
      session.durationSeconds = finalDuration;
      await updateLocalSession(session.id, {
        durationSeconds: finalDuration,
        status: 'pending_upload',
      }).catch(() => {});

      await finalizeAndUploadSession(session, mainBlob, audioBlob, finalDuration);
    } catch (err: any) {
      setState('idle');
      showToast.error('Error al detener la grabación', err?.message || 'Ocurrió un error inesperado.');
    } finally {
      stoppingRef.current = false;
    }
  }, [closePipWindow, finalizeAndUploadSession]);

  const stopRef = useRef(stopRecordingAndUpload);
  stopRef.current = stopRecordingAndUpload;

  const startRecordingWithCountdown = useCallback(
    async (params: StartRecordingParams) => {
      if (state !== 'idle') return;

      const sessionId =
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `local-${Date.now()}`;

      let handle: CaptureHandle;
      try {
        // Request screen/tab + mic permission first while we still have direct user gesture
        handle = await startBrowserCapture({
          mode: params.mode,
          includeMic: params.includeMic,
          micDeviceId: params.micDeviceId,
          onChunk: (kind, index, blob) => {
            appendLocalChunk(sessionId, kind, index, blob).catch(() => {});
          },
          onDisplayEnded: () => {
            void stopRef.current();
          },
        });
      } catch (err: any) {
        if (err?.name === 'NotAllowedError') {
          showToast.warning('Permiso cancelado', 'No se compartió ninguna pestaña o pantalla.');
        } else {
          showToast.error('No se pudo iniciar la captura', err?.message || 'Error desconocido.');
        }
        return;
      }

      // Immediately pause during 3-2-1 countdown so intro seconds aren't recorded awkwardly
      handle.pause();
      captureRef.current = handle;

      const session: LocalBackupSession = {
        id: sessionId,
        title: params.title.trim() || 'Grabación de Respaldo',
        mode: params.mode,
        mimeType: handle.mainMimeType,
        audioMimeType: handle.audioMimeType,
        meetingUrl: params.meetingUrl?.trim() || undefined,
        transcribeWithAi: params.transcribeWithAi,
        startedAt: Date.now(),
        durationSeconds: 0,
        status: 'recording',
      };
      activeSessionRef.current = session;
      await createLocalSession(session).catch(() => {});

      setActiveTitle(session.title);
      setActiveMode(params.mode);
      setHasMic(handle.hasMicAudio);
      setMicMuted(false);
      elapsedRef.current = 0;
      setElapsedSeconds(0);
      setModalOpen(false);
      setCountdownValue(3);
      setState('countdown');

      // Try opening Document PiP immediately (will silently fallback to in-page pill if activation expired)
      void openPipWindow();

      let count = 3;
      countdownTimerRef.current = window.setInterval(() => {
        count -= 1;
        if (count > 0) {
          setCountdownValue(count);
        } else {
          if (countdownTimerRef.current) {
            clearInterval(countdownTimerRef.current);
            countdownTimerRef.current = null;
          }
          handle.resume();
          setState('recording');
        }
      }, 1000);
    },
    [openPipWindow, state]
  );

  const pauseRecording = useCallback(() => {
    if (state !== 'recording' || !captureRef.current) return;
    captureRef.current.pause();
    setState('paused');
  }, [state]);

  const resumeRecording = useCallback(() => {
    if (state !== 'paused' || !captureRef.current) return;
    captureRef.current.resume();
    setState('recording');
  }, [state]);

  const toggleMicMute = useCallback(() => {
    if (!captureRef.current) return;
    setMicMuted((prev) => {
      const next = !prev;
      captureRef.current?.setMicMuted(next);
      return next;
    });
  }, []);

  const uploadManualFile = useCallback(
    async (params: UploadFileParams) => {
      if (state !== 'idle') return;
      setState('uploading');
      setActiveTitle(params.title || params.file.name);
      setActiveMode(params.recordingMode);
      setUploadProgress({
        phase: 'initializing',
        percent: 0,
        uploadedBytes: 0,
        totalBytes: params.file.size,
      });

      const controller = new AbortController();
      uploadAbortRef.current = controller;

      try {
        const result = await uploadMediaToRecordingBot({
          title: params.title.trim() || params.file.name,
          fileBlob: params.file,
          fileName: params.file.name,
          mimeType: params.file.type,
          recordingMode: params.recordingMode,
          source: 'manual_upload',
          transcribeWithAi: params.transcribeWithAi,
          signal: controller.signal,
          onProgress: (p) => setUploadProgress(p),
        });

        setState('idle');
        setUploadProgress(null);
        setModalOpen(false);

        showToast.success(
          'Archivo subido a Google Drive',
          params.transcribeWithAi
            ? 'Tu archivo está en Drive y Gemini está generando la transcripción y minuta.'
            : 'Tu archivo quedó guardado en Google Drive.'
        );

        window.dispatchEvent(
          new CustomEvent('recordingbot:local-uploaded', { detail: { recordingId: result.recordingId } })
        );
        navigate(`/recordings/${result.recordingId}`);
      } catch (err: any) {
        setState('idle');
        setUploadProgress(null);
        showToast.error('Error al subir archivo', err?.message || 'No se pudo completar la subida.');
      } finally {
        uploadAbortRef.current = null;
      }
    },
    [navigate, state]
  );

  const resumeRecoveredSession = useCallback(
    async (id: string) => {
      if (state !== 'idle') return;
      const { session, mainBlob, audioBlob } = await getSessionBlobs(id);
      if (!session || !mainBlob) {
        await deleteLocalSession(id).catch(() => {});
        await refreshRecoverable();
        showToast.error('Respaldo vacío', 'No se encontraron datos recuperables para esta sesión.');
        return;
      }

      setActiveTitle(session.title);
      setActiveMode(session.mode);
      await finalizeAndUploadSession(session, mainBlob, audioBlob, session.durationSeconds || 0);
    },
    [finalizeAndUploadSession, refreshRecoverable, state]
  );

  const downloadRecoveredSession = useCallback(async (id: string) => {
    const { session, mainBlob } = await getSessionBlobs(id);
    if (!session || !mainBlob) return;
    const ext = session.mimeType.includes('mp4') ? 'mp4' : 'webm';
    const url = URL.createObjectURL(mainBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${session.title.replace(/[^a-zA-Z0-9_-]+/g, '_')}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }, []);

  const discardRecoveredSession = useCallback(
    async (id: string) => {
      await deleteLocalSession(id).catch(() => {});
      await refreshRecoverable();
      showToast.success('Respaldo descartado', 'Se liberó el espacio local del navegador.');
    },
    [refreshRecoverable]
  );

  return (
    <LocalRecorderContext.Provider
      value={{
        state,
        countdownValue,
        elapsedSeconds,
        activeTitle,
        activeMode,
        micMuted,
        hasMic,
        audioLevel,
        uploadProgress,
        modalOpen,
        modalTab,
        prefilledTitle,
        prefilledMeetingUrl,
        recoverableSessions,
        pipWindow,
        pipSupported,
        openModal,
        closeModal,
        setModalTab,
        startRecordingWithCountdown,
        cancelCountdown,
        pauseRecording,
        resumeRecording,
        toggleMicMute,
        stopRecordingAndUpload,
        uploadManualFile,
        openPipWindow,
        closePipWindow,
        resumeRecoveredSession,
        downloadRecoveredSession,
        discardRecoveredSession,
      }}
    >
      {children}
    </LocalRecorderContext.Provider>
  );
};
