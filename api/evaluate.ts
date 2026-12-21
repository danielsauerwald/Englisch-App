/**
 * Vercel Node.js Serverless Function: POST /api/evaluate
 * Generates post-drive structured JSON session evaluation via Google's Interactions API.
 */

export const maxDuration = 60;

const MODEL_ID = 'gemini-3.7-flash';
const FALLBACK_MODEL_ID = 'gemini-3.5-flash-lite';
const GOOGLE_INTERACTIONS_URL =
  'https://generativelanguage.googleapis.com/v1beta/interactions';
const ENDPOINT_LABEL = 'REST (Interactions API) → /api/evaluate';
const ATTEMPT_TIMEOUT_MS = 20000;

interface EvaluationRequestPayload {
  messages?: Array<{ role: 'user' | 'assistant'; content: string }>;
  level?: string;
  topic?: string;
  durationMinutes?: number;
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-DriveEnglish-Backend': 'vercel-node',
    },
  });
}

function extractTextFromInteraction(data: any): string {
  if (typeof data?.output_text === 'string' && data.output_text.trim()) {
    return data.output_text.trim();
  }
  const steps = Array.isArray(data?.steps) ? data.steps : [];
  let text = '';
  for (const step of steps) {
    if (step?.type === 'model_output' && Array.isArray(step?.content)) {
      for (const part of step.content) {
        if (part?.type === 'text' && typeof part?.text === 'string') {
          text += part.text;
        }
      }
    }
  }
  return text.trim();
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

  let payload: EvaluationRequestPayload;
  try {
    payload = (await request.json()) as EvaluationRequestPayload;
  } catch {
    return jsonResponse(
      { error: 'Ungültiger JSON-Body.', status: 400, code: 'UNKNOWN', errorSource: 'server' },
      400
    );
  }

  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const level = payload.level || 'A2';
  const topic = payload.topic || 'English conversation';
  const durationMinutes = payload.durationMinutes || 5;

  const conversationText = messages
    .map((m) => `${m.role === 'user' ? 'Learner' : 'Coach'}: ${m.content}`)
    .join('\n');

  const systemInstruction = `You are a certified ESL examiner. Evaluate the Learner's English at CEFR ${level} on topic "${topic}" (${durationMinutes} min).
Return scores (0-100) for grammarScore, vocabScore, fluencyScore, overallScore; a concise encouraging German feedbackSummary (2 paragraphs); 2-4 corrections with German explanationDe; 3-5 useful vocabularyHarvest items; and memoryUpdate summarizing the drive's covered_topics, angles, banned_next (always include "food" and "gym" plus key topics covered today to avoid repeats), and a short optional follow_up angle for a future drive.`;

  const evaluationSchema = {
    type: 'object',
    properties: {
      grammarScore: { type: 'integer' },
      vocabScore: { type: 'integer' },
      fluencyScore: { type: 'integer' },
      overallScore: { type: 'integer' },
      feedbackSummary: { type: 'string' },
      corrections: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            userSaid: { type: 'string' },
            betterWay: { type: 'string' },
            explanationDe: { type: 'string' },
          },
          required: ['userSaid', 'betterWay', 'explanationDe'],
        },
      },
      vocabularyHarvest: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            english: { type: 'string' },
            german: { type: 'string' },
            exampleSentence: { type: 'string' },
            cefrLevel: { type: 'string' },
          },
          required: ['english', 'german', 'exampleSentence', 'cefrLevel'],
        },
      },
      memoryUpdate: {
        type: 'object',
        properties: {
          covered_topics: { type: 'array', items: { type: 'string' } },
          angles: { type: 'array', items: { type: 'string' } },
          banned_next: { type: 'array', items: { type: 'string' } },
          follow_up: { type: 'string' },
        },
        required: ['covered_topics', 'angles', 'banned_next', 'follow_up'],
      },
    },
    required: [
      'grammarScore',
      'vocabScore',
      'fluencyScore',
      'overallScore',
      'feedbackSummary',
      'corrections',
      'vocabularyHarvest',
      'memoryUpdate',
    ],
  };

  const plan = [MODEL_ID, FALLBACK_MODEL_ID];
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
          input: `Transcript:\n${conversationText || 'Learner had a brief greeting conversation.'}`,
          system_instruction: systemInstruction,
          generation_config: {
            thinking_level: model === FALLBACK_MODEL_ID ? 'minimal' : 'low',
          },
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: evaluationSchema,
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
        console.error('[Google Gemini Evaluate Error] vercel /api/evaluate', {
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
      const rawText = extractTextFromInteraction(data);
      if (!rawText) {
        lastStatus = 503;
        attempts.push({ role, model, status: 503, errorCode: 'EMPTY_RESPONSE' });
        continue;
      }

      return jsonResponse(JSON.parse(rawText), 200);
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
      error:
        lastStatus === 404
          ? `HTTP 404 (Google API): ${lastBody}`
          : 'Modell vorübergehend ausgelastet – erneut versuchen',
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
