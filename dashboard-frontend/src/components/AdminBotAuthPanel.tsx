import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Bot,
  CheckCircle2,
  AlertTriangle,
  ShieldCheck,
  UserCheck,
  UserX,
  Upload,
  RefreshCw,
  Trash2,
  X,
  KeyRound,
  Terminal,
  Globe,
  Copy,
  Check,
  Loader2,
  MonitorPlay,
  Eye,
  EyeOff,
  CornerDownLeft,
  Delete,
} from 'lucide-react';
import { AdminBotAuthView, BotGoogleAuthMode } from '../types';
import { fetchApi } from '../api/client';
import { showConfirm, showToast } from '../utils/swal';

export const AdminBotAuthPanel: React.FC = () => {
  const [botAuth, setBotAuth] = useState<AdminBotAuthView | null>(null);
  const [loading, setLoading] = useState(true);
  const [updatingConfig, setUpdatingConfig] = useState(false);
  const [verifying, setVerifying] = useState(false);

  const [modalOpen, setModalOpen] = useState(false);
  const [guideTab, setGuideTab] = useState<'remote' | 'browser' | 'cli'>('remote');
  const [sessionJsonInput, setSessionJsonInput] = useState('');
  const [accountLabelInput, setAccountLabelInput] = useState('');
  const [savingSession, setSavingSession] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);

  // Interactive remote server Chrome login state
  const [remoteSessionId, setRemoteSessionId] = useState<string | null>(null);
  const [remoteScreenshot, setRemoteScreenshot] = useState<string | null>(null);
  const [remoteUrl, setRemoteUrl] = useState<string>('');
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteText, setRemoteText] = useState('');
  const [maskRemoteText, setMaskRemoteText] = useState(false);
  const remoteBusyRef = useRef(false);

  const loadBotAuth = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchApi<{ botAuth: AdminBotAuthView }>('/api/admin/bot-auth');
      setBotAuth(res.botAuth);
    } catch (err: any) {
      showToast.error('Error al cargar cuenta del bot', err.message || 'No se pudo consultar el estado.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadBotAuth();
  }, [loadBotAuth]);

  const stopRemoteLogin = useCallback(async (sessionIdToClose?: string | null) => {
    const id = sessionIdToClose ?? remoteSessionId;
    setRemoteSessionId(null);
    setRemoteScreenshot(null);
    setRemoteUrl('');
    setRemoteText('');
    if (id) {
      await fetchApi(`/api/admin/bot-auth/login/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
    }
  }, [remoteSessionId]);

  const closeModalCleanly = () => {
    if (savingSession) return;
    void stopRemoteLogin();
    setModalOpen(false);
  };

  // Poll remote browser frame while login session is active
  useEffect(() => {
    if (!modalOpen || !remoteSessionId) return;
    const interval = setInterval(async () => {
      if (remoteBusyRef.current) return;
      try {
        const res = await fetchApi<{
          status: 'in_progress' | 'completed';
          url?: string;
          screenshotBase64?: string;
          botAuth?: AdminBotAuthView;
        }>(`/api/admin/bot-auth/login/${encodeURIComponent(remoteSessionId)}/state`);

        if (res.status === 'completed' && res.botAuth) {
          setBotAuth(res.botAuth);
          setRemoteSessionId(null);
          setRemoteScreenshot(null);
          setRemoteText('');
          setModalOpen(false);
          showToast.success(
            'Cuenta Google conectada',
            `${res.botAuth.accountName || 'Cuenta del Bot'}${res.botAuth.accountEmail ? ` (${res.botAuth.accountEmail})` : ''} verificada y activa.`
          );
          return;
        }
        if (res.screenshotBase64) setRemoteScreenshot(res.screenshotBase64);
        if (res.url) setRemoteUrl(res.url);
      } catch {
        // Session ended or busy
      }
    }, 1800);

    return () => clearInterval(interval);
  }, [modalOpen, remoteSessionId]);

  const handleStartRemoteLogin = async () => {
    setRemoteBusy(true);
    remoteBusyRef.current = true;
    try {
      const res = await fetchApi<{ sessionId: string; url: string; screenshotBase64: string }>(
        '/api/admin/bot-auth/login/start',
        { method: 'POST' }
      );
      setRemoteSessionId(res.sessionId);
      setRemoteUrl(res.url);
      setRemoteScreenshot(res.screenshotBase64);
    } catch (err: any) {
      showToast.error('No se pudo abrir Chrome del servidor', err.message || 'Intenta nuevamente.');
    } finally {
      setRemoteBusy(false);
      remoteBusyRef.current = false;
    }
  };

  const sendRemoteAction = async (payload: {
    type: 'click' | 'type' | 'key' | 'reload';
    x?: number;
    y?: number;
    text?: string;
    key?: string;
  }) => {
    if (!remoteSessionId || remoteBusyRef.current) return;
    setRemoteBusy(true);
    remoteBusyRef.current = true;
    try {
      const res = await fetchApi<{
        status: 'in_progress' | 'completed';
        url?: string;
        screenshotBase64?: string;
        botAuth?: AdminBotAuthView;
      }>(`/api/admin/bot-auth/login/${encodeURIComponent(remoteSessionId)}/action`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      if (res.status === 'completed' && res.botAuth) {
        setBotAuth(res.botAuth);
        setRemoteSessionId(null);
        setRemoteScreenshot(null);
        setRemoteText('');
        setModalOpen(false);
        showToast.success(
          'Cuenta Google conectada',
          `${res.botAuth.accountName || 'Cuenta del Bot'}${res.botAuth.accountEmail ? ` (${res.botAuth.accountEmail})` : ''} verificada y activa.`
        );
        return;
      }
      if (res.screenshotBase64) setRemoteScreenshot(res.screenshotBase64);
      if (res.url) setRemoteUrl(res.url);
    } catch (err: any) {
      showToast.error('Error en sesión remota', err.message || 'Vuelve a iniciar la sesión.');
      void stopRemoteLogin();
    } finally {
      setRemoteBusy(false);
      remoteBusyRef.current = false;
    }
  };

  const handleScreenClick = (e: React.MouseEvent<HTMLImageElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.round(((e.clientX - rect.left) / rect.width) * 1280);
    const y = Math.round(((e.clientY - rect.top) / rect.height) * 720);
    void sendRemoteAction({ type: 'click', x, y });
  };

  const handleSendRemoteText = async (pressEnter = true) => {
    if (!remoteText) return;
    const textToSend = remoteText;
    setRemoteText('');
    await sendRemoteAction({ type: 'type', text: textToSend });
    if (pressEnter) {
      await sendRemoteAction({ type: 'key', key: 'Enter' });
    }
  };

  const handleModeChange = async (mode: BotGoogleAuthMode) => {
    if (!botAuth || updatingConfig || botAuth.mode === mode) return;
    if (mode === 'authenticated' && !botAuth.hasSession) {
      setModalOpen(true);
      return;
    }

    setUpdatingConfig(true);
    try {
      const res = await fetchApi<{ success: boolean; botAuth: AdminBotAuthView }>('/api/admin/bot-auth/config', {
        method: 'PUT',
        body: JSON.stringify({ mode }),
      });
      setBotAuth(res.botAuth);
      showToast.success(
        mode === 'authenticated' ? 'Modo Con Cuenta activado' : 'Modo Sin Cuenta activado',
        mode === 'authenticated'
          ? 'El bot usará la cuenta Google conectada para entrar a las reuniones.'
          : 'El bot entrará como invitado anónimo usando el nombre personalizado de cada usuario.'
      );
    } catch (err: any) {
      showToast.error('No se pudo cambiar el modo', err.message);
    } finally {
      setUpdatingConfig(false);
    }
  };

  const handleToggleFallback = async () => {
    if (!botAuth || updatingConfig) return;
    setUpdatingConfig(true);
    try {
      const nextFallback = !botAuth.fallbackEnabled;
      const res = await fetchApi<{ success: boolean; botAuth: AdminBotAuthView }>('/api/admin/bot-auth/config', {
        method: 'PUT',
        body: JSON.stringify({ fallbackEnabled: nextFallback }),
      });
      setBotAuth(res.botAuth);
      showToast.success(
        nextFallback ? 'Respaldo automático activado' : 'Respaldo automático desactivado',
        nextFallback
          ? 'Si el modo principal falla, el bot cambiará automáticamente al otro modo.'
          : 'El bot usará únicamente el modo seleccionado.'
      );
    } catch (err: any) {
      showToast.error('Error al actualizar respaldo', err.message);
    } finally {
      setUpdatingConfig(false);
    }
  };

  const handleVerifyLive = async () => {
    if (!botAuth?.hasSession || verifying) return;
    setVerifying(true);
    try {
      const res = await fetchApi<{
        success: boolean;
        botAuth: AdminBotAuthView;
        verification: { valid: boolean; message: string };
      }>('/api/admin/bot-auth/verify', { method: 'POST' });

      setBotAuth(res.botAuth);
      if (res.verification?.valid) {
        showToast.success('Sesión activa en Google Meet', res.verification.message);
      } else {
        showToast.error('Sesión expirada', res.verification?.message || 'Usa «Iniciar sesión aquí» para reconectarla.');
      }
    } catch (err: any) {
      showToast.error('No se pudo verificar', err.message || 'Error probando sesión en Meet.');
    } finally {
      setVerifying(false);
    }
  };

  const handleDisconnect = async () => {
    if (!botAuth?.hasSession) return;
    const confirmed = await showConfirm({
      title: '¿Desconectar la cuenta Google del bot?',
      text: 'Se eliminará la sesión cifrada y el sistema volverá automáticamente al modo Sin Cuenta (Invitado Anónimo).',
      confirmText: 'Sí, desconectar',
      cancelText: 'Cancelar',
      isDestructive: true,
    });
    if (!confirmed) return;

    try {
      const res = await fetchApi<{ success: boolean; botAuth: AdminBotAuthView }>('/api/admin/bot-auth/session', {
        method: 'DELETE',
      });
      setBotAuth(res.botAuth);
      showToast.success('Cuenta desconectada', 'El bot regresó a modo Sin Cuenta (Invitado).');
    } catch (err: any) {
      showToast.error('Error al desconectar', err.message);
    }
  };

  const handleFileUpload = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setSessionJsonInput(reader.result);
      }
    };
    reader.readAsText(file);
  };

  const handleSaveSession = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sessionJsonInput.trim() || savingSession) return;

    setSavingSession(true);
    try {
      const res = await fetchApi<{
        success: boolean;
        botAuth: AdminBotAuthView;
        verification?: { valid: boolean; message: string } | null;
      }>('/api/admin/bot-auth/session', {
        method: 'POST',
        body: JSON.stringify({
          sessionJson: sessionJsonInput.trim(),
          accountLabel: accountLabelInput.trim() || undefined,
          activateMode: true,
          verifyNow: true,
        }),
      });

      setBotAuth(res.botAuth);
      if (res.verification && !res.verification.valid) {
        showToast.error('Cookies guardadas pero expiradas', res.verification.message);
      } else {
        showToast.success(
          'Cuenta Google conectada',
          res.verification?.message || 'Sesión cifrada guardada y activada.'
        );
        setSessionJsonInput('');
        setAccountLabelInput('');
        setModalOpen(false);
      }
    } catch (err: any) {
      showToast.error('Sesión inválida', err.message || 'No se pudieron validar las cookies.');
    } finally {
      setSavingSession(false);
    }
  };

  const statusBadge = (() => {
    if (!botAuth || !botAuth.hasSession || botAuth.sessionStatus === 'unconfigured') {
      return (
        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
          Sin cuenta configurada
        </span>
      );
    }
    if (botAuth.sessionStatus === 'active') {
      return (
        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30">
          <CheckCircle2 className="w-3.5 h-3.5" />
          Sesión Activa
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30">
        <AlertTriangle className="w-3.5 h-3.5" />
        Sesión Expirada / Revisar
      </span>
    );
  })();

  const exportCommand = 'node scripts/export-bot-session.mjs';

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-3xl p-5 sm:p-6 shadow-sm space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200/80 dark:border-slate-800 pb-4">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-2xl bg-sky-500/10 border border-sky-500/20 text-sky-600 dark:text-sky-400 flex items-center justify-center shrink-0">
            <Bot className="w-5 h-5" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
                Cuenta de Google del Bot en Meet
              </h2>
              {statusBadge}
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Define si el bot entra a Google Meet con una cuenta Google dedicada (mayor tasa de admisión) o como invitado anónimo con el nombre personalizado de cada usuario.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {botAuth?.hasSession && (
            <button
              type="button"
              onClick={handleVerifyLive}
              disabled={verifying}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition-colors cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${verifying ? 'animate-spin' : ''}`} />
              <span>{verifying ? 'Probando en Meet...' : 'Probar sesión'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setModalOpen(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold bg-sky-600 hover:bg-sky-500 text-white shadow-sm shadow-sky-600/20 transition-colors cursor-pointer"
          >
            <KeyRound className="w-3.5 h-3.5" />
            <span>{botAuth?.hasSession ? 'Actualizar sesión' : 'Conectar Cuenta Google'}</span>
          </button>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-xs text-slate-500 py-4">
          <Loader2 className="w-4 h-4 animate-spin" />
          <span>Cargando estado de acceso del bot...</span>
        </div>
      ) : botAuth && (
        <>
          {/* Global Mode Selector */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            <button
              type="button"
              disabled={updatingConfig}
              onClick={() => void handleModeChange('authenticated')}
              className={`p-4 rounded-2xl border text-left transition-all cursor-pointer ${
                botAuth.mode === 'authenticated'
                  ? 'bg-emerald-500/10 border-emerald-500/60 ring-1 ring-emerald-500/30'
                  : 'bg-slate-50 dark:bg-slate-950/60 border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-bold text-slate-900 dark:text-slate-100">
                  <UserCheck className="w-4 h-4 text-emerald-500" />
                  <span>Con Cuenta Google</span>
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                    Recomendado
                  </span>
                </div>
                <span
                  className={`w-4 h-4 rounded-full border-2 flex items-center justify-center ${
                    botAuth.mode === 'authenticated'
                      ? 'border-emerald-500 bg-emerald-500'
                      : 'border-slate-300 dark:border-slate-600'
                  }`}
                >
                  {botAuth.mode === 'authenticated' && <span className="w-1.5 h-1.5 rounded-full bg-white" />}
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1.5 leading-relaxed">
                Evita la mayoría de bloqueos anti-invitado de Google Meet. En las llamadas aparecerá con el nombre fijo de la cuenta conectada.
              </p>
              {botAuth.hasSession ? (
                <div className="mt-2.5 text-[11px] font-medium text-slate-700 dark:text-slate-300 bg-white/80 dark:bg-slate-900/80 border border-slate-200/70 dark:border-slate-800 rounded-xl px-3 py-2 flex items-center justify-between gap-2">
                  <div className="truncate">
                    <span className="font-bold">{botAuth.accountName || 'Cuenta Conectada'}</span>
                    {botAuth.accountEmail && (
                      <span className="text-slate-500 dark:text-slate-400 ml-1.5">({botAuth.accountEmail})</span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleDisconnect();
                    }}
                    className="p-1 rounded-lg text-rose-500 hover:bg-rose-500/10 shrink-0"
                    title="Desconectar cuenta"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ) : (
                <p className="mt-2 text-[11px] font-semibold text-sky-600 dark:text-sky-400">
                  Haz clic aquí o en «Conectar Cuenta Google» para iniciar sesión con la cuenta del bot.
                </p>
              )}
            </button>

            <button
              type="button"
              disabled={updatingConfig}
              onClick={() => void handleModeChange('anonymous')}
              className={`p-4 rounded-2xl border text-left transition-all cursor-pointer ${
                botAuth.mode === 'anonymous'
                  ? 'bg-sky-500/10 border-sky-500/60 ring-1 ring-sky-500/30'
                  : 'bg-slate-50 dark:bg-slate-950/60 border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-bold text-slate-900 dark:text-slate-100">
                  <UserX className="w-4 h-4 text-sky-500" />
                  <span>Sin Cuenta (Invitado)</span>
                </div>
                <span
                  className={`w-4 h-4 rounded-full border-2 flex items-center justify-center ${
                    botAuth.mode === 'anonymous'
                      ? 'border-sky-500 bg-sky-500'
                      : 'border-slate-300 dark:border-slate-600'
                  }`}
                >
                  {botAuth.mode === 'anonymous' && <span className="w-1.5 h-1.5 rounded-full bg-white" />}
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1.5 leading-relaxed">
                Cada colaborador entra con su nombre personalizado (ej. <em>&quot;Ing. Josué Ortiz&apos;s Notetaker&quot;</em>). No requiere cuenta Google dedicada, aunque Google Meet puede pedir mayor espera o bloquear invitados anónimos en algunas salas.
              </p>
            </button>
          </div>

          {/* Automatic Bidirectional Fallback Toggle */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-950/60 border border-slate-200/80 dark:border-slate-800">
            <div className="flex items-start gap-2.5">
              <ShieldCheck className="w-4 h-4 text-indigo-500 shrink-0 mt-0.5" />
              <div className="text-xs">
                <span className="font-bold text-slate-800 dark:text-slate-200">
                  Respaldo automático entre ambos modos
                </span>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  Si el modo activo falla (por ejemplo, si expira la sesión de Google o si Meet bloquea el acceso anónimo), el bot cambia automáticamente al otro modo dentro de la misma reunión.
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={updatingConfig}
              onClick={() => void handleToggleFallback()}
              className={`shrink-0 px-3.5 py-1.5 rounded-xl text-xs font-bold border transition-colors cursor-pointer ${
                botAuth.fallbackEnabled
                  ? 'bg-indigo-600 text-white border-indigo-600'
                  : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-400 border-slate-300 dark:border-slate-700'
              }`}
            >
              {botAuth.fallbackEnabled ? 'Activado' : 'Desactivado'}
            </button>
          </div>

          {botAuth.lastError && botAuth.sessionStatus !== 'active' && (
            <div className="p-3 rounded-2xl bg-amber-500/10 border border-amber-500/25 text-xs text-amber-800 dark:text-amber-300 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{botAuth.lastError}</span>
            </div>
          )}
        </>
      )}

      {/* Guided Connection Modal */}
      {modalOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-4"
            onClick={closeModalCleanly}
          >
            <div
              className="w-full max-w-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl shadow-2xl overflow-hidden max-h-[92vh] flex flex-col"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                <div>
                  <h3 className="text-base font-extrabold text-slate-900 dark:text-white flex items-center gap-2">
                    <KeyRound className="w-4 h-4 text-sky-500" />
                    Conectar Cuenta Google del Bot
                  </h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                    Usa una cuenta dedicada para el notetaker. La sesión se cifra con AES-256-GCM en PostgreSQL.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={savingSession}
                  onClick={closeModalCleanly}
                  className="p-2 rounded-xl text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-6 space-y-5 overflow-y-auto">
                {/* Method Selector Tabs */}
                <div className="grid grid-cols-1 sm:grid-cols-3 p-1 rounded-2xl bg-slate-100 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 gap-1">
                  <button
                    type="button"
                    onClick={() => setGuideTab('remote')}
                    className={`py-2 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
                      guideTab === 'remote'
                        ? 'bg-white dark:bg-slate-900 text-emerald-600 dark:text-emerald-400 shadow-sm'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    <MonitorPlay className="w-3.5 h-3.5" />
                    <span>Iniciar sesión aquí</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void stopRemoteLogin();
                      setGuideTab('browser');
                    }}
                    className={`py-2 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
                      guideTab === 'browser'
                        ? 'bg-white dark:bg-slate-900 text-sky-600 dark:text-sky-400 shadow-sm'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    <Globe className="w-3.5 h-3.5" />
                    <span>Cookies (Extensión)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void stopRemoteLogin();
                      setGuideTab('cli');
                    }}
                    className={`py-2 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
                      guideTab === 'cli'
                        ? 'bg-white dark:bg-slate-900 text-sky-600 dark:text-sky-400 shadow-sm'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    <Terminal className="w-3.5 h-3.5" />
                    <span>Script (1 comando)</span>
                  </button>
                </div>

                {guideTab === 'remote' ? (
                  <div className="space-y-4">
                    <div className="p-3.5 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 text-xs text-emerald-900 dark:text-emerald-200 leading-relaxed">
                      <strong>Método recomendado:</strong> inicia sesión directamente en el Chrome real del servidor. Google emite las cookies desde la IP del VPS, sin extensiones ni cambios de IP que invaliden la sesión.
                    </div>

                    {!remoteSessionId ? (
                      <div className="flex flex-col items-center justify-center py-8 px-4 border-2 border-dashed border-slate-200 dark:border-slate-700 rounded-2xl text-center space-y-3">
                        <MonitorPlay className="w-9 h-9 text-emerald-500" />
                        <div className="space-y-1 max-w-md">
                          <p className="text-sm font-bold text-slate-900 dark:text-slate-100">
                            Abrir inicio de sesión de Google en el servidor
                          </p>
                          <p className="text-xs text-slate-500 dark:text-slate-400">
                            Podrás hacer clic sobre la ventana, escribir correo/contraseña y aprobar 2FA en tu celular. Al entrar a Google Meet se guardará automáticamente.
                          </p>
                        </div>
                        <button
                          type="button"
                          disabled={remoteBusy}
                          onClick={() => void handleStartRemoteLogin()}
                          className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold shadow-sm cursor-pointer disabled:opacity-50"
                        >
                          {remoteBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <MonitorPlay className="w-4 h-4" />}
                          <span>{remoteBusy ? 'Iniciando Chrome en VPS...' : 'Abrir pantalla de Google Sign-In'}</span>
                        </button>
                      </div>
                    ) : (
                      <div className="space-y-3">
                        <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                          <span className="truncate font-mono">{remoteUrl || 'Cargando Google...'}</span>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => void sendRemoteAction({ type: 'reload' })}
                              disabled={remoteBusy}
                              className="px-2 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-semibold cursor-pointer"
                            >
                              Recargar
                            </button>
                            <button
                              type="button"
                              onClick={() => void stopRemoteLogin()}
                              className="px-2 py-1 rounded-lg bg-rose-500/10 text-rose-600 dark:text-rose-400 font-semibold cursor-pointer"
                            >
                              Cerrar sesión remota
                            </button>
                          </div>
                        </div>

                        <div className="relative rounded-2xl overflow-hidden border border-slate-200 dark:border-slate-700 bg-slate-950 aspect-video">
                          {remoteScreenshot && (
                            <img
                              src={`data:image/jpeg;base64,${remoteScreenshot}`}
                              alt="Chrome remoto en el VPS"
                              onClick={handleScreenClick}
                              className="w-full h-full object-contain cursor-crosshair select-none"
                            />
                          )}
                          {remoteBusy && (
                            <div className="absolute top-2 right-2 px-2.5 py-1 rounded-full bg-slate-900/80 text-white text-[10px] font-bold flex items-center gap-1.5">
                              <Loader2 className="w-3 h-3 animate-spin" />
                              <span>Sincronizando...</span>
                            </div>
                          )}
                        </div>

                        {/* Text / key input controls */}
                        <div className="flex flex-col sm:flex-row gap-2">
                          <div className="relative flex-1">
                            <input
                              type={maskRemoteText ? 'password' : 'text'}
                              value={remoteText}
                              onChange={(e) => setRemoteText(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  void handleSendRemoteText(true);
                                }
                              }}
                              placeholder="Haz clic en el campo de Google arriba, escribe aquí y pulsa Enter..."
                              className="w-full pl-3.5 pr-9 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
                            />
                            <button
                              type="button"
                              onClick={() => setMaskRemoteText((prev) => !prev)}
                              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                              title={maskRemoteText ? 'Mostrar texto' : 'Ocultar contraseña'}
                            >
                              {maskRemoteText ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                            </button>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              disabled={!remoteText || remoteBusy}
                              onClick={() => void handleSendRemoteText(true)}
                              className="inline-flex items-center gap-1 px-3 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold disabled:opacity-50 cursor-pointer"
                            >
                              <CornerDownLeft className="w-3.5 h-3.5" />
                              <span>Enviar + Enter</span>
                            </button>
                            <button
                              type="button"
                              disabled={remoteBusy}
                              onClick={() => void sendRemoteAction({ type: 'key', key: 'Backspace' })}
                              className="p-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 cursor-pointer"
                              title="Borrar (Backspace)"
                            >
                              <Delete className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={remoteBusy}
                              onClick={() => void sendRemoteAction({ type: 'key', key: 'Enter' })}
                              className="px-2.5 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-bold cursor-pointer"
                            >
                              Enter
                            </button>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <form onSubmit={handleSaveSession} className="space-y-4">
                    {guideTab === 'browser' ? (
                      <div className="p-4 rounded-2xl bg-sky-500/5 border border-sky-500/20 text-xs text-slate-700 dark:text-slate-300 space-y-1.5">
                        <p className="font-bold text-slate-900 dark:text-slate-100">Importante al exportar cookies:</p>
                        <ol className="list-decimal list-inside space-y-1 text-[11px] leading-relaxed">
                          <li>Abre un <strong>perfil separado de Chrome</strong> donde la cuenta del bot sea la <strong>principal</strong> (sin `/u/1/` o `/u/2/`).</li>
                          <li>Entra a <strong>https://meet.google.com</strong>, exporta con <strong>Cookie-Editor -&gt; Export As: JSON</strong> y pégalo abajo.</li>
                          <li>Nota: Google puede invalidar cookies movidas entre distinta IP/país; si falla, usa la pestaña <strong>Iniciar sesión aquí</strong>.</li>
                        </ol>
                      </div>
                    ) : (
                      <div className="p-4 rounded-2xl bg-indigo-500/5 border border-indigo-500/20 text-xs text-slate-700 dark:text-slate-300 space-y-2.5">
                        <p className="font-bold text-slate-900 dark:text-slate-100">
                          Ejecuta en la carpeta del proyecto (PowerShell / Terminal):
                        </p>
                        <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-950 text-slate-100 font-mono text-[11px]">
                          <span className="truncate">{exportCommand}</span>
                          <button
                            type="button"
                            onClick={() => {
                              void navigator.clipboard.writeText(exportCommand);
                              setCopiedCmd(true);
                              setTimeout(() => setCopiedCmd(false), 1800);
                            }}
                            className="shrink-0 p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                            title="Copiar comando"
                          >
                            {copiedCmd ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                          </button>
                        </div>
                        <p className="text-[11px] leading-relaxed">
                          Inicia sesión en Google Meet dentro de la ventana que se abre; el script guardará el archivo <code>bot-session.json</code> para subirlo abajo.
                        </p>
                      </div>
                    )}

                    <div>
                      <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5">
                        Nombre visible opcional (se detectará el real al verificar)
                      </label>
                      <input
                        type="text"
                        value={accountLabelInput}
                        onChange={(e) => setAccountLabelInput(e.target.value)}
                        placeholder="ej. RecordingBot · Notetaker"
                        className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:border-sky-500"
                      />
                    </div>

                    <div>
                      <div className="flex items-center justify-between mb-1.5">
                        <label className="text-xs font-bold text-slate-700 dark:text-slate-300">
                          JSON de sesión (`storageState.json` o cookies exportadas)
                        </label>
                        <label className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-[11px] font-bold text-slate-700 dark:text-slate-200 cursor-pointer">
                          <Upload className="w-3 h-3" />
                          <span>Cargar archivo .json</span>
                          <input
                            type="file"
                            accept=".json,application/json"
                            className="hidden"
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              if (file) handleFileUpload(file);
                            }}
                          />
                        </label>
                      </div>
                      <textarea
                        rows={5}
                        value={sessionJsonInput}
                        onChange={(e) => setSessionJsonInput(e.target.value)}
                        placeholder='Pega aquí el contenido JSON ({ "cookies": [...] } o [ { "name": "SID", ... } ])'
                        className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 font-mono text-[11px] text-slate-900 dark:text-slate-100 focus:outline-none focus:border-sky-500"
                        required
                      />
                    </div>

                    <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-200 dark:border-slate-800">
                      <button
                        type="button"
                        disabled={savingSession}
                        onClick={closeModalCleanly}
                        className="px-4 py-2 rounded-xl text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                      >
                        Cancelar
                      </button>
                      <button
                        type="submit"
                        disabled={savingSession || !sessionJsonInput.trim()}
                        className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold bg-sky-600 hover:bg-sky-500 text-white shadow-sm shadow-sky-600/20 disabled:opacity-50 cursor-pointer"
                      >
                        {savingSession ? (
                          <>
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            <span>Guardando y probando en Meet...</span>
                          </>
                        ) : (
                          <>
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>Guardar y Probar en Meet</span>
                          </>
                        )}
                      </button>
                    </div>
                  </form>
                )}
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};
