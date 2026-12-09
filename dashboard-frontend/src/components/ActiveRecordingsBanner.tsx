import React, { useEffect, useState } from 'react';
import { fetchApi } from '../api/client';
import { WorkerStatus } from '../types';
import { Radio, Loader2, User, Video, Mic, FileText, Square, Pause, Play, Monitor, UploadCloud, Download, Trash2, AlertTriangle } from 'lucide-react';
import { StopRecordingModal } from './StopRecordingModal';
import { useLocalRecorder } from '../context/LocalRecorderContext';

export const ActiveRecordingsBanner: React.FC = () => {
  const {
    openModal,
    recoverableSessions,
    resumeRecoveredSession,
    downloadRecoveredSession,
    discardRecoveredSession,
    state: localState,
  } = useLocalRecorder();
  const [status, setStatus] = useState<WorkerStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedRecording, setSelectedRecording] = useState<{ id: string; title: string } | null>(null);
  const [actionLoading, setActionLoading] = useState<string | null>(null);

  const fetchStatus = async () => {
    try {
      const data = await fetchApi<WorkerStatus>('/api/bot/status');
      setStatus(data);
    } catch (err) {
      console.warn('Could not fetch bot status:', err);
    } finally {
      setLoading(false);
    }
  };

  const handlePause = async (id: string) => {
    setActionLoading(id);
    try {
      await fetchApi(`/api/bot/recordings/${id}/pause`, { method: 'POST' });
      await fetchStatus();
    } catch (err: any) {
      alert(err?.message || 'Error al pausar la grabación');
    } finally {
      setActionLoading(null);
    }
  };

  const handleResume = async (id: string) => {
    setActionLoading(id);
    try {
      await fetchApi(`/api/bot/recordings/${id}/resume`, { method: 'POST' });
      await fetchStatus();
    } catch (err: any) {
      alert(err?.message || 'Error al reanudar la grabación');
    } finally {
      setActionLoading(null);
    }
  };

  useEffect(() => {
    fetchStatus();
    const interval = setInterval(fetchStatus, 8000);
    return () => clearInterval(interval);
  }, []);

  const hasActive = Boolean(status?.activeRecordings && status.activeRecordings.length > 0);
  const hasQueue = Boolean(status && status.queue.pending > 0);
  const hasRecoverable = recoverableSessions.length > 0;

  if (!hasRecoverable && (loading || !status || (!hasActive && !hasQueue))) return null;

  return (
    <div className="mb-6 space-y-3">
      {hasRecoverable && (
        <div className="p-4 rounded-3xl bg-amber-500/10 border border-amber-500/30 space-y-2.5">
          <div className="flex items-center gap-2 text-xs font-extrabold text-amber-800 dark:text-amber-300">
            <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />
            <span>
              Tienes {recoverableSessions.length}{' '}
              {recoverableSessions.length === 1 ? 'grabación local pendiente' : 'grabaciones locales pendientes'} de subir a Google Drive
            </span>
          </div>
          <div className="space-y-2">
            {recoverableSessions.map((sess) => (
              <div
                key={sess.id}
                className="bg-white/90 dark:bg-slate-900/90 border border-amber-500/20 rounded-2xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
              >
                <div className="min-w-0">
                  <p className="font-bold text-slate-900 dark:text-slate-100 truncate">{sess.title}</p>
                  <p className="text-[11px] text-slate-500 font-mono">
                    {(sess.estimatedBytes / (1024 * 1024)).toFixed(1)} MB • {sess.mode === 'audio' ? 'Audio' : 'Video'}
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={localState !== 'idle'}
                    onClick={() => void resumeRecoveredSession(sess.id)}
                    className="px-3 py-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white font-bold text-[11px] flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                  >
                    <UploadCloud className="w-3.5 h-3.5" />
                    <span>Subir a Drive</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void downloadRecoveredSession(sess.id)}
                    title="Descargar copia en tu PC"
                    className="px-2.5 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-bold text-[11px] flex items-center gap-1 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Descargar</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void discardRecoveredSession(sess.id)}
                    title="Descartar respaldo local"
                    className="p-1.5 rounded-xl text-slate-400 hover:text-rose-500 hover:bg-rose-500/10 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {hasActive && status && (
        <div className="p-4 sm:p-5 rounded-3xl bg-gradient-to-r from-rose-500/10 via-indigo-500/10 to-sky-500/10 border border-rose-500/30 dark:border-rose-500/20 shadow-lg shadow-rose-500/5">
          <div className="flex items-center justify-between gap-2 mb-3">
            <div className={`flex items-center gap-2 font-bold text-sm ${status.activeRecordings.every(r => r.status === 'processing') ? 'text-sky-600 dark:text-sky-400' : 'text-rose-600 dark:text-rose-400'}`}>
              <span className="relative flex h-3 w-3">
                <span className={`animate-ping absolute inline-flex h-full w-full rounded-full ${status.activeRecordings.every(r => r.status === 'processing') ? 'bg-sky-400' : 'bg-rose-400'} opacity-75`}></span>
                <span className={`relative inline-flex rounded-full h-3 w-3 ${status.activeRecordings.every(r => r.status === 'processing') ? 'bg-sky-500' : 'bg-rose-500'}`}></span>
              </span>
              {status.activeRecordings.every(r => r.status === 'processing') ? (
                <Loader2 className="w-4 h-4 text-sky-500 animate-spin" />
              ) : (
                <Radio className="w-4 h-4" />
              )}
              <span>
                {status.activeRecordings.every(r => r.status === 'processing')
                  ? `Procesando Grabación (${status.activeRecordings.length})`
                  : `Grabación en Vivo (${status.activeRecordings.length})`}
              </span>
            </div>

            <div className="flex items-center gap-1.5 px-3 py-1 rounded-xl bg-white/80 dark:bg-slate-900/80 border border-slate-200/80 dark:border-slate-800 text-slate-700 dark:text-slate-300 text-xs font-semibold">
              <span className={`w-2 h-2 rounded-full ${status.activeRecordings.every(r => r.status === 'processing') ? 'bg-sky-500 animate-pulse' : 'bg-emerald-500'}`}></span>
              <span>{status.activeRecordings.every(r => r.status === 'processing') ? 'Renderizando y Subiendo' : 'Bot Activo'}</span>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            {status.activeRecordings.map((rec) => {
              const isPaused = rec.status === 'paused';
              const isProcessing = rec.status === 'processing';
              return (
                <div
                  key={rec.id}
                  className="bg-white/95 dark:bg-slate-900/90 border border-slate-200/80 dark:border-slate-800 p-3 rounded-2xl flex items-center justify-between text-xs shadow-sm"
                >
                  <div className="truncate mr-2">
                    <p className="font-semibold text-slate-800 dark:text-slate-200 truncate">
                      {rec.meeting_title || 'Reunión en Curso'}
                    </p>
                    <div className="text-slate-500 dark:text-slate-400 text-[11px] flex items-center gap-1.5 mt-0.5 truncate">
                      <User className="w-3 h-3 text-slate-400" />
                      <span>{rec.user_name}</span>
                      <span>•</span>
                      <span className="inline-flex items-center gap-1 font-medium capitalize">
                        {rec.recording_mode === 'video' ? (
                          <>
                            <Video className="w-3 h-3 text-sky-500" />
                            <span>Video</span>
                          </>
                        ) : rec.recording_mode === 'audio' ? (
                          <>
                            <Mic className="w-3 h-3 text-emerald-500" />
                            <span>Audio</span>
                          </>
                        ) : (
                          <>
                            <FileText className="w-3 h-3 text-indigo-500" />
                            <span>Texto</span>
                          </>
                        )}
                      </span>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {isProcessing ? (
                      <span className="px-2.5 py-1 rounded-full bg-sky-500/15 text-sky-600 dark:text-sky-400 border border-sky-500/20 font-mono text-[10px] font-bold flex items-center gap-1.5">
                        <Loader2 className="w-2.5 h-2.5 animate-spin text-sky-500" />
                        PROCESANDO
                      </span>
                    ) : isPaused ? (
                      <span className="px-2.5 py-1 rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/20 font-mono text-[10px] font-bold">
                        EN PAUSA
                      </span>
                    ) : (
                      <span className="px-2.5 py-1 rounded-full bg-rose-500/15 text-rose-600 dark:text-rose-400 border border-rose-500/20 font-mono text-[10px] font-bold animate-pulse">
                        GRABANDO
                      </span>
                    )}

                    {isProcessing ? (
                      <span className="text-[11px] text-slate-400 dark:text-slate-500 italic px-2">
                        Subiendo a Drive...
                      </span>
                    ) : (
                      <>
                        {isPaused ? (
                          <button
                            onClick={() => handleResume(rec.id)}
                            disabled={actionLoading === rec.id}
                            title="Reanudar grabación"
                            className="px-2.5 py-1 rounded-xl bg-emerald-500 hover:bg-emerald-600 text-white shadow-sm shadow-emerald-500/20 transition-all flex items-center gap-1.5 text-[11px] font-semibold cursor-pointer active:scale-95 disabled:opacity-50"
                          >
                            {actionLoading === rec.id ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <Play className="w-3 h-3 fill-current" />
                            )}
                            <span>Reanudar</span>
                          </button>
                        ) : (
                          <button
                            onClick={() => handlePause(rec.id)}
                            disabled={actionLoading === rec.id}
                            title="Pausar grabación"
                            className="px-2.5 py-1 rounded-xl bg-amber-500 hover:bg-amber-600 text-white shadow-sm shadow-amber-500/20 transition-all flex items-center gap-1.5 text-[11px] font-semibold cursor-pointer active:scale-95 disabled:opacity-50"
                          >
                            {actionLoading === rec.id ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <Pause className="w-3 h-3 fill-current" />
                            )}
                            <span>Pausar</span>
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() =>
                            openModal({
                              tab: 'record',
                              title: `${rec.meeting_title || 'Reunión'} (Respaldo)`,
                              meetingUrl: rec.meeting_url,
                            })
                          }
                          title="Iniciar grabación de respaldo en tu navegador"
                          className="px-2.5 py-1 rounded-xl bg-sky-500/10 hover:bg-sky-500 hover:text-white text-sky-600 dark:text-sky-400 border border-sky-500/20 transition-all flex items-center gap-1 text-[11px] font-semibold cursor-pointer"
                        >
                          <Monitor className="w-3 h-3" />
                          <span className="hidden sm:inline">Respaldar</span>
                        </button>

                        <button
                          onClick={() => setSelectedRecording({ id: rec.id, title: rec.meeting_title || 'Reunión en Curso' })}
                          title="Detener grabación"
                          className="px-2.5 py-1 rounded-xl bg-rose-500 hover:bg-rose-600 text-white shadow-sm shadow-rose-500/20 transition-all flex items-center gap-1.5 text-[11px] font-semibold cursor-pointer active:scale-95"
                        >
                          <Square className="w-3 h-3 fill-current" />
                          <span>Detener</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {hasQueue && status && (
        <div className="p-3.5 rounded-2xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-between text-xs text-amber-700 dark:text-amber-300">
          <div className="flex items-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin text-amber-500" />
            <span>
              Cola de espera: <strong>{status.queue.pending}</strong> reunión(es) esperando worker
            </span>
          </div>
          <span className="text-slate-500 dark:text-slate-400 hidden sm:inline text-[11px]">
            Asignación automática por orden de llegada
          </span>
        </div>
      )}

      {selectedRecording && (
        <StopRecordingModal
          recordingId={selectedRecording.id}
          meetingTitle={selectedRecording.title}
          isOpen={true}
          onClose={() => setSelectedRecording(null)}
          onStopped={() => {
            fetchStatus();
          }}
        />
      )}
    </div>
  );
};
