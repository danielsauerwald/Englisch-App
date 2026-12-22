/**
 * Vercel Node.js Serverless Function: POST /api/tts
 * Synthesizes natural English/German audio via Google's v1beta Interactions API.
 * Supports both ultra-low-latency streaming raw PCM (stream: true -> SSE audio chunks)
 * and unary WAV JSON fallback (stream: false / omitted).
 */

export const maxDuration = 30;

const TTS_MODEL_ID = 'gemini-3.8-flash-lite-tts';
const TTS_FALLBACK_MODEL_ID = 'gemini-3.8-flash-tts';
const GOOGLE_INTERACTIONS_URL =
  'https://generativelanguage.googleapis.com/v1beta/interactions';
const ENDPOINT_LABEL = 'REST (Interactions API v1beta) → /api/tts';
const ALLOWED_VOICES = ['Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede'] as const;
const FIRST_BYTE_TIMEOUT_MS = 6500;
const UNARY_TIMEOUT_MS = 7000;

interface SpeechRequestPayload {
  text?: string;
  voice?: string;
  language?: string;
  rate?: number;
  level?: string;
  stream?: boolean;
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

function buildStylePrompt(language: string, rate: number, level?: string): string {
  const pace =
    rate <= 0.8
      ? 'slow, clear pace'
      : rate <= 0.92 || level === 'A2'
      ? 'calm, clear pace'
      : rate >= 1.15
      ? 'lively, fluent pace'
      : 'natural, clear pace';

  return language.startsWith('de')
    ? `Clear, friendly German coach, ${pace}.`
    : `Warm, clear English coach, ${pace}.`;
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

function handleStreamingTts(
  request: Request,
  apiKey: string,
  cleanText: string,
  voice: string,
  language: string,
  style: string
): Response {
  const encoder = new TextEncoder();
  const plan = [TTS_MODEL_ID, TTS_FALLBACK_MODEL_ID];

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;

      const sendEvent = (eventName: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(
            encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`)
          );
        } catch {
          closed = true;
        }
      };

      const closeStream = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // ignore
        }
      };

      const attempts: Array<{ role: 'Primary' | 'Fallback'; model: string; status: number; errorCode: string }> = [];
      let lastStatus = 503;
      let lastBody = '';

      try {
        for (let i = 0; i < plan.length; i++) {
          if (request.signal.aborted || closed) {
            closeStream();
            return;
          }

          const model = plan[i];
          const role: 'Primary' | 'Fallback' = i === 0 ? 'Primary' : 'Fallback';
          const attemptAbort = new AbortController();
          let timedOut = false;
          let emittedAnyAudio = false;
          const startMs = Date.now();

          const onClientAbort = () => attemptAbort.abort();
          request.signal.addEventListener('abort', onClientAbort, { once: true });

          // Strict first-byte timeout; cleared once first audio chunk arrives
          let firstByteTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
            timedOut = true;
            attemptAbort.abort();
          }, FIRST_BYTE_TIMEOUT_MS);

          const clearFirstByteTimer = () => {
            if (firstByteTimer) {
              clearTimeout(firstByteTimer);
              firstByteTimer = null;
            }
          };

          try {
            const callUpstreamStream = (includeLanguage: boolean) =>
              fetch(GOOGLE_INTERACTIONS_URL, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Accept: 'text/event-stream',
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
                    speech_config: [includeLanguage ? { language, voice } : { voice }],
                  },
                  stream: true,
                  store: false,
                }),
                signal: attemptAbort.signal,
              });

            let upstreamRes = await callUpstreamStream(true);
            if (!upstreamRes.ok && upstreamRes.status === 400) {
              const probeErr = await upstreamRes.text().catch(() => '');
              console.warn('[Vercel /api/tts stream] HTTP 400 with language, retrying with auto language:', {
                language,
                model,
                probeErr: probeErr.slice(0, 200),
              });
              upstreamRes = await callUpstreamStream(false);
            }

            if (!upstreamRes.ok) {
              clearFirstByteTimer();
              const errBody = await upstreamRes.text().catch(() => '');
              lastStatus = upstreamRes.status;
              lastBody = errBody;
              attempts.push({
                role,
                model,
                status: upstreamRes.status,
                errorCode:
                  upstreamRes.status === 429
                    ? 'RESOURCE_EXHAUSTED'
                    : upstreamRes.status === 404
                    ? 'NOT_FOUND'
                    : 'UPSTREAM_ERROR',
              });
              console.error('[Google Gemini TTS Stream Error] vercel /api/tts', {
                status: upstreamRes.status,
                model,
                responseBody: errBody,
              });
              if (
                upstreamRes.status === 404 ||
                upstreamRes.status === 400 ||
                upstreamRes.status === 401 ||
                upstreamRes.status === 403
              ) {
                break;
              }
              continue;
            }

            if (!upstreamRes.body) {
              clearFirstByteTimer();
              attempts.push({ role, model, status: 503, errorCode: 'EMPTY_STREAM' });
              continue;
            }

            const reader = upstreamRes.body.getReader();
            const decoder = new TextDecoder('utf-8');
            let sseBuffer = '';

            const processBlock = (block: string) => {
              const lines = block.split(/\r?\n/);
              const dataLines: string[] = [];
              for (const line of lines) {
                if (line.startsWith('data:')) {
                  dataLines.push(line.slice(5).trim());
                }
              }
              if (dataLines.length === 0) return;
              const dataStr = dataLines.join('\n');
              if (dataStr === '[DONE]') return;
              let parsed: any;
              try {
                parsed = JSON.parse(dataStr);
              } catch {
                return;
              }

              if (
                parsed?.event_type === 'step.delta' &&
                parsed?.delta?.type === 'audio' &&
                typeof parsed?.delta?.data === 'string' &&
                parsed.delta.data.length > 0
              ) {
                if (!emittedAnyAudio) {
                  clearFirstByteTimer();
                  emittedAnyAudio = true;
                  console.info('[Vercel /api/tts stream] first audio chunk', {
                    model,
                    ttfaMs: Date.now() - startMs,
                  });
                }
                sendEvent('audio', {
                  pcmBase64: parsed.delta.data,
                  sampleRate: 24000,
                });
              } else if (parsed?.event_type === 'error' || parsed?.error) {
                const errText = JSON.stringify(parsed?.error || parsed);
                throw Object.assign(new Error(errText), {
                  status: parsed?.error?.code === 'not_found' ? 404 : 503,
                  rawBody: errText,
                });
              }
            };

            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              sseBuffer += decoder.decode(value, { stream: true });
              const blocks = sseBuffer.split(/\r?\n\r?\n/);
              sseBuffer = blocks.pop() || '';
              for (const block of blocks) {
                if (block.trim()) processBlock(block);
              }
            }

            if (sseBuffer.trim()) {
              processBlock(sseBuffer);
            }

            clearFirstByteTimer();

            if (!emittedAnyAudio) {
              attempts.push({ role, model, status: 503, errorCode: 'EMPTY_AUDIO' });
              continue;
            }

            sendEvent('done', { voice, modelUsed: model });
            closeStream();
            return;
          } catch (err: any) {
            clearFirstByteTimer();
            if (request.signal.aborted && !timedOut) {
              closeStream();
              return;
            }
            lastStatus = timedOut ? 504 : typeof err?.status === 'number' ? err.status : 503;
            lastBody = timedOut
              ? `TTS first-byte timeout after ${FIRST_BYTE_TIMEOUT_MS}ms`
              : String(err?.rawBody || err?.message || err);
            attempts.push({
              role,
              model,
              status: lastStatus,
              errorCode: timedOut ? 'TIMEOUT' : 'UPSTREAM_ERROR',
            });
            if (emittedAnyAudio) {
              break;
            }
          } finally {
            clearFirstByteTimer();
            request.signal.removeEventListener('abort', onClientAbort);
          }
        }

        sendEvent('error', {
          status: lastStatus,
          code: lastStatus === 404 ? 'NOT_FOUND' : lastStatus === 504 ? 'TIMEOUT' : 'OVERLOADED',
          message:
            lastStatus === 404
              ? `HTTP 404 (Google API): ${lastBody}`
              : 'Sprachausgabe vorübergehend ausgelastet',
          attempts,
          endpoint: ENDPOINT_LABEL,
        });
      } finally {
        closeStream();
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-DriveEnglish-Backend': 'vercel-node',
    },
  });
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
  const style = buildStylePrompt(language, rate, payload.level);

  // Ultra-low-latency streaming PCM mode
  if (payload.stream) {
    return handleStreamingTts(request, apiKey, cleanText, voice, language, style);
  }

  const plan = [TTS_MODEL_ID, TTS_FALLBACK_MODEL_ID];
  const attempts: Array<{ role: 'Primary' | 'Fallback'; model: string; status: number; errorCode: string }> = [];
  let lastStatus = 503;
  let lastBody = '';

  for (let i = 0; i < plan.length; i++) {
    const model = plan[i];
    const role: 'Primary' | 'Fallback' = i === 0 ? 'Primary' : 'Fallback';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), UNARY_TIMEOUT_MS);

    try {
      const callUpstreamUnary = (includeLanguage: boolean) =>
        fetch(GOOGLE_INTERACTIONS_URL, {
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
              speech_config: [includeLanguage ? { language, voice } : { voice }],
            },
            store: false,
          }),
          signal: ctrl.signal,
        });

      let res = await callUpstreamUnary(true);
      if (!res.ok && res.status === 400) {
        res = await callUpstreamUnary(false);
      }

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
