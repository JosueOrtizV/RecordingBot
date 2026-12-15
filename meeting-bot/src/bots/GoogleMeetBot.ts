import { JoinParams } from './AbstractMeetBot';
import { BotStatus, WaitPromise } from '../types';
import config from '../config';
import { RecordingUploadFailedError, UnsupportedMeetingError, WaitingAtLobbyRetryError } from '../error';
import { patchBotStatus } from '../services/botService';
import { handleUnsupportedMeetingError, handleWaitingAtLobbyError, MeetBotBase } from './MeetBotBase';
import { v4 } from 'uuid';
import { IUploader } from '../middleware/disk-uploader';
import { Logger } from 'winston';
import { browserLogCaptureCallback } from '../util/logger';
import { getWaitingPromise } from '../lib/promise';
import { retryActionWithWait } from '../util/resilience';
import { uploadDebugImage } from '../services/bugService';
import createBrowserContext, { isExternalBrowserContext, switchExternalBrowserContext } from '../lib/chromium';
import { getBotGoogleAuthRuntimeConfig, reportBotGoogleAuthUpdate } from '../services/botGoogleAuth';
import { GOOGLE_LOBBY_MODE_HOST_TEXT, GOOGLE_REQUEST_DENIED, GOOGLE_REQUEST_TIMEOUT } from '../constants';
import { getRecordingMimeTypesForExtension } from '../lib/recording';
import { getGoogleMeetDisplayName } from '../util/googleMeetDisplayName';
import { CaptionTask } from '../tasks/CaptionTask';
import { activeBotRegistry } from '../lib/activeBots';
import path from 'path';
import { notifyRecordingStarted, notifyRecordingStatusChange } from '../services/notificationService';
import { chromeSlotManager, ChromeSlot } from '../lib/chromeSlotManager';
import { RemotePulseAudioRecorder } from '../lib/remotePulseAudioRecorder';

export class GoogleMeetBot extends MeetBotBase {
  private _logger: Logger;
  private _correlationId: string;
  private isCancelledWithoutSave: boolean = false;
  private isPaused: boolean = false;
  private currentBotId?: string;
  private currentEventId?: string;
  private waitingPromise: WaitPromise | null = null;
  private currentSlot?: ChromeSlot;
  private audioRecorder: RemotePulseAudioRecorder | null = null;
  private activeCaptionTask: CaptionTask | null = null;
  private pauseStartedAtMs?: number;
  private totalPausedMs: number = 0;
  private joinedWithAuth: boolean = false;

  private trackPausedState(paused: boolean): void {
    if (paused) {
      if (!this.pauseStartedAtMs) {
        this.pauseStartedAtMs = Date.now();
      }
      this.activeCaptionTask?.pause();
    } else if (this.pauseStartedAtMs) {
      this.totalPausedMs += Math.max(0, Date.now() - this.pauseStartedAtMs);
      this.pauseStartedAtMs = undefined;
      this.activeCaptionTask?.resume();
    }
  }

  constructor(logger: Logger, correlationId: string) {
    super();
    this.slightlySecretId = v4();
    this._logger = logger;
    this._correlationId = correlationId;
  }

  async stop(save: boolean): Promise<{ success: boolean; message: string }> {
    this._logger.info(`Stop requested for GoogleMeetBot. Save: ${save}`);
    if (!save) {
      this.isCancelledWithoutSave = true;
    }

    try {
      if (this.page && !this.page.isClosed()) {
        await this.page.evaluate(() => {
          if (typeof (window as any).__stopRecording === 'function') {
            (window as any).__stopRecording();
          }
        }).catch(() => {});
      }
    } catch (err) {
      this._logger.warn('Could not trigger in-page __stopRecording', err);
    }

    if (this.waitingPromise) {
      this.waitingPromise.resolveEarly();
    }

    if (!save) {
      try {
        if (this.page && !this.page.isClosed()) {
          await this.page.close().catch(() => {});
        }
      } catch (err) {
        this._logger.warn('Error closing page during non-save stop', err);
      }
    }

    return {
      success: true,
      message: save ? 'Guardando progreso y saliendo de la llamada...' : 'Cancelando y saliendo de la llamada...',
    };
  }

  async pause(): Promise<{ success: boolean; message: string; isPaused: boolean }> {
    this._logger.info(`Pause requested for GoogleMeetBot.`);
    try {
      if (this.page && !this.page.isClosed()) {
        await this.page.evaluate(() => {
          if (typeof (window as any).__pauseRecording === 'function') {
            (window as any).__pauseRecording();
          }
        }).catch(() => {});
      }
    } catch (err) {
      this._logger.warn('Could not trigger in-page __pauseRecording', err);
    }

    this.isPaused = true;
    this.trackPausedState(true);
    if (this.audioRecorder) {
      await this.audioRecorder.pause().catch((err) => {
        this._logger.warn('[GoogleMeetBot]: Failed to pause audioRecorder:', err);
      });
    }
    return {
      success: true,
      message: 'Grabación pausada.',
      isPaused: true,
    };
  }

  async resume(): Promise<{ success: boolean; message: string; isPaused: boolean }> {
    this._logger.info(`Resume requested for GoogleMeetBot.`);
    try {
      if (this.page && !this.page.isClosed()) {
        await this.page.evaluate(() => {
          if (typeof (window as any).__resumeRecording === 'function') {
            (window as any).__resumeRecording();
          }
        }).catch(() => {});
      }
    } catch (err) {
      this._logger.warn('Could not trigger in-page __resumeRecording', err);
    }

    this.isPaused = false;
    this.trackPausedState(false);
    if (this.audioRecorder) {
      await this.audioRecorder.resume().catch((err) => {
        this._logger.warn('[GoogleMeetBot]: Failed to resume audioRecorder:', err);
      });
    }
    return {
      success: true,
      message: 'Grabación reanudada.',
      isPaused: false,
    };
  }

  async join({ url, name, bearerToken, teamId, timezone, userId, eventId, botId, uploader, recordingMode, meetingTitle }: JoinParams): Promise<void> {
    const _state: BotStatus[] = ['processing'];
    this.currentBotId = botId;
    this.currentEventId = eventId;

    const handleUpload = async () => {
      this._logger.info('Begin recording upload to server', { userId, teamId });
      const uploadResult = await uploader.uploadRecordingToRemoteStorage();
      this._logger.info('Recording upload result', { uploadResult, userId, teamId });
      return uploadResult;
    };

    if (botId) {
      activeBotRegistry.register(botId, {
        botId,
        meetingTitle,
        url,
        userId,
        isPaused: () => this.isPaused,
        pause: () => this.pause(),
        resume: () => this.resume(),
        stop: (save) => this.stop(save),
      });
    }

    try {
      this.currentSlot = await chromeSlotManager.acquireSlot();
      this._logger.info('[GoogleMeetBot]: Acquired Chrome CDP slot for meeting', {
        slotIndex: this.currentSlot.slotIndex,
        cdpUrl: this.currentSlot.cdpUrl,
        pulseSink: this.currentSlot.pulseSink,
      });

      const pushState = (st: BotStatus) => _state.push(st);
      await this.joinMeeting({ url, name, bearerToken, teamId, timezone, userId, eventId, botId, uploader, pushState, recordingMode, meetingTitle });

      if (this.isCancelledWithoutSave) {
        this._logger.info('Recording was cancelled without save. Discarding files and skipping upload...', { botId, userId });
        await uploader.discard();
        _state.push('cancelled' as any);
        await patchBotStatus({ botId, eventId, provider: 'google', status: _state, token: bearerToken }, this._logger);
        return;
      }

      // Finish the upload from the temp video
      const uploadResult = await handleUpload();

      if (_state.includes('finished') && !uploadResult) {
        _state.splice(_state.indexOf('finished'), 1, 'failed');
        throw new RecordingUploadFailedError('Google Meet recording completed but upload failed');
      }

      await patchBotStatus({ botId, eventId, provider: 'google', status: _state, token: bearerToken }, this._logger);
    } catch(error) {
      if (this.isCancelledWithoutSave) {
        this._logger.info('Recording was cancelled without save during join/lobby. Discarding files and skipping retry...', { botId, userId });
        await uploader.discard().catch(() => {});
        _state.push('cancelled' as any);
        await patchBotStatus({ botId, eventId, provider: 'google', status: _state, token: bearerToken }, this._logger);
        return;
      }

      if (!_state.includes('finished') && !_state.includes('failed'))
        _state.push('failed');

      await patchBotStatus({ botId, eventId, provider: 'google', status: _state, token: bearerToken }, this._logger);
      
      if (error instanceof WaitingAtLobbyRetryError) {
        await handleWaitingAtLobbyError({ token: bearerToken, botId, eventId, provider: 'google', error }, this._logger);
      } else if (error instanceof UnsupportedMeetingError) {
        await handleUnsupportedMeetingError({ token: bearerToken, botId, eventId, provider: 'google', error }, this._logger);
      }

      throw error;
    } finally {
      if (this.audioRecorder) {
        await this.audioRecorder.stop(true).catch(() => {});
        this.audioRecorder = null;
      }

      if (this.currentSlot) {
        chromeSlotManager.releaseSlot(this.currentSlot);
        this._logger.info('[GoogleMeetBot]: Released Chrome CDP slot', {
          slotIndex: this.currentSlot.slotIndex,
        });
        this.currentSlot = undefined;
      }

      if (botId && this.isCancelledWithoutSave) {
        activeBotRegistry.unregister(botId);
      }

      try {
        const context = this.page?.context();
        const browser = context?.browser();
        if (isExternalBrowserContext(context)) {
          await this.page?.close().catch(() => {});
          await context?.close().catch(() => {});
          this._logger.info('External browser page and context closed in join finally');
        } else if (browser?.isConnected()) {
          await browser.close();
          this._logger.info('Browser closed in join finally');
        } else if (context) {
          await context.close();
          this._logger.info('Persistent browser context closed in join finally');
        }
      } catch (cleanupErr) {
        this._logger.warn('Browser cleanup in join finally failed (non-fatal)', { error: cleanupErr });
      }
    }
  }

  private async joinMeeting({ url, name, teamId, userId, eventId, botId, pushState, uploader, recordingMode, meetingTitle }: JoinParams & { pushState(state: BotStatus): void }): Promise<void> {
    this._logger.info('Launching browser...');

    const runtimeAuth = await getBotGoogleAuthRuntimeConfig();
    let usingAuth = runtimeAuth.mode === 'authenticated' && Boolean(runtimeAuth.storageState);
    let authFallbackConsumed = false;
    let anonFallbackConsumed = false;
    this.joinedWithAuth = false;

    this._logger.info('Resolved Google Meet join auth configuration...', {
      configuredMode: runtimeAuth.mode,
      startingWithAuth: usingAuth,
      fallbackEnabled: runtimeAuth.fallbackEnabled,
      hasSession: Boolean(runtimeAuth.storageState),
      sessionStatus: runtimeAuth.sessionStatus,
    });

    this.page = await createBrowserContext(
      url,
      this._correlationId,
      'google',
      this.currentSlot?.cdpUrl,
      usingAuth ? runtimeAuth.storageState : null
    );

    // Force Spanish Mexico UI language so captions default to Spanish Mexico
    const meetUrl = new URL(url);
    meetUrl.searchParams.set('hl', 'es-MX');
    const finalUrl = meetUrl.toString();

    this._logger.info('Navigating to Google Meet URL...');
    await this.page.goto(finalUrl, { waitUntil: 'domcontentloaded' });

    const nameInputSelector = 'input[type="text"]';
    const clickContinueWithoutDevicesIfPresent = async (timeout = 3000) => {
      const continueWithoutDevicesButton = this.page
        .locator('button')
        .filter({
          hasText: /Continue without microphone and camera|Continue without microphone|Continuar sin micrófono ni cámara|Continuar sin micrófono|Ohne Mikrofon und Kamera fortfahren/i,
        })
        .first();

      const hasContinuePrompt = await continueWithoutDevicesButton.isVisible({ timeout }).catch(() => false);
      if (hasContinuePrompt) {
        this._logger.info('Clicking Continue without microphone and camera button...');
        await continueWithoutDevicesButton.click().catch(() => {});
        return true;
      }

      return false;
    };

    const BLOCKED_PREJOIN_PHRASES = [
      'no puedes unirte a esta videollamada',
      "you can't join this video call",
      'volviendo a la pantalla principal',
      'returning to home screen',
      'no puedes acceder a esta videollamada',
      "you can't access this video call",
      'se produjo un error',
    ];

    const LOBBY_WAITING_PHRASES = [
      'espera a que',
      'anfitrión de la reunión te agregue',
      'te agregue a la llamada',
      'solicitando unirse',
      'esperando a que te den acceso',
      'esperando al anfitrión',
      'please wait until a meeting host brings you',
      'someone will let you in soon',
      'someone let you into the meeting',
      'asking to join',
      'bitte warten sie, bis sie vom organisator',
      'teilnahme erbitten',
    ];

    const REQUEST_TIMEOUT_PHRASES = [
      'nadie ha respondido a tu solicitud',
      'no respondió a tu solicitud',
      'solicitud para unirte expiró',
      'no one replied to your request',
      'request to join timed out',
      'niemand hat auf ihre teilnahmeanfrage geantwortet',
      GOOGLE_REQUEST_TIMEOUT.toLowerCase(),
    ];

    const REQUEST_DENIED_PHRASES = [
      GOOGLE_REQUEST_DENIED.toLowerCase(),
      'rechazó tu solicitud',
      'alguien de la llamada rechazó tu solicitud',
      'denegó tu solicitud',
      'no se te permite unirte',
      'not allowed to join',
    ];

    const JOIN_BUTTON_TEXTS = [
      'Solicitar unirse',
      'Unirse ahora',
      'Solicitar unirse de nuevo',
      'Ask to join',
      'Join now',
      'Join anyway',
      'Teilnahme erbitten',
      'Jetzt teilnehmen',
      'Trotzdem teilnehmen',
    ];

    const clickContinueAsGuestIfPresent = async () => {
      const clicked = await this.page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
        const guestBtn = btns.find((el) => {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const txt = (el as HTMLElement).innerText || el.textContent || '';
          return /Continuar como invitado|Continue as guest|Als Gast fortfahren/i.test(txt);
        }) as HTMLElement | undefined;
        if (guestBtn) {
          guestBtn.click();
          return true;
        }
        return false;
      }).catch(() => false);

      if (clicked) {
        this._logger.info('Clicked "Continue as guest / Continuar como invitado" button...');
        return true;
      }

      const guestLocator = this.page
        .locator('button, [role="button"]')
        .filter({ hasText: /Continuar como invitado|Continue as guest|Als Gast fortfahren/i })
        .first();
      if (await guestLocator.isVisible({ timeout: 400 }).catch(() => false)) {
        try {
          await guestLocator.click({ timeout: 2000 });
          this._logger.info('Clicked "Continue as guest / Continuar como invitado" button...');
          return true;
        } catch {
          // Ignore
        }
      }
      return false;
    };

    const clickAskToJoinButton = async (attemptLabel: string): Promise<boolean> => {
      for (const text of JOIN_BUTTON_TEXTS) {
        try {
          const clickedByDomText = await this.page.evaluate((buttonText) => {
            const buttons = Array.from(document.querySelectorAll('button'));
            const button = buttons.find((element) => {
              const rect = element.getBoundingClientRect();
              const visible = rect.width > 0 && rect.height > 0;
              return visible &&
                !element.disabled &&
                (element.innerText || '').toLowerCase().includes(buttonText.toLowerCase());
            });
            if (!button) return false;
            button.click();
            return true;
          }, text);

          if (clickedByDomText) {
            this._logger.info(`Success clicked using "${text}" action (${attemptLabel})...`);
            return true;
          }

          const button = this.page.locator('button', { hasText: new RegExp(text, 'i') }).first();
          if (await button.isVisible({ timeout: 800 }).catch(() => false) && await button.isEnabled({ timeout: 800 }).catch(() => false)) {
            await button.click({ timeout: 2500 });
            this._logger.info(`Success clicked using "${text}" locator fallback (${attemptLabel})...`);
            return true;
          }
        } catch {
          this._logger.warn(`Unable to click using "${text}" action...`);
        }
      }
      return false;
    };

    type PreJoinState = 'ready_anon' | 'ready_auth' | 'auth_expired' | 'sign_in_required' | 'blocked' | 'redirected' | 'timeout';

    const waitForPreJoinReady = async (timeoutMs = 18000): Promise<PreJoinState> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const currentUrl = this.page.url();
        if (!currentUrl.includes('meet.google.com')) {
          if (currentUrl.includes('accounts.google.com')) {
            return usingAuth ? 'auth_expired' : 'sign_in_required';
          }
          return 'redirected';
        }

        await clickContinueWithoutDevicesIfPresent(400);
        if (!usingAuth) {
          const clickedGuest = await clickContinueAsGuestIfPresent();
          if (clickedGuest) {
            await this.page.waitForTimeout(700);
          }
        }

        const state = await this.page.evaluate(
          ({ blockedPhrases, joinButtonTexts, isAuthMode }) => {
            const bodyTxt = document.body?.innerText || '';
            const bodyLower = bodyTxt.toLowerCase();
            const blocked = blockedPhrases.some((phrase: string) => bodyLower.includes(phrase));
            if (blocked) return { status: 'blocked' as const };

            const stillPreparing = /Preparando la llamada|Getting ready/i.test(bodyTxt);
            if (stillPreparing) return { status: 'pending' as const };

            const inp = document.querySelector('input[type="text"]') as HTMLInputElement | null;
            const inpRect = inp ? inp.getBoundingClientRect() : null;
            const nameVisible = Boolean(inpRect && inpRect.width > 0 && inpRect.height > 0);

            if (isAuthMode) {
              const hasSignInOrGuest = Array.from(document.querySelectorAll('a, button, [role="button"]')).some((el) => {
                const rect = el.getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0) return false;
                const txt = ((el as HTMLElement).innerText || el.textContent || '').trim();
                return /^(Acceder|Iniciar sesión|Sign in)$/i.test(txt) ||
                  /Continuar como invitado|Continue as guest|Als Gast fortfahren/i.test(txt);
              });
              if (nameVisible || hasSignInOrGuest) {
                return { status: 'auth_expired' as const };
              }

              const hasJoinButton = Array.from(document.querySelectorAll('button')).some((btn) => {
                const rect = btn.getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0 || btn.disabled) return false;
                const txt = (btn.innerText || '').toLowerCase();
                return joinButtonTexts.some((jt: string) => txt.includes(jt.toLowerCase()));
              });
              if (hasJoinButton) {
                return { status: 'ready_auth' as const };
              }
              return { status: 'pending' as const };
            }

            if (nameVisible) {
              return { status: 'ready_anon' as const };
            }
            return { status: 'pending' as const };
          },
          { blockedPhrases: BLOCKED_PREJOIN_PHRASES, joinButtonTexts: JOIN_BUTTON_TEXTS, isAuthMode: usingAuth }
        ).catch(() => ({ status: 'pending' as const }));

        if (state.status !== 'pending') {
          return state.status;
        }
        await this.page.waitForTimeout(600);
      }

      return 'timeout';
    };

    // Keep the SAME BrowserContext across same-mode retries so Google cookies stay warm.
    // Visiting workspace.google.com briefly refreshes .google.com cookies before re-entering Meet.
    const reloadInSameContext = async (reason: string, warmWorkspace: boolean, delayMs: number): Promise<void> => {
      if (warmWorkspace) {
        this._logger.info('Warming .google.com session cookies in same context via workspace.google.com...', { reason });
        await this.page.goto('https://workspace.google.com/products/meet/?hl=es-MX', { waitUntil: 'domcontentloaded' }).catch(() => {});
        await this.page.waitForTimeout(2500 + Math.floor(Math.random() * 1000));
      } else {
        await this.page.waitForTimeout(delayMs + Math.floor(Math.random() * 1000));
      }
      await this.page.goto(finalUrl, { waitUntil: 'domcontentloaded' });
    };

    const switchAuthModeContext = async (targetAuth: boolean, reason: string): Promise<boolean> => {
      const targetState = targetAuth ? runtimeAuth.storageState : null;
      if (targetAuth && !targetState) return false;

      if (targetAuth) {
        authFallbackConsumed = true;
      } else {
        anonFallbackConsumed = true;
      }
      usingAuth = targetAuth;

      this._logger.warn(`Switching Google Meet join mode to ${targetAuth ? 'authenticated' : 'anonymous'} fallback...`, {
        reason,
      });

      const switchedPage = await switchExternalBrowserContext(this.page, this._correlationId, targetState);
      if (switchedPage) {
        this.page = switchedPage;
      }
      await this.page.waitForTimeout(1200);
      await this.page.goto(finalUrl, { waitUntil: 'domcontentloaded' });
      return true;
    };

    const initialPreJoinState = await waitForPreJoinReady(18000);
    if (initialPreJoinState === 'auth_expired') {
      this._logger.warn('Bot Google session appears expired during initial pre-join load.', { usingAuth });
      reportBotGoogleAuthUpdate({
        sessionStatus: 'expired',
        lastError: 'La sesión de Google del bot expiró o mostró pantalla de inicio de sesión.',
      }).catch(() => {});
      if (runtimeAuth.fallbackEnabled && !anonFallbackConsumed) {
        await switchAuthModeContext(false, 'initial_auth_expired');
      }
    } else if (initialPreJoinState === 'sign_in_required') {
      if (runtimeAuth.fallbackEnabled && runtimeAuth.storageState && runtimeAuth.sessionStatus === 'active' && !authFallbackConsumed) {
        await switchAuthModeContext(true, 'meeting_requires_sign_in');
      } else {
        this._logger.info('Exiting now as meeting requires sign in...', { userId, teamId });
        throw new UnsupportedMeetingError('Meeting requires sign in', 'SIGN_IN_PAGE');
      }
    } else if (initialPreJoinState === 'blocked' || initialPreJoinState === 'redirected') {
      this._logger.info('Initial Meet load showed blocked/redirected screen; will recover in join loop...', {
        initialPreJoinState,
      });
    }

    const verifyItIsOnGoogleMeetPage = async (): Promise<'SIGN_IN_PAGE' | 'GOOGLE_MEET_PAGE' | 'UNSUPPORTED_PAGE' | null> => {
      try {
        const detectSignInPage = async () => {
          let result = false;
          const url = await this.page.url();
          if (url.startsWith('https://accounts.google.com/')) {
            this._logger.info('Google Meet bot is on the sign in page...', { userId, teamId });
            result = true;
          }
          const signInPage = await this.page.locator('h1', { hasText: 'Sign in' });
          if (await signInPage.count() > 0 && await signInPage.isVisible()) {
            this._logger.info('Google Meet bot is on the page with "Sign in" heading...', { userId, teamId });
            result = result && true;
          }
          return result;
        };
        const pageUrl = await this.page.url();
        if (!pageUrl.includes('meet.google.com')) {
          const signInPage = await detectSignInPage();
          return signInPage ? 'SIGN_IN_PAGE' : 'UNSUPPORTED_PAGE';
        }
        return 'GOOGLE_MEET_PAGE';
      } catch(e) {
        this._logger.error('Error verifying if Google Meet bot is on the Google Meet page...', { error: e, message: e?.message });
        return null;
      }
    };

    const googleMeetPageStatus = await verifyItIsOnGoogleMeetPage();
    if (googleMeetPageStatus === 'SIGN_IN_PAGE' && !usingAuth) {
      if (runtimeAuth.fallbackEnabled && runtimeAuth.storageState && runtimeAuth.sessionStatus === 'active' && !authFallbackConsumed) {
        await switchAuthModeContext(true, 'verify_page_sign_in_required');
      } else {
        this._logger.info('Exiting now as meeting requires sign in...', { googleMeetPageStatus, userId, teamId });
        throw new UnsupportedMeetingError('Meeting requires sign in', googleMeetPageStatus);
      }
    }

    if (googleMeetPageStatus === 'UNSUPPORTED_PAGE') {
      this._logger.info('Google Meet bot is on the unsupported page...', { googleMeetPageStatus, userId, teamId });
    }

    const displayName = getGoogleMeetDisplayName(name);
    if (displayName !== name?.trim()) {
      this._logger.info('Adjusted Google Meet display name before joining...', {
        originalName: name,
        displayName,
        userId,
        teamId
      });
    }

    let joinedMeeting = false;
    const maxJoinRequestAttempts = Math.max(1, config.googleAnonymousJoinRequestAttempts);
    const lobbyRetryBackoffsMs = [4000, 8000, 12000, 18000, 25000];
    let pendingAuthSwitch: { targetAuth: boolean; reason: string } | null = null;
    try {
      for (let joinRequestAttempt = 1; joinRequestAttempt <= maxJoinRequestAttempts; joinRequestAttempt++) {
        if (pendingAuthSwitch) {
          await switchAuthModeContext(pendingAuthSwitch.targetAuth, pendingAuthSwitch.reason);
          pendingAuthSwitch = null;
        } else if (joinRequestAttempt > 1) {
          const retryDelayMs = lobbyRetryBackoffsMs[Math.min(joinRequestAttempt - 2, lobbyRetryBackoffsMs.length - 1)];
          this._logger.info(`Retrying Google Meet join request (${usingAuth ? 'authenticated' : 'anonymous'})...`, {
            joinRequestAttempt,
            maxJoinRequestAttempts,
            retryDelayMs,
            userId,
            teamId
          });

          await reloadInSameContext(`lobby_retry_${joinRequestAttempt}`, !usingAuth, retryDelayMs);
        }

        this._logger.info(`Waiting for Meet pre-join to be ready (${usingAuth ? 'authenticated' : 'anonymous'})...`, {
          joinRequestAttempt,
          maxJoinRequestAttempts
        });

        let preJoinReadyType: 'ready_auth' | 'ready_anon' | null = null;
        const maxPreJoinAttempts = 5;
        for (let preJoinAttempt = 1; preJoinAttempt <= maxPreJoinAttempts; preJoinAttempt++) {
          const preJoinState = await waitForPreJoinReady(15000);
          if (preJoinState === 'ready_auth') {
            preJoinReadyType = 'ready_auth';
            break;
          }
          if (preJoinState === 'ready_anon') {
            const visible = await this.page.locator(nameInputSelector).first().isVisible({ timeout: 2500 }).catch(() => false);
            if (visible) {
              preJoinReadyType = 'ready_anon';
              break;
            }
          }

          if (preJoinState === 'auth_expired') {
            this._logger.warn('Google Meet pre-join detected expired bot Google session.', {
              preJoinAttempt,
              joinRequestAttempt,
            });
            reportBotGoogleAuthUpdate({
              sessionStatus: 'expired',
              lastError: 'La sesión de Google del bot expiró o pidió iniciar sesión.',
            }).catch(() => {});
            if (runtimeAuth.fallbackEnabled && !anonFallbackConsumed) {
              await switchAuthModeContext(false, 'prejoin_auth_expired');
              continue;
            }
            throw new UnsupportedMeetingError('La sesión Google del bot expiró', 'SIGN_IN_PAGE');
          }

          if (preJoinState === 'sign_in_required') {
            if (runtimeAuth.fallbackEnabled && runtimeAuth.storageState && runtimeAuth.sessionStatus === 'active' && !authFallbackConsumed) {
              await switchAuthModeContext(true, 'prejoin_sign_in_required');
              continue;
            }
            throw new UnsupportedMeetingError('Meeting requires sign in', 'SIGN_IN_PAGE');
          }

          const snippet = await this.page.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 240)).catch(() => '');
          this._logger.warn('Google Meet pre-join not ready; recovering in same context...', {
            preJoinAttempt,
            maxPreJoinAttempts,
            preJoinState,
            usingAuth,
            currentUrl: this.page.url(),
            joinRequestAttempt,
            snippet,
          });

          if (preJoinAttempt < maxPreJoinAttempts) {
            await reloadInSameContext(
              `prejoin_${preJoinState}_${preJoinAttempt}`,
              !usingAuth && preJoinState === 'blocked',
              preJoinAttempt * 2000
            );
          }
        }

        if (!preJoinReadyType) {
          await uploadDebugImage(await this.page.screenshot({ type: 'png', fullPage: true }), 'text-input-field-wait', userId, this._logger, botId);
          throw new Error(
            usingAuth
              ? 'Unable to find Google Meet join button in authenticated mode'
              : 'Unable to find Google Meet name input after fast pre-join retries'
          );
        }

        if (preJoinReadyType === 'ready_anon') {
          this._logger.info('Filling the input field with the name...');
          await this.page.locator(nameInputSelector).first().fill(displayName);
          await this.page.waitForTimeout(500 + Math.floor(Math.random() * 300));
        } else {
          this._logger.info('Authenticated Google Meet session ready; joining with dedicated bot account...');
          await this.page.waitForTimeout(400);
        }

        await retryActionWithWait(
          'Clicking the "Ask to join" button',
          async () => {
            const buttonClicked = await clickAskToJoinButton(`attempt=${joinRequestAttempt}/${maxJoinRequestAttempts}`);
            if (!buttonClicked) {
              throw new Error('Unable to complete the join action...');
            }
          },
          this._logger,
          3,
          4000,
          async () => {
            await uploadDebugImage(await this.page.screenshot({ type: 'png', fullPage: true }), 'ask-to-join-button-click', userId, this._logger, botId);
          }
        );

        await clickContinueWithoutDevicesIfPresent();

        // Do this to ensure meeting bot has joined the meeting
        const wanderingTime = config.joinWaitTime * 60 * 1000; // Give some time to admit the bot
        const lobbyStartTime = Date.now();

        let waitTimeout: NodeJS.Timeout;
        let waitInterval: NodeJS.Timeout;
        let redirectedFromMeetUrl: string | undefined;
        let redirectedFromMeetBodyText: string | undefined;
        let lobbyRequestTimedOut = false;
        let blockedWhileJoining = false;
        let botWasDeniedInLobby = false;
        let retriedGhostClick = false;
        let loggedUnrecognized12s = false;
        let lastLobbyWaitingLogMs = 0;

        const waitAtLobbyPromise = new Promise<boolean>((resolveWaiting) => {
          waitTimeout = setTimeout(() => {
            clearInterval(waitInterval);
            resolveWaiting(false);
          }, wanderingTime);

          waitInterval = setInterval(async () => {
            try {
              if (this.isCancelledWithoutSave || !this.page || this.page.isClosed()) {
                clearInterval(waitInterval);
                clearTimeout(waitTimeout);
                resolveWaiting(false);
                return;
              }
              const elapsedMs = Date.now() - lobbyStartTime;
              const currentUrl = this.page.url();
              if (!currentUrl.includes('meet.google.com')) {
                redirectedFromMeetUrl = currentUrl;
                redirectedFromMeetBodyText = await this.page.evaluate(() => document.body.innerText).catch(() => '');
                this._logger.error('Google Meet Bot was redirected away from the meeting while waiting for admission...', {
                  currentUrl,
                  elapsedMs,
                  bodyText: (redirectedFromMeetBodyText || '').slice(0, 240),
                  userId,
                  teamId,
                  joinRequestAttempt,
                  maxJoinRequestAttempts
                });

                clearInterval(waitInterval);
                clearTimeout(waitTimeout);

                try {
                  await uploadDebugImage(await this.page.screenshot({ type: 'png', fullPage: true }), 'google-meet-redirected-away', userId, this._logger, botId);
                } catch (debugImageError) {
                  this._logger.warn('Unable to upload Google Meet redirect debug image...', { error: debugImageError });
                }

                resolveWaiting(false);
                return;
              }

              const domSnapshot = await this.page.evaluate(
                ({ blockedPhrases, lobbyPhrases, timeoutPhrases, deniedPhrases, joinButtonTexts }) => {
                  const rawText = document.body?.innerText || '';
                  const bodyLower = rawText.toLowerCase();
                  const snippet = rawText.replace(/\s+/g, ' ').trim().slice(0, 240);

                  const isBlocked = blockedPhrases.some((p: string) => bodyLower.includes(p));
                  const isWaitingLobby = lobbyPhrases.some((p: string) => bodyLower.includes(p));
                  const isTimedOut = timeoutPhrases.some((p: string) => bodyLower.includes(p));
                  const isDenied = deniedPhrases.some((p: string) => bodyLower.includes(p));

                  const joinBtnStillVisible = Array.from(document.querySelectorAll('button')).some((btn) => {
                    const rect = btn.getBoundingClientRect();
                    if (rect.width <= 0 || rect.height <= 0 || btn.disabled) return false;
                    const txt = (btn.innerText || '').toLowerCase();
                    return joinButtonTexts.some((jt: string) => txt.includes(jt.toLowerCase()));
                  });

                  return { snippet, isBlocked, isWaitingLobby, isTimedOut, isDenied, joinBtnStillVisible };
                },
                {
                  blockedPhrases: BLOCKED_PREJOIN_PHRASES,
                  lobbyPhrases: LOBBY_WAITING_PHRASES,
                  timeoutPhrases: REQUEST_TIMEOUT_PHRASES,
                  deniedPhrases: REQUEST_DENIED_PHRASES,
                  joinButtonTexts: JOIN_BUTTON_TEXTS,
                }
              ).catch(() => ({
                snippet: '',
                isBlocked: false,
                isWaitingLobby: false,
                isTimedOut: false,
                isDenied: false,
                joinBtnStillVisible: false,
              }));

              if (domSnapshot.isDenied) {
                botWasDeniedInLobby = true;
                this._logger.info('Google Meet Bot was denied access to the meeting...', {
                  userId,
                  teamId,
                  elapsedMs,
                  snippet: domSnapshot.snippet,
                });
                clearInterval(waitInterval);
                clearTimeout(waitTimeout);
                resolveWaiting(false);
                return;
              }

              if (domSnapshot.isBlocked) {
                blockedWhileJoining = true;
                this._logger.warn('Google Meet showed blocked/countdown screen while waiting for admission; aborting wait immediately for clean retry...', {
                  currentUrl,
                  elapsedMs,
                  joinRequestAttempt,
                  snippet: domSnapshot.snippet,
                });
                clearInterval(waitInterval);
                clearTimeout(waitTimeout);
                resolveWaiting(false);
                return;
              }

              if (domSnapshot.isTimedOut) {
                this._logger.info('Lobby Mode: Google Meet Bot join request timed out...', { userId, teamId, elapsedMs });
                lobbyRequestTimedOut = true;
                clearInterval(waitInterval);
                clearTimeout(waitTimeout);
                resolveWaiting(false);
                return;
              }

              if (domSnapshot.isWaitingLobby) {
                if (lastLobbyWaitingLogMs === 0 || Date.now() - lastLobbyWaitingLogMs >= 10000) {
                  lastLobbyWaitingLogMs = Date.now();
                  this._logger.info('Lobby Mode: Google Meet Bot is waiting for the host to admit it...', { userId, teamId, elapsedMs });
                }
                return;
              }

              const peopleElement = await this.page
                .locator('button[aria-label^="People" i], button[aria-label^="Personen" i], button[aria-label^="Personas" i], button[aria-label^="Participantes" i]')
                .first()
                .isVisible({ timeout: 400 })
                .catch(() => false);
              const callButtonElement = await this.page
                .locator('button[aria-label="Leave call" i], button[aria-label="Anruf verlassen" i], button[aria-label="Abandonar la llamada" i]')
                .first()
                .isVisible({ timeout: 400 })
                .catch(() => false);

              if (peopleElement || callButtonElement) {
                const participantCountDetected = await this.page.evaluate(() => {
                  try {
                    const bodyText = (document.body.innerText || '').toLowerCase();
                    if (bodyText.includes("you're the only one here") || bodyText.includes('you will join the call when')) {
                      return false;
                    }

                    const peopleButtons = document.querySelectorAll('button[aria-label*="People" i], button[aria-label*="Personen" i], button[aria-label*="Personas" i], button[aria-label*="Participantes" i]');
                    for (const btn of Array.from(peopleButtons)) {
                      const ariaLabel = btn.getAttribute('aria-label') || '';
                      const match = ariaLabel.match(/(?:People|Personen|Personas|Participantes).*?(\d+)/i);
                      if (match && parseInt(match[1], 10) >= 1) {
                        return true;
                      }
                    }

                    const activeTiles = document.querySelectorAll('div[data-participant-id], div[data-requested-participant-id], div[data-initial-participant-id]');
                    if (activeTiles.length > 0) {
                      return true;
                    }

                    if (bodyText.includes('you have joined the call') ||
                        bodyText.includes('estás en la llamada') ||
                        bodyText.includes('du nimmst an diesem anruf teil') ||
                        bodyText.includes('se unieron participantes externos') ||
                        bodyText.includes('people in the call') ||
                        bodyText.includes('personas en la llamada')) {
                      return true;
                    }

                    return false;
                  } catch {
                    return false;
                  }
                }).catch(() => false);

                if (participantCountDetected) {
                  this._logger.info('Google Meet Bot is entering the meeting...', { userId, teamId, elapsedMs });
                  clearInterval(waitInterval);
                  clearTimeout(waitTimeout);
                  resolveWaiting(true);
                  return;
                }

                this._logger.info('Waiting for admission into Google Meet (host has not admitted yet)...', { userId, teamId, elapsedMs });
                return;
              }

              // Ghost-click guard & 12s diagnostic telemetry when Meet neither entered Lobby Mode nor the call
              if (elapsedMs >= 12000) {
                if (domSnapshot.joinBtnStillVisible && !retriedGhostClick) {
                  retriedGhostClick = true;
                  this._logger.warn('Join button still visible 12s after click without Lobby Mode; retrying native click...', {
                    elapsedMs,
                    currentUrl,
                    snippet: domSnapshot.snippet,
                  });
                  await clickAskToJoinButton(`ghost_retry=${joinRequestAttempt}`).catch(() => false);
                  return;
                }

                if (!loggedUnrecognized12s) {
                  loggedUnrecognized12s = true;
                  this._logger.warn('Still not in Lobby Mode after 12s; capturing Meet state snippet...', {
                    elapsedMs,
                    currentUrl,
                    joinRequestAttempt,
                    snippet: domSnapshot.snippet,
                  });
                }
              }
            } catch (e) {
              this._logger.error('wait error', { error: e });
            }
          }, 2000);
        });

      const waitingAtLobbySuccess = await waitAtLobbyPromise;
      if (this.isCancelledWithoutSave) {
        this._logger.info('Stop without save requested while in lobby; exiting joinMeeting immediately.');
        return;
      }
      if (waitingAtLobbySuccess) {
        joinedMeeting = true;
        this.joinedWithAuth = preJoinReadyType === 'ready_auth';
        break;
      }

      if (!waitingAtLobbySuccess) {
        const bodyText = redirectedFromMeetBodyText ?? await this.page.evaluate(() => document.body.innerText).catch(() => '');
        const bodyLower = (bodyText || '').toLowerCase();

        const userDenied = botWasDeniedInLobby || REQUEST_DENIED_PHRASES.some((phrase) => bodyLower.includes(phrase));
        const isWorkspaceHomepage = redirectedFromMeetUrl?.includes('workspace.google.com');
        const redirectedToLogin = Boolean(redirectedFromMeetUrl?.includes('accounts.google.com'));

        this._logger.error('Cant finish wait at the lobby check', {
          usingAuth,
          userDenied,
          blockedWhileJoining,
          isWorkspaceHomepage,
          redirectedToLogin,
          waitingAtLobbySuccess,
          redirectedFromMeetUrl,
          lobbyRequestTimedOut,
          joinRequestAttempt,
          maxJoinRequestAttempts,
          bodySnippet: (bodyText || '').replace(/\s+/g, ' ').trim().slice(0, 240)
        });

        // If authenticated session failed/expired, mark expired and fall back cleanly to anonymous mode
        if (usingAuth && !userDenied) {
          if (redirectedToLogin || blockedWhileJoining || isWorkspaceHomepage) {
            reportBotGoogleAuthUpdate({
              sessionStatus: redirectedToLogin ? 'expired' : 'error',
              lastError: redirectedToLogin
                ? 'La sesión de Google del bot expiró al intentar entrar.'
                : 'Google Meet bloqueó temporalmente la cuenta del bot.',
            }).catch(() => {});

            if (runtimeAuth.fallbackEnabled && !anonFallbackConsumed && joinRequestAttempt < maxJoinRequestAttempts) {
              pendingAuthSwitch = { targetAuth: false, reason: redirectedToLogin ? 'lobby_auth_expired' : 'lobby_auth_blocked' };
              continue;
            }
          }
        }

        // If anonymous mode gets blocked 2+ times (or requires sign in) and an active Google account exists, fall back cleanly to authenticated mode!
        if (!usingAuth && !userDenied && runtimeAuth.fallbackEnabled && runtimeAuth.storageState && runtimeAuth.sessionStatus === 'active' && !authFallbackConsumed) {
          if ((redirectedToLogin || ((blockedWhileJoining || isWorkspaceHomepage) && joinRequestAttempt >= 2)) && joinRequestAttempt < maxJoinRequestAttempts) {
            pendingAuthSwitch = { targetAuth: true, reason: redirectedToLogin ? 'lobby_sign_in_required' : 'lobby_anon_blocked_fallback' };
            continue;
          }
        }

        const maxLobbyRetries = Math.min(5, maxJoinRequestAttempts);
        const shouldRetryJoinRequest = !userDenied &&
          joinRequestAttempt < maxLobbyRetries &&
          (blockedWhileJoining || Boolean(redirectedFromMeetUrl) || lobbyRequestTimedOut || isWorkspaceHomepage || retriedGhostClick);

        if (shouldRetryJoinRequest) {
          this._logger.info(`Retrying lobby join request (attempt ${joinRequestAttempt + 1} of ${maxLobbyRetries})...`, {
            usingAuth,
            blockedWhileJoining,
            redirectedFromMeetUrl,
            lobbyRequestTimedOut,
            isWorkspaceHomepage,
          });
          continue;
        }

        const errorMessage = redirectedFromMeetUrl ?
          `Google Meet bot was redirected away from the meeting while waiting for admission: ${redirectedFromMeetUrl}` :
          'Google Meet bot could not enter the meeting...';
        throw new WaitingAtLobbyRetryError(errorMessage, bodyText ?? '', false, 0);
      }
      }

      if (!joinedMeeting) {
        throw new WaitingAtLobbyRetryError('Google Meet bot could not enter the meeting...', '', false, 0);
      }
    } catch(lobbyError) {
      this._logger.info('Closing the browser on error...', lobbyError);
      if (isExternalBrowserContext(this.page.context())) {
        await this.page.close();
      } else {
        await this.page.context().browser()?.close();
      }

      throw lobbyError;
    }

    pushState('joined');

    try {
      this._logger.info('Waiting for the "Got it" button...');
      await this.page.waitForSelector('button:has-text("Got it")', { timeout: 3000 });

      this._logger.info('Going to click all visible "Got it" buttons...');

      let gotItButtonsClicked = 0;
      let previousButtonCount = -1;
      let consecutiveNoChangeCount = 0;
      const maxConsecutiveNoChange = 2; // Stop if button count doesn't change for 2 consecutive iterations

      while (true) {
        const visibleButtons = await this.page.locator('button:visible', {
          hasText: 'Got it',
        }).all();
      
        const currentButtonCount = visibleButtons.length;
        
        if (currentButtonCount === 0) {
          break;
        }
        
        // Check if button count hasn't changed (indicating we might be stuck)
        if (currentButtonCount === previousButtonCount) {
          consecutiveNoChangeCount++;
          if (consecutiveNoChangeCount >= maxConsecutiveNoChange) {
            this._logger.warn(`Button count hasn't changed for ${maxConsecutiveNoChange} iterations, stopping`);
            break;
          }
        } else {
          consecutiveNoChangeCount = 0;
        }
        
        previousButtonCount = currentButtonCount;

        for (const btn of visibleButtons) {
          try {
            await btn.click({ timeout: 5000 });
            gotItButtonsClicked++;
            this._logger.info(`Clicked a "Got it" button #${gotItButtonsClicked}`);
            
            await this.page.waitForTimeout(500);
          } catch (err) {
            this._logger.warn('Click failed, possibly already dismissed', { error: err });
          }
        }
      
        await this.page.waitForTimeout(500);
      }
    } catch (error) {
      // Log and ignore this error
      this._logger.info('"Got it" modals might be missing...', { error });
    }

    // Dismiss any modal dialog (e.g. "Configuración" / Settings dialog) if open upon join
    try {
      await this.page.evaluate(() => {
        const dialogCloseButtons = Array.from(document.querySelectorAll('[role="dialog"] button, [role="alertdialog"] button')) as HTMLButtonElement[];
        for (const btn of dialogCloseButtons) {
          const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
          const txt = (btn.textContent || '').trim().toLowerCase();
          const matIcon = btn.querySelector('i')?.textContent?.trim().toLowerCase() || '';
          if (aria.includes('cerrar') || aria.includes('close') || aria.includes('descartar') || aria.includes('dismiss') || txt === 'cerrar' || txt === 'close' || matIcon === 'close') {
            btn.click();
          }
        }
      });
    } catch {}

    // Dismiss "Microphone not found" and "Camera not found" notifications if present
    try {
      this._logger.info('Checking for device notifications (microphone/camera)...');
      await this.page.mouse.move(10, 10).catch(() => {});
      const hasDeviceNotification = await this.page.evaluate(() => {
        const text = document.body.textContent || '';
        return text.includes('Microphone not found') ||
               text.includes('Make sure your microphone is plugged in') ||
               text.includes('Camera not found') ||
               text.includes('Make sure your camera is plugged in') ||
               text.includes('No se encontró el micrófono') ||
               text.includes('No se encontró una cámara') ||
               text.includes('Asegúrate de que el micrófono') ||
               text.includes('Asegúrate de que la cámara');
      });

      if (hasDeviceNotification) {
        this._logger.info('Found device notification (microphone/camera), attempting to dismiss...');
        // Try to find and click all close buttons
        const closeButtonsCount = await this.page.evaluate(() => {
          const allButtons = Array.from(document.querySelectorAll('button'));
          const closeButtons = allButtons.filter((btn) => {
            const ariaLabel = (btn.getAttribute('aria-label') || '').toLowerCase();
            const matIcon = btn.querySelector('i')?.textContent?.trim().toLowerCase() || '';
            return ariaLabel.includes('close') ||
                   ariaLabel.includes('dismiss') ||
                   ariaLabel.includes('cerrar') ||
                   ariaLabel.includes('descartar') ||
                   matIcon === 'close';
          });

          let clickedCount = 0;
          closeButtons.forEach((btn) => {
            if (btn?.offsetParent !== null) {
              btn.click();
              clickedCount++;
            }
          });
          return clickedCount;
        });

        if (closeButtonsCount > 0) {
          this._logger.info(`Successfully dismissed ${closeButtonsCount} device notification(s)`);
          await this.page.waitForTimeout(500);
        } else {
          this._logger.warn('Could not find close button for device notifications');
        }
      }
    } catch (error) {
      this._logger.info('Error checking/dismissing device notifications...', { error });
    }

    // Recording the meeting page
    this._logger.info('Begin recording...', { recordingMode });
    await notifyRecordingStarted({
      recordingId: botId ?? eventId ?? userId,
      botId,
      eventId,
      userId,
      url,
      recordingMode,
      meetingTitle,
      dedupGroupId: uploader.dedupGroupId,
      timestamp: new Date().toISOString(),
    }, this._logger).catch(err => this._logger.warn('Failed to notify recording started:', err));

    await this.recordMeetingPage({ teamId, eventId, userId, botId, botName: name, uploader, recordingMode, meetingTitle });

    pushState('finished');
  }

  private async sendMeetingChatMessage(customMessage?: string, botName?: string): Promise<void> {
    try {
      this._logger.info('[ChatNotification]: Attempting to send message to Google Meet chat...', { customMessage: !!customMessage });
      await this.page.evaluate(() => { (window as any).__rbSendingChatMessage = true; }).catch(() => {});
      await this.page.waitForTimeout(1000);

      // 1. Dismiss any blocking notifications (like "No se encontró una cámara")
      await this.page.evaluate(() => {
        const dismissButtons = document.querySelectorAll('button[aria-label="Cerrar"], button[aria-label="Close"], button[aria-label="Cerrar notificación"]');
        dismissButtons.forEach(btn => {
          const rect = (btn as HTMLElement).getBoundingClientRect();
          if (rect.top > 150 && !(btn as HTMLElement).closest('aside, [role="complementary"]')) {
            (btn as HTMLElement).click();
          }
        });
      });
      await this.page.waitForTimeout(300);

      // 2. Check if chat is already open or click to open it
      const chatState = await this.page.evaluate(() => {
        const existingTextarea = Array.from(document.querySelectorAll('textarea')).find(ta => (ta as HTMLElement).offsetParent !== null);
        if (existingTextarea) {
          return { ready: true, wasAlreadyOpen: true };
        }
        const btns = Array.from(document.querySelectorAll('button'));
        for (const btn of btns) {
          const label = btn.getAttribute('aria-label')?.toLowerCase() || '';
          if (btn.getBoundingClientRect().width > 0 && 
             (label.includes('chatear') || label.includes('chat con') || label === 'chat' || btn.dataset.panelId === '2')) {
            btn.click();
            return { ready: true, wasAlreadyOpen: false };
          }
        }
        return { ready: false, wasAlreadyOpen: false };
      });

      if (chatState.ready) {
        // Wait for the panel animation to finish if it was newly opened
        if (!chatState.wasAlreadyOpen) {
          await this.page.waitForTimeout(1500);
        }
        
        // Find ALL textareas and look for the one that is actually visible on screen
        const textareas = this.page.locator('textarea');
        const count = await textareas.count();
        let targetTextarea = null;

        for (let i = 0; i < count; i++) {
          const ta = textareas.nth(i);
          const isVis = await ta.isVisible().catch(() => false);
          if (isVis) {
            targetTextarea = ta;
            break;
          }
        }

        if (targetTextarea) {
          const defaultWelcome = `🤖 RecordingBot está grabando y generando la minuta de esta reunión.
Al continuar, aceptas la política de privacidad: https://recordingbot.josueortiz.dev/privacy

Comandos de chat disponibles:
• /bot pause  — Pausar grabación
• /bot resume — Reanudar grabación
• /bot leave  — Detener grabación y salir`;

          const messageText = customMessage || defaultWelcome;
          await targetTextarea.fill(messageText);
          await this.page.waitForTimeout(400);
          await targetTextarea.focus().catch(() => {});
          
          // Press Enter to send
          await this.page.keyboard.press('Enter');
          
          // Also try clicking the send button if available
          const sendButton = this.page.locator('button[aria-label*="Enviar" i], button[aria-label*="Send" i], button i:has-text("send")').first();
          if (await sendButton.count() > 0 && await sendButton.isEnabled().catch(() => false)) {
            await sendButton.click({ timeout: 2000, force: true }).catch(() => null);
          }

          this._logger.info('[ChatNotification]: Successfully sent message to chat');
          await this.page.waitForTimeout(800);

          // Close the chat panel to restore clean UI view if it wasn't open before
          if (!chatState.wasAlreadyOpen) {
            await this.page.evaluate(() => {
              const closeBtns = Array.from(document.querySelectorAll('button'));
              for (const btn of closeBtns) {
                const label = btn.getAttribute('aria-label')?.toLowerCase() || '';
                if (btn.getBoundingClientRect().width > 0 && (label === 'cerrar' || label === 'close' || label.includes('cerrar chat'))) {
                  btn.click();
                }
              }
              if (document.activeElement instanceof HTMLElement) {
                document.activeElement.blur();
              }
            });
            await this.page.mouse.move(10, 10).catch(() => {});
          }
        } else {
          this._logger.warn('[ChatNotification]: Chat textarea not found or not visible');
        }
      } else {
        this._logger.warn('[ChatNotification]: Chat button not found on control bar');
      }
    } catch (chatError) {
      this._logger.warn('[ChatNotification]: Failed to send chat message:', chatError);
    } finally {
      await this.page.evaluate(() => { (window as any).__rbSendingChatMessage = false; }).catch(() => {});
    }
  }

  private async recordMeetingPage(
    { teamId, userId, eventId, botId, botName, uploader, recordingMode, meetingTitle }: 
    { teamId: string, userId: string, eventId?: string, botId?: string, botName?: string, uploader: IUploader, recordingMode?: string, meetingTitle?: string }
  ): Promise<void> {
    const duration = config.maxRecordingDuration * 60 * 1000;
    const inactivityLimit = config.inactivityLimit * 60 * 1000;
    const loneParticipantExitDelayMs = config.loneParticipantExitDelaySeconds * 1000;
    const isAudioOnly = recordingMode === 'audio';
    const isTranscriptOnly = recordingMode === 'transcript_only';

    const processingTime = 0.2 * 60 * 1000;
    const waitingPromise: WaitPromise = getWaitingPromise(processingTime + duration);
    this.waitingPromise = waitingPromise;

    this.pauseStartedAtMs = undefined;
    this.totalPausedMs = 0;

    // Start Closed Captions extractor with meeting title for formatted headers
    const captionTask = new CaptionTask(this.page, this._logger, this.slightlySecretId, meetingTitle);
    this.activeCaptionTask = captionTask;
    try {
      await captionTask.start();
    } catch (captionErr) {
      this._logger.warn('Could not start CaptionTask:', captionErr);
    }

    // Capture and send the browser console logs to Node.js context
    this.page?.on('console', async msg => {
      try {
        await browserLogCaptureCallback(this._logger, msg);
      } catch(err) {
        this._logger.info('Playwright chrome logger: Failed to log browser messages...', err?.message);
      }
    });

    await this.page.exposeFunction('screenAppSendData', async (slightlySecretId: string, data: string) => {
      if (slightlySecretId !== this.slightlySecretId) return;

      const buffer = Buffer.from(data, 'base64');
      await uploader.saveDataToTempFile(buffer);
    });

    await this.page.exposeFunction('screenAppSendWebRTCAudioTrackData', async (slightlySecretId: string, trackIndex: number, offsetMs: number, data: string) => {
      if (slightlySecretId !== this.slightlySecretId) return;

      const buffer = Buffer.from(data, 'base64');
      if (uploader.saveWebRTCAudioTrackChunk) {
        await uploader.saveWebRTCAudioTrackChunk(trackIndex, offsetMs, buffer);
      }
    });

    await this.page.exposeFunction('screenAppMeetEnd', (slightlySecretId: string, recordedDurationSeconds?: number) => {
      if (slightlySecretId !== this.slightlySecretId) return;
      try {
        if (typeof recordedDurationSeconds === 'number') {
          uploader.setRecordingDuration(recordedDurationSeconds);
        }
        this._logger.info('Attempt to end meeting early...');
        waitingPromise.resolveEarly();
      } catch (error) {
        console.error('Could not process meeting end event', error);
      }
    });

    await this.page.exposeFunction('screenAppMeetStarted', (slightlySecretId: string, timestampMs: number) => {
      if (slightlySecretId !== this.slightlySecretId) return;
      try {
        if (typeof timestampMs === 'number' && timestampMs > 0) {
          const startedAt = new Date(timestampMs);
          captionTask.setRecordingStartedAt(timestampMs);
          if (uploader.setRecordingStartedAt) {
            uploader.setRecordingStartedAt(startedAt);
          }
          this._logger.info(`[GoogleMeetBot]: Media recording officially started at ${startedAt.toISOString()}`);
        }
      } catch (error) {
        console.error('Could not process meeting start event', error);
      }
    });

    await this.page.exposeFunction('screenAppMeetPaused', (slightlySecretId: string) => {
      if (slightlySecretId !== this.slightlySecretId) return;
      this.isPaused = true;
      this.trackPausedState(true);
      this.audioRecorder?.pause().catch((err) => {
        this._logger.warn('[GoogleMeetBot]: Failed to pause audioRecorder from in-page event:', err);
      });
      this._logger.info('[GoogleMeetBot]: In-page recording paused event received.');
    });

    await this.page.exposeFunction('screenAppMeetResumed', (slightlySecretId: string) => {
      if (slightlySecretId !== this.slightlySecretId) return;
      this.isPaused = false;
      this.trackPausedState(false);
      this.audioRecorder?.resume().catch((err) => {
        this._logger.warn('[GoogleMeetBot]: Failed to resume audioRecorder from in-page event:', err);
      });
      this._logger.info('[GoogleMeetBot]: In-page recording resumed event received.');
    });

    await this.page.exposeFunction('screenAppOnChatCommand', async (slightlySecretId: string, cmd: string) => {
      if (slightlySecretId !== this.slightlySecretId) return;
      this._logger.info(`[GoogleMeetBot]: Chat command received: "${cmd}"`);

      const targetId = botId || eventId;
      if (cmd === 'pause') {
        await this.pause();
        if (targetId) {
          await notifyRecordingStatusChange({ recordingId: targetId, botId: targetId, status: 'paused', timestamp: new Date().toISOString() }, this._logger).catch(() => {});
        }
        this.sendMeetingChatMessage("⏸️ Grabación pausada por solicitud en el chat. Escribe '/bot resume' para reanudar.").catch(() => {});
      } else if (cmd === 'resume') {
        await this.resume();
        if (targetId) {
          await notifyRecordingStatusChange({ recordingId: targetId, botId: targetId, status: 'recording', timestamp: new Date().toISOString() }, this._logger).catch(() => {});
        }
        this.sendMeetingChatMessage("▶️ Grabación reanudada.").catch(() => {});
      } else if (cmd === 'stop') {
        this.sendMeetingChatMessage("👋 Guardando grabación y saliendo de la llamada...").catch(() => {});
        await new Promise(r => setTimeout(r, 1500));
        await this.stop(true);
      }
    });

    const { mimeTypes } = getRecordingMimeTypesForExtension(config.uploaderFileExtension, isAudioOnly);

    let skipBrowserCapture = false;
    if (isAudioOnly && this.currentSlot?.cdpUrl && this.currentSlot?.pulseSink && uploader.getAudioTempFilePath) {
      try {
        const cdpHost = new URL(this.currentSlot.cdpUrl).hostname;
        const daemonUrl = process.env.CHROME_AUDIO_DAEMON_URL || `http://${cdpHost}:4714`;
        const tempFolder = path.join(process.cwd(), 'dist', '_tempvideo');
        const audioBasePath = uploader.getAudioTempFilePath();
        const recorder = new RemotePulseAudioRecorder({
          daemonUrl,
          sessionId: `${botId || this.slightlySecretId}-${this._correlationId}`,
          pulseSink: this.currentSlot.pulseSink,
          baseOutputPath: audioBasePath,
          tempFolder,
          logger: this._logger,
        });
        await recorder.start();
        this.audioRecorder = recorder;
        skipBrowserCapture = true;
        this._logger.info('[GoogleMeetBot]: Audio-only Candidate C PulseAudio capture active (skipping getDisplayMedia).', {
          pulseSink: this.currentSlot.pulseSink,
          daemonUrl,
        });
      } catch (paErr) {
        this._logger.error('[GoogleMeetBot]: Failed to start Candidate C PulseAudio daemon; falling back to getDisplayMedia:', paErr);
        this.audioRecorder = null;
        skipBrowserCapture = false;
      }
    }

    // Inject the MediaRecorder code into the browser context using page.evaluate
    await this.page.evaluate(
      async ({ teamId, duration, inactivityLimit, loneParticipantExitDelayMs, userId, slightlySecretId, activateInactivityDetectionAfter, activateInactivityDetectionAfterMinutes, mimeTypes, recordingMode, skipBrowserCapture }:
      { teamId:string, userId: string, duration: number, inactivityLimit: number, loneParticipantExitDelayMs: number, slightlySecretId: string, activateInactivityDetectionAfter: string, activateInactivityDetectionAfterMinutes: number, mimeTypes: string[], recordingMode?: string, skipBrowserCapture: boolean }) => {
        let timeoutId: NodeJS.Timeout;
        let inactivitySilenceDetectionTimeout: NodeJS.Timeout;
        let isOnValidGoogleMeetPageInterval: NodeJS.Timeout;

        const blobToBase64 = async (chunk: Blob): Promise<string> => {
          const buffer = await chunk.arrayBuffer();
          const bytes = new Uint8Array(buffer);
          let binary = '';
          const chunkSize = 32768;
          for (let i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize) as any);
          }
          return btoa(binary);
        };

        const sendChunkToServer = async (chunk: Blob) => {
          const base64 = await blobToBase64(chunk);
          await (window as any).screenAppSendData(slightlySecretId, base64);
        };

        async function startRecording() {
          console.log('Participant detection is active immediately; silence detection activates after', activateInactivityDetectionAfter);

          const isTranscriptOnlyMode = recordingMode === 'transcript_only';
          const isAudioOnlyMode = recordingMode === 'audio';
          const recordingStartedAt = Date.now();

          let chunkUploadChain: Promise<void> = Promise.resolve();
          let isStoppingRecording = false;
          let isRecordingPaused = false;
          let stream: MediaStream | null = null;
          let mediaRecorder: MediaRecorder | null = null;
          let hasAudioTracks = false;

          const stopRecorderSafely = (recorder: MediaRecorder | null): Promise<void> => {
            if (!recorder || recorder.state === 'inactive') {
              return Promise.resolve();
            }
            return new Promise<void>((resolve) => {
              let done = false;
              const finish = () => {
                if (done) return;
                done = true;
                clearTimeout(safetyTimer);
                resolve();
              };
              const safetyTimer = setTimeout(finish, 3000);
              recorder.addEventListener('stop', finish, { once: true });
              try {
                recorder.stop();
              } catch {
                finish();
              }
            });
          };

          if (!isTranscriptOnlyMode && !skipBrowserCapture) {
            if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
              console.error('MediaDevices or getDisplayMedia not supported in this browser.');
              return;
            }

            stream = await (navigator.mediaDevices as any).getDisplayMedia({
              video: isAudioOnlyMode
                ? {
                    displaySurface: 'browser',
                    width: { ideal: 320, max: 320 },
                    height: { ideal: 180, max: 180 },
                    frameRate: { ideal: 5, max: 5 },
                  }
                : {
                    displaySurface: 'browser',
                    width: { ideal: 1280, max: 1920 },
                    height: { ideal: 720, max: 1080 },
                    frameRate: { ideal: 30, max: 30 },
                  },
              audio: {
                autoGainControl: false,
                channels: 2,
                channelCount: 2,
                echoCancellation: false,
                noiseSuppression: false,
              },
              preferCurrentTab: true,
            });

            // Check if we actually got audio tracks
            const audioTracks = stream.getAudioTracks();
            hasAudioTracks = audioTracks.length > 0;

            if (!hasAudioTracks) {
              console.warn('No audio tracks available for silence detection. Will rely on presence detection only.');
            }

            // IMPORTANT: Do NOT call track.stop() on stream.getVideoTracks() during recording.
            // Stopping the video track of a tab-capture stream in Chromium disrupts the shared
            // tab-capture session and causes audio buffer dropouts.
            const streamToRecord = isAudioOnlyMode && audioTracks.length > 0 ? new MediaStream(audioTracks) : stream;

            const selectedMimeType = mimeTypes.find((mimeType) => MediaRecorder.isTypeSupported(mimeType));
            if (!selectedMimeType) {
              throw new Error(`MediaRecorder does not support requested codecs: ${mimeTypes.join(', ')}`);
            }

            console.log(`Media Recorder will use ${selectedMimeType} codecs (Mode: ${recordingMode})...`);
            const recorderOptions: any = {
              mimeType: selectedMimeType,
              ...(isAudioOnlyMode
                ? { audioBitsPerSecond: 128000 }
                : { videoBitsPerSecond: 2500000, audioBitsPerSecond: 128000 }),
            };
            mediaRecorder = new MediaRecorder(streamToRecord, recorderOptions);
            console.log(`Media Recorder actual mime type: ${mediaRecorder.mimeType}`);

            mediaRecorder.ondataavailable = (event: BlobEvent) => {
              if (!event.data.size) {
                console.warn('Received empty chunk...');
                return;
              }

              const chunk = event.data;
              chunkUploadChain = chunkUploadChain.then(async () => {
                try {
                  await sendChunkToServer(chunk);
                } catch (error) {
                  console.error('Error uploading chunk:', error);
                }
              });
            };

            // Start recording with 2-second intervals
            const chunkDuration = 2000;
            mediaRecorder.start(chunkDuration);
          } else if (skipBrowserCapture) {
            console.log('[MeetBot]: Audio-only mode using PulseAudio Candidate C capture (no getDisplayMedia).');
          } else {
            console.log('[MeetBot]: Transcript-only mode: MediaRecorder not started.');
          }

          try {
            (window as any).screenAppMeetStarted(slightlySecretId, recordingStartedAt);
          } catch (e) {}
          const initialAloneGraceMs = activateInactivityDetectionAfterMinutes * 60 * 1000;

          let dismissModalsInterval: NodeJS.Timeout;
          let lastDimissError: Error | null = null;

          const stopTheRecording = async () => {
            if (isStoppingRecording) return;
            isStoppingRecording = true;
            const recordedDurationSeconds = Math.max(1, Math.round((Date.now() - recordingStartedAt) / 1000));

            try {
              if (mediaRecorder) {
                await stopRecorderSafely(mediaRecorder);
              }
              await chunkUploadChain;
            } catch (error) {
              console.error('Error stopping recorder or flushing final chunks:', error);
            } finally {
              if (stream) {
                stream.getTracks().forEach((track) => track.stop());
              }

              // Cleanup recording timer
              clearTimeout(timeoutId);

              // Cancel the perpetural checks
              if (inactivitySilenceDetectionTimeout) {
                clearTimeout(inactivitySilenceDetectionTimeout);
              }

              if (loneTest) {
                clearTimeout(loneTest);
              }

              if (isOnValidGoogleMeetPageInterval) {
                clearInterval(isOnValidGoogleMeetPageInterval);
              }

              if (dismissModalsInterval) {
                clearInterval(dismissModalsInterval);
                if (lastDimissError && lastDimissError instanceof Error) {
                  console.error('Error dismissing modals:', { lastDimissError, message: lastDimissError?.message });
                }
              }

              // Begin browser cleanup
              (window as any).screenAppMeetEnd(slightlySecretId, recordedDurationSeconds);
            }
          };

          const pauseTheRecording = () => {
            if (isRecordingPaused) return;
            isRecordingPaused = true;
            console.log('[MeetBot]: In-page pauseTheRecording triggered.');
            if (mediaRecorder && mediaRecorder.state === 'recording') {
              try {
                mediaRecorder.pause();
                console.log('[MeetBot]: mediaRecorder.pause() succeeded.');
              } catch (e) {
                console.warn('[MeetBot]: mediaRecorder.pause() error:', e);
              }
            }
            try {
              (window as any).screenAppMeetPaused?.(slightlySecretId);
            } catch (e) {}
          };

          const resumeTheRecording = () => {
            if (!isRecordingPaused) return;
            isRecordingPaused = false;
            console.log('[MeetBot]: In-page resumeTheRecording triggered.');
            if (mediaRecorder && mediaRecorder.state === 'paused') {
              try {
                mediaRecorder.resume();
                console.log('[MeetBot]: mediaRecorder.resume() succeeded.');
              } catch (e) {
                console.warn('[MeetBot]: mediaRecorder.resume() error:', e);
              }
            }
            try {
              (window as any).screenAppMeetResumed?.(slightlySecretId);
            } catch (e) {}
          };

          (window as any).__stopRecording = () => stopTheRecording();
          (window as any).__pauseRecording = () => pauseTheRecording();
          (window as any).__resumeRecording = () => resumeTheRecording();
          (window as any).__isRecordingPaused = () => isRecordingPaused;

          let loneTest: NodeJS.Timeout;
          let detectionFailures = 0;
          let loneTestDetectionActive = true;
          const maxDetectionFailures = 10; // Track up to 10 consecutive failures
          let lastBadgeLogTime = 0; // Track last time we logged badge count
          let hasSeenOtherParticipant = false;
          let aloneSince: number | null = null;

          const shouldStopForParticipantCount = (contributors: number) => {
            const now = Date.now();
            if (contributors >= 2) {
              hasSeenOtherParticipant = true;
              aloneSince = null;
              return false;
            }

            if (hasSeenOtherParticipant) {
              if (aloneSince === null) {
                aloneSince = now;
                console.log('Bot is alone after previously seeing participants; waiting before ending recording.');
              }
              return now - aloneSince >= loneParticipantExitDelayMs;
            }

            return now - recordingStartedAt >= initialAloneGraceMs;
          };

          function detectLoneParticipantResilient(): void {
            const re = /^[0-9]+$/;

            function getContributorsCount(): number | undefined {
              // Method 0: Global search for [data-avatar-count] anywhere in DOM.
              // In the current Google Meet UI (no visible "People" button in main controls),
              // the participant count is shown as a badge next to the user's avatar in the
              // top-right. The badge is a <span data-avatar-count="N"> not tied to any button.
              // This is the most reliable signal — try it first before the legacy People-button hunt.
              try {
                const avatarBadge = document.querySelector('[data-avatar-count]');
                if (avatarBadge) {
                  const count = Number(avatarBadge.getAttribute('data-avatar-count'));
                  if (!isNaN(count) && count > 0) {
                    return count;
                  }
                }
              } catch (e) {
                console.log('Error reading global data-avatar-count:', e);
              }

              function findPeopleButton() {
                try {
                  // 1. Try to locate using attribute "starts with"
                  let btn: Element | null | undefined = document.querySelector('button[aria-label^="People -"], button[aria-label^="Personen -"], button[aria-label^="Personas -"]');
                  if (btn) return btn;

                  // 2. Try to locate using attribute "contains"
                  btn = document.querySelector('button[aria-label*="People"], button[aria-label*="Personen"], button[aria-label*="Personas"]');
                  if (btn) return btn;

                  // 3. Try via aria-labelledby pointing to element with "People" text
                  const allBtns = Array.from(document.querySelectorAll('button[aria-labelledby]'));
                  btn = allBtns.find(b => {
                    const labelledBy = b.getAttribute('aria-labelledby');
                    if (labelledBy) {
                      const labelElement = document.getElementById(labelledBy);
                      if (labelElement && ['People', 'Personen', 'Personas'].includes(labelElement.textContent?.trim() || '')) {
                        return true;
                      }
                    }
                    return false;
                  });
                  if (btn) return btn;

                  // 4. Try via regex on aria-label (for more complex patterns)
                  const allBtnsWithLabel = Array.from(document.querySelectorAll('button[aria-label]'));
                  btn = allBtnsWithLabel.find(b => {
                    const label = b.getAttribute('aria-label');
                    return label && (/^People - \d+ joined$/.test(label) || /^Personen - \d+/.test(label) || /^Personas - \d+/.test(label));
                  });
                  if (btn) return btn;

                  // 5. Fallback: Look for button with a child icon containing "people"
                  btn = allBtnsWithLabel.find(b =>
                    Array.from(b.querySelectorAll('i')).some(i =>
                      i.textContent && i.textContent.trim() === 'people'
                    )
                  );
                  if (btn) return btn;

                  // 6. Not found
                  return null;
                } catch (error) {
                  console.log('Error finding people button:', error);
                  return null;
                }
              }

              // Find participant count badge near People button (doesn't require opening panel)
              try {
                const peopleBtn = findPeopleButton();
                // console.log('[Detection] People button found:', !!peopleBtn);

                if (peopleBtn) {
                  // Search INSIDE the button (descendants) and nearby (parent container)
                  const searchRoots = [
                    peopleBtn, // Search inside button itself
                    peopleBtn.parentElement,
                    peopleBtn.parentElement?.parentElement
                  ].filter(Boolean);

                  // console.log('[Detection] Searching', searchRoots.length, 'containers');

                  for (const searchRoot of searchRoots) {
                    if (!searchRoot) continue;

                    // Method 1: Look for data-avatar-count attribute (most reliable)
                    const avatarSpan = searchRoot.querySelector('[data-avatar-count]');
                    if (avatarSpan) {
                      const countAttr = avatarSpan.getAttribute('data-avatar-count');
                      // console.log('[Detection] Method 1 SUCCESS - data-avatar-count:', countAttr);
                      const count = Number(countAttr);
                      if (!isNaN(count) && count > 0) {
                        return count;
                      }
                    }

                    // Method 2: Fallback - Look for number in badge div
                    const badgeDiv = searchRoot.querySelector('div.egzc7c') as HTMLElement;
                    if (badgeDiv) {
                      const text = ((badgeDiv.innerText || badgeDiv.textContent) ?? '').trim();
                      if (text.length > 0 && text.length <= 3 && re.test(text)) {
                        const count = Number(text);
                        if (!isNaN(count) && count > 0) {
                          // console.log('[Detection] Method 2 SUCCESS - Badge text:', text);
                          return count;
                        }
                      }
                    }
                  }

                  // Method 3: Last resort - search for short numbers in People button area
                  const mainSearchRoot = peopleBtn.parentElement?.parentElement || peopleBtn;
                  const allDivs = Array.from(mainSearchRoot.querySelectorAll('div'));
                  for (const div of allDivs) {
                    const text = ((div as HTMLElement).innerText || div.textContent || '').trim();
                    if (text.length > 0 && text.length <= 3 && re.test(text)) {
                      const isVisible = (div as HTMLElement).offsetParent !== null;
                      if (isVisible) {
                        const count = Number(text);
                        if (!isNaN(count) && count > 0) {
                          // console.log('[Detection] Method 3 SUCCESS - Found number:', count);
                          return count;
                        }
                      }
                    }
                  }
                  // console.log('[Detection] All methods failed to find count');
                } else {
                  // console.log('[Detection] People button NOT found');
                }
              } catch (error) {
                console.log('Error finding participant badge:', error);
              }

              return undefined;
            }
          
            function retryWithBackoff(): void {
              loneTest = setTimeout(function check() {
                if (!loneTestDetectionActive) {
                  if (loneTest) {
                    clearTimeout(loneTest);
                  }
                  return;
                }
                let contributors: number | undefined;
                try {
                  contributors = getContributorsCount();

                  // Log participant count once per minute
                  if (typeof contributors !== 'undefined') {
                    const now = Date.now();
                    if (now - lastBadgeLogTime > 60000) {
                      console.log('Participant detection check - Count:', contributors);
                      lastBadgeLogTime = now;
                    }
                  }

                  if (typeof contributors === 'undefined') {
                    detectionFailures++;
                    console.warn('Meet participant detection failed, retrying. Failure count:', detectionFailures);
                    // Log for debugging
                    if (detectionFailures >= maxDetectionFailures) {
                      console.log('Persistent detection failures:', { bodyText: `${document.body.innerText?.toString()}` });
                      loneTestDetectionActive = false;
                    }
                    retryWithBackoff();
                    return;
                  }
                  detectionFailures = 0;
                  if (shouldStopForParticipantCount(contributors)) {
                    console.log('Bot is alone, ending meeting.');
                    loneTestDetectionActive = false;
                    stopTheRecording();
                    return;
                  }
                } catch (err) {
                  detectionFailures++;
                  console.error('Detection error:', err, detectionFailures);
                  retryWithBackoff();
                  return;
                }
                retryWithBackoff();
              }, 2000);
            }
          
            retryWithBackoff();
          }

          const detectIncrediblySilentMeeting = () => {
            // Do NOT create a WebAudio AudioContext on the getDisplayMedia stream:
            // connecting createMediaStreamSource to the captured tab audio track causes
            // renderer audio thread lock contention and ~20ms buffer underruns.
            // Automatic meeting exit is handled by detectLoneParticipantResilient()
            // (when the bot is the only participant left) and by the max duration timer.
            console.log('[MeetBot]: Relying on participant presence detection and max duration timer (zero WebAudio contention).');
          };

          /**
           * Perpetual checks for inactivity detection
           */
          detectLoneParticipantResilient();

          /**
           * Chat command listener for in-meeting commands (/bot pause, /bot resume, /bot leave)
           */
          const initChatCommandListener = () => {
            console.log('[MeetBotChat]: Starting chat command listener on Google Meet DOM...');
            let lastCommand = '';
            let lastCommandTime = 0;

            const parseBotCommand = (text: string): string | null => {
              if (!text || typeof text !== 'string') return null;
              // Fast-path filter: skip 99.99% of DOM nodes that don't contain command prefixes
              if (!text.includes('/') && !text.includes('!')) return null;
              if (text.length > 400) return null;

              if (text.includes('RecordingBot está grabando') ||
                  text.includes('Comandos de chat') ||
                  text.includes('política de privacidad') ||
                  text.includes('Grabación pausada') ||
                  text.includes('Grabación reanudada') ||
                  text.includes('saliendo de la llamada')) {
                return null;
              }

              const match = text.match(/(?:^|:\s*|\n|\s)\s*(?:\/bot|\/ff|!bot)\s+(pause|resume|pausar|reanudar|leave|stop|detener|salir)\b/i);
              if (!match) return null;
              const cmd = match[1].toLowerCase();
              if (['pause', 'pausar'].includes(cmd)) return 'pause';
              if (['resume', 'reanudar'].includes(cmd)) return 'resume';
              if (['leave', 'stop', 'detener', 'salir'].includes(cmd)) return 'stop';
              return null;
            };

            const handleDetectedCommand = (cmd: string) => {
              const now = Date.now();
              if (lastCommand === cmd && (now - lastCommandTime) < 5000) {
                return;
              }
              lastCommand = cmd;
              lastCommandTime = now;
              console.log('[MeetBotChat]: Command detected in Meet UI:', cmd);

              try {
                (window as any).screenAppOnChatCommand?.(slightlySecretId, cmd);
              } catch (e) {
                console.error('[MeetBotChat]: Error calling screenAppOnChatCommand:', e);
              }
            };

            const chatObserver = new MutationObserver((mutations) => {
              for (const mutation of mutations) {
                for (const node of Array.from(mutation.addedNodes)) {
                  if (node.nodeType === 1 || node.nodeType === 3) {
                    const content = node.textContent || '';
                    const cmd = parseBotCommand(content);
                    if (cmd) {
                      handleDetectedCommand(cmd);
                    }
                  }
                }
              }
            });

            // Do not observe characterData (which fires on every live subtitle update)
            chatObserver.observe(document.body, { childList: true, subtree: true });
          };

          initChatCommandListener();

          inactivitySilenceDetectionTimeout = setTimeout(() => {
            detectIncrediblySilentMeeting();
          }, activateInactivityDetectionAfterMinutes * 60 * 1000);

          const detectModalsAndDismiss = () => {
            let dismissModalErrorCount = 0;
            const maxDismissModalErrorCount = 10;
            dismissModalsInterval = setInterval(() => {
              try {
                // Proactively dismiss any modal dialog (e.g. "Configuración" / Settings dialog)
                const dialogCloseButtons = Array.from(document.querySelectorAll('[role="dialog"] button, [role="alertdialog"] button')) as HTMLButtonElement[];
                for (const btn of dialogCloseButtons) {
                  const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
                  const txt = (btn.textContent || '').trim().toLowerCase();
                  const matIcon = btn.querySelector('i')?.textContent?.trim().toLowerCase() || '';
                  if (aria.includes('cerrar') || aria.includes('close') || aria.includes('descartar') || aria.includes('dismiss') || txt === 'cerrar' || txt === 'close' || matIcon === 'close') {
                    console.log('Found modal dialog close button, dismissing dialog...', btn);
                    btn.click();
                  } else if (/Got it|Ok|Entendido/i.test(txt)) {
                    btn.click();
                  }
                }

                // Only scan full DOM for initial device notifications during the first 60s of the call
                // to avoid synchronous layout reflows and full-DOM text serialization during recording.
                if (Date.now() - recordingStartedAt < 60000) {
                  const isChatOpenOrSending = Boolean((window as any).__rbSendingChatMessage) ||
                    Array.from(document.querySelectorAll('textarea')).some(ta => (ta as HTMLElement).offsetParent !== null);
                  const bodyText = document.body.textContent || '';
                  if (!isChatOpenOrSending && (
                      bodyText.includes('Microphone not found') ||
                      bodyText.includes('Make sure your microphone is plugged in') ||
                      bodyText.includes('Camera not found') ||
                      bodyText.includes('Make sure your camera is plugged in') ||
                      bodyText.includes('No se encontró el micrófono') ||
                      bodyText.includes('No se encontró un micrófono') ||
                      bodyText.includes('No se encontró una cámara') ||
                      bodyText.includes('No se encontró un altavoz') ||
                      bodyText.includes('Speaker not found') ||
                      bodyText.includes('Asegúrate de que el micrófono') ||
                      bodyText.includes('Asegúrate de que la cámara') ||
                      bodyText.includes('Mikrofonproblem') ||
                      bodyText.includes('Kameraproblem'))) {
                    console.log('Found device notification (microphone/camera/speaker), attempting to dismiss...');
                    const allButtons = Array.from(document.querySelectorAll('button'));
                    const closeButtons = allButtons.filter((btn) => {
                      const ariaLabel = (btn.getAttribute('aria-label') || '').toLowerCase();
                      if (ariaLabel.includes('chat') || ariaLabel.includes('panel')) return false;
                      if (btn.closest('aside, [role="complementary"], [aria-label*="chat" i], [aria-label*="panel" i]')) return false;
                      const matIcon = btn.querySelector('i')?.textContent?.trim().toLowerCase() || '';
                      return ariaLabel.includes('close') ||
                             ariaLabel.includes('dismiss') ||
                             ariaLabel.includes('cerrar') ||
                             ariaLabel.includes('descartar') ||
                             matIcon === 'close';
                    });

                    closeButtons.forEach((btn) => {
                      if (btn?.offsetParent !== null) {
                        console.log('Clicking close button for device notification...');
                        btn.click();
                      }
                    });
                  }
                }
              } catch(error) {
                lastDimissError = error;
                dismissModalErrorCount += 1;
                if (dismissModalErrorCount > maxDismissModalErrorCount) {
                  console.error(`Failed to detect and dismiss modals ${maxDismissModalErrorCount} times, resetting counter...`);
                  dismissModalErrorCount = 0;
                }
              }
            }, 5000);
          };

          const detectMeetingIsOnAValidPage = () => {
            // Simple check to verify we're still on a supported Google Meet page
            const isOnValidGoogleMeetPage = () => {
              try {
                // Check if we're still on a Google Meet URL
                const currentUrl = window.location.href;
                if (!currentUrl.includes('meet.google.com')) {
                  console.warn('No longer on Google Meet page - URL changed to:', currentUrl);
                  return false;
                }

                const currentBodyText = document.body.textContent || '';
                if (currentBodyText.includes('You\'ve been removed from the meeting') ||
                    currentBodyText.includes('Te quitaron de la reunión')) {
                  console.warn('Bot was removed from the meeting - ending recording on team:', userId, teamId);
                  return false;
                }

                if (currentBodyText.includes('No one responded to your request to join the call') ||
                    currentBodyText.includes('Nadie respondió a tu solicitud para unirte') ||
                    currentBodyText.includes('Niemand hat auf Ihre Teilnahmeanfrage geantwortet')) {
                  console.warn('Bot was not admitted to the meeting - ending recording on team:', userId, teamId);
                  return false;
                }

                // Check for basic Google Meet UI elements
                const hasMeetElements = document.querySelector('button[aria-label="People"], button[aria-label^="People -"], button[aria-label="Personen"], button[aria-label^="Personen -"], button[aria-label="Personas"], button[aria-label^="Personas -"]') !== null ||
                                      document.querySelector('button[aria-label="Leave call"], button[aria-label="Anruf verlassen"], button[aria-label="Abandonar la llamada"], button[aria-label="Salir de la llamada"]') !== null ||
                                      currentBodyText.includes('Detalles de la reunión') ||
                                      currentBodyText.includes('Estás en la llamada') ||
                                      document.querySelector('[data-allocation-index]') !== null ||
                                      document.querySelector('[jscontroller="k3jTEB"]') !== null;

                if (!hasMeetElements) {
                  console.warn('Google Meet UI elements not found - page may have changed state');
                  return false;
                }

                return true;
              } catch (error) {
                console.error('Error checking page validity:', error);
                return false;
              }
            };

            // check if we're still on a valid Google Meet page
            isOnValidGoogleMeetPageInterval = setInterval(() => {
              if (!isOnValidGoogleMeetPage()) {
                console.log('Google Meet page state changed - ending recording on team:', userId, teamId);
                clearInterval(isOnValidGoogleMeetPageInterval);
                stopTheRecording();
              }
            }, 10000);
          };

          detectModalsAndDismiss();

          detectMeetingIsOnAValidPage();
          
          // Cancel this timeout when stopping the recording
          // Stop recording after `duration` minutes upper limit
          timeoutId = setTimeout(async () => {
            stopTheRecording();
          }, duration);
        }

        // Start the recording
        await startRecording();
      },
      { 
        teamId,
        duration,
        inactivityLimit,
        loneParticipantExitDelayMs,
        userId,
        slightlySecretId: this.slightlySecretId,
        activateInactivityDetectionAfterMinutes: config.activateInactivityDetectionAfter,
        activateInactivityDetectionAfter: new Date(new Date().getTime() + config.activateInactivityDetectionAfter * 60 * 1000).toISOString(),
        mimeTypes,
        recordingMode,
        skipBrowserCapture,
      }
    );

    this._logger.info('Recording started successfully! Audio/video capture is active.');

    // Send automated chat notification asynchronously (now that recording is already rolling!)
    this.sendMeetingChatMessage(undefined, botName).catch(chatErr => {
      this._logger.warn('[ChatNotification]: Background chat message failed:', chatErr);
    });

    this._logger.info('Waiting for recording duration', config.maxRecordingDuration, 'minutes...');

    // Wait until recording is signaled to stop (by max duration, alone detection, silence, or manual /bot leave)
    await waitingPromise.promise;

    this.trackPausedState(false);
    this.activeCaptionTask = null;
    if (uploader.setPausedDurationMs) {
      uploader.setPausedDurationMs(this.totalPausedMs);
    }

    if (this.audioRecorder) {
      const recordedWavPath = await this.audioRecorder.stop(this.isCancelledWithoutSave).catch((err) => {
        this._logger.error('[GoogleMeetBot]: Failed stopping Candidate C audioRecorder:', err);
        return null;
      });
      this.audioRecorder = null;
      if (!this.isCancelledWithoutSave && recordedWavPath && uploader.setAudioRecording) {
        uploader.setAudioRecording(recordedWavPath, 0);
      }
    }

    const targetStatusId = botId ?? eventId ?? userId;
    if (targetStatusId && !this.isCancelledWithoutSave) {
      notifyRecordingStatusChange({
        recordingId: targetStatusId,
        botId: targetStatusId,
        status: 'processing',
        timestamp: new Date().toISOString(),
      }, this._logger).catch(err => this._logger.warn('Failed to notify recording status processing:', err));
    }

    // Save transcript before tearing down browser context unless cancelled without save
    if (!this.isCancelledWithoutSave) {
      try {
        const transcriptText = captionTask.getTranscriptFormatter().format();
        await uploader.saveTranscript(transcriptText);
      } catch (err) {
        this._logger.warn('Could not save transcript via uploader:', err);
      }
    }

    const context = this.page.context();
    if (this.joinedWithAuth && !this.isCancelledWithoutSave) {
      try {
        const refreshedState = await context.storageState();
        if (refreshedState?.cookies?.length) {
          await reportBotGoogleAuthUpdate({
            sessionStatus: 'active',
            storageState: refreshedState,
          });
        }
      } catch (refreshErr) {
        this._logger.warn('[BotGoogleAuth] Failed refreshing storageState after call (non-fatal):', refreshErr);
      }
    }

    // For an external CDP browser (the chrome-cdp sidecar), browser.close() only
    // disconnects Playwright — it leaves the Meet tab open, so the bot stays in
    // the call. Close the page (tab) instead, which leaves the meeting and keeps
    // the shared sidecar Chrome alive for the next job.
    if (isExternalBrowserContext(context)) {
      this._logger.info('Closing the page (external CDP browser stays up)...');
      await this.page.close().catch(() => {});
    } else {
      this._logger.info('Closing the browser...');
      await context.browser()?.close().catch(() => {});
    }

    this._logger.info('Recording stopped and meeting left; finalizing upload next...', { eventId, botId, userId, teamId });
  }
}
