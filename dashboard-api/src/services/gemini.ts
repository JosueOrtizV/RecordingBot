import { normalizeMediaMimeType } from './driveUpload.js';

export const DEFAULT_MINUTES_PROMPT = `Eres un asistente experto en análisis y síntesis de reuniones de trabajo y proyectos.
A partir de la siguiente transcripción de una reunión, genera una minuta profesional, clara, exhaustiva y bien organizada en formato Markdown.

La minuta debe contener la siguiente estructura:

# 📋 Minuta de Reunión: {{TITLE}}

## 🎯 Resumen Ejecutivo
Un resumen ejecutivo de alto nivel (1 a 2 párrafos) que sintetice el propósito central de la reunión y las conclusiones principales.

## 👥 Participantes e Intervenciones
- Lista de los participantes identificados y su aporte o rol en la sesión.

## 📌 Temas Tratados y Puntos Clave
Detalla los temas discutidos organizados con subtítulos claros, incluyendo contexto y puntos relevantes expresados por los participantes.

## ✅ Decisiones Tomadas
Enumera con precisión cada una de las decisiones o acuerdos a los que se llegó.

## 🚀 Acciones y Compromisos (Action Items)
| Tarea / Acción | Responsable | Fecha / Plazo | Prioridad |
| --- | --- | --- | --- |

## ❓ Puntos Abiertos y Seguimiento
Lista de temas diferidos para próximas sesiones o pendientes sin resolver.

---
*Reglas de estilo:*
- Escribe completamente en español profesional y con excelente redacción.
- Usa formato Markdown limpio con negritas, viñetas y tablas legibles.
- Sé fidedigno a la transcripción: no inventes acuerdos, compromisos o participantes que no existan en la conversación.`;

export interface GenerateMinutesOptions {
  transcript: string;
  meetingTitle?: string;
  customPrompt?: string;
  apiKey?: string;
  model?: string;
}

export interface TranscribeMediaOptions {
  totalBytes: number;
  mimeType: string;
  displayName: string;
  meetingTitle?: string;
  readChunk: (startByte: number, endByte: number) => Promise<Buffer>;
  apiKey?: string;
  model?: string;
}

// High-quota models in Gemini free tier: 15 RPM, 500 RPD, 250K TPM
const HIGH_QUOTA_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
];

// Fallback models in Gemini free tier: 5 RPM, 20 RPD, 250K TPM
// Used only when high-quota models are momentarily overloaded to avoid burning RPM/RPD
const FALLBACK_MODELS = [
  'gemini-3.5-flash',
  'gemini-3.8-flash',
  'gemini-3.7-flash',
];

const DEPRECATED_MODELS = new Set([
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-1.5-flash',
  'gemini-1.5-pro',
  'gemini-flash-latest',
]);

const GEMINI_CHUNK_SIZE = 8 * 1024 * 1024; // 8 MiB (Scotty resumable chunk granularity)

async function callGeminiWithFallback(opts: {
  parts: any[];
  generationConfig: Record<string, any>;
  timeoutMs: number;
  apiKey: string;
  requestedModel?: string;
  actionLabel: string;
}): Promise<string> {
  const { parts, generationConfig, timeoutMs, apiKey, requestedModel, actionLabel } = opts;

  const preferredModel = (requestedModel && !DEPRECATED_MODELS.has(requestedModel))
    ? requestedModel
    : 'gemini-3.5-flash-lite';

  const modelsToTry = [
    preferredModel,
    ...HIGH_QUOTA_MODELS.filter((m) => m !== preferredModel),
    ...FALLBACK_MODELS.filter((m) => m !== preferredModel),
  ];

  let lastError: Error | null = null;

  for (const model of modelsToTry) {
    const isHighQuota = HIGH_QUOTA_MODELS.includes(model);
    const maxAttempts = isHighQuota ? 2 : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts }],
            generationConfig,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (!response.ok) {
          const errorText = await response.text();
          let parsedMessage = errorText;
          try {
            const errJson = JSON.parse(errorText);
            parsedMessage = errJson.error?.message || errorText;
          } catch {}

          console.warn(`[Gemini:${actionLabel}] Model ${model} (attempt ${attempt}/${maxAttempts}) HTTP ${response.status}: ${parsedMessage}`);
          lastError = new Error(`Error en modelo ${model} (${response.status}): ${parsedMessage}`);

          if (response.status === 429 || response.status === 503) {
            if (attempt < maxAttempts) {
              await new Promise((resolve) => setTimeout(resolve, 2500));
              continue;
            }
            await new Promise((resolve) => setTimeout(resolve, 2000));
          }
          break;
        }

        const data: any = await response.json();
        const candidate = data.candidates?.[0];
        const finishReason = candidate?.finishReason;
        const responseParts: any[] = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
        const generatedText = responseParts
          .filter((p) => !p?.thought && typeof p?.text === 'string')
          .map((p) => p.text)
          .join('')
          .trim();

        if (!generatedText) {
          console.warn(`[Gemini:${actionLabel}] Model ${model} returned empty text (finishReason=${finishReason})`);
          lastError = new Error(`Modelo ${model} devolvió respuesta vacía (${finishReason || 'unknown'})`);
          continue;
        }

        if (finishReason && finishReason !== 'STOP') {
          console.warn(
            `[Gemini:${actionLabel}] Model ${model} stopped with finishReason=${finishReason} (chars=${generatedText.length}); trying next model...`
          );
          lastError = new Error(`Modelo ${model} truncó la respuesta (${finishReason})`);
          continue;
        }

        return generatedText;
      } catch (err: any) {
        console.warn(`[Gemini:${actionLabel}] Exception calling model ${model} (attempt ${attempt}/${maxAttempts}):`, err.message);
        lastError = err;
        if (attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }
      }
    }
  }

  if (lastError && (lastError.message.includes('429') || lastError.message.includes('503'))) {
    throw new Error(
      'Los servidores de Gemini están experimentando alta demanda momentánea o alcanzaron el límite de solicitudes por minuto de la capa gratuita. Por favor, espera unos segundos e inténtalo de nuevo.'
    );
  }

  throw lastError || new Error(`No se pudo completar ${actionLabel} con ninguno de los modelos de Gemini disponibles.`);
}

/**
 * Call the Google Gemini API to generate structured meeting minutes from a transcript.
 */
export async function generateMeetingMinutes(options: GenerateMinutesOptions): Promise<string> {
  const { transcript, meetingTitle = 'Reunión', customPrompt, apiKey } = options;

  const key = apiKey || process.env.GEMINI_API_KEY;
  if (!key) {
    throw new Error('No se ha configurado la API Key de Gemini (GEMINI_API_KEY).');
  }

  if (!transcript || transcript.trim().length === 0) {
    throw new Error('La transcripción está vacía. No es posible generar una minuta.');
  }

  const cleanedTranscript = transcript
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const basePrompt = (customPrompt && customPrompt.trim().length > 0)
    ? customPrompt.replace(/\{\{TITLE\}\}/g, meetingTitle)
    : DEFAULT_MINUTES_PROMPT.replace(/\{\{TITLE\}\}/g, meetingTitle);

  const fullPrompt = `${basePrompt}

=====================================================
TRANSCRIPCIÓN DE LA REUNIÓN: ${meetingTitle}
=====================================================

${cleanedTranscript}
`;

  return await callGeminiWithFallback({
    parts: [{ text: fullPrompt }],
    generationConfig: {
      temperature: 0.2,
      topP: 0.95,
      maxOutputTokens: 16384,
    },
    timeoutMs: 90000,
    apiKey: key,
    requestedModel: options.model || process.env.GEMINI_MODEL,
    actionLabel: 'Minutes',
  });
}

/**
 * Upload an audio/video file in 8 MiB chunks to Gemini Files API, wait for ACTIVE state,
 * transcribe with [MM:SS] Speaker: text format compatible with TranscriptView, and delete remote file.
 */
export async function transcribeMediaWithGemini(options: TranscribeMediaOptions): Promise<string> {
  const key = options.apiKey || process.env.GEMINI_API_KEY;
  if (!key) {
    throw new Error('No se ha configurado la API Key de Gemini (GEMINI_API_KEY).');
  }

  if (!options.totalBytes || options.totalBytes <= 0) {
    throw new Error('El archivo multimedia está vacío y no puede transcribirse.');
  }

  const cleanMime = normalizeMediaMimeType(options.mimeType, options.displayName);

  // 1. Start Gemini Files API resumable upload session
  const startRes = await fetch('https://generativelanguage.googleapis.com/upload/v1beta/files', {
    method: 'POST',
    headers: {
      'x-goog-api-key': key,
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(options.totalBytes),
      'X-Goog-Upload-Header-Content-Type': cleanMime,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file: { display_name: options.displayName.slice(0, 120) } }),
    signal: AbortSignal.timeout(30000),
  });

  if (!startRes.ok) {
    const errText = await startRes.text().catch(() => startRes.statusText);
    throw new Error(`Error iniciando subida a Gemini Files API (${startRes.status}): ${errText}`);
  }

  const uploadUrl = startRes.headers.get('x-goog-upload-url');
  if (!uploadUrl) {
    throw new Error('Gemini Files API no devolvió x-goog-upload-url.');
  }

  // 2. Upload file in 8 MiB chunks without holding entire file in memory
  let uploadedFile: { uri?: string; name?: string; mimeType?: string; state?: string } | null = null;
  let offset = 0;

  while (offset < options.totalBytes) {
    const endByte = Math.min(offset + GEMINI_CHUNK_SIZE - 1, options.totalBytes - 1);
    const chunk = await options.readChunk(offset, endByte);
    const isFinal = endByte >= options.totalBytes - 1;
    const command = isFinal ? 'upload, finalize' : 'upload';

    const chunkRes = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Length': String(chunk.length),
        'X-Goog-Upload-Offset': String(offset),
        'X-Goog-Upload-Command': command,
      },
      body: new Uint8Array(chunk),
      signal: AbortSignal.timeout(120000),
    });

    if (!chunkRes.ok) {
      const errText = await chunkRes.text().catch(() => chunkRes.statusText);
      throw new Error(`Error subiendo bloque a Gemini Files API (${chunkRes.status}): ${errText}`);
    }

    if (isFinal) {
      const json: any = await chunkRes.json().catch(() => ({}));
      uploadedFile = json.file || json;
    }

    offset = endByte + 1;
  }

  if (!uploadedFile?.uri || !uploadedFile?.name) {
    throw new Error('Gemini Files API no devolvió uri/name tras finalizar la subida.');
  }

  const fileName = uploadedFile.name;
  const fileUri = uploadedFile.uri;
  const effectiveMime = uploadedFile.mimeType || cleanMime;

  try {
    // 3. Wait until file becomes ACTIVE
    let state = uploadedFile.state || 'PROCESSING';
    const maxWaitMs = 240000;
    const startWait = Date.now();

    while (state === 'PROCESSING') {
      if (Date.now() - startWait > maxWaitMs) {
        throw new Error('Tiempo de espera agotado esperando procesamiento de archivo en Gemini Files API.');
      }
      await new Promise((r) => setTimeout(r, 3000));
      const statusRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/${fileName}?key=${key}`, {
        signal: AbortSignal.timeout(15000),
      });
      if (!statusRes.ok) {
        throw new Error(`Error consultando estado del archivo en Gemini (${statusRes.status})`);
      }
      const statusData: any = await statusRes.json();
      state = statusData.state || 'ACTIVE';
      if (state === 'FAILED') {
        throw new Error('Gemini Files API reportó FAILED al procesar el archivo multimedia.');
      }
    }

    // 4. Transcribe in Spanish with relative [MM:SS] timestamps so TranscriptView can seek cleanly
    const titleHint = options.meetingTitle ? ` de la reunión "${options.meetingTitle}"` : '';
    const transcriptPrompt = `Transcribe fielmente y por completo todo el audio${titleHint}.

REGLAS ESTRICTAS DE FORMATO:
1. Idioma principal: español (conserva términos técnicos en inglés si se pronuncian así).
2. Cada intervención debe comenzar en una línea nueva con el formato EXACTO:
   [MM:SS] Hablante: texto transcrito
   Usa siempre minutos totales y segundos desde el inicio del archivo (por ejemplo [00:05], [14:32], [72:10]; NUNCA uses HH:MM:SS).
3. Identifica y diferencia a los hablantes de forma consistente (por ejemplo "Participante 1", "Participante 2", o su nombre real si se menciona claramente en la conversación).
4. Agrupa frases continuas del mismo hablante en un bloque claro sin inventar contenido ni resumir.
5. Si hay silencios largos, simplemente salta al siguiente timestamp donde haya voz.
6. Devuelve ÚNICAMENTE las líneas de transcripción, sin introducción ni comentarios adicionales.`;

    const transcriptText = await callGeminiWithFallback({
      parts: [
        { file_data: { mime_type: effectiveMime, file_uri: fileUri } },
        { text: transcriptPrompt },
      ],
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: 65536,
      },
      timeoutMs: 240000,
      apiKey: key,
      requestedModel: options.model || process.env.GEMINI_MODEL,
      actionLabel: 'Transcription',
    });

    const header = `=====================================================\nTRANSCRIPCIÓN: ${options.meetingTitle || 'Grabación Local'}\n=====================================================\n\n`;
    return `${header}${transcriptText.trim()}`;
  } finally {
    // 5. Clean up remote temporary file on Gemini
    try {
      await fetch(`https://generativelanguage.googleapis.com/v1beta/${fileName}?key=${key}`, {
        method: 'DELETE',
        signal: AbortSignal.timeout(10000),
      });
    } catch (cleanupErr) {
      console.warn(`[Gemini:Transcription] Failed to delete remote file ${fileName}:`, cleanupErr);
    }
  }
}
