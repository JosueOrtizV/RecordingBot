import axios from 'axios';
import { Logger } from 'winston';
import {
  createPartUploadUrl,
  fileNameTemplate,
  finalizeUpload,
  initializeMultipartUpload,
  uploadChunkToStorage
} from '../services/uploadService';
import { ContentType, extensionToContentType, FileType } from '../types';
import fs, { createWriteStream } from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { LogAggregator } from '../util/logger';
import config from '../config';
import { getStorageProvider } from '../uploader/providers/factory';
import { getTimeString } from '../lib/datetime';
import { notifyRecordingCompleted, RecordingCompletedPayload } from '../services/notificationService';
import { writeWebmDurationMetadata } from '../lib/webmDuration';

console.log(' ----- PWD OR CWD ----- ', process.cwd());

const tempFolder = path.join(process.cwd(), 'dist', '_tempvideo');
const execFileAsync = promisify(execFile);

function isNoSuchUploadError(err: any, userId: string, logger: Logger): boolean {
  /**
   * Error includes:
   * code: ERR_BAD_REQUEST
   *
   * Error response includes:
   * status: 404
   * statusText: 'Not Found'
   * data: "<?xml version='1.0' encoding='UTF-8'?><Error><Code>NoSuchUpload</Code><Message>The requested upload was not found.</Message></Error>"
   */
  const xml = err?.response?.data || err?.data || '';

  const isNoSuchUpload = typeof xml === 'string' && xml?.includes('NoSuchUpload');

  if (isNoSuchUpload) {
    const code = err?.code;
    const status = err?.response?.status;
    logger.error('Critical: NoSuchUpload error on user', { userId, status, code });
  }

  return isNoSuchUpload;
}

export interface IUploader {
  uploadRecordingToRemoteStorage(options?: { forceUpload?: boolean }): Promise<boolean>;
  saveDataToTempFile(data: Buffer): Promise<boolean>;
  saveWebRTCAudioTrackChunk?(trackIndex: number, offsetMs: number, data: Buffer): Promise<boolean>;
  saveTranscript(content: string): Promise<void>;
  setRecordingDuration(durationSeconds: number): void;
  setRecordingStartedAt?(startedAt: Date): void;
  setPausedDurationMs?(pausedMs: number): void;
  setAudioRecording?(audioFilePath: string, offsetSeconds: number): void;
  getAudioTempFilePath?(): string;
  discard(): Promise<void>;
  readonly dedupGroupId?: string;
}

// Save to disk and upload in one session
// TODO Add illustrative logs to track or replay the journey
class DiskUploader implements IUploader {
  private _token: string;
  private _teamId: string;
  private _timezone: string;
  private _userId: string;
  private _botId: string;
  private _namePrefix: string;
  private _tempFileId: string;
  private _logger: Logger;
  private _meetingLink?: string;

  private readonly UPLOAD_CHUNK_SIZE = 50 * 1024 * 1024; // 50 MiB

  private readonly MAX_CHUNK_UPLOAD_RETRIES = 3;
  private readonly MAX_FILE_UPLOAD_RETRIES = 3;
  private readonly RETRY_UPLOAD_DELAY_BASE_MS = 500;
  private readonly MAX_GLOBAL_FAILURES = 5;

  private folderId = 'private'; // Assume meetings belong to an individual
  private contentType: ContentType = extensionToContentType[config.uploaderFileExtension] ?? 'video/webm'; // Default video format
  private fileExtension: string = config.uploaderFileExtension;
  private fileId: string;
  private uploadId: string;
  private lastUploadedBlobUrl?: string;
  private lastRecordingId?: string;
  private lastStorageDetails?: Record<string, any>;
  private recordingDuration?: number;
  private firstChunkReceivedAt?: number;
  private lastTranscriptContent?: string;
  private userTokens?: any;
  private driveFolderName?: string;
  public readonly dedupGroupId?: string;

  private queue: Buffer[];
  private writing: boolean;
  private diskWriteSuccess: LogAggregator;
  private webrtcTrackStreams = new Map<number, {
    filePath: string;
    offsetMs: number;
    queue: Buffer[];
    writing: boolean;
  }>();
  private mixedWebRTCAudioPath?: string;

  private _recordingMode: string = 'video';
  private _startTime: Date;
  private forceUpload: boolean;
  private _isDiscarded: boolean = false;

  private constructor(
    token: string,
    teamId: string,
    timezone: string,
    userId: string,
    botId: string,
    namePrefix: string,
    tempFileId: string,
    logger: Logger,
    meetingLink?: string,
    userTokens?: any,
    driveFolderName?: string,
    dedupGroupId?: string,
    recordingMode?: string,
    startTime?: Date | string
  ) {
    this._token = token;
    this._teamId = teamId;
    this._timezone = timezone;
    this._userId = userId;
    this._botId = botId;
    this._namePrefix = namePrefix;
    this._tempFileId = tempFileId;
    this._logger = logger;
    this._meetingLink = meetingLink;
    this.userTokens = userTokens;
    this.driveFolderName = driveFolderName;
    this.dedupGroupId = dedupGroupId;
    this._recordingMode = recordingMode || 'video';
    this._startTime = startTime ? new Date(startTime) : new Date();

    if (this._recordingMode === 'audio') {
      this.fileExtension = '.webm'; // Audio recorded as webm/opus initially, converted to .mp3 in finalize
      this.contentType = 'audio/webm' as ContentType;
    }

    this.queue = [];
    this.writing = false;
    this.diskWriteSuccess = new LogAggregator(this._logger, `Success writing temp chunk to disk ${this._userId}`);
    this.forceUpload = false;
  }

  public static async initialize(
    token: string,
    teamId: string,
    timezone: string,
    userId: string,
    botId: string,
    namePrefix: string,
    tempFileId: string,
    logger: Logger,
    meetingLink?: string,
    userTokens?: any,
    driveFolderName?: string,
    dedupGroupId?: string,
    recordingMode?: string,
    startTime?: Date | string
  ) {
    const folderPath = DiskUploader.getFolderPath(userId);

    await DiskUploader.setupDirectory(folderPath, userId, logger);

    const instance = new DiskUploader(
      token,
      teamId,
      timezone,
      userId,
      botId,
      namePrefix,
      tempFileId,
      logger,
      meetingLink,
      userTokens,
      driveFolderName,
      dedupGroupId,
      recordingMode,
      startTime
    );
    return instance;
  }

  private async uploadChunk(data: Buffer, partNumber: number) {
    this._logger.info('Uploader sending part...', partNumber, this._userId, this._teamId);

    const blob = new Blob([new Uint8Array(data as Buffer)], { type: 'application/octet-stream' });

    // Upload chunks to the server
    const uploadUrl = await createPartUploadUrl({
      teamId: this._teamId,
      folderId: this.folderId,
      fileId: this.fileId,
      uploadId: this.uploadId,
      partNumber: partNumber,
      contentType: this.contentType,
      token: this._token,
    });

    await uploadChunkToStorage({
      uploadUrl,
      chunk: blob,
    }, this._logger);

    this._logger.info('Uploader completed part...', partNumber, this._userId, this._teamId);
  }

  private async connect() {
    this._logger.info('Uploader connecting...', this._userId, this._teamId);
    // Initialise the file upload
    const initResponse = await initializeMultipartUpload({
      teamId: this._teamId,
      folderId: this.folderId,
      contentType: this.contentType,
      token: this._token,
    });

    this.fileId = initResponse.fileId;
    this.uploadId = initResponse.uploadId;

    this._logger.info('Uploader connected...', this._userId, this._teamId);
  }

  private async finish() {
    this._logger.info('Client finishing upload ...', this._userId, this._teamId);

    // Finalise upload
    const file: FileType = await finalizeUpload({
      teamId: this._teamId,
      folderId: this.folderId,
      fileId: this.fileId,
      uploadId: this.uploadId,
      contentType: this.contentType,
      token: this._token,
      timezone: this._timezone,
      namePrefix: this._namePrefix,
      botId: this._botId,
      duration: this.recordingDuration,
    }, this._logger);
    this._logger.info('Finish recording upload...', file.name, this._userId, this._teamId);
    try {
      // Capture URL/recordingId if available
      const fileUrl = file.url || (file.defaultProfile && file.alternativeFormats?.[file.defaultProfile]?.url) || undefined;
      this.lastUploadedBlobUrl = fileUrl;
      if (file.recordingId) this.lastRecordingId = file.recordingId;
    } catch {}
    try {
      // Capture URL/recordingId if available
      const fileUrl = file.url || (file.defaultProfile && file.alternativeFormats?.[file.defaultProfile]?.url) || undefined;
      this.lastUploadedBlobUrl = fileUrl;
      if (file.recordingId) this.lastRecordingId = file.recordingId;
      // Capture storage details for screenapp/vfs flow
      try {
        this.lastStorageDetails = {
          provider: 'screenapp',
          fileId: (file as any)?._id,
          url: fileUrl,
          defaultProfile: file.defaultProfile,
          duration: this.recordingDuration ?? file.duration,
        };
      } catch {}
    } catch {}
  }

  private writeChunkToPath(filePath: string, chunk: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      const stream = createWriteStream(filePath, {
        flags: 'a',
        highWaterMark: 2 * 1024 * 1024,
      });
      const canWrite = stream.write(chunk);
      if (!canWrite) {
        stream.once('drain', () => {
          stream.end(() => resolve());
        });
      } else {
        stream.end(() => resolve());
      }
      stream.on('error', reject);
    });
  }

  private writeChunkToDisk(chunk: Buffer): Promise<void> {
    const filePath = DiskUploader.getFilePath(this._userId, this._tempFileId, this.fileExtension);
    return this.writeChunkToPath(filePath, chunk);
  }

  private consecutiveWriteFailures = 0;

  private async writeWithRetries() {
    if (this.writing) return;

    this.writing = true;

    while (this.queue.length > 0) {
      const chunk = this.queue.shift();
      let success = false;
      let attempt = 0;
      const maxRetries = 3;
      const delayMs = 250;

      if (chunk) {
        while (!success && attempt <= maxRetries) {
          try {
            await this.writeChunkToDisk(chunk);
            success = true;
            this.consecutiveWriteFailures = 0; // reset on success
          } catch (err) {
            attempt++;
            if (attempt > maxRetries) {
              this.consecutiveWriteFailures++;
              this.queue.unshift(chunk); // put chunk back at front

              if (this.consecutiveWriteFailures >= this.MAX_GLOBAL_FAILURES) {
                this._logger.error(`Abandoning write after ${this.consecutiveWriteFailures} global failures`, this._userId, err);
                this.writing = false;
                return; // give up entirely
              }
              this._logger.info('Temporarily exit disk writing on error', this._userId, err);
              break; // exit inner retry loop, but keep outer loop running
            }
            this._logger.error(`Attempt to re-write chunk at attempt ${attempt}:`, this._userId, err);
            await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
          }
        }
      }
    }

    this.writing = false;
  }

  private enqueue(chunk: Buffer) {
    this.queue.push(chunk);

    if (!this.writing) {
      // Non blocking queue
      this.writeWithRetries()
        .then(() => {
          this.diskWriteSuccess.log();
        })
        .catch((err) => {
          this._logger.info('Failure during queue processing to write to disk', this._userId);
          throw err;
        });
    }
  }

  public async saveDataToTempFile(data: Buffer) {
    try {
      if (this.forceUpload) {
        // Stop disk writes when the upload or data recovery has started!
        this._logger.info('Force upload is enabled. Stopping disk writes...', this._userId, this._teamId);
        return false;
      }
      if (!this.firstChunkReceivedAt) {
        this.firstChunkReceivedAt = Date.now();
      }
      this.enqueue(data);
      return true;
    } catch(err) {
      this._logger.info('Error: Unable to save the chunk to disk...', this._userId, this._teamId, err);
      return false;
    }
  }

  private async writeWebRTCTrackQueue(
    trackIndex: number,
    entry: { filePath: string; offsetMs: number; queue: Buffer[]; writing: boolean }
  ): Promise<void> {
    if (entry.writing) return;
    entry.writing = true;

    try {
      while (entry.queue.length > 0) {
        const chunk = entry.queue.shift();
        if (!chunk) continue;

        let success = false;
        let attempt = 0;
        const maxRetries = 3;
        while (!success && attempt <= maxRetries) {
          try {
            await this.writeChunkToPath(entry.filePath, chunk);
            success = true;
          } catch (err) {
            attempt++;
            if (attempt > maxRetries) {
              this._logger.error(`[DiskUploader]: Failed writing WebRTC track ${trackIndex} chunk after retries`, { error: err });
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
          }
        }
      }
    } finally {
      entry.writing = false;
    }
  }

  public async saveWebRTCAudioTrackChunk(trackIndex: number, offsetMs: number, data: Buffer): Promise<boolean> {
    try {
      if (this.forceUpload || this._isDiscarded) {
        return false;
      }
      if (!this.firstChunkReceivedAt) {
        this.firstChunkReceivedAt = Date.now();
      }

      let entry = this.webrtcTrackStreams.get(trackIndex);
      if (!entry) {
        const filePath = DiskUploader.getFilePath(this._userId, this._tempFileId, `.webrtc_track_${trackIndex}.webm`);
        entry = {
          filePath,
          offsetMs: Math.max(0, Math.round(offsetMs)),
          queue: [],
          writing: false,
        };
        this.webrtcTrackStreams.set(trackIndex, entry);
      }

      entry.queue.push(data);
      if (!entry.writing) {
        this.writeWebRTCTrackQueue(trackIndex, entry).catch((err) => {
          this._logger.warn(`[DiskUploader]: WebRTC track ${trackIndex} queue error:`, err);
        });
      }
      return true;
    } catch (err) {
      this._logger.warn(`[DiskUploader]: Unable to queue WebRTC track ${trackIndex} chunk:`, err);
      return false;
    }
  }

  public setRecordingDuration(durationSeconds: number): void {
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
      this._logger.warn('Ignoring invalid recording duration from recorder', { durationSeconds });
      return;
    }

    const roundedDuration = Math.round(durationSeconds);
    this.recordingDuration = roundedDuration;
    this._logger.info('Recording duration captured from recorder', {
      duration: roundedDuration,
      userId: this._userId,
      teamId: this._teamId,
    });
  }

  private _recordingStartedAt?: Date;
  private _pausedDurationMs: number = 0;

  public setRecordingStartedAt(startedAt: Date): void {
    this._recordingStartedAt = startedAt;
    this._logger.info('Recording startedAt timestamp captured', {
      startedAt: startedAt.toISOString(),
      userId: this._userId,
      teamId: this._teamId,
    });
  }

  public setPausedDurationMs(pausedMs: number): void {
    this._pausedDurationMs = Math.max(0, pausedMs);
  }

  private audioFilePath?: string;
  private audioOffsetSeconds: number = 0;

  public setAudioRecording(audioFilePath: string, offsetSeconds: number): void {
    this.audioFilePath = audioFilePath;
    this.audioOffsetSeconds = Math.max(0, offsetSeconds);
    this._logger.info('[DiskUploader]: Associated external audio recording:', {
      audioFilePath,
      offsetSeconds: this.audioOffsetSeconds,
    });
  }

  public getAudioTempFilePath(): string {
    const folderPath = DiskUploader.getFolderPath(this._userId);
    return path.join(folderPath, `${this._tempFileId}.audio`);
  }

  private static getFolderPath(userId: string) {
    const folderPath = path.join(tempFolder, userId);
    return folderPath;
  }

  private static getFilePath(userId: string, tempFileId: string, fileExtension: string) {
    const fileName = `${tempFileId}${fileExtension}`;
    const folderPath = DiskUploader.getFolderPath(userId);
    const filePath = path.join(folderPath, fileName);
    return filePath;
  }

  private async processRecordingUpload() {
    const filePath = DiskUploader.getFilePath(this._userId, this._tempFileId, this.fileExtension);
    const chunkSize = this.UPLOAD_CHUNK_SIZE;

    await this.connect();

    const stats = await fs.promises.stat(filePath);
    const totalSize = stats.size;

    let offset = 0;
    let partNumber = 1;

    while (offset < totalSize) {
      const currentChunkSize = Math.min(chunkSize, totalSize - offset);
      const buffer = Buffer.alloc(currentChunkSize);

      const fd = await fs.promises.open(filePath, 'r');
      await fd.read(buffer, 0, currentChunkSize, offset);
      await fd.close();

      this._logger.info(`Uploading part ${partNumber} (bytes ${offset}-${offset + currentChunkSize - 1})`);

      // await this.uploadChunk(buffer, partNumber);

      await this.retryUploadWithResilience(
        () => this.uploadChunk(buffer, partNumber),
        partNumber
      );

      offset += currentChunkSize;
      partNumber++;
    }

    await this.finish();

    this._logger.info(`Finished uploading ${partNumber - 1} parts.`, this._userId, this._teamId);
  }

  private delayPromise(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async retryUploadWithResilience(fn: () => Promise<void>, partNumber: number) {
    let attempt = 0;
    while (attempt < this.MAX_CHUNK_UPLOAD_RETRIES) {
      try {
        await fn();
        return;
      } catch (err) {
        attempt++;
        if (isNoSuchUploadError(err, this._userId, this._logger)) {
          // throw this in air to restart the upload from the start
          throw err;
        }
        if (attempt < this.MAX_CHUNK_UPLOAD_RETRIES) {
          const delay = this.RETRY_UPLOAD_DELAY_BASE_MS * Math.pow(2, attempt - 1);
          this._logger.info(`Retry part ${partNumber}, attempt ${attempt} after ${delay}ms`);
          await this.delayPromise(delay);
        } else {
          this._logger.info(`Failed to upload part ${partNumber} after ${this.MAX_CHUNK_UPLOAD_RETRIES} attempts.`);
          throw err;
        }
      }
    }
  }

  private static async setupDirectory(folderPath: string, userId: string, logger: Logger) {
    try {
      if (!fs.existsSync(folderPath)) {
        logger.info('Temp Directory does not exist. Creating...', userId);
        await fs.promises.mkdir(folderPath, { recursive: true });
        logger.info('Temp Directory does not exist. Creation success...', userId);
      }
      else {
        logger.info('Found the temp directory already...', userId);
      }
    } catch (error) {
      logger.error('Failed to create directory', userId, error);
      throw error;
    }
  }

  public async saveTranscript(content: string): Promise<void> {
    try {
      this.lastTranscriptContent = content;
      const folderPath = DiskUploader.getFolderPath(this._userId);
      const filePath = path.join(folderPath, `${this._tempFileId}.txt`);
      await fs.promises.writeFile(filePath, content, 'utf8');
      this._logger.info(`Transcript saved to disk: ${filePath}`, this._userId);
    } catch (error) {
      this._logger.error('Failed to save transcript to disk:', this._userId, error);
    }
  }

  private async deleteWebRTCTempFilesAsync(): Promise<void> {
    for (const entry of Array.from(this.webrtcTrackStreams.values())) {
      if (fs.existsSync(entry.filePath)) {
        await fs.promises.unlink(entry.filePath).catch(() => {});
      }
    }
    const mixedWavPath = this.mixedWebRTCAudioPath || DiskUploader.getFilePath(this._userId, this._tempFileId, '.webrtc_mixed.wav');
    if (fs.existsSync(mixedWavPath)) {
      await fs.promises.unlink(mixedWavPath).catch(() => {});
    }
  }

  private async deleteTempFileAsync(): Promise<void> {
    try {
      const filePath = DiskUploader.getFilePath(this._userId, this._tempFileId, this.fileExtension);
      const absPath = path.resolve(filePath);
      if (fs.existsSync(absPath)) {
        await fs.promises.unlink(absPath);
        this._logger.info(`Temp File deleted from disk: ${absPath}`, this._userId);
      }

      if (this.audioFilePath && fs.existsSync(this.audioFilePath)) {
        await fs.promises.unlink(this.audioFilePath).catch(() => {});
      }

      await this.deleteWebRTCTempFilesAsync();

      // Also clean up transcript file if exists
      const folderPath = DiskUploader.getFolderPath(this._userId);
      const transcriptPath = path.join(folderPath, `${this._tempFileId}.txt`);
      if (fs.existsSync(transcriptPath)) {
        await fs.promises.unlink(transcriptPath);
        this._logger.info(`Transcript file deleted from disk: ${transcriptPath}`, this._userId);
      }
    } catch (error) {
      this._logger.warn('Could not clean up temp file:', this._userId, error);
    }
  }

  public async discard(): Promise<void> {
    this._isDiscarded = true;
    this.writing = false;
    this.queue = [];
    for (const entry of Array.from(this.webrtcTrackStreams.values())) {
      entry.writing = false;
      entry.queue = [];
    }
    this.lastTranscriptContent = undefined;
    this._logger.info('Discarding recording files and cancelling upload...', this._userId);
    await this.deleteTempFileAsync();
  }

  private async tempFileExists(): Promise<boolean> {
    try {
      const filePath = DiskUploader.getFilePath(this._userId, this._tempFileId, this.fileExtension);
      if (fs.existsSync(filePath)) return true;

      for (const entry of Array.from(this.webrtcTrackStreams.values())) {
        if (fs.existsSync(entry.filePath) && fs.statSync(entry.filePath).size > 0) {
          return true;
        }
      }

      const mixedWavPath = DiskUploader.getFilePath(this._userId, this._tempFileId, '.webrtc_mixed.wav');
      if (fs.existsSync(mixedWavPath) && fs.statSync(mixedWavPath).size > 0) {
        return true;
      }

      // Defensive check for audio mode or pending audio recordings
      if (this.audioFilePath && fs.existsSync(this.audioFilePath) && fs.statSync(this.audioFilePath).size > 0) {
        return true;
      }

      // Check fallback audio part files
      const baseNoExt = DiskUploader.getFilePath(this._userId, this._tempFileId, '');
      const possibleFallbacks = [
        `${baseNoExt}.audio.wav`,
        `${baseNoExt}.audio.part0.wav`,
        `${baseNoExt}.audio.aac`,
        `${baseNoExt}.audio.part0.aac`,
      ];
      for (const fallback of possibleFallbacks) {
        if (fs.existsSync(fallback) && fs.statSync(fallback).size > 0) {
          return true;
        }
      }

      await fs.promises.access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  private async waitForWritingFlag() {
    const userId = `${this._userId}`;

    const waitPromise = new Promise((resolve) => {
      const waitInterval = setInterval(() => {
        const webrtcWriting = Array.from(this.webrtcTrackStreams.values()).some(
          (entry) => entry.writing || entry.queue.length > 0
        );
        if (this.writing || webrtcWriting) {
          this._logger.info('Waiting on finish temp file write...', userId);
        } else {
          clearInterval(waitInterval);
          resolve(true);
        }
      }, 500);
    });

    await waitPromise;
    this._logger.info('Finish wait on temp file write...', userId);
  }

  private async isMp4File(filePath: string): Promise<boolean> {
    const file = await fs.promises.open(filePath, 'r');
    try {
      const buffer = Buffer.alloc(12);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      return bytesRead >= 12 && buffer.toString('ascii', 4, 8) === 'ftyp';
    } finally {
      await file.close();
    }
  }

  private async computeWavMaxAbs(wavPath: string): Promise<number> {
    const fh = await fs.promises.open(wavPath, 'r');
    try {
      const headerBuf = Buffer.alloc(4096);
      const { bytesRead: headerRead } = await fh.read(headerBuf, 0, headerBuf.length, 0);
      const dataMarkerIdx = headerBuf.subarray(0, headerRead).indexOf('data');
      let pos = dataMarkerIdx >= 0 ? dataMarkerIdx + 8 : 44;

      const chunkSize = 65536;
      const chunkBuf = Buffer.alloc(chunkSize);
      let maxAbs = 0;

      while (true) {
        const { bytesRead } = await fh.read(chunkBuf, 0, chunkSize, pos);
        if (bytesRead < 2) break;
        const limit = bytesRead - (bytesRead % 2);
        for (let i = 0; i < limit; i += 2) {
          const val = Math.abs(chunkBuf.readInt16LE(i));
          if (val > maxAbs) maxAbs = val;
        }
        pos += bytesRead;
      }

      return maxAbs;
    } finally {
      await fh.close();
    }
  }

  private async buildMixedWebRTCAudioFile(): Promise<string | null> {
    const candidates = Array.from(this.webrtcTrackStreams.entries())
      .sort((a, b) => a[0] - b[0])
      .filter(([, entry]) => fs.existsSync(entry.filePath) && fs.statSync(entry.filePath).size > 512);

    if (candidates.length === 0) {
      return null;
    }

    const validTracks: Array<{ trackIndex: number; filePath: string; offsetMs: number }> = [];
    for (const [trackIndex, entry] of candidates) {
      try {
        const { stdout: probeOut } = await execFileAsync('ffprobe', [
          '-v', 'error',
          '-select_streams', 'a',
          '-show_entries', 'stream=codec_type,codec_name',
          '-of', 'json',
          entry.filePath,
        ], { maxBuffer: 1024 * 1024 });
        const streams = JSON.parse(probeOut).streams || [];
        if (streams.some((s: any) => s.codec_type === 'audio')) {
          validTracks.push({
            trackIndex,
            filePath: entry.filePath,
            offsetMs: entry.offsetMs,
          });
        }
      } catch (probeErr) {
        this._logger.warn(`[DiskUploader]: Skipping invalid WebRTC track file ${entry.filePath}:`, probeErr);
      }
    }

    if (validTracks.length === 0) {
      return null;
    }

    const mixedWavPath = DiskUploader.getFilePath(this._userId, this._tempFileId, '.webrtc_mixed.wav');

    const runMix = async (tracks: Array<{ trackIndex: number; filePath: string; offsetMs: number }>) => {
      if (tracks.length === 1 && tracks[0].offsetMs < 500) {
        await execFileAsync('ffmpeg', [
          '-y',
          '-i', tracks[0].filePath,
          '-vn',
          '-af', 'aresample=async=1:first_pts=0,alimiter=limit=0.95:level=false',
          '-ac', '2',
          '-ar', '48000',
          '-c:a', 'pcm_s16le',
          mixedWavPath,
        ], { maxBuffer: 20 * 1024 * 1024 });
        return;
      }

      const inputArgs: string[] = [];
      const filterChains: string[] = [];
      const inputLabels: string[] = [];

      tracks.forEach((track, idx) => {
        inputArgs.push('-i', track.filePath);
        const delayFilter = track.offsetMs >= 500 ? `,adelay=${track.offsetMs}|${track.offsetMs}` : '';
        filterChains.push(`[${idx}:a]aresample=async=1:first_pts=0${delayFilter}[a${idx}]`);
        inputLabels.push(`[a${idx}]`);
      });

      const filterComplex = `${filterChains.join(';')};${inputLabels.join('')}amix=inputs=${tracks.length}:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.95:level=false[outa]`;

      await execFileAsync('ffmpeg', [
        '-y',
        ...inputArgs,
        '-filter_complex', filterComplex,
        '-map', '[outa]',
        '-ac', '2',
        '-ar', '48000',
        '-c:a', 'pcm_s16le',
        mixedWavPath,
      ], { maxBuffer: 20 * 1024 * 1024 });
    };

    try {
      try {
        await runMix(validTracks);
      } catch (mixErr) {
        if (validTracks.length <= 1) {
          throw mixErr;
        }
        this._logger.warn('[DiskUploader]: Multi-track mix failed; filtering out tracks with empty/undecodable streams and retrying...', mixErr);
        const decodableTracks: Array<{ trackIndex: number; filePath: string; offsetMs: number }> = [];
        for (const t of validTracks) {
          try {
            await execFileAsync('ffmpeg', ['-v', 'error', '-i', t.filePath, '-f', 'null', '-'], { maxBuffer: 5 * 1024 * 1024 });
            decodableTracks.push(t);
          } catch {
            this._logger.warn(`[DiskUploader]: Excluding undecodable WebRTC track ${t.trackIndex}: ${t.filePath}`);
          }
        }
        if (decodableTracks.length === 0) {
          throw mixErr;
        }
        await runMix(decodableTracks);
      }

      if (!fs.existsSync(mixedWavPath) || fs.statSync(mixedWavPath).size <= 4096) {
        await fs.promises.unlink(mixedWavPath).catch(() => {});
        return null;
      }

      const webmPath = DiskUploader.getFilePath(this._userId, this._tempFileId, '.webm');
      const mp4Path = DiskUploader.getFilePath(this._userId, this._tempFileId, '.mp4');
      const hasFallbackTabFile =
        (fs.existsSync(webmPath) && fs.statSync(webmPath).size > 10240) ||
        (fs.existsSync(mp4Path) && fs.statSync(mp4Path).size > 10240);

      if (hasFallbackTabFile) {
        const maxAbs = await this.computeWavMaxAbs(mixedWavPath);
        if (maxAbs < 50) {
          this._logger.warn(`[DiskUploader]: Mixed WebRTC WAV is pure silence (maxAbs=${maxAbs}) and fallback tab recording exists; falling back.`, {
            tracks: validTracks.length,
          });
          await fs.promises.unlink(mixedWavPath).catch(() => {});
          return null;
        }
      }

      this.mixedWebRTCAudioPath = mixedWavPath;
      this._logger.info(`[DiskUploader]: Built clean mixed WebRTC audio WAV from ${validTracks.length} track(s).`, { mixedWavPath });
      return mixedWavPath;
    } catch (err) {
      this._logger.warn('[DiskUploader]: Failed to mix WebRTC audio tracks:', err);
      await fs.promises.unlink(mixedWavPath).catch(() => {});
      return null;
    }
  }

  private async ensureRequestedContainer(filePath: string, externalMixedAudioPath?: string | null): Promise<void> {
    if (this.fileExtension !== '.mp4') return;
    if (!fs.existsSync(filePath)) return;

    const hasExternalAudio = Boolean(externalMixedAudioPath && fs.existsSync(externalMixedAudioPath));

    if (!hasExternalAudio && await this.isMp4File(filePath)) {
      this._logger.info('[DiskUploader]: File is already a valid MP4 container directly from browser. Skipping transcode.', { filePath });
      return;
    }

    const outputPath = `${filePath}.transcoded.mp4`;

    let isH264 = false;
    let hasInternalAudio = false;
    try {
      const { stdout: probeStreamOut } = await execFileAsync('ffprobe', [
        '-v', 'error',
        '-show_entries', 'stream=index,codec_type,codec_name',
        '-of', 'json',
        filePath,
      ], { maxBuffer: 1024 * 1024 });
      const probeStreams = JSON.parse(probeStreamOut).streams || [];
      const vStream = probeStreams.find((s: any) => s.codec_type === 'video');
      const aStream = probeStreams.find((s: any) => s.codec_type === 'audio');
      isH264 = vStream?.codec_name === 'h264';
      hasInternalAudio = Boolean(aStream);
      this._logger.info('[DiskUploader]: Container stream probe result:', {
        filePath,
        videoCodec: vStream?.codec_name,
        isH264,
        hasInternalAudio,
        hasExternalAudio,
        audioCodec: aStream?.codec_name,
      });
    } catch (probeErr) {
      this._logger.warn('[DiskUploader]: ffprobe error checking stream codecs:', probeErr);
    }

    this._logger.info('Post-processing video recording to standard MP4 container (H.264 + AAC + faststart)...', {
      inputPath: filePath,
      outputPath,
      isH264,
      hasInternalAudio,
      hasExternalAudio,
    });

    try {
      const ffmpegArgs: string[] = ['-y'];

      // Video input (Input 0)
      ffmpegArgs.push('-i', filePath);

      if (hasExternalAudio) {
        this._logger.info('[DiskUploader]: Muxing video with clean direct WebRTC mixed audio...');
        ffmpegArgs.push('-i', externalMixedAudioPath!);
        ffmpegArgs.push('-map', '0:v:0', '-map', '1:a:0');
        if (isH264) {
          ffmpegArgs.push('-c:v', 'copy');
        } else {
          ffmpegArgs.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p', '-r', '20');
        }
        ffmpegArgs.push(
          '-c:a', 'aac',
          '-b:a', '192k',
          '-ar', '48000',
          '-ac', '2',
          '-movflags', '+faststart',
          outputPath
        );
      } else if (hasInternalAudio) {
        // Tab audio captured with 100% fidelity directly in Chrome
        this._logger.info('[DiskUploader]: Processing video with pristine internal tab audio...');
        if (isH264) {
          // Fast-path remux: video is already H.264 from Chrome MediaRecorder!
          // No video re-encoding, finishes in 1-2 seconds, 0 quality loss, converts audio to standard AAC.
          ffmpegArgs.push(
            '-c:v', 'copy',
            '-c:a', 'aac',
            '-b:a', '192k',
            '-ar', '48000',
            '-ac', '2',
            '-movflags', '+faststart',
            outputPath
          );
        } else {
          ffmpegArgs.push(
            '-c:v', 'libx264',
            '-preset', 'veryfast',
            '-crf', '22',
            '-pix_fmt', 'yuv420p',
            '-r', '20',
            '-c:a', 'aac',
            '-b:a', '192k',
            '-ar', '48000',
            '-ac', '2',
            '-movflags', '+faststart',
            outputPath
          );
        }
      } else {
        // Video only fallback
        if (isH264) {
          ffmpegArgs.push(
            '-c:v', 'copy',
            '-movflags', '+faststart',
            outputPath
          );
        } else {
          ffmpegArgs.push(
            '-c:v', 'libx264',
            '-preset', 'veryfast',
            '-crf', '22',
            '-pix_fmt', 'yuv420p',
            '-r', '20',
            '-movflags', '+faststart',
            outputPath
          );
        }
      }

      await execFileAsync('ffmpeg', ffmpegArgs, { maxBuffer: 20 * 1024 * 1024 });

      await fs.promises.rename(outputPath, filePath);
      this._logger.info('Successfully transcoded recording temp file to standard MP4 container before upload.', { filePath });

      // Quality control audit
      try {
        const { stdout: probeOut } = await execFileAsync('ffprobe', [
          '-v', 'error',
          '-show_entries', 'format=duration:stream=codec_type,duration',
          '-of', 'json',
          filePath,
        ], { maxBuffer: 1024 * 1024 });
        const probeData = JSON.parse(probeOut);
        const formatDuration = parseFloat(probeData.format?.duration || '0');
        const audioStream = probeData.streams?.find((s: any) => s.codec_type === 'audio');
        const audioDuration = parseFloat(audioStream?.duration || formatDuration.toString());
        const ratio = formatDuration > 0 ? (audioDuration / formatDuration) * 100 : 100;
        this._logger.info(`[QualityControl]: Recording duration: ${formatDuration.toFixed(2)}s, Audio duration: ${audioDuration.toFixed(2)}s, Audio continuity: ${ratio.toFixed(1)}%`);
        if (ratio < 98) {
          this._logger.warn(`[QualityControl]: Audio continuity warning: only ${ratio.toFixed(1)}% of duration contains audio packets!`);
          if (formatDuration >= 30 && ratio < 90) {
            await this.sendQualityControlTelegramAlert(
              `Video/audio continuity anomaly: ${ratio.toFixed(1)}% (${audioDuration.toFixed(1)}s / ${formatDuration.toFixed(1)}s)`
            );
          }
        }
      } catch (qcErr) {
        this._logger.warn('[QualityControl]: Could not run QC probe:', qcErr);
      }
    } catch (err) {
      try {
        await fs.promises.unlink(outputPath);
      } catch {}
      throw err;
    }
  }

  private async sendQualityControlTelegramAlert(summary: string): Promise<void> {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const chatId = process.env.TELEGRAM_CHAT_ID;
    if (!token || !chatId) return;

    const text = [
      '⚠️ RecordingBot [QualityControl] Alerta de Audio',
      `• Bot/Recording: ${this._botId || this._tempFileId}`,
      `• Meeting: ${this._meetingLink || 'N/A'}`,
      `• Modo: ${this._recordingMode}`,
      `• Detalle: ${summary}`,
    ].join('\n');

    try {
      await axios.post(
        `https://api.telegram.org/bot${token}/sendMessage`,
        { chat_id: chatId, text },
        { timeout: 8000 }
      );
      this._logger.info('[QualityControl]: Sent Telegram alert for audio anomaly.');
    } catch (tgErr) {
      this._logger.warn('[QualityControl]: Failed to send Telegram alert:', tgErr);
    }
  }

  private async runAudioQualityControl(filePath: string, expectedWallDurationSec?: number): Promise<void> {
    if (!filePath || !fs.existsSync(filePath)) {
      const msg = `Final audio file missing: ${filePath}`;
      this._logger.error(`[QualityControl]: ${msg}`);
      await this.sendQualityControlTelegramAlert(msg);
      return;
    }

    try {
      const { stdout: probeOut } = await execFileAsync('ffprobe', [
        '-v', 'error',
        '-show_entries', 'format=duration,bit_rate,size:stream=codec_type,codec_name,sample_rate,channels,duration',
        '-of', 'json',
        filePath,
      ], { maxBuffer: 2 * 1024 * 1024 });

      const probeData = JSON.parse(probeOut || '{}');
      const formatDuration = parseFloat(probeData.format?.duration || '0');
      const audioStream = probeData.streams?.find((s: any) => s.codec_type === 'audio');
      const streamDuration = parseFloat(audioStream?.duration || formatDuration.toString() || '0');
      const sampleRate = audioStream?.sample_rate || 'unknown';
      const channels = audioStream?.channels || 0;
      const bitRate = parseInt(probeData.format?.bit_rate || '0', 10);

      let meanVolumeDb: number | null = null;
      let maxVolumeDb: number | null = null;
      try {
        const res = await execFileAsync('ffmpeg', [
          '-v', 'info',
          '-i', filePath,
          '-af', 'volumedetect',
          '-f', 'null',
          '-',
        ], { maxBuffer: 4 * 1024 * 1024 });
        const stderr = (res.stderr || '') + (res.stdout || '');
        const meanMatch = stderr.match(/mean_volume:\s*([-\d.]+)\s*dB/);
        const maxMatch = stderr.match(/max_volume:\s*([-\d.]+)\s*dB/);
        if (meanMatch) meanVolumeDb = parseFloat(meanMatch[1]);
        if (maxMatch) maxVolumeDb = parseFloat(maxMatch[1]);
      } catch (volErr: any) {
        const stderr = volErr?.stderr || '';
        const meanMatch = stderr.match(/mean_volume:\s*([-\d.]+)\s*dB/);
        const maxMatch = stderr.match(/max_volume:\s*([-\d.]+)\s*dB/);
        if (meanMatch) meanVolumeDb = parseFloat(meanMatch[1]);
        if (maxMatch) maxVolumeDb = parseFloat(maxMatch[1]);
      }

      const ratio = expectedWallDurationSec && expectedWallDurationSec > 0
        ? streamDuration / expectedWallDurationSec
        : 1;

      this._logger.info(
        `[QualityControl]: Audio QC probe: fileDuration=${formatDuration.toFixed(2)}s, streamDuration=${streamDuration.toFixed(2)}s, expectedWall=${expectedWallDurationSec ? expectedWallDurationSec.toFixed(2) + 's' : 'N/A'}, ratio=${(ratio * 100).toFixed(2)}%, codec=${audioStream?.codec_name || 'none'}, sr=${sampleRate}, ch=${channels}, bitrate=${bitRate}, meanVol=${meanVolumeDb ?? 'N/A'}dB, maxVol=${maxVolumeDb ?? 'N/A'}dB`
      );

      const issues: string[] = [];
      if (!audioStream || !Number.isFinite(streamDuration) || streamDuration <= 0) {
        issues.push(`No valid audio stream (duration=${streamDuration}s)`);
      }
      if (expectedWallDurationSec && expectedWallDurationSec >= 30) {
        if (ratio < 0.90 || ratio > 1.05) {
          issues.push(`Duration mismatch: ${(ratio * 100).toFixed(1)}% (${streamDuration.toFixed(1)}s vs wall ${expectedWallDurationSec.toFixed(1)}s)`);
        }
        if (maxVolumeDb !== null && maxVolumeDb < -65) {
          issues.push(`Audio appears completely silent (maxVol=${maxVolumeDb}dB, meanVol=${meanVolumeDb}dB)`);
        }
      }

      if (issues.length > 0) {
        const detail = issues.join(' | ');
        this._logger.error(`[QualityControl]: Audio anomaly detected! ${detail}`);
        await this.sendQualityControlTelegramAlert(detail);
      }
    } catch (qcErr) {
      this._logger.warn('[QualityControl]: Audio QC probe failed:', qcErr);
    }
  }

  private async ensureWebmDurationMetadata(filePath: string): Promise<void> {
    if (this.fileExtension !== '.webm') return;

    if (!this.recordingDuration) {
      this._logger.warn('Skipping WebM duration metadata patch because recording duration is unknown.', { filePath });
      return;
    }

    this._logger.info('Patching WebM recording duration metadata...', {
      filePath,
      duration: this.recordingDuration,
    });

    try {
      await writeWebmDurationMetadata(filePath, this.recordingDuration);
      this._logger.info('Patched WebM recording duration metadata.', { filePath });
    } catch (err) {
      this._logger.warn('Unable to patch WebM recording duration metadata; continuing with duration field only.', {
        filePath,
        error: err,
      });
    }
  }

  private async getMediaDuration(filePath: string): Promise<number | undefined> {
    try {
      const { stdout } = await execFileAsync('ffprobe', [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        filePath,
      ], { maxBuffer: 1024 * 1024 });

      const duration = Number.parseFloat(stdout.trim());
      if (!Number.isFinite(duration) || duration <= 0) return undefined;
      return Math.round(duration);
    } catch (err) {
      this._logger.warn('Unable to determine recording duration with ffprobe', { filePath, error: err });
      return undefined;
    }
  }

  private async finalizeDiskWriting() {
    const finalizeStartedAtMs = Date.now();
    try {
      await this.waitForWritingFlag();

      // Check if the queue is empty
      if (this.queue.length > 0) {
        // Final attempt to finish the disk write
        await this.writeWithRetries();
      }
      for (const [trackIndex, entry] of Array.from(this.webrtcTrackStreams.entries())) {
        if (entry.queue.length > 0 && !entry.writing) {
          await this.writeWebRTCTrackQueue(trackIndex, entry);
        }
      }

      const mixedWebRTCWav = await this.buildMixedWebRTCAudioFile();

      if (this._recordingMode === 'audio') {
        // Defensive fallback: check for audio files on disk if this.audioFilePath wasn't set or is missing
        if (!this.audioFilePath || !fs.existsSync(this.audioFilePath) || fs.statSync(this.audioFilePath).size === 0) {
          const baseNoExt = DiskUploader.getFilePath(this._userId, this._tempFileId, '');
          const possibleFallbacks = [
            `${baseNoExt}.audio.wav`,
            `${baseNoExt}.audio.part0.wav`,
            `${baseNoExt}.audio.aac`,
            `${baseNoExt}.audio.part0.aac`,
          ];
          for (const fallback of possibleFallbacks) {
            if (fs.existsSync(fallback) && fs.statSync(fallback).size > 0) {
              this.audioFilePath = fallback;
              this._logger.info('[DiskUploader]: Auto-detected fallback PulseAudio recording file for audio-only mode:', fallback);
              break;
            }
          }
        }

        const webmPath = DiskUploader.getFilePath(this._userId, this._tempFileId, '.webm');
        const mp4Path = DiskUploader.getFilePath(this._userId, this._tempFileId, '.mp4');
        const hasMixedWebRTC = Boolean(mixedWebRTCWav && fs.existsSync(mixedWebRTCWav) && fs.statSync(mixedWebRTCWav).size > 0);
        const hasWebmAudio = fs.existsSync(webmPath) && fs.statSync(webmPath).size > 0;
        const hasMp4Audio = fs.existsSync(mp4Path) && fs.statSync(mp4Path).size > 0;
        const hasExternalAudio = Boolean(this.audioFilePath && fs.existsSync(this.audioFilePath) && fs.statSync(this.audioFilePath).size > 0);

        let inputPath: string | null = null;
        if (hasMixedWebRTC) {
          inputPath = mixedWebRTCWav!;
          this._logger.info('[DiskUploader]: Audio-only mode using mixed direct WebRTC WAV:', mixedWebRTCWav);
        } else if (hasWebmAudio) {
          inputPath = webmPath;
          this._logger.info('[DiskUploader]: Audio-only mode using browser tab audio WebM:', webmPath);
        } else if (hasMp4Audio) {
          inputPath = mp4Path;
          this._logger.info('[DiskUploader]: Audio-only mode using browser tab audio MP4:', mp4Path);
        } else if (hasExternalAudio) {
          inputPath = this.audioFilePath!;
          this._logger.info('[DiskUploader]: Audio-only mode using PulseAudio fallback audio:', this.audioFilePath);
        }

        const outputPath = DiskUploader.getFilePath(this._userId, this._tempFileId, '.mp3');
        if (inputPath && fs.existsSync(inputPath)) {
          this._logger.info('Converting audio recording to MP3 format (192k stereo)...', { inputPath, outputPath });
          try {
            await execFileAsync('ffmpeg', [
              '-y',
              '-i', inputPath,
              '-vn',
              '-ac', '2',
              '-c:a', 'libmp3lame',
              '-b:a', '192k',
              '-ar', '48000',
              outputPath,
            ], { maxBuffer: 10 * 1024 * 1024 });
            if (fs.existsSync(outputPath)) {
              await fs.promises.unlink(inputPath).catch(() => {});
              if (this.audioFilePath && fs.existsSync(this.audioFilePath)) {
                await fs.promises.unlink(this.audioFilePath).catch(() => {});
              }
              await this.deleteWebRTCTempFilesAsync();
              if (hasWebmAudio && fs.existsSync(webmPath)) {
                await fs.promises.unlink(webmPath).catch(() => {});
              }
              this.fileExtension = '.mp3';
              this.contentType = 'audio/mpeg' as ContentType;
            }
          } catch (audioErr) {
            this._logger.warn('Failed to convert audio to MP3, keeping original audio:', audioErr);
          }
        }
      } else {
        const filePath = DiskUploader.getFilePath(this._userId, this._tempFileId, this.fileExtension);
        await this.ensureRequestedContainer(filePath, mixedWebRTCWav);
        await this.ensureWebmDurationMetadata(filePath);
        await this.deleteWebRTCTempFilesAsync();
      }

      const activeFilePath = DiskUploader.getFilePath(this._userId, this._tempFileId, this.fileExtension);

      const expectedWallDurationSec = this._recordingStartedAt
        ? Math.max(0, (finalizeStartedAtMs - this._recordingStartedAt.getTime() - this._pausedDurationMs) / 1000)
        : this.recordingDuration;

      if (this._recordingMode === 'audio') {
        await this.runAudioQualityControl(activeFilePath, expectedWallDurationSec);
      }

      if (!this.recordingDuration && this.firstChunkReceivedAt) {
        const elapsedSeconds = Math.round((Date.now() - this.firstChunkReceivedAt) / 1000);
        if (elapsedSeconds > 0) {
          this.recordingDuration = elapsedSeconds;
          this._logger.info('Recording duration estimated from chunk receive time', {
            duration: this.recordingDuration,
            userId: this._userId,
            teamId: this._teamId,
          });
        }
      }

      const probedDuration = await this.getMediaDuration(activeFilePath);
      if (typeof probedDuration === 'number') {
        this.recordingDuration = probedDuration;
      }

      return true;
    } catch(err) {
      this._logger.info('Critical: Failed to finalise temp file write...', this._userId, err);
      return false;
    }
  }

  private async uploadRecordingToScreenApp(): Promise<boolean> {
    this._logger.info('Uploading recording to screenapp...');
    let attempt = 0;
    let success = false;
    do {
      try {
        this.diskWriteSuccess.flush();

        await this.processRecordingUpload();
        success = true;
      } catch (err) {
        if (isNoSuchUploadError(err, this._userId, this._logger)) {
          attempt += 1;
          this._logger.info('Processing NoSuchUpload error...', this._userId);
          if (attempt >= this.MAX_FILE_UPLOAD_RETRIES) {
            throw err;
          }
          this._logger.info('NoSuchUpload detected, restarting upload session...', this._userId);
        } else {
          throw err;
        }
      }
    } while (!success);

    return success;
  }

  private async uploadRecordingToObjectStorage(): Promise<boolean> {
    const provider = getStorageProvider();
    this._logger.info(`Uploading recording to object storage using provider: ${provider.name}...`);

    const filePath = DiskUploader.getFilePath(this._userId, this._tempFileId, this.fileExtension);
    const chunkSize = this.UPLOAD_CHUNK_SIZE;

    // Compose key to preserve existing S3 layout for parity
    const fileName = fileNameTemplate(this._namePrefix, getTimeString(this._timezone, this._logger, this._startTime));
    const key = `meeting-bot/${this._userId}/${fileName}${this.fileExtension}`;

    // Validate provider configuration before attempting upload
    provider.validateConfig();

    const maxAttempts = 2;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        this._logger.info(`Object storage upload attempt ${attempt} of ${maxAttempts} via ${provider.name}.`);
        const startedAt = Date.now();
        const uploadSuccess = await provider.uploadFile({
          filePath,
          key,
          contentType: this.contentType,
          metadata: this.getObjectStorageMetadata(),
          logger: this._logger,
          partSize: chunkSize,
          concurrency: 4,
        });

        if (!uploadSuccess) {
          throw new Error(`Failed to upload recording to ${provider.name}`);
        }
        const durationMs = Date.now() - startedAt;
        this._logger.info(`Object storage upload success via ${provider.name}. Duration: ${durationMs} ms, Size: unknown (streamed). Key: ${key}`);

        // Build blobUrl + storage details for notifications
        try {
          if (provider.name === 's3') {
            const s3cfg = config.s3CompatibleStorage;
            const uploadCfg = {
              endpoint: s3cfg.endpoint,
              region: s3cfg.region!,
              bucket: s3cfg.bucket!,
              forcePathStyle: !!s3cfg.forcePathStyle,
            };
            this.lastUploadedBlobUrl = this.buildS3CompatibleUrl(uploadCfg, key);
            this.lastStorageDetails = {
              provider: 's3',
              bucket: s3cfg.bucket,
              key,
              region: s3cfg.region,
              endpoint: s3cfg.endpoint,
              forcePathStyle: !!s3cfg.forcePathStyle,
              url: this.lastUploadedBlobUrl,
              duration: this.recordingDuration,
            };
          } else if (provider.name === 'azure') {
            let url: string | undefined;
            if (typeof (provider as any).getSignedUrl === 'function') {
              try {
                url = await (provider as any).getSignedUrl(key, { expiresInSeconds: config.azureBlobStorage.signedUrlTtlSeconds });
              } catch (e) {
                this._logger.error('Failed to generate SAS URL for Azure blob. Notification payload will not include an unsigned Azure URL.', e as any);
              }
            } else {
              this._logger.error('Azure storage provider does not support SAS URL generation. Notification payload will not include an Azure URL.');
            }
            this.lastUploadedBlobUrl = url;
            this.lastStorageDetails = {
              provider: 'azure',
              accountName: config.azureBlobStorage.accountName,
              container: config.azureBlobStorage.container,
              key,
              url: this.lastUploadedBlobUrl,
              signedUrlTtlSeconds: config.azureBlobStorage.signedUrlTtlSeconds,
              blobPrefix: config.azureBlobStorage.blobPrefix,
              duration: this.recordingDuration,
            };
          } else if (provider.name === 'drive') {
            const driveUrl = (provider as any).lastUploadedWebLink || (typeof (provider as any).getSignedUrl === 'function' ? await (provider as any).getSignedUrl(key) : undefined);
            this.lastUploadedBlobUrl = driveUrl;
            this.lastStorageDetails = {
              provider: 'drive',
              key,
              url: this.lastUploadedBlobUrl,
              duration: this.recordingDuration,
            };
          }
        } catch (metaErr) {
          this._logger.warn('Unable to compute storage metadata/url for notification', metaErr as any);
        }
        return true;
      } catch (err) {
        if (attempt >= maxAttempts) {
          this._logger.error(`Permanently failed to upload recording to object storage (${provider.name}) after ${maxAttempts} attempts`, err);
          throw err;
        } else {
          this._logger.error(`Failed to upload recording to object storage (${provider.name}) attempt ${attempt} of ${maxAttempts}`, err);
          const delay = this.RETRY_UPLOAD_DELAY_BASE_MS * Math.pow(2, attempt);
          await this.delayPromise(delay);
        }
      }
    }

    return false;
  }

  private buildS3CompatibleUrl(uploadConfig: { endpoint?: string; region: string; bucket: string; forcePathStyle: boolean; }, key: string): string | undefined {
    try {
      const safeKey = encodeURI(key);
      if (uploadConfig.endpoint) {
        const ep = uploadConfig.endpoint.replace(/\/$/, '');
        if (uploadConfig.forcePathStyle) {
          return `${ep}/${uploadConfig.bucket}/${safeKey}`;
        }
        // Virtual-hosted-style with custom endpoint
        const url = new URL(ep);
        // Prepend bucket as subdomain if possible
        return `${url.protocol}//${uploadConfig.bucket}.${url.host}/${safeKey}`;
      }
      // Default AWS endpoint pattern
      return `https://${uploadConfig.bucket}.s3.${uploadConfig.region}.amazonaws.com/${safeKey}`;
    } catch {
      return undefined;
    }
  }

  private getObjectStorageMetadata(): Record<string, string> | undefined {
    const metadata: Record<string, string> = {
      contentType: this.contentType,
      uploaderType: config.uploaderType,
    };

    if (typeof this.recordingDuration === 'number' && Number.isFinite(this.recordingDuration) && this.recordingDuration > 0) {
      const duration = String(Math.round(this.recordingDuration));
      metadata.duration = duration;
      metadata.durationSeconds = duration;
      metadata.recordingDurationSeconds = duration;
    }

    if (this.userTokens) {
      metadata.userTokens = typeof this.userTokens === 'string' ? this.userTokens : JSON.stringify(this.userTokens);
    }
    if (this.driveFolderName) {
      metadata.driveFolderName = this.driveFolderName;
    }
    if (this.dedupGroupId) {
      metadata.dedupGroupId = this.dedupGroupId;
    }
    if (this._recordingMode) {
      metadata.recordingMode = this._recordingMode;
    }

    return metadata;
  }

  public async uploadRecordingToRemoteStorage(options?: { forceUpload?: boolean }) {
    try {
      if (this._isDiscarded) {
        this._logger.info('Recording upload skipped because it was discarded by user.', this._userId);
        return false;
      }

      if (typeof options?.forceUpload === 'boolean') {
        this.forceUpload = options.forceUpload;
      }

      if (this._recordingMode === 'transcript_only') {
        this._logger.info('Transcript-only mode active. Skipping media upload and processing transcript upload...');
        let uploadResult = false;
        if (config.uploaderType === 's3') {
          uploadResult = await this.uploadRecordingToObjectStorage();
        }
        await this.deleteTempFileAsync();
        if (uploadResult) {
          try {
            const payload: RecordingCompletedPayload = {
              recordingId: this._botId ?? this.lastRecordingId ?? this._tempFileId,
              meetingLink: this._meetingLink,
              status: 'completed',
              blobUrl: this.lastUploadedBlobUrl,
              timestamp: new Date().toISOString(),
              metadata: {
                userId: this._userId,
                teamId: this._teamId,
                botId: this._botId,
                contentType: 'text/plain',
                uploaderType: config.uploaderType,
                duration: this.recordingDuration || 0,
                storage: this.lastStorageDetails,
                namePrefix: this._namePrefix,
                transcriptText: this.lastTranscriptContent,
                userTokens: this.userTokens ? (typeof this.userTokens === 'string' ? this.userTokens : JSON.stringify(this.userTokens)) : undefined,
                driveFolderName: this.driveFolderName,
                dedupGroupId: this.dedupGroupId,
                recordingMode: this._recordingMode,
                recordingStartedAt: this._recordingStartedAt ? this._recordingStartedAt.toISOString() : undefined,
              }
            };
            await notifyRecordingCompleted(payload, this._logger);
          } catch (notifErr) {
            this._logger.warn('Failed to send recording completion notification:', notifErr);
          }
        }
        return uploadResult;
      }

      if (!await this.tempFileExists()) {
        throw new Error(`Unable to access the temp recording file on disk: ${this._userId} ${this._botId}`);
      }

      const goodToGo = await this.finalizeDiskWriting();

      if (this.forceUpload) {
        this._logger.info('Force upload is enabled. Ignoring disk writing check results...', { goodToGo });
      } else if (!goodToGo) {
        throw new Error(`Unable to finalise the temp recording file: ${this._userId} ${this._botId}`);
      }

      // Verify that final file exists on disk after finalization
      const activeFinalPath = DiskUploader.getFilePath(this._userId, this._tempFileId, this.fileExtension);
      if (!fs.existsSync(activeFinalPath)) {
        throw new Error(`Final recording file missing on disk after finalization: ${activeFinalPath}`);
      }

      let uploadResult = false;
      // Upload recording to configured storage
      if (config.uploaderType === 'screenapp') {
        uploadResult = await this.uploadRecordingToScreenApp();
      } else if (config.uploaderType === 's3') {
        // Route to selected object storage provider (S3, Azure, or Drive) based on configuration
        uploadResult = await this.uploadRecordingToObjectStorage();
      } else {
        throw new Error(`Unsupported UPLOADER_TYPE configuration: ${config.uploaderType}`);
      }

      // Delete temp file after the upload is finished
      await this.deleteTempFileAsync();

      // Send optional notifications on success
      if (uploadResult) {
        try {
          const payload: RecordingCompletedPayload = {
            recordingId: this._botId ?? this.lastRecordingId ?? this._tempFileId,
            meetingLink: this._meetingLink,
            status: 'completed',
            blobUrl: this.lastUploadedBlobUrl,
            timestamp: new Date().toISOString(),
            metadata: {
              userId: this._userId,
              teamId: this._teamId,
              botId: this._botId,
              contentType: this.contentType,
              uploaderType: config.uploaderType,
              duration: this.recordingDuration,
              storage: this.lastStorageDetails,
              namePrefix: this._namePrefix,
              transcriptText: this.lastTranscriptContent,
              dedupGroupId: this.dedupGroupId,
              recordingStartedAt: this._recordingStartedAt ? this._recordingStartedAt.toISOString() : undefined,
            },
          };
          await notifyRecordingCompleted(payload, this._logger);
        } catch (notifyErr) {
          this._logger.warn('Recording completed notification failed', notifyErr as any);
        }
      }

      return uploadResult;
    } catch (err) {
      this._logger.info('Unable to upload recording to server...', { error: err, userId: this._userId, teamId: this._teamId });

      // Automatic transcript rescue: if media capture/upload failed but a transcript was captured,
      // preserve the transcript in PostgreSQL so the user never loses the meeting notes.
      if (this.lastTranscriptContent && this.lastTranscriptContent.trim().length > 0) {
        this._logger.info('[DiskUploader]: Media upload failed, rescuing captured transcript so meeting notes are preserved...', {
          userId: this._userId,
          botId: this._botId,
          transcriptLength: this.lastTranscriptContent.length,
        });
        try {
          const payload: RecordingCompletedPayload = {
            recordingId: this._botId ?? this.lastRecordingId ?? this._tempFileId,
            meetingLink: this._meetingLink,
            status: 'completed',
            blobUrl: this.lastUploadedBlobUrl,
            timestamp: new Date().toISOString(),
            metadata: {
              userId: this._userId,
              teamId: this._teamId,
              botId: this._botId,
              contentType: 'text/plain',
              uploaderType: config.uploaderType,
              duration: this.recordingDuration || 0,
              storage: this.lastStorageDetails,
              namePrefix: this._namePrefix,
              transcriptText: this.lastTranscriptContent,
              dedupGroupId: this.dedupGroupId,
              recordingMode: this._recordingMode,
              recordingStartedAt: this._recordingStartedAt ? this._recordingStartedAt.toISOString() : undefined,
            },
          };
          await notifyRecordingCompleted(payload, this._logger);
          await this.deleteTempFileAsync();
          return true;
        } catch (rescueErr) {
          this._logger.warn('[DiskUploader]: Failed to rescue transcript after media failure:', rescueErr);
        }
      }

      return false;
    }
  }
}

export default DiskUploader;
