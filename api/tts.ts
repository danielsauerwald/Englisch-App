/**
 * Vercel Node.js Serverless Function: POST /api/tts
 * Synthesizes natural English/German WAV audio via Google's v1beta Interactions API.
 */

export const maxDuration = 30;

const TTS_MODEL_ID = 'gemini-3.8-flash-lite-tts';
const TTS_FALLBACK_MODEL_ID = 'gemini-3.8-flash-tts';
const GOOGLE_INTERACTIONS_URL =
  'https://generativelanguage.googleapis.com/v1beta/interactions';
const ENDPOINT_LABEL = 'REST (Interactions API v1beta) → /api/tts';
const ALLOWED_VOICES = ['Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede'] as const;
const ATTEMPT_TIMEOUT_MS = 9000;

interface SpeechRequestPayload {
  text?: string;
  voice?: string;
  language?: string;
  rate?: number;
  level?: string;
}

function jsonResponse(body: unknown, status: number, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-DriveEnglish-Backend': 'vercel-node',
      ...extraHeaders,
    },
  });
}

function extractAudioFromInteraction(data: any): { data: string; mimeType: string } | null {
  if (data?.output_audio?.data) {
    return {
      data: data.output_audio.data,
      mimeType: data.output_audio.mime_type || 'audio/wav',
    };
  }
  const steps = Array.isArray(data?.steps) ? data.steps : [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const content = Array.isArray(steps[i]?.content) ? steps[i].content : [];
    for (const part of content) {
      if (part?.type === 'audio' && typeof part?.data === 'string' && part.data) {
        return {
          data: part.data,
          mimeType: part.mime_type || 'audio/wav',
        };
      }
    }
  }
  return null;
}

export async function POST(request: Request): Promise<Response> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    const msg =
      'GEMINI_API_KEY fehlt auf dem Server. Bitte hinterlege GEMINI_API_KEY in den Vercel Environment Variables.';
    return jsonResponse(
      {
        error: msg,
        status: 500,
        code: 'AUTH',
        retryable: false,
        errorSource: 'server',
        endpoint: ENDPOINT_LABEL,
      },
      500
    );
  }

  let payload: SpeechRequestPayload;
  try {
    payload = (await request.json()) as SpeechRequestPayload;
  } catch {
    return jsonResponse(
      { error: 'Ungültiger JSON-Body.', status: 400, code: 'UNKNOWN', errorSource: 'server' },
      400
    );
  }

  const cleanText = payload.text?.trim();
  if (!cleanText) {
    return jsonResponse(
      {
        error: 'Kein Text für die Sprachausgabe vorhanden.',
        status: 400,
        code: 'UNKNOWN',
        errorSource: 'server',
      },
      400
    );
  }

  const voice = (ALLOWED_VOICES as readonly string[]).includes(payload.voice || '')
    ? (payload.voice as string)
    : 'Kore';
  const language = payload.language || 'en-US';
  const rate = typeof payload.rate === 'number' ? payload.rate : 1.0;

  const paceDescriptor =
    rate <= 0.8
      ? 'slow, deliberate pace with clear pauses between sentences'
      : rate <= 0.92 || payload.level === 'A2'
      ? 'calm, unhurried pace with crisp articulation and brief pauses between sentences'
      : rate >= 1.15
      ? 'lively, fluent pace with clear pronunciation'
      : 'natural, clear pace with crisp articulation and brief pauses between sentences';

  const style = language.startsWith('de')
    ? `Friendly, clear German voice coach speaking at a ${paceDescriptor}.`
    : `Warm, natural English tutor for car hands-free practice speaking with clear pronunciation, crisp articulation, and ${paceDescriptor}.`;

  const plan = [TTS_MODEL_ID, TTS_FALLBACK_MODEL_ID];
  const attempts: Array<{ role: 'Primary' | 'Fallback'; model: string; status: number; errorCode: string }> = [];
  let lastStatus = 503;
  let lastBody = '';

  for (let i = 0; i < plan.length; i++) {
    const model = plan[i];
    const role: 'Primary' | 'Fallback' = i === 0 ? 'Primary' : 'Fallback';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ATTEMPT_TIMEOUT_MS);

    try {
      const res = await fetch(GOOGLE_INTERACTIONS_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
          'User-Agent': 'aistudio-build',
        },
        body: JSON.stringify({
          model,
          input: [
            {
              type: 'text',
              text: cleanText,
              annotations: [{ type: 'speech_metadata', style }],
            },
          ],
          response_format: { type: 'audio' },
          generation_config: {
            speech_config: [{ language, voice }],
          },
          store: false,
        }),
        signal: ctrl.signal,
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        lastStatus = res.status;
        lastBody = errBody;
        attempts.push({
          role,
          model,
          status: res.status,
          errorCode: res.status === 429 ? 'RESOURCE_EXHAUSTED' : res.status === 404 ? 'NOT_FOUND' : 'UPSTREAM_ERROR',
        });
        console.error('[Google Gemini TTS Error] vercel /api/tts', {
          source: 'google',
          httpMethod: 'POST',
          requestUrl: GOOGLE_INTERACTIONS_URL,
          status: res.status,
          model,
          responseBody: errBody,
        });
        if (res.status === 404 || res.status === 400 || res.status === 401 || res.status === 403) {
          break;
        }
        continue;
      }

      const data = await res.json();
      const audio = extractAudioFromInteraction(data);
      if (!audio?.data) {
        lastStatus = 503;
        attempts.push({ role, model, status: 503, errorCode: 'EMPTY_AUDIO' });
        continue;
      }

      return jsonResponse(
        {
          audioBase64: audio.data,
          mimeType: audio.mimeType,
          voice,
          modelUsed: model,
        },
        200
      );
    } catch (err: any) {
      lastStatus = 504;
      lastBody = String(err?.message || err);
      attempts.push({ role, model, status: 504, errorCode: 'TIMEOUT' });
    } finally {
      clearTimeout(timer);
    }
  }

  return jsonResponse(
    {
      error: lastStatus === 404 ? `HTTP 404 (Google API): ${lastBody}` : 'Sprachausgabe vorübergehend ausgelastet',
      status: lastStatus,
      code: lastStatus === 404 ? 'NOT_FOUND' : 'OVERLOADED',
      retryable: lastStatus !== 404,
      attempts,
      modelsCalled: Array.from(new Set(attempts.map((a) => a.model))),
      endpoint: ENDPOINT_LABEL,
      errorSource: 'google',
      requestUrl: GOOGLE_INTERACTIONS_URL,
      httpMethod: 'POST',
      rawErrorBody: lastBody,
    },
    lastStatus
  );
}
