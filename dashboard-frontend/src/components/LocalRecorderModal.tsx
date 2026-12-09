import React, { useCallback, useEffect, useState } from 'react';
import {
  X,
  Monitor,
  Mic,
  UploadCloud,
  Sparkles,
  FileAudio,
  FileVideo,
  Video,
  Info,
  Loader2,
  Calendar,
  RefreshCw,
} from 'lucide-react';
import { useLocalRecorder } from '../context/LocalRecorderContext';
import { listAudioInputDevices } from '../services/localRecorder';
import { fetchApi } from '../api/client';
import { ScheduledMeeting } from '../types';

export const LocalRecorderModal: React.FC = () => {
  const {
    state,
    modalOpen,
    modalTab,
    prefilledTitle,
    prefilledMeetingUrl,
    uploadProgress,
    closeModal,
    setModalTab,
    startRecordingWithCountdown,
    uploadManualFile,
  } = useLocalRecorder();

  const [title, setTitle] = useState('');
  const [meetingUrl, setMeetingUrl] = useState('');
  const [mode, setMode] = useState<'video' | 'audio'>('video');
  const [includeMic, setIncludeMic] = useState(true);
  const [micDevices, setMicDevices] = useState<MediaDeviceInfo[]>([]);
  const [micLabelsVisible, setMicLabelsVisible] = useState(false);
  const [micPermissionState, setMicPermissionState] = useState<'granted' | 'prompt' | 'denied' | 'unknown'>('unknown');
  const [loadingMics, setLoadingMics] = useState(false);
  const [selectedMicId, setSelectedMicId] = useState<string>('');
  const [transcribeWithAi, setTranscribeWithAi] = useState(true);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploadMode, setUploadMode] = useState<'video' | 'audio'>('video');
  const [dragOver, setDragOver] = useState(false);

  const [calendarSuggestions, setCalendarSuggestions] = useState<ScheduledMeeting[]>([]);

  const scanMicrophones = useCallback(async (requestPermission: boolean) => {
    setLoadingMics(true);
    try {
      const result = await listAudioInputDevices(requestPermission);
      setMicDevices(result.devices);
      setMicLabelsVisible(result.hasLabels);
      setMicPermissionState(result.permissionState);
      if (result.devices.length > 0) {
        setSelectedMicId((prev) => {
          const stillExists = prev && result.devices.some((d) => d.deviceId === prev);
          return stillExists ? prev : result.devices[0].deviceId;
        });
      }
    } catch {
      // Ignore enumerate failure
    } finally {
      setLoadingMics(false);
    }
  }, []);

  useEffect(() => {
    if (!modalOpen) return;

    setTitle(prefilledTitle || '');
    setMeetingUrl(prefilledMeetingUrl || '');
    setSelectedFile(null);

    fetchApi<{ meetings: ScheduledMeeting[] }>('/api/calendar/upcoming')
      .then((res) => {
        const now = Date.now();
        const relevant = (res.meetings || []).filter((m) => {
          const start = new Date(m.start_time).getTime();
          const end = new Date(m.end_time).getTime();
          return end >= now - 60 * 60 * 1000 && start <= now + 3 * 60 * 60 * 1000;
        });
        setCalendarSuggestions(relevant.slice(0, 3));
      })
      .catch(() => {});
  }, [modalOpen, prefilledTitle, prefilledMeetingUrl]);

  useEffect(() => {
    if (!modalOpen || modalTab !== 'record' || !includeMic) return;
    void scanMicrophones(true);

    const handleDeviceChange = () => {
      void scanMicrophones(false);
    };
    navigator.mediaDevices?.addEventListener?.('devicechange', handleDeviceChange);
    return () => {
      navigator.mediaDevices?.removeEventListener?.('devicechange', handleDeviceChange);
    };
  }, [modalOpen, modalTab, includeMic, scanMicrophones]);

  useEffect(() => {
    if (!modalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && state === 'idle') closeModal();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [modalOpen, state, closeModal]);

  if (!modalOpen) return null;

  const isBusy = state !== 'idle';

  const handleFileChosen = (file: File) => {
    setSelectedFile(file);
    const isAudioFile =
      file.type.startsWith('audio/') || /\.(mp3|m4a|wav|ogg|aac|flac)$/i.test(file.name);
    setUploadMode(isAudioFile ? 'audio' : 'video');
    if (!title.trim()) {
      const stripped = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ');
      setTitle(stripped);
    }
  };

  const handleStartCapture = async (e: React.FormEvent) => {
    e.preventDefault();
    await startRecordingWithCountdown({
      title: title.trim() || 'Grabación de Respaldo',
      mode,
      includeMic,
      micDeviceId: selectedMicId || undefined,
      meetingUrl: meetingUrl.trim() || undefined,
      transcribeWithAi,
    });
  };

  const handleStartUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFile) return;
    await uploadManualFile({
      title: title.trim() || selectedFile.name,
      file: selectedFile,
      recordingMode: uploadMode,
      transcribeWithAi,
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-150"
      onClick={() => {
        if (!isBusy) closeModal();
      }}
    >
      <div
        className="w-full max-w-xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-3xl shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-200/80 dark:border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-2xl bg-rose-500/10 text-rose-500 border border-rose-500/20 flex items-center justify-center">
              <Video className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-base font-extrabold text-slate-900 dark:text-slate-100">
                Grabación Local o Subida de Respaldo
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Se guarda directo en tu Google Drive con transcripción y minuta IA
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isBusy}
            onClick={closeModal}
            className="p-2 rounded-xl text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors disabled:opacity-40 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Mode Switch Tabs (Slack-style) */}
        <div className="px-6 pt-4">
          <div className="grid grid-cols-2 gap-2 p-1 rounded-2xl bg-slate-100 dark:bg-slate-800/80 border border-slate-200/60 dark:border-slate-700/60">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => setModalTab('record')}
              className={`py-2 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition-all cursor-pointer ${
                modalTab === 'record'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-sm'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              <Monitor className="w-3.5 h-3.5 text-rose-500" />
              <span>Grabar Pantalla / Audio</span>
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => setModalTab('upload')}
              className={`py-2 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition-all cursor-pointer ${
                modalTab === 'upload'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-sm'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              <UploadCloud className="w-3.5 h-3.5 text-sky-500" />
              <span>Subir Video o Audio</span>
            </button>
          </div>
        </div>

        {modalTab === 'record' ? (
          <form onSubmit={handleStartCapture} className="p-6 space-y-4">
            {/* Title + Calendar quick suggestions */}
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700 dark:text-slate-300">
                Título de la reunión / clip
              </label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Ej. Clever Daily con Líderes (Respaldo)"
                className="w-full px-3.5 py-2.5 rounded-2xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500/40"
              />
              {calendarSuggestions.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  <span className="text-[10px] font-bold text-slate-400 flex items-center gap-1">
                    <Calendar className="w-3 h-3" /> Hoy:
                  </span>
                  {calendarSuggestions.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => {
                        setTitle(m.title || 'Reunión');
                        if (m.meet_url) setMeetingUrl(m.meet_url);
                      }}
                      className="text-[11px] px-2.5 py-1 rounded-full bg-sky-500/10 hover:bg-sky-500/20 text-sky-700 dark:text-sky-300 border border-sky-500/20 font-semibold truncate max-w-[200px] cursor-pointer transition-colors"
                    >
                      {m.title}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Recording Mode Cards */}
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => setMode('video')}
                className={`p-3.5 rounded-2xl border text-left transition-all cursor-pointer ${
                  mode === 'video'
                    ? 'bg-sky-500/10 border-sky-500 text-slate-900 dark:text-white'
                    : 'bg-slate-50 dark:bg-slate-800/50 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400'
                }`}
              >
                <div className="flex items-center gap-2 font-bold text-xs">
                  <Monitor className="w-4 h-4 text-sky-500" />
                  <span>Pantalla + Audio</span>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 leading-snug">
                  Graba la pestaña de Meet (video + voces + tu micrófono).
                </p>
              </button>

              <button
                type="button"
                onClick={() => setMode('audio')}
                className={`p-3.5 rounded-2xl border text-left transition-all cursor-pointer ${
                  mode === 'audio'
                    ? 'bg-emerald-500/10 border-emerald-500 text-slate-900 dark:text-white'
                    : 'bg-slate-50 dark:bg-slate-800/50 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400'
                }`}
              >
                <div className="flex items-center gap-2 font-bold text-xs">
                  <Mic className="w-4 h-4 text-emerald-500" />
                  <span>Solo Audio</span>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 leading-snug">
                  Ultraligero (~20 MB/h): captura audio del Meet y tu voz.
                </p>
              </button>
            </div>

            {/* Mic selection */}
            <div className="p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200/80 dark:border-slate-700/80 space-y-2.5">
              <label className="flex items-center justify-between cursor-pointer">
                <div className="flex items-center gap-2 text-xs font-bold text-slate-800 dark:text-slate-200">
                  <Mic className="w-4 h-4 text-emerald-500" />
                  <span>Incluir mi micrófono en la grabación</span>
                </div>
                <input
                  type="checkbox"
                  checked={includeMic}
                  onChange={(e) => setIncludeMic(e.target.checked)}
                  className="w-4 h-4 rounded accent-sky-600"
                />
              </label>

              {includeMic && (
                micLabelsVisible && micDevices.length > 0 ? (
                  <select
                    value={selectedMicId}
                    onChange={(e) => setSelectedMicId(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs text-slate-700 dark:text-slate-200 focus:outline-none"
                  >
                    {micDevices.map((d, idx) => (
                      <option key={d.deviceId || idx} value={d.deviceId}>
                        {d.label || `Micrófono ${idx + 1}`}
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-amber-500/10 border border-amber-500/20 text-[11px] text-amber-700 dark:text-amber-300">
                    <span>
                      {micPermissionState === 'denied'
                        ? 'Permiso de micrófono bloqueado. Actívalo en el candado de la barra de direcciones para elegir dispositivo.'
                        : 'Autoriza el micrófono una vez para listar todos tus dispositivos (HyperX, webcam, etc.).'}
                    </span>
                    <button
                      type="button"
                      disabled={loadingMics}
                      onClick={() => void scanMicrophones(true)}
                      className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw className={`w-3 h-3 ${loadingMics ? 'animate-spin' : ''}`} />
                      <span>Detectar</span>
                    </button>
                  </div>
                )
              )}
            </div>

            {/* AI Transcription Option */}
            <label className="flex items-start gap-3 p-3.5 rounded-2xl bg-indigo-500/5 border border-indigo-500/20 cursor-pointer">
              <input
                type="checkbox"
                checked={transcribeWithAi}
                onChange={(e) => setTranscribeWithAi(e.target.checked)}
                className="mt-0.5 w-4 h-4 rounded accent-indigo-600"
              />
              <div>
                <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800 dark:text-slate-200">
                  <Sparkles className="w-3.5 h-3.5 text-indigo-500" />
                  <span>Transcribir y generar Minuta IA automáticamente</span>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  Procesado en la nube con Gemini al terminar la subida.
                </p>
              </div>
            </label>

            {/* Chrome Audio Tip */}
            <div className="flex items-start gap-2.5 p-3 rounded-2xl bg-amber-500/10 border border-amber-500/20 text-[11px] text-amber-800 dark:text-amber-300">
              <Info className="w-4 h-4 shrink-0 mt-0.5 text-amber-500" />
              <span>
                Al pulsar <strong>Grabar</strong>, elige la pestaña de Google Meet y asegúrate de activar{' '}
                <strong>«Compartir también el audio de la pestaña»</strong> para grabar a los demás participantes.
              </span>
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-1">
              <button
                type="button"
                onClick={closeModal}
                className="px-4 py-2.5 rounded-2xl text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={isBusy}
                className="flex items-center gap-2 px-5 py-2.5 rounded-2xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-extrabold shadow-lg shadow-rose-600/25 transition-all active:scale-95 disabled:opacity-50 cursor-pointer"
              >
                <span className="w-2.5 h-2.5 rounded-full bg-white"></span>
                <span>Compartir pantalla y Grabar</span>
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleStartUpload} className="p-6 space-y-4">
            {/* Drag & Drop Zone */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                const dropped = e.dataTransfer.files?.[0];
                if (dropped) handleFileChosen(dropped);
              }}
              className={`relative border-2 border-dashed rounded-2xl p-6 text-center transition-colors ${
                dragOver
                  ? 'border-sky-500 bg-sky-500/10'
                  : 'border-slate-300 dark:border-slate-700 hover:border-sky-400'
              }`}
            >
              <input
                type="file"
                accept="video/*,audio/*,.mp4,.webm,.mov,.mp3,.m4a,.wav,.ogg"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) handleFileChosen(file);
                }}
                className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
              />
              {selectedFile ? (
                <div className="space-y-1">
                  <div className="w-10 h-10 rounded-2xl bg-emerald-500/10 text-emerald-500 flex items-center justify-center mx-auto">
                    {uploadMode === 'audio' ? <FileAudio className="w-5 h-5" /> : <FileVideo className="w-5 h-5" />}
                  </div>
                  <p className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate max-w-sm mx-auto">
                    {selectedFile.name}
                  </p>
                  <p className="text-[11px] text-slate-500 font-mono">
                    {(selectedFile.size / (1024 * 1024)).toFixed(2)} MB •{' '}
                    {uploadMode === 'audio' ? 'Audio' : 'Video'}
                  </p>
                </div>
              ) : (
                <div className="space-y-1.5">
                  <UploadCloud className="w-8 h-8 text-sky-500 mx-auto" />
                  <p className="text-xs font-bold text-slate-800 dark:text-slate-200">
                    Arrastra tu grabación aquí o haz clic para seleccionar
                  </p>
                  <p className="text-[11px] text-slate-400">
                    Soporta MP4, WebM, MOV, MP3, M4A, WAV u OGG (hasta 2 GB)
                  </p>
                </div>
              )}
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700 dark:text-slate-300">
                Título en tu historial
              </label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Nombre de la reunión o clip"
                className="w-full px-3.5 py-2.5 rounded-2xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500/40"
              />
            </div>

            <label className="flex items-start gap-3 p-3.5 rounded-2xl bg-indigo-500/5 border border-indigo-500/20 cursor-pointer">
              <input
                type="checkbox"
                checked={transcribeWithAi}
                onChange={(e) => setTranscribeWithAi(e.target.checked)}
                className="mt-0.5 w-4 h-4 rounded accent-indigo-600"
              />
              <div>
                <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800 dark:text-slate-200">
                  <Sparkles className="w-3.5 h-3.5 text-indigo-500" />
                  <span>Transcribir y generar Minuta IA con Gemini</span>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  Podrás navegar el audio/video por timestamps y compartir el enlace al terminar.
                </p>
              </div>
            </label>

            {state === 'uploading' && uploadProgress && (
              <div className="p-3 rounded-2xl bg-slate-100 dark:bg-slate-800/80 space-y-1.5">
                <div className="flex justify-between text-xs font-bold">
                  <span className="text-slate-700 dark:text-slate-200">
                    {uploadProgress.phase === 'triggering_ai'
                      ? 'Iniciando transcripción IA...'
                      : 'Subiendo archivo a Google Drive...'}
                  </span>
                  <span className="font-mono text-sky-500">{uploadProgress.percent}%</span>
                </div>
                <div className="w-full h-2 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
                  <div
                    className="h-full bg-sky-500 transition-all duration-300"
                    style={{ width: `${uploadProgress.percent}%` }}
                  />
                </div>
              </div>
            )}

            <div className="flex items-center justify-end gap-2.5 pt-1">
              <button
                type="button"
                disabled={isBusy}
                onClick={closeModal}
                className="px-4 py-2.5 rounded-2xl text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors disabled:opacity-40 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={!selectedFile || isBusy}
                className="flex items-center gap-2 px-5 py-2.5 rounded-2xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-extrabold shadow-lg shadow-sky-600/25 transition-all active:scale-95 disabled:opacity-50 cursor-pointer"
              >
                {state === 'uploading' ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Subiendo...</span>
                  </>
                ) : (
                  <>
                    <UploadCloud className="w-4 h-4" />
                    <span>Subir a Drive</span>
                  </>
                )}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
