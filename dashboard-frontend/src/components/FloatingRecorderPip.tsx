import React from 'react';
import { createPortal } from 'react-dom';
import {
  Mic,
  MicOff,
  Pause,
  Play,
  Square,
  PictureInPicture2,
  Loader2,
  UploadCloud,
  X,
} from 'lucide-react';
import { useLocalRecorder } from '../context/LocalRecorderContext';

function formatClock(totalSeconds: number): string {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60).toString().padStart(2, '0');
  const s = (totalSeconds % 60).toString().padStart(2, '0');
  return h > 0 ? `${h}:${m}:${s}` : `${m}:${s}`;
}

export const FloatingRecorderPip: React.FC = () => {
  const {
    state,
    countdownValue,
    elapsedSeconds,
    activeTitle,
    micMuted,
    hasMic,
    audioLevel,
    uploadProgress,
    pipWindow,
    pipSupported,
    cancelCountdown,
    pauseRecording,
    resumeRecording,
    toggleMicMute,
    stopRecordingAndUpload,
    openPipWindow,
  } = useLocalRecorder();

  const btnBase: React.CSSProperties = {
    border: 'none',
    borderRadius: '10px',
    height: '36px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
    fontWeight: 700,
    fontSize: '12px',
    padding: '0 10px',
    gap: '6px',
  };

  // Document Picture-in-Picture always-on-top mini pill (rendered via Portal into PiP window)
  const pipContent =
    pipWindow && !pipWindow.closed && (state === 'recording' || state === 'paused' || state === 'countdown')
      ? createPortal(
          <div
            style={{
              height: '100vh',
              width: '100vw',
              boxSizing: 'border-box',
              padding: '10px 14px',
              background: 'linear-gradient(135deg, #0f172a 0%, #1e293b 100%)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '10px',
              color: '#f8fafc',
              userSelect: 'none',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
              <span
                style={{
                  width: '10px',
                  height: '10px',
                  borderRadius: '9999px',
                  backgroundColor: state === 'paused' ? '#f59e0b' : '#f43f5e',
                  boxShadow: state === 'recording' ? '0 0 8px #f43f5e' : 'none',
                  flexShrink: 0,
                }}
              />
              <div style={{ minWidth: 0 }}>
                <div style={{ fontFamily: 'ui-monospace, monospace', fontWeight: 800, fontSize: '16px', lineHeight: 1.1 }}>
                  {state === 'countdown' ? `Inicia en ${countdownValue}...` : formatClock(elapsedSeconds)}
                </div>
                <div
                  style={{
                    fontSize: '11px',
                    color: '#94a3b8',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    maxWidth: '110px',
                  }}
                >
                  {state === 'paused' ? 'En pausa' : activeTitle || 'Grabando'}
                </div>
              </div>
            </div>

            {state !== 'countdown' && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                {hasMic && (
                  <button
                    type="button"
                    onClick={toggleMicMute}
                    title={micMuted ? 'Activar micrófono' : 'Silenciar micrófono'}
                    style={{
                      ...btnBase,
                      width: '36px',
                      padding: 0,
                      backgroundColor: micMuted ? '#dc2626' : '#334155',
                      color: '#ffffff',
                    }}
                  >
                    {micMuted ? '🔇' : '🎙️'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={state === 'paused' ? resumeRecording : pauseRecording}
                  title={state === 'paused' ? 'Reanudar' : 'Pausar'}
                  style={{
                    ...btnBase,
                    width: '36px',
                    padding: 0,
                    backgroundColor: state === 'paused' ? '#10b981' : '#334155',
                    color: '#ffffff',
                  }}
                >
                  {state === 'paused' ? '▶' : '⏸'}
                </button>
                <button
                  type="button"
                  onClick={() => void stopRecordingAndUpload()}
                  title="Detener y guardar"
                  style={{
                    ...btnBase,
                    backgroundColor: '#e11d48',
                    color: '#ffffff',
                  }}
                >
                  ■ Fin
                </button>
              </div>
            )}
          </div>,
          pipWindow.document.body
        )
      : null;

  return (
    <>
      {pipContent}

      {/* Loom-style 3-2-1 Countdown Overlay */}
      {state === 'countdown' && (
        <div className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="flex flex-col items-center gap-4 text-center">
            <div className="flex items-center gap-5">
              <button
                type="button"
                onClick={cancelCountdown}
                title="Cancelar cuenta regresiva"
                className="w-12 h-12 rounded-full bg-slate-900/90 border border-slate-700 text-slate-300 hover:text-white hover:bg-slate-800 flex items-center justify-center transition-all cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
              <div className="w-28 h-28 rounded-full bg-sky-600 text-white text-5xl font-extrabold flex items-center justify-center shadow-2xl shadow-sky-600/40 ring-4 ring-sky-400/30 animate-pulse">
                {countdownValue}
              </div>
            </div>
            <p className="text-sm font-semibold text-white bg-slate-900/90 px-4 py-2 rounded-2xl border border-slate-700/80 shadow-lg">
              Preparando captura... cambia a la pestaña de tu reunión
            </p>
          </div>
        </div>
      )}

      {/* In-Page Loom-Style Floating Control Pill (active when recording/paused) */}
      {(state === 'recording' || state === 'paused') && (
        <div className="fixed bottom-5 left-5 z-40 flex items-center gap-3 px-4 py-2.5 rounded-2xl bg-slate-900/95 text-white border border-slate-700/80 shadow-2xl backdrop-blur-md">
          <div className="flex items-center gap-2.5 pr-2 border-r border-slate-700/80">
            <span className="relative flex h-2.5 w-2.5">
              {state === 'recording' && (
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-400 opacity-75"></span>
              )}
              <span
                className={`relative inline-flex rounded-full h-2.5 w-2.5 ${
                  state === 'paused' ? 'bg-amber-400' : 'bg-rose-500'
                }`}
              ></span>
            </span>
            <div>
              <div className="font-mono font-extrabold text-sm leading-none">
                {formatClock(elapsedSeconds)}
              </div>
              <div className="text-[10px] text-slate-400 max-w-[130px] truncate mt-0.5">
                {state === 'paused' ? 'En pausa' : activeTitle || 'Grabando respaldo'}
              </div>
            </div>
          </div>

          {/* Live mic / audio meter */}
          <div className="hidden sm:flex items-center gap-1 h-4 w-10 bg-slate-800 rounded-full p-0.5 overflow-hidden" title="Nivel de audio">
            <div
              className="h-full rounded-full bg-emerald-400 transition-all duration-150"
              style={{ width: `${Math.max(8, audioLevel)}%` }}
            />
          </div>

          <div className="flex items-center gap-1.5">
            {hasMic && (
              <button
                type="button"
                onClick={toggleMicMute}
                title={micMuted ? 'Activar micrófono' : 'Silenciar micrófono'}
                className={`p-2 rounded-xl transition-colors cursor-pointer ${
                  micMuted
                    ? 'bg-rose-600 text-white hover:bg-rose-500'
                    : 'bg-slate-800 text-slate-200 hover:bg-slate-700'
                }`}
              >
                {micMuted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
              </button>
            )}

            <button
              type="button"
              onClick={state === 'paused' ? resumeRecording : pauseRecording}
              title={state === 'paused' ? 'Reanudar grabación' : 'Pausar grabación'}
              className={`p-2 rounded-xl transition-colors cursor-pointer ${
                state === 'paused'
                  ? 'bg-emerald-600 text-white hover:bg-emerald-500'
                  : 'bg-slate-800 text-slate-200 hover:bg-slate-700'
              }`}
            >
              {state === 'paused' ? <Play className="w-4 h-4 fill-current" /> : <Pause className="w-4 h-4 fill-current" />}
            </button>

            {pipSupported && !pipWindow && (
              <button
                type="button"
                onClick={() => void openPipWindow()}
                title="Abrir píldora flotante encima de Meet"
                className="p-2 rounded-xl bg-indigo-600/80 hover:bg-indigo-500 text-white transition-colors cursor-pointer"
              >
                <PictureInPicture2 className="w-4 h-4" />
              </button>
            )}

            <button
              type="button"
              onClick={() => void stopRecordingAndUpload()}
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-bold text-xs shadow-lg shadow-rose-600/20 transition-all cursor-pointer active:scale-95"
              title="Detener grabación y subir a Google Drive"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
              <span>Detener</span>
            </button>
          </div>
        </div>
      )}

      {/* Chunked Upload Progress Pill */}
      {state === 'uploading' && uploadProgress && (
        <div className="fixed bottom-5 left-5 z-40 w-80 max-w-[90vw] p-4 rounded-2xl bg-slate-900/95 text-white border border-slate-700/80 shadow-2xl backdrop-blur-md space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              {uploadProgress.phase === 'triggering_ai' ? (
                <Loader2 className="w-4 h-4 text-sky-400 animate-spin shrink-0" />
              ) : (
                <UploadCloud className="w-4 h-4 text-emerald-400 shrink-0" />
              )}
              <span className="text-xs font-bold truncate">{activeTitle || 'Subiendo grabación'}</span>
            </div>
            <span className="text-xs font-mono font-extrabold text-sky-400 shrink-0">
              {uploadProgress.percent}%
            </span>
          </div>

          <div className="w-full h-2 rounded-full bg-slate-800 overflow-hidden">
            <div
              className="h-full bg-gradient-to-r from-sky-500 to-emerald-400 transition-all duration-300"
              style={{ width: `${uploadProgress.percent}%` }}
            />
          </div>

          <div className="flex items-center justify-between text-[11px] text-slate-400">
            <span>
              {uploadProgress.phase === 'triggering_ai'
                ? 'Iniciando transcripción Gemini...'
                : 'Subiendo a Google Drive...'}
            </span>
            <span className="font-mono">
              {(uploadProgress.uploadedBytes / (1024 * 1024)).toFixed(1)} /{' '}
              {(uploadProgress.totalBytes / (1024 * 1024)).toFixed(1)} MB
            </span>
          </div>
        </div>
      )}
    </>
  );
};
