export interface StartCaptureOptions {
  mode: 'video' | 'audio';
  includeMic: boolean;
  micDeviceId?: string;
  onChunk: (kind: 'main' | 'audio', index: number, blob: Blob) => void;
  onDisplayEnded: () => void;
}

export interface CaptureHandle {
  mainMimeType: string;
  audioMimeType?: string;
  hasDisplayAudio: boolean;
  hasMicAudio: boolean;
  setMicMuted: (muted: boolean) => void;
  getAudioLevel: () => number;
  pause: () => void;
  resume: () => void;
  stop: () => Promise<{ mainBlob: Blob; audioBlob: Blob | null; mainMimeType: string; audioMimeType?: string }>;
}

function pickSupportedMimeType(candidates: string[]): string {
  for (const mime of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

export interface AudioDeviceScanResult {
  devices: MediaDeviceInfo[];
  hasLabels: boolean;
  permissionState: 'granted' | 'prompt' | 'denied' | 'unknown';
}

export async function listAudioInputDevices(requestPermission = false): Promise<AudioDeviceScanResult> {
  if (!navigator.mediaDevices?.enumerateDevices) {
    return { devices: [], hasLabels: false, permissionState: 'unknown' };
  }

  let permissionState: 'granted' | 'prompt' | 'denied' | 'unknown' = 'unknown';
  try {
    if (navigator.permissions?.query) {
      const perm = await navigator.permissions.query({ name: 'microphone' as PermissionName });
      permissionState = perm.state;
    }
  } catch {
    // Browsers without permissions.query('microphone') support
  }

  let devices = (await navigator.mediaDevices.enumerateDevices()).filter(
    (d) => d.kind === 'audioinput'
  );
  let hasLabels = devices.some((d) => Boolean(d.label && d.label.trim().length > 0));

  // Chrome/Edge only expose real device labels and full hardware list after getUserMedia({ audio: true }) is allowed once
  if (!hasLabels && requestPermission && permissionState !== 'denied' && navigator.mediaDevices.getUserMedia) {
    try {
      const tempStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      tempStream.getTracks().forEach((t) => t.stop());
      permissionState = 'granted';
      devices = (await navigator.mediaDevices.enumerateDevices()).filter(
        (d) => d.kind === 'audioinput'
      );
      hasLabels = devices.some((d) => Boolean(d.label && d.label.trim().length > 0));
    } catch (err: any) {
      if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
        permissionState = 'denied';
      }
    }
  }

  return { devices, hasLabels, permissionState };
}

/**
 * Capture screen/tab audio + user microphone via Web Audio API mixer,
 * running a primary MediaRecorder plus a lightweight Opus audio-only recorder for fast AI transcription.
 */
export async function startBrowserCapture(options: StartCaptureOptions): Promise<CaptureHandle> {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    throw new Error('Tu navegador no soporta captura de pantalla/pestaña (getDisplayMedia).');
  }

  const displayStream = await navigator.mediaDevices.getDisplayMedia({
    video: options.mode === 'video'
      ? { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 24 } }
      : true,
    audio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    } as any,
  });

  // In audio-only backup mode, keep the user's selected tab audio and immediately stop the display video track
  if (options.mode === 'audio') {
    displayStream.getVideoTracks().forEach((t) => t.stop());
  }

  let micStream: MediaStream | null = null;
  if (options.includeMic) {
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: options.micDeviceId
          ? { deviceId: { exact: options.micDeviceId }, echoCancellation: true, noiseSuppression: true }
          : { echoCancellation: true, noiseSuppression: true },
        video: false,
      });
    } catch (micErr) {
      // Clean up display stream if microphone prompt fails or is blocked
      displayStream.getTracks().forEach((t) => t.stop());
      throw new Error('No se pudo acceder al micrófono. Revisa los permisos o desactiva el micrófono.');
    }
  }

  const displayAudioTracks = displayStream.getAudioTracks();
  const micAudioTracks = micStream ? micStream.getAudioTracks() : [];

  if (displayAudioTracks.length === 0 && micAudioTracks.length === 0) {
    displayStream.getTracks().forEach((t) => t.stop());
    micStream?.getTracks().forEach((t) => t.stop());
    throw new Error(
      'No se detectó ninguna fuente de audio. Al compartir la pestaña de Meet, asegúrate de activar "Compartir también el audio de la pestaña" o habilitar tu micrófono.'
    );
  }

  const audioCtx = new AudioContext({ sampleRate: 48000 });
  const destination = audioCtx.createMediaStreamDestination();
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 256;
  const levelData = new Uint8Array(analyser.frequencyBinCount);

  if (displayAudioTracks.length > 0) {
    const displayAudioStream = new MediaStream(displayAudioTracks);
    const displaySource = audioCtx.createMediaStreamSource(displayAudioStream);
    const displayGain = audioCtx.createGain();
    displayGain.gain.value = 1.0;
    displaySource.connect(displayGain);
    displayGain.connect(destination);
    displayGain.connect(analyser);
  }

  let micGain: GainNode | null = null;
  if (micAudioTracks.length > 0) {
    const micAudioStream = new MediaStream(micAudioTracks);
    const micSource = audioCtx.createMediaStreamSource(micAudioStream);
    micGain = audioCtx.createGain();
    micGain.gain.value = 1.0;
    micSource.connect(micGain);
    micGain.connect(destination);
    micGain.connect(analyser);
  }

  const mixedAudioTracks = destination.stream.getAudioTracks();
  const mainTracks: MediaStreamTrack[] =
    options.mode === 'video'
      ? [...displayStream.getVideoTracks(), ...mixedAudioTracks]
      : [...mixedAudioTracks];
  const mainStream = new MediaStream(mainTracks);

  const mainMimeType =
    options.mode === 'video'
      ? pickSupportedMimeType(['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'])
      : pickSupportedMimeType(['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']);

  const mainRecorder = new MediaRecorder(mainStream, {
    ...(mainMimeType ? { mimeType: mainMimeType } : {}),
    ...(options.mode === 'video'
      ? { videoBitsPerSecond: 1_200_000, audioBitsPerSecond: 96_000 }
      : { audioBitsPerSecond: 64_000 }),
  });

  const mainChunks: Blob[] = [];
  let mainChunkIndex = 0;
  mainRecorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) {
      mainChunks.push(ev.data);
      options.onChunk('main', mainChunkIndex++, ev.data);
    }
  };

  // In video mode, run a parallel lightweight Opus audio recorder (~20 MB/hour) for fast Gemini transcription
  let audioRecorder: MediaRecorder | null = null;
  let audioMimeType: string | undefined;
  const audioChunks: Blob[] = [];
  let audioChunkIndex = 0;

  if (options.mode === 'video' && mixedAudioTracks.length > 0) {
    audioMimeType = pickSupportedMimeType(['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']);
    const audioOnlyStream = new MediaStream(mixedAudioTracks);
    audioRecorder = new MediaRecorder(audioOnlyStream, {
      ...(audioMimeType ? { mimeType: audioMimeType } : {}),
      audioBitsPerSecond: 48_000,
    });
    audioRecorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        audioChunks.push(ev.data);
        options.onChunk('audio', audioChunkIndex++, ev.data);
      }
    };
  }

  // Trigger stop cleanly if the user clicks "Stop sharing" in Chrome's native banner
  const watchTrack = options.mode === 'video' ? displayStream.getVideoTracks()[0] : displayAudioTracks[0];
  let stopped = false;
  if (watchTrack) {
    watchTrack.onended = () => {
      if (!stopped) {
        options.onDisplayEnded();
      }
    };
  }

  mainRecorder.start(5000);
  audioRecorder?.start(5000);

  const stopRecorderPromise = (rec: MediaRecorder) =>
    new Promise<void>((resolve) => {
      if (rec.state === 'inactive') {
        resolve();
        return;
      }
      rec.onstop = () => resolve();
      rec.stop();
    });

  return {
    mainMimeType: mainRecorder.mimeType || mainMimeType || (options.mode === 'video' ? 'video/webm' : 'audio/webm'),
    audioMimeType: audioRecorder ? (audioRecorder.mimeType || audioMimeType || 'audio/webm') : undefined,
    hasDisplayAudio: displayAudioTracks.length > 0,
    hasMicAudio: micAudioTracks.length > 0,
    setMicMuted: (muted: boolean) => {
      if (micGain) {
        micGain.gain.value = muted ? 0 : 1;
      }
    },
    getAudioLevel: () => {
      analyser.getByteFrequencyData(levelData);
      let sum = 0;
      for (let i = 0; i < levelData.length; i++) {
        sum += levelData[i];
      }
      return Math.min(100, Math.round((sum / levelData.length / 255) * 180));
    },
    pause: () => {
      if (mainRecorder.state === 'recording') mainRecorder.pause();
      if (audioRecorder && audioRecorder.state === 'recording') audioRecorder.pause();
    },
    resume: () => {
      if (mainRecorder.state === 'paused') mainRecorder.resume();
      if (audioRecorder && audioRecorder.state === 'paused') audioRecorder.resume();
    },
    stop: async () => {
      stopped = true;
      await Promise.all([
        stopRecorderPromise(mainRecorder),
        audioRecorder ? stopRecorderPromise(audioRecorder) : Promise.resolve(),
      ]);

      displayStream.getTracks().forEach((t) => t.stop());
      micStream?.getTracks().forEach((t) => t.stop());
      await audioCtx.close().catch(() => {});

      const resolvedMainMime = mainRecorder.mimeType || mainMimeType || 'video/webm';
      const resolvedAudioMime = audioRecorder ? (audioRecorder.mimeType || audioMimeType || 'audio/webm') : undefined;

      return {
        mainBlob: new Blob(mainChunks, { type: resolvedMainMime }),
        audioBlob: audioRecorder && audioChunks.length > 0
          ? new Blob(audioChunks, { type: resolvedAudioMime })
          : null,
        mainMimeType: resolvedMainMime,
        audioMimeType: resolvedAudioMime,
      };
    },
  };
}
