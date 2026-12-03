import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { Logger } from 'winston';

export interface RemotePulseAudioRecorderOptions {
  daemonUrl: string;
  sessionId: string;
  pulseSink: string;
  baseOutputPath: string;
  tempFolder: string;
  logger: Logger;
}

/**
 * Controls chrome-audio-daemon inside the chrome-cdp sidecar to capture
 * PulseAudio sink_N.monitor locally as PCM WAV onto the shared recordings volume.
 */
export class RemotePulseAudioRecorder {
  private daemonUrl: string;
  private sessionId: string;
  private pulseSink: string;
  private relBasePath: string;
  private tempFolder: string;
  private logger: Logger;
  private started = false;
  private stopped = false;

  constructor(opts: RemotePulseAudioRecorderOptions) {
    this.daemonUrl = opts.daemonUrl.replace(/\/+$/, '');
    this.sessionId = opts.sessionId;
    this.pulseSink = opts.pulseSink;
    this.tempFolder = path.resolve(opts.tempFolder);
    this.relBasePath = path.relative(this.tempFolder, path.resolve(opts.baseOutputPath)).replace(/\\/g, '/');
    this.logger = opts.logger;
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (!this.relBasePath || this.relBasePath.startsWith('..')) {
      throw new Error(`Invalid shared audio path outside tempFolder: ${this.relBasePath}`);
    }
    this.logger.info('[RemotePulseAudioRecorder]: Starting local PulseAudio capture in chrome-cdp', {
      daemonUrl: this.daemonUrl,
      sessionId: this.sessionId,
      pulseSink: this.pulseSink,
      relBasePath: this.relBasePath,
    });
    await axios.post(
      `${this.daemonUrl}/start`,
      {
        sessionId: this.sessionId,
        pulseSink: this.pulseSink,
        relBasePath: this.relBasePath,
      },
      { timeout: 10000 }
    );
    this.started = true;
  }

  async pause(): Promise<void> {
    if (!this.started || this.stopped) return;
    await axios.post(
      `${this.daemonUrl}/pause`,
      { sessionId: this.sessionId },
      { timeout: 10000 }
    );
  }

  async resume(): Promise<void> {
    if (!this.started || this.stopped) return;
    await axios.post(
      `${this.daemonUrl}/resume`,
      { sessionId: this.sessionId },
      { timeout: 10000 }
    );
  }

  async stop(discard: boolean = false): Promise<string | null> {
    if (!this.started || this.stopped) return null;
    this.stopped = true;
    try {
      const resp = await axios.post<{ ok: boolean; relativePath?: string | null; bytes?: number }>(
        `${this.daemonUrl}/stop`,
        { sessionId: this.sessionId, discard },
        { timeout: 30000 }
      );
      if (discard || !resp.data?.relativePath) {
        return null;
      }
      const localPath = path.join(this.tempFolder, resp.data.relativePath);
      if (!fs.existsSync(localPath) || fs.statSync(localPath).size <= 44) {
        this.logger.warn('[RemotePulseAudioRecorder]: Output WAV missing or empty after stop', { localPath });
        return null;
      }
      this.logger.info('[RemotePulseAudioRecorder]: Stopped cleanly', {
        localPath,
        bytes: resp.data.bytes,
      });
      return localPath;
    } catch (err) {
      this.logger.error('[RemotePulseAudioRecorder]: Failed to stop daemon session:', err);
      return null;
    }
  }
}
