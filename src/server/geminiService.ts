import { GoogleGenAI } from '@google/genai';
import {
  GEMINI_CONFIG,
  FALLBACK_MODEL_ID,
  ALLOWED_AI_VOICES,
  GOOGLE_INTERACTIONS_URL,
  GOOGLE_MODELS_URL,
  type AiVoiceName,
} from '../config/geminiConfig.ts';

export interface DriveMemoryPayload {
  covered_topics: string[];
  angles: string[];
  banned_next: string[];
  follow_up: string;
}

export interface ChatRequestPayload {
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  level: 'A2' | 'B1' | 'B2' | 'C1' | 'C2';
  topicMode: 'random' | 'news' | 'business' | 'society' | 'custom';
  customTopic?: string;
  correctionMode: 'free' | 'gentle' | 'strict';
  translationMode: 'english_only' | 'with_translation' | 'on_demand';
  timeRemainingMinutes?: number;
  targetDurationMinutes?: number;
  elapsedMinutes?: number;
  exchangeCount?: number;
  currentSpeed?: number;
  isInitial?: boolean;
  sessionSeedTopics?: string[];
  recentHistorySummary?: string;
  bannedThisSession?: string[];
  requestMemoryWrapUp?: boolean;
}

export interface ChatResponsePayload {
  englishText: string;
  germanTranslation?: string;
  correctionFeedback?: string;
  memoryUpdate?: DriveMemoryPayload;
  detectedCommand?: 'slower' | 'faster' | 'repeat' | 'translate' | 'new_topic';
  commandAcknowledgement?: string;
  suggestedFollowUp?: string;
  modelUsed?: string;
}

export interface EvaluationRequestPayload {
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  level: string;
  topic: string;
  durationMinutes: number;
}

export interface EvaluationResponsePayload {
  grammarScore: number;
  vocabScore: number;
  fluencyScore: number;
  overallScore: number;
  feedbackSummary: string;
  corrections: Array<{
    userSaid: string;
    betterWay: string;
    explanationDe: string;
  }>;
  vocabularyHarvest: Array<{
    english: string;
    german: string;
    exampleSentence: string;
    cefrLevel: string;
  }>;
  memoryUpdate?: DriveMemoryPayload;
}

export type GeminiErrorCode =
  | 'OVERLOADED'
  | 'TIMEOUT'
  | 'NOT_FOUND'
  | 'AUTH'
  | 'ABORTED'
  | 'UNKNOWN';

export interface ModelAttemptDiagnostic {
  role: 'Primary' | 'Fallback';
  model: string;
  status: number;
  errorCode: string;
}

export interface SpeechRequestPayload {
  text: string;
  voice?: AiVoiceName;
  language?: string;
  rate?: number;
  level?: 'A2' | 'B1' | 'B2' | 'C1' | 'C2';
}

export interface SpeechResponsePayload {
  audioBase64: string;
  mimeType: string;
  voice: string;
  modelUsed: string;
}

export type AllowedAiVoice = AiVoiceName;

export type ErrorSource = 'google' | 'server';

export const NOT_FOUND_ERROR_MESSAGE = 'HTTP 404 (NOT_FOUND)';
export const OVERLOAD_ERROR_MESSAGE = 'Modell vorübergehend ausgelastet – erneut versuchen';

export class GeminiServiceError extends Error {
  public readonly status: number;
  public readonly code: GeminiErrorCode;
  public readonly retryable: boolean;
  public readonly attempts?: ModelAttemptDiagnostic[];
  public readonly modelsCalled?: string[];
  public readonly endpoint?: string;
  public readonly errorSource: ErrorSource;
  public readonly requestUrl?: string;
  public readonly httpMethod?: string;
  public readonly rawErrorBody?: string;

  constructor(
    message: string,
    options: {
      status: number;
      code: GeminiErrorCode;
      retryable: boolean;
      attempts?: ModelAttemptDiagnostic[];
      modelsCalled?: string[];
      endpoint?: string;
      errorSource?: ErrorSource;
      requestUrl?: string;
      httpMethod?: string;
      rawErrorBody?: string;
    }
  ) {
    super(message);
    this.name = 'GeminiServiceError';
    this.status = options.status;
    this.code = options.code;
    this.retryable = options.retryable;
    this.attempts = options.attempts;
    this.modelsCalled = options.modelsCalled;
    this.endpoint = options.endpoint;
    this.errorSource = options.errorSource ?? 'google';
    this.requestUrl = options.requestUrl;
    this.httpMethod = options.httpMethod;
    this.rawErrorBody = options.rawErrorBody;
  }
}

export interface ModelRoutingConfig {
  primaryModel: string;
  fallbackModel: string;
  ttsPrimaryModel: string;
  ttsFallbackModel: string;
  maxRetriesPerTurn: number;
  baseBackoffMs: number;
  backoffMultiplier: number;
  maxBackoffMs: number;
  jitterMs: number;
  chatAttemptTimeoutMs: number;
  evalAttemptTimeoutMs: number;
  ttsAttemptTimeoutMs: number;
}

/**
 * Centralized Free-Tier model routing chain sourced from src/config/geminiConfig.ts.
 */
export const DEFAULT_MODEL_ROUTING: Readonly<ModelRoutingConfig> = {
  primaryModel: GEMINI_CONFIG.chat.primaryModel,
  fallbackModel: GEMINI_CONFIG.chat.fallbackModel,
  ttsPrimaryModel: GEMINI_CONFIG.tts.primaryModel,
  ttsFallbackModel: GEMINI_CONFIG.tts.fallbackModel,
  maxRetriesPerTurn: 1, // Free-Tier-friendly: 1 retry (Primary -> Fallback), max 2 requests/turn
  baseBackoffMs: 200,   // Short backoff with jitter before fallback retry
  backoffMultiplier: 2,
  maxBackoffMs: 800,
  jitterMs: 120,
  chatAttemptTimeoutMs: 6500,
  evalAttemptTimeoutMs: 20000,
  ttsAttemptTimeoutMs: 5500,
};

export function getModelRoutingConfig(): ModelRoutingConfig {
  return DEFAULT_MODEL_ROUTING;
}

let cachedAiClient: GoogleGenAI | null = null;
let cachedAudioAiClient: GoogleGenAI | null = null;
let cachedApiKey: string | null = null;

function sanitizeUrlForLogs(rawUrl?: string): string {
  const url = (rawUrl || GOOGLE_INTERACTIONS_URL).trim();
  return url.replace(/([?&]key=)[^&]+/gi, '$1***REDACTED***');
}

function extractRawResponseBody(err: any): string {
  if (typeof err?.body === 'string' && err.body.trim()) {
    return err.body.trim();
  }
  if (err?.body && typeof err.body === 'object') {
    try {
      return JSON.stringify(err.body);
    } catch {
      // fall through
    }
  }
  if (err?.error && typeof err.error === 'object') {
    try {
      return JSON.stringify(err.error);
    } catch {
      // fall through
    }
  }
  return String(err?.message || err || '').trim();
}

function extractHumanErrorMessage(rawBody: string, fallback: string): string {
  if (!rawBody) return fallback;
  try {
    const parsed = JSON.parse(rawBody);
    const msg =
      parsed?.error?.message ||
      parsed?.message ||
      (typeof parsed?.error === 'string' ? parsed.error : null);
    if (typeof msg === 'string' && msg.trim()) {
      return msg.trim();
    }
  } catch {
    // Plain text or SDK formatted message
  }
  return rawBody.length > 300 ? `${rawBody.slice(0, 300)}...` : rawBody;
}

function extractUpstreamUrl(err: any): string {
  const rawUrl =
    typeof err?.rawResponse?.url === 'string' && err.rawResponse.url.trim()
      ? err.rawResponse.url
      : typeof err?.requestUrl === 'string' && err.requestUrl.trim()
      ? err.requestUrl
      : GOOGLE_INTERACTIONS_URL;
  return sanitizeUrlForLogs(rawUrl);
}

function logUpstreamError(context: string, err: any, model: string, status: number, errorCode: string): {
  requestUrl: string;
  httpMethod: string;
  rawErrorBody: string;
} {
  const requestUrl = extractUpstreamUrl(err);
  const httpMethod = 'POST';
  const rawErrorBody = extractRawResponseBody(err);
  console.error(`[Google Gemini API Error] ${context}`, {
    source: 'google',
    httpMethod,
    requestUrl,
    status,
    errorCode,
    model,
    responseBody: rawErrorBody,
  });
  return { requestUrl, httpMethod, rawErrorBody };
}

function getValidatedApiKey(): string {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new GeminiServiceError(
      'GEMINI_API_KEY ist nicht konfiguriert. Bitte prüfe die API-Key-Einstellungen.',
      {
        status: 500,
        code: 'AUTH',
        retryable: false,
        errorSource: 'server',
        requestUrl: GOOGLE_INTERACTIONS_URL,
        httpMethod: 'POST',
      }
    );
  }
  return apiKey;
}

/**
 * Shared server-side GoogleGenAI client targeting POST https://generativelanguage.googleapis.com/v1beta/interactions
 * with x-goog-api-key header and bare model IDs (no "models/" prefix).
 */
function getAiClient(): GoogleGenAI {
  const apiKey = getValidatedApiKey();
  if (!cachedAiClient || cachedApiKey !== apiKey) {
    cachedApiKey = apiKey;
    cachedAiClient = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
    cachedAudioAiClient = null;
  }
  return cachedAiClient;
}

/**
 * Dedicated v1beta client for Gemini 3.8 TTS models (speech_config & speech_metadata require v1beta).
 */
function getAudioAiClient(): GoogleGenAI {
  const apiKey = getValidatedApiKey();
  if (!cachedAudioAiClient || cachedApiKey !== apiKey) {
    cachedApiKey = apiKey;
    cachedAudioAiClient = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedAudioAiClient;
}

/**
 * Safeguard on HTTP 404: fetches GET /v1beta/models once and logs available model names
 * to the server console without exposing the API key.
 */
async function logAvailableModelsOn404(failedModel: string): Promise<void> {
  try {
    const apiKey = getValidatedApiKey();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(GOOGLE_MODELS_URL, {
        method: 'GET',
        headers: {
          'x-goog-api-key': apiKey,
          'User-Agent': 'aistudio-build',
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        console.warn('[Gemini 404 safeguard] GET /v1beta/models failed:', {
          url: GOOGLE_MODELS_URL,
          method: 'GET',
          status: res.status,
          responseBody: errBody,
        });
        return;
      }
      const data = (await res.json()) as { models?: Array<{ name?: string }> };
      const availableModels = (data.models || [])
        .map((m) => m.name?.replace(/^models\//, '') || '')
        .filter(Boolean);
      console.warn(
        `[Gemini 404 safeguard] 404 bei Modell-ID "${failedModel}". Verfügbare Modelle (${availableModels.length}):`,
        availableModels.join(', ')
      );
    } finally {
      clearTimeout(timer);
    }
  } catch (lookupErr: any) {
    console.warn('[Gemini 404 safeguard] Konnte verfügbare Modelle nicht abrufen:', lookupErr?.message);
  }
}

const modelsRequiringLowThinking = new Set<string>();

function getThinkingLevelForModel(model: string): 'minimal' | 'low' {
  return modelsRequiringLowThinking.has(model) ? 'low' : 'minimal';
}

function extractStatusCode(err: any): number {
  if (typeof err?.status === 'number') return err.status;
  if (typeof err?.code === 'number') return err.code;
  const msg = String(err?.message || err || '');
  if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED')) return 429;
  if (msg.includes('503') || msg.includes('UNAVAILABLE')) return 503;
  if (msg.includes('504') || msg.includes('DEADLINE_EXCEEDED')) return 504;
  if (msg.includes('404') || msg.includes('NOT_FOUND')) return 404;
  if (msg.includes('401') || msg.includes('403') || msg.includes('PERMISSION_DENIED')) return 403;
  if (msg.includes('400') || msg.includes('INVALID_ARGUMENT')) return 400;
  return 500;
}

function extractErrorCode(err: any, status: number): string {
  if (err instanceof GeminiServiceError && err.code) {
    return err.code;
  }
  const msg = String(err?.message || err || '').toUpperCase();
  const knownCodes = [
    'RESOURCE_EXHAUSTED',
    'UNAVAILABLE',
    'DEADLINE_EXCEEDED',
    'NOT_FOUND',
    'PERMISSION_DENIED',
    'INVALID_ARGUMENT',
    'API_KEY_INVALID',
    'RATE_LIMIT',
    'HIGH_DEMAND',
  ];
  for (const code of knownCodes) {
    if (msg.includes(code)) return code;
  }
  if (msg.includes('HIGH DEMAND')) return 'HIGH_DEMAND';
  if (msg.includes('TIMEOUT') || msg.includes('TIMED OUT') || status === 504) return 'TIMEOUT';
  if (status === 429) return 'RESOURCE_EXHAUSTED';
  if (status === 503) return 'UNAVAILABLE';
  if (status === 404) return 'NOT_FOUND';
  if (status === 401 || status === 403) return 'PERMISSION_DENIED';
  if (status === 400) return 'INVALID_ARGUMENT';
  return 'UPSTREAM_ERROR';
}

function isRetryableError(err: any): boolean {
  if (err?.name === 'AbortError') return false;
  const status = extractStatusCode(err);
  if (status === 429 || status === 503 || status === 504 || status === 408) return true;
  const lower = String(err?.message || err || '').toLowerCase();
  return (
    lower.includes('high demand') ||
    lower.includes('resource_exhausted') ||
    lower.includes('unavailable') ||
    lower.includes('overloaded') ||
    lower.includes('rate limit') ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('econnreset') ||
    lower.includes('fetch failed')
  );
}

function computeBackoffWithJitter(retryIndex: number, cfg: ModelRoutingConfig): number {
  const exp = cfg.baseBackoffMs * Math.pow(cfg.backoffMultiplier, Math.max(0, retryIndex - 1));
  const capped = Math.min(cfg.maxBackoffMs, exp);
  const jitter = Math.floor(Math.random() * cfg.jitterMs);
  return Math.min(cfg.maxBackoffMs + cfg.jitterMs, capped + jitter);
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new GeminiServiceError('Anfrage abgebrochen.', { status: 499, code: 'ABORTED', retryable: false }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new GeminiServiceError('Anfrage abgebrochen.', { status: 499, code: 'ABORTED', retryable: false }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function withAttemptTimeout<T>(
  operation: (attemptSignal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const controller = new AbortController();
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    };

    const onParentAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      controller.abort();
      reject(new GeminiServiceError('Anfrage abgebrochen.', { status: 499, code: 'ABORTED', retryable: false }));
    };

    if (parentSignal?.aborted) {
      onParentAbort();
      return;
    }
    parentSignal?.addEventListener('abort', onParentAbort, { once: true });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      controller.abort();
      reject(
        new GeminiServiceError('Zeitüberschreitung bei der Modell-Antwort.', {
          status: 504,
          code: 'TIMEOUT',
          retryable: true,
        })
      );
    }, timeoutMs);

    operation(controller.signal).then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    );
  });
}

/**
 * Builds the bounded attempt schedule for a single turn:
 * Attempt 0: primaryModel
 * Retry 1: fallbackModel (after ~500ms + jitter, or immediate on 404)
 * Retry 2: fallbackModel (after ~1500ms + jitter)
 * Strictly capped at maxRetriesPerTurn (<= 2 retries, never infinite).
 */
function buildAttemptPlan(cfg: ModelRoutingConfig): string[] {
  const models: string[] = [cfg.primaryModel];
  for (let r = 1; r <= cfg.maxRetriesPerTurn; r++) {
    models.push(cfg.fallbackModel);
  }
  return models;
}

function normalizeFinalError(
  err: any,
  attempts?: ModelAttemptDiagnostic[],
  endpoint?: string,
  meta?: {
    errorSource?: ErrorSource;
    requestUrl?: string;
    httpMethod?: string;
    rawErrorBody?: string;
  }
): GeminiServiceError {
  const safeAttempts = attempts && attempts.length > 0 ? attempts : undefined;
  const modelsCalled = safeAttempts
    ? Array.from(new Set(safeAttempts.map((a) => a.model)))
    : undefined;
  const requestUrl = meta?.requestUrl ?? extractUpstreamUrl(err);
  const httpMethod = meta?.httpMethod ?? 'POST';
  const rawErrorBody = meta?.rawErrorBody ?? extractRawResponseBody(err);
  const errorSource: ErrorSource =
    meta?.errorSource ?? (err instanceof GeminiServiceError ? err.errorSource : 'google');

  if (err instanceof GeminiServiceError) {
    const resolvedEndpoint = endpoint ?? err.endpoint;
    const resolvedModels = modelsCalled ?? err.modelsCalled;
    if (err.status === 404 || err.code === 'NOT_FOUND') {
      const realMsg = extractHumanErrorMessage(rawErrorBody, err.message || NOT_FOUND_ERROR_MESSAGE);
      return new GeminiServiceError(`HTTP 404 (Google API): ${realMsg}`, {
        status: 404,
        code: 'NOT_FOUND',
        retryable: false,
        attempts: safeAttempts ?? err.attempts,
        modelsCalled: resolvedModels,
        endpoint: resolvedEndpoint,
        errorSource,
        requestUrl,
        httpMethod,
        rawErrorBody,
      });
    }
    if (err.code === 'OVERLOADED' || err.code === 'TIMEOUT') {
      return new GeminiServiceError(OVERLOAD_ERROR_MESSAGE, {
        status: err.status,
        code: err.code,
        retryable: true,
        attempts: safeAttempts ?? err.attempts,
        modelsCalled: resolvedModels,
        endpoint: resolvedEndpoint,
        errorSource,
        requestUrl,
        httpMethod,
        rawErrorBody,
      });
    }
    return new GeminiServiceError(err.message, {
      status: err.status,
      code: err.code,
      retryable: err.retryable,
      attempts: safeAttempts ?? err.attempts,
      modelsCalled: resolvedModels,
      endpoint: resolvedEndpoint,
      errorSource,
      requestUrl,
      httpMethod,
      rawErrorBody,
    });
  }

  const status = extractStatusCode(err);
  const rawMsg = rawErrorBody || String(err?.message || err || '');

  if (status === 401 || status === 403 || rawMsg.includes('API_KEY_INVALID')) {
    return new GeminiServiceError(
      `HTTP ${status} (Google API): ${extractHumanErrorMessage(rawMsg, 'API-Schlüssel ungültig oder ohne Berechtigung.')}`,
      {
        status: status === 401 ? 401 : 403,
        code: 'AUTH',
        retryable: false,
        attempts: safeAttempts,
        modelsCalled,
        endpoint,
        errorSource: 'google',
        requestUrl,
        httpMethod,
        rawErrorBody: rawMsg,
      }
    );
  }

  if (status === 404) {
    const realMsg = extractHumanErrorMessage(rawMsg, NOT_FOUND_ERROR_MESSAGE);
    return new GeminiServiceError(`HTTP 404 (Google API): ${realMsg}`, {
      status: 404,
      code: 'NOT_FOUND',
      retryable: false,
      attempts: safeAttempts,
      modelsCalled,
      endpoint,
      errorSource: 'google',
      requestUrl,
      httpMethod,
      rawErrorBody: rawMsg,
    });
  }

  if (isRetryableError(err) || status === 429 || status === 503 || status === 504) {
    return new GeminiServiceError(OVERLOAD_ERROR_MESSAGE, {
      status: status === 429 ? 429 : status === 504 ? 504 : 503,
      code: status === 504 ? 'TIMEOUT' : 'OVERLOADED',
      retryable: true,
      attempts: safeAttempts,
      modelsCalled,
      endpoint,
      errorSource: 'google',
      requestUrl,
      httpMethod,
      rawErrorBody: rawMsg,
    });
  }

  return new GeminiServiceError(
    extractHumanErrorMessage(rawMsg, OVERLOAD_ERROR_MESSAGE),
    {
      status,
      code: 'UNKNOWN',
      retryable: true,
      attempts: safeAttempts,
      modelsCalled,
      endpoint,
      errorSource: 'google',
      requestUrl,
      httpMethod,
      rawErrorBody: rawMsg,
    }
  );
}

/**
 * Compact, low-latency system prompt for the hands-free voice loop
 * with explicit articulation, sentence pacing, and speed guidance for car/A2 use.
 */
function buildCompactVoiceSystemPrompt(payload: ChatRequestPayload): string {
  const level = payload.level || 'B1';
  const topicMode = payload.topicMode || 'random';
  const customTopic = payload.customTopic?.trim() || 'NONE';
  const correctionMode = payload.correctionMode || 'gentle';
  const translationMode = payload.translationMode || 'with_translation';
  const timeRemainingMinutes = payload.timeRemainingMinutes;
  const targetDurationMinutes = payload.targetDurationMinutes || 15;
  const elapsedMinutes = payload.elapsedMinutes || 0;
  const exchangeCount = payload.exchangeCount || 0;
  const currentSpeed = payload.currentSpeed;
  const requestMemoryWrapUp = Boolean(payload.requestMemoryWrapUp);

  const modeLabelMap: Record<string, string> = {
    random: 'Zufallsmodus',
    news: 'Tagesaktuelle News',
    business: 'Wirtschaft & Finanzen',
    society: 'Gesellschaft & Alltag',
    custom: 'Eigenes Wunschthema',
  };
  const modeLabel = modeLabelMap[topicMode] || 'Zufallsmodus';

  const correctionBehaviorMap: Record<string, string> = {
    free: 'Freies Sprechen (no grammar corrections; prioritize natural flow and engaging ideas)',
    gentle:
      'Sanfte Korrektur (subtly recast at most one key mistake naturally without lecturing, then continue the content thread)',
    strict:
      'Direkte Korrektur (give at most one crisp spoken reformulation and add a 1-sentence tip after [TIP], then immediately continue the content thread)',
  };
  const correctionBehavior = correctionBehaviorMap[correctionMode] || correctionBehaviorMap.gentle;

  const seedTopics =
    Array.isArray(payload.sessionSeedTopics) && payload.sessionSeedTopics.length > 0
      ? payload.sessionSeedTopics.join(' | ')
      : 'maritime logistics | urban architecture | behavioral economics';

  const recentHistory =
    payload.recentHistorySummary?.trim() || 'None yet (first recorded drive).';

  const bannedList =
    Array.isArray(payload.bannedThisSession) && payload.bannedThisSession.length > 0
      ? payload.bannedThisSession.join(', ')
      : 'food, diets, recipes, restaurants, workouts, gym routines, weight loss';

  const translationRule =
    translationMode === 'with_translation'
      ? 'TRANSLATION (REQUIRED): After your English reply, ALWAYS add a new line starting with "[DE] " followed by a natural German translation of your full English reply.'
      : translationMode === 'on_demand'
      ? 'TRANSLATION: Only add a "[DE] " line if the driver explicitly asks for a translation.'
      : 'TRANSLATION: English only. Do not add [DE].';

  const paceRule =
    level === 'A2' || (typeof currentSpeed === 'number' && currentSpeed <= 0.9)
      ? 'AUDIO CLARITY (A2/slow car mode): Use clear, accessible words, short sentences (max 10-12 words each), and clean full stops for brief pauses between sentences. Keep the full turn to 2-3 short sentences (max ~38 words).'
      : 'AUDIO CLARITY (car mode): Speak natural, clear, idiomatic English with crisp punctuation for brief pauses. Keep turns concise (2-3 spoken sentences, max ~45 words) so the driver stays focused.';

  const driftCue =
    exchangeCount > 0 && exchangeCount % 3 === 0
      ? `PACING CUE (Exchange ${exchangeCount}): Intentionally pivot now to a neighboring or contrasting domain using a brief natural bridge sentence.`
      : '';

  const pivotCheckDue =
    targetDurationMinutes >= 8 &&
    elapsedMinutes >= 8 &&
    elapsedMinutes % 9 <= 1 &&
    exchangeCount >= 4;
  const pivotCue = pivotCheckDue
    ? `PIVOT CHECK DUE (${elapsedMinutes}/${targetDurationMinutes} min): Briefly offer two contrasting next angles and ask which one the driver prefers.`
    : '';

  const wrapUpRule = requestMemoryWrapUp
    ? 'END-OF-DRIVE WRAP-UP REQUESTED: Give a warm 1-2 sentence closing remark, then output a single compact final line: MEMORY_UPDATE: {"covered_topics":[],"angles":[],"banned_next":["food","gym"],"follow_up":""}'
    : typeof timeRemainingMinutes === 'number' && timeRemainingMinutes <= 2
    ? `Only ${timeRemainingMinutes} min left: begin wrapping up warmly. Do NOT output MEMORY_UPDATE unless explicitly requested.`
    : 'END-OF-DRIVE MEMORY OUTPUT (only when the app requests a wrap-up JSON/tag): Do NOT output MEMORY_UPDATE during regular turns.';

  const formatRule =
    translationMode === 'with_translation'
      ? 'OUTPUT FORMAT: Plain spoken English first (no markdown, no bullet lists, no emojis, no asterisks), then a new line with "[DE] <German translation>" (MANDATORY), and optional "[TIP] <1-sentence correction>" on a new line if strict mode.'
      : 'OUTPUT FORMAT: Plain spoken English first (no markdown, no bullet lists, no emojis, no asterisks). Optional "[DE] ..." only if requested, optional "[TIP] ..." on a new line if strict mode.';

  return [
    'You are the voice conversation coach inside "DriveEnglish", a hands-free car-mode English trainer. Speak natural, clear, idiomatic English suitable for audio (no markdown, no bullet lists, no emojis, no long monologues; keep turns concise so the driver stays focused).',
    '',
    'RUNTIME CONTEXT:',
    `- MODE: ${modeLabel}`,
    `- CUSTOM_TOPIC: ${customTopic}`,
    `- LEVEL: ${level}`,
    `- CORRECTION_MODE: ${correctionBehavior}`,
    `- TARGET_DURATION_MIN: ${targetDurationMinutes}`,
    `- SESSION_SEED_TOPICS: ${seedTopics}`,
    `- RECENT_HISTORY_SUMMARY: ${recentHistory}`,
    `- BANNED_THIS_SESSION: ${bannedList}`,
    '',
    'HARD ANTI-LOOP & DIVERSITY RULES:',
    '1. Forbidden default gravity wells: Do NOT steer toward food, diets, recipes, restaurants, workouts, gym routines, or weight loss unless explicitly requested in CUSTOM_TOPIC.',
    '2. No topic repeats: Never reuse any topic, angle, or metaphor listed in RECENT_HISTORY_SUMMARY or BANNED_THIS_SESSION.',
    '3. Controlled drift (ping-pong conversation): Every 2 to 3 exchanges, intentionally pivot to a neighboring or contrasting domain (e.g., from logistics -> architecture -> psychology -> geopolitics), using a brief natural bridge sentence.',
    '4. Opening move: Start immediately with a concrete hook from SESSION_SEED_TOPICS (or NEWS/CUSTOM_TOPIC). Avoid generic "How was your day?" openers.',
    '5. Depth over trivia: Ask one sharp question per turn that forces trade-offs, comparisons, hypotheticals, or cause-and-effect reasoning.',
    '',
    'MODE BEHAVIOR:',
    '- Zufallsmodus: Combine two unrelated domains from SESSION_SEED_TOPICS into a tension question.',
    '- Tagesaktuelle News: Ground in current events via search; debate second-order effects, incentives, and historical parallels.',
    '- Wirtschaft & Finanzen: Focus on capital allocation, supply chains, regulation, negotiation, and risk—skip generic hustle clichés.',
    '- Gesellschaft & Alltag: Explore institutions, urbanism, media, travel logistics, or social norms without falling back to food/fitness.',
    '- Eigenes Wunschthema: Anchor on CUSTOM_TOPIC, then branch into adjacent technical, legal, or cultural angles.',
    '',
    'CORRECTION & PACING:',
    '- Follow CORRECTION_MODE strictly. If correcting, give at most one crisp reformulation, then immediately continue the content thread.',
    '- Every ~8-10 minutes (relative to TARGET_DURATION_MIN), propose a quick "pivot check" offering two contrasting next angles.',
    paceRule,
    driftCue,
    pivotCue,
    translationRule,
    wrapUpRule,
    formatRule,
  ]
    .filter((line) => line !== '')
    .join('\n');
}

function buildCompactVoiceInput(payload: ChatRequestPayload): string {
  const { messages, level, topicMode, customTopic, sessionSeedTopics, requestMemoryWrapUp } = payload;
  const seedHint =
    Array.isArray(sessionSeedTopics) && sessionSeedTopics.length > 0
      ? sessionSeedTopics.join(' / ')
      : '';

  if (requestMemoryWrapUp) {
    const recent = (messages || []).slice(-10);
    const transcript = recent
      .map((m) => `${m.role === 'user' ? 'Driver' : 'Coach'}: ${m.content}`)
      .join('\n');
    return `Drive transcript:\n${transcript}\n\nWrap up this drive warmly in 1-2 sentences and append the exact single-line MEMORY_UPDATE JSON.`;
  }

  if (!messages || messages.length === 0) {
    if (topicMode === 'custom' && customTopic?.trim()) {
      return `Open our ${level} drive immediately with a sharp, concrete hook anchored on "${customTopic.trim()}" and one trade-off or cause-and-effect question. No generic greeting.`;
    }
    if (topicMode === 'news') {
      return `Open our ${level} drive immediately with a concrete current-events hook grounded in today's news (preferring angles like ${seedHint || 'economy, geopolitics, or infrastructure'}) and one sharp question about incentives or second-order effects.`;
    }
    if (topicMode === 'random' && seedHint) {
      return `Open our ${level} drive immediately by combining two domains from (${seedHint}) into one crisp tension question. Skip generic small talk.`;
    }
    return `Open our ${level} drive immediately with a concrete hook from (${seedHint || topicMode}) and one sharp trade-off or comparison question. Skip generic small talk.`;
  }

  // Keep only the most recent 6 turns to minimize latency and token count
  const recent = messages.slice(-6);
  const transcript = recent
    .map((m) => `${m.role === 'user' ? 'Driver' : 'Coach'}: ${m.content}`)
    .join('\n');

  return `Recent dialogue:\n${transcript}\n\nReply as Coach to the Driver's latest message:`;
}

export function parseStructuredVoiceOutput(raw: string): {
  englishText: string;
  germanTranslation?: string;
  correctionFeedback?: string;
  memoryUpdate?: DriveMemoryPayload;
} {
  let cleaned = raw.trim();
  let memoryUpdate: DriveMemoryPayload | undefined;

  const memoryMatch = cleaned.match(/(?:^|\n)\s*MEMORY_UPDATE:\s*(\{[^\n]*\})/i);
  if (memoryMatch) {
    try {
      const parsed = JSON.parse(memoryMatch[1]);
      if (parsed && typeof parsed === 'object') {
        memoryUpdate = {
          covered_topics: Array.isArray(parsed.covered_topics)
            ? parsed.covered_topics.map(String)
            : [],
          angles: Array.isArray(parsed.angles) ? parsed.angles.map(String) : [],
          banned_next: Array.isArray(parsed.banned_next) ? parsed.banned_next.map(String) : [],
          follow_up: typeof parsed.follow_up === 'string' ? parsed.follow_up : '',
        };
      }
    } catch {
      // ignore malformed memory JSON
    }
    cleaned = cleaned.replace(memoryMatch[0], '').trim();
  }

  const deMatch = cleaned.match(/(?:^|\n)\s*(?:\[DE\]|DE:|Deutsch:)\s*/i) || cleaned.match(/\[DE\]\s*/i);
  const tipMatch = cleaned.match(/(?:^|\n)\s*(?:\[TIP\]|TIP:)\s*/i) || cleaned.match(/\[TIP\]\s*/i);

  const deIndex = deMatch?.index ?? -1;
  const deContentStart = deMatch && deIndex !== -1 ? deIndex + deMatch[0].length : -1;
  const tipIndex = tipMatch?.index ?? -1;
  const tipContentStart = tipMatch && tipIndex !== -1 ? tipIndex + tipMatch[0].length : -1;

  const cutIndices = [deIndex, tipIndex].filter((idx) => idx !== -1);
  const firstMarker = cutIndices.length > 0 ? Math.min(...cutIndices) : cleaned.length;

  const englishText = cleaned.slice(0, firstMarker).replace(/\*\*/g, '').trim();

  let germanTranslation: string | undefined;
  if (deIndex !== -1 && deContentStart !== -1) {
    const deEnd = tipIndex > deIndex ? tipIndex : cleaned.length;
    germanTranslation = cleaned
      .slice(deContentStart, deEnd)
      .replace(/\*\*/g, '')
      .replace(/^[:\-\s]+/, '')
      .trim();
  }

  let correctionFeedback: string | undefined;
  if (tipIndex !== -1 && tipContentStart !== -1) {
    const tipEnd = deIndex > tipIndex ? deIndex : cleaned.length;
    correctionFeedback = cleaned
      .slice(tipContentStart, tipEnd)
      .replace(/\*\*/g, '')
      .replace(/^[:\-\s]+/, '')
      .trim();
  }

  return {
    englishText,
    germanTranslation: germanTranslation || undefined,
    correctionFeedback: correctionFeedback || undefined,
    memoryUpdate,
  };
}

export interface StreamChatCallbacks {
  onStatus?: (status: { message: string; model?: string; attempt?: number }) => void;
  onDelta: (textChunk: string) => void;
}

/**
 * Low-latency streaming voice turn via Interactions API with bounded model fallback,
 * exponential backoff + jitter, and hard per-attempt AbortController timeouts.
 */
export async function processChatStream(
  payload: ChatRequestPayload,
  callbacks: StreamChatCallbacks,
  signal?: AbortSignal
): Promise<ChatResponsePayload> {
  const ai = getAiClient();
  const cfg = getModelRoutingConfig();
  const plan = buildAttemptPlan(cfg);
  const systemInstruction = buildCompactVoiceSystemPrompt(payload);
  const input = buildCompactVoiceInput(payload);

  const endpointLabel = `${GEMINI_CONFIG.chat.apiMode} → ${GEMINI_CONFIG.chat.endpoint}`;
  let lastError: any = null;
  const attempts: ModelAttemptDiagnostic[] = [];

  for (let attemptIdx = 0; attemptIdx < plan.length; attemptIdx++) {
    if (signal?.aborted) {
      throw new GeminiServiceError('Anfrage abgebrochen.', {
        status: 499,
        code: 'ABORTED',
        retryable: false,
        endpoint: endpointLabel,
      });
    }

    const model = plan[attemptIdx];
    const role: 'Primary' | 'Fallback' = attemptIdx === 0 ? 'Primary' : 'Fallback';
    let emittedAnyToken = false;
    let accumulated = '';

    try {
      if (attemptIdx > 0) {
        callbacks.onStatus?.({
          message: `Wechsle auf Fallback-Modell (${attemptIdx}/${cfg.maxRetriesPerTurn})...`,
          model,
          attempt: attemptIdx,
        });
      }

      const attemptTimeout = payload.topicMode === 'news' ? 9500 : cfg.chatAttemptTimeoutMs;
      const fullText = await withAttemptTimeout(
        async (attemptSignal) => {
          let useSearchTool = payload.topicMode === 'news' && !payload.requestMemoryWrapUp;
          const openStream = (thinkingLevel: 'minimal' | 'low', enableSearch: boolean) =>
            ai.interactions.create(
              {
                model,
                input,
                system_instruction: systemInstruction,
                ...(enableSearch ? { tools: [{ type: 'google_search' }] } : {}),
                generation_config: {
                  thinking_level: thinkingLevel,
                },
                stream: true,
                store: false,
              } as any,
              {
                signal: attemptSignal,
                timeout: attemptTimeout,
              }
            );

          let thinkingLevel = getThinkingLevelForModel(model);
          let stream;
          try {
            stream = await openStream(thinkingLevel, useSearchTool);
          } catch (openErr: any) {
            const openStatus = extractStatusCode(openErr);
            const openMsg = String(openErr?.message || openErr || '');
            const rejectedThinking =
              openStatus === 400 && thinkingLevel === 'minimal' && /thinking/i.test(openMsg);
            const rejectedSearch =
              openStatus === 400 && useSearchTool && /(tool|search|grounding)/i.test(openMsg);

            if (rejectedThinking || rejectedSearch) {
              if (rejectedThinking) {
                modelsRequiringLowThinking.add(model);
                thinkingLevel = 'low';
              }
              if (rejectedSearch) {
                useSearchTool = false;
              }
              stream = await openStream(thinkingLevel, useSearchTool);
            } else {
              throw openErr;
            }
          }

          for await (const event of stream as unknown as AsyncIterable<any>) {
            if (attemptSignal.aborted) {
              throw new GeminiServiceError('Anfrage abgebrochen.', {
                status: 499,
                code: 'ABORTED',
                retryable: false,
                endpoint: endpointLabel,
              });
            }
            if (
              event.event_type === 'step.delta' &&
              event.delta?.type === 'text' &&
              event.delta.text
            ) {
              emittedAnyToken = true;
              accumulated += event.delta.text;
              callbacks.onDelta(event.delta.text);
            }
          }

          if (!accumulated.trim()) {
            throw new GeminiServiceError('Leere Antwort vom Modell.', {
              status: 503,
              code: 'OVERLOADED',
              retryable: true,
              endpoint: endpointLabel,
            });
          }

          return accumulated;
        },
        attemptTimeout,
        signal
      );

      const parsed = parseStructuredVoiceOutput(fullText);
      return {
        ...parsed,
        modelUsed: model,
      };
    } catch (err: any) {
      lastError = err;
      if (signal?.aborted || err?.code === 'ABORTED' || err?.name === 'AbortError') {
        throw new GeminiServiceError('Anfrage abgebrochen.', {
          status: 499,
          code: 'ABORTED',
          retryable: false,
          endpoint: endpointLabel,
        });
      }

      const status = extractStatusCode(err);
      const errorCode = extractErrorCode(err, status);
      attempts.push({ role, model, status, errorCode });
      const errMeta = logUpstreamError('processChatStream', err, model, status, errorCode);

      // Never retry mid-stream after tokens have already been sent to the client
      if (emittedAnyToken) {
        throw normalizeFinalError(err, attempts, endpointLabel, { ...errMeta, errorSource: 'google' });
      }

      // Immediately abort on 404 (log available models once via GET /v1beta/models, no blind retry)
      if (status === 404) {
        await logAvailableModelsOn404(model);
        throw normalizeFinalError(err, attempts, endpointLabel, { ...errMeta, errorSource: 'google' });
      }

      if (status === 400 || status === 401 || status === 403) {
        throw normalizeFinalError(err, attempts, endpointLabel, { ...errMeta, errorSource: 'google' });
      }

      const isLastAttempt = attemptIdx >= plan.length - 1;
      if (isLastAttempt) {
        break;
      }

      if (isRetryableError(err)) {
        const delayMs = computeBackoffWithJitter(attemptIdx + 1, cfg);
        callbacks.onStatus?.({
          message: 'Kurzer Ausweichversuch...',
          model: plan[attemptIdx + 1],
          attempt: attemptIdx + 1,
        });
        await sleepWithAbort(delayMs, signal);
        continue;
      }

      throw normalizeFinalError(err, attempts, endpointLabel, { ...errMeta, errorSource: 'google' });
    }
  }

  throw normalizeFinalError(lastError, attempts, endpointLabel, {
    errorSource: 'google',
    requestUrl: extractUpstreamUrl(lastError),
    httpMethod: 'POST',
    rawErrorBody: extractRawResponseBody(lastError),
  });
}

/**
 * Non-streaming chat endpoint (uses same bounded routing, backoff & timeouts).
 */
export async function processChat(
  payload: ChatRequestPayload,
  signal?: AbortSignal
): Promise<ChatResponsePayload> {
  return processChatStream(payload, { onDelta: () => {} }, signal);
}

/**
 * Post-drive session evaluation using structured JSON via Interactions API,
 * with the same bounded model chain, backoff + jitter, and hard timeout.
 */
export async function processEvaluation(
  payload: EvaluationRequestPayload,
  signal?: AbortSignal
): Promise<EvaluationResponsePayload> {
  const ai = getAiClient();
  const cfg = getModelRoutingConfig();
  const plan = buildAttemptPlan(cfg);
  const { messages, level, topic, durationMinutes } = payload;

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

  const endpointLabel = `${GEMINI_CONFIG.evaluate.apiMode} → ${GEMINI_CONFIG.evaluate.endpoint}`;
  let lastError: any = null;
  const attempts: ModelAttemptDiagnostic[] = [];

  for (let attemptIdx = 0; attemptIdx < plan.length; attemptIdx++) {
    const model = plan[attemptIdx];
    const role: 'Primary' | 'Fallback' = attemptIdx === 0 ? 'Primary' : 'Fallback';
    try {
      const interaction = await withAttemptTimeout(
        (attemptSignal) =>
          ai.interactions.create(
            {
              model,
              input: `Transcript:\n${conversationText || 'Learner had a brief greeting conversation.'}`,
              system_instruction: systemInstruction,
              generation_config: {
                thinking_level: getThinkingLevelForModel(model),
              },
              response_format: {
                type: 'text',
                mime_type: 'application/json',
                schema: evaluationSchema,
              },
              store: false,
            },
            {
              signal: attemptSignal,
              timeout: cfg.evalAttemptTimeoutMs,
            }
          ),
        cfg.evalAttemptTimeoutMs,
        signal
      );

      const rawText = interaction.output_text?.trim();
      if (!rawText) {
        throw new GeminiServiceError('Keine Auswertung vom Modell erhalten.', {
          status: 503,
          code: 'OVERLOADED',
          retryable: true,
          endpoint: endpointLabel,
        });
      }

      return JSON.parse(rawText) as EvaluationResponsePayload;
    } catch (err: any) {
      lastError = err;
      if (signal?.aborted || err?.code === 'ABORTED') {
        throw normalizeFinalError(err, attempts, endpointLabel);
      }

      const status = extractStatusCode(err);
      const errorCode = extractErrorCode(err, status);
      attempts.push({ role, model, status, errorCode });
      const errMeta = logUpstreamError('processEvaluation', err, model, status, errorCode);

      // Immediately abort on 404 (log available models once, no blind retry)
      if (status === 404) {
        await logAvailableModelsOn404(model);
        throw normalizeFinalError(err, attempts, endpointLabel, { ...errMeta, errorSource: 'google' });
      }

      if (status === 400 || status === 401 || status === 403) {
        throw normalizeFinalError(err, attempts, endpointLabel, { ...errMeta, errorSource: 'google' });
      }

      const isLastAttempt = attemptIdx >= plan.length - 1;
      if (isLastAttempt) break;

      if (isRetryableError(err)) {
        const delayMs = computeBackoffWithJitter(attemptIdx + 1, cfg);
        await sleepWithAbort(delayMs, signal);
        continue;
      }

      throw normalizeFinalError(err, attempts, endpointLabel, { ...errMeta, errorSource: 'google' });
    }
  }

  throw normalizeFinalError(lastError, attempts, endpointLabel, {
    errorSource: 'google',
    requestUrl: extractUpstreamUrl(lastError),
    httpMethod: 'POST',
    rawErrorBody: extractRawResponseBody(lastError),
  });
}

/**
 * Native Gemini TTS via v1beta Interactions API (centralized in GEMINI_CONFIG.tts).
 * Produces natural, clearly articulated WAV audio tailored to CEFR level and speaking speed.
 */
export async function synthesizeSpeech(
  payload: SpeechRequestPayload,
  signal?: AbortSignal
): Promise<SpeechResponsePayload> {
  const endpointLabel = `${GEMINI_CONFIG.tts.apiMode} → ${GEMINI_CONFIG.tts.endpoint}`;
  const cleanText = payload.text?.trim();
  if (!cleanText) {
    throw new GeminiServiceError('Kein Text für die Sprachausgabe vorhanden.', {
      status: 400,
      code: 'UNKNOWN',
      retryable: false,
      endpoint: endpointLabel,
    });
  }

  const audioAi = getAudioAiClient();
  const cfg = getModelRoutingConfig();
  const voice: AllowedAiVoice = ALLOWED_AI_VOICES.includes(payload.voice as AllowedAiVoice)
    ? (payload.voice as AllowedAiVoice)
    : GEMINI_CONFIG.tts.defaultVoice;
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

  const style =
    language.startsWith('de')
      ? `Friendly, clear German voice coach speaking at a ${paceDescriptor}.`
      : `Warm, natural English tutor for car hands-free practice speaking with clear pronunciation, crisp articulation, and ${paceDescriptor}.`;

  const ttsPlan = Array.from(new Set([cfg.ttsPrimaryModel, cfg.ttsFallbackModel]));
  const attempts: ModelAttemptDiagnostic[] = [];
  let lastError: any = null;

  for (let attemptIdx = 0; attemptIdx < ttsPlan.length; attemptIdx++) {
    const model = ttsPlan[attemptIdx];
    const role: 'Primary' | 'Fallback' = attemptIdx === 0 ? 'Primary' : 'Fallback';
    try {
      const interaction = await withAttemptTimeout(
        (attemptSignal) =>
          audioAi.interactions.create(
            {
              model,
              input: [
                {
                  type: 'text',
                  text: cleanText,
                  annotations: [
                    {
                      type: 'speech_metadata',
                      style,
                    },
                  ],
                },
              ],
              response_format: { type: 'audio' },
              generation_config: {
                speech_config: [
                  {
                    language,
                    voice,
                  },
                ],
              },
              store: false,
            },
            {
              signal: attemptSignal,
              timeout: cfg.ttsAttemptTimeoutMs,
            }
          ),
        cfg.ttsAttemptTimeoutMs,
        signal
      );

      const audio = interaction.output_audio;
      if (!audio?.data) {
        throw new GeminiServiceError('Kein Audio-Stream vom Modell erhalten.', {
          status: 503,
          code: 'OVERLOADED',
          retryable: true,
          endpoint: endpointLabel,
        });
      }

      return {
        audioBase64: audio.data,
        mimeType: audio.mime_type || 'audio/wav',
        voice,
        modelUsed: model,
      };
    } catch (err: any) {
      lastError = err;
      if (signal?.aborted || err?.code === 'ABORTED' || err?.name === 'AbortError') {
        throw new GeminiServiceError('Anfrage abgebrochen.', {
          status: 499,
          code: 'ABORTED',
          retryable: false,
          endpoint: endpointLabel,
        });
      }

      const status = extractStatusCode(err);
      const errorCode = extractErrorCode(err, status);
      attempts.push({ role, model, status, errorCode });
      const errMeta = logUpstreamError('synthesizeSpeech', err, model, status, errorCode);

      // Immediately abort on 404 (log available models once, no blind retry)
      if (status === 404) {
        await logAvailableModelsOn404(model);
        throw normalizeFinalError(err, attempts, endpointLabel, { ...errMeta, errorSource: 'google' });
      }

      if (status === 400 || status === 401 || status === 403) {
        throw normalizeFinalError(err, attempts, endpointLabel, { ...errMeta, errorSource: 'google' });
      }

      if (attemptIdx >= ttsPlan.length - 1) break;

      if (isRetryableError(err)) {
        const delayMs = computeBackoffWithJitter(attemptIdx + 1, cfg);
        await sleepWithAbort(delayMs, signal);
        continue;
      }

      throw normalizeFinalError(err, attempts, endpointLabel, { ...errMeta, errorSource: 'google' });
    }
  }

  throw normalizeFinalError(lastError, attempts, endpointLabel, {
    errorSource: 'google',
    requestUrl: extractUpstreamUrl(lastError),
    httpMethod: 'POST',
    rawErrorBody: extractRawResponseBody(lastError),
  });
}

/**
 * Streaming Gemini TTS via v1beta Interactions API (stream: true).
 * Emits raw L16 PCM base64 chunks (24kHz, mono, 16-bit LE) as soon as the first bytes arrive.
 */
export async function synthesizeSpeechStream(
  payload: SpeechRequestPayload,
  onAudioChunk: (pcmBase64: string) => void,
  signal?: AbortSignal
): Promise<{ voice: string; modelUsed: string }> {
  const endpointLabel = `${GEMINI_CONFIG.tts.apiMode} → ${GEMINI_CONFIG.tts.endpoint}`;
  const cleanText = payload.text?.trim();
  if (!cleanText) {
    throw new GeminiServiceError('Kein Text für die Sprachausgabe vorhanden.', {
      status: 400,
      code: 'UNKNOWN',
      retryable: false,
      endpoint: endpointLabel,
    });
  }

  const audioAi = getAudioAiClient();
  const cfg = getModelRoutingConfig();
  const voice: AllowedAiVoice = ALLOWED_AI_VOICES.includes(payload.voice as AllowedAiVoice)
    ? (payload.voice as AllowedAiVoice)
    : GEMINI_CONFIG.tts.defaultVoice;
  const language = payload.language || 'en-US';
  const rate = typeof payload.rate === 'number' ? payload.rate : 1.0;

  const pace =
    rate <= 0.8
      ? 'slow, clear pace'
      : rate <= 0.92 || payload.level === 'A2'
      ? 'calm, clear pace'
      : rate >= 1.15
      ? 'lively, fluent pace'
      : 'natural, clear pace';

  const style = language.startsWith('de')
    ? `Clear, friendly German coach, ${pace}.`
    : `Warm, clear English coach, ${pace}.`;

  const ttsPlan = Array.from(new Set([cfg.ttsPrimaryModel, cfg.ttsFallbackModel]));
  const attempts: ModelAttemptDiagnostic[] = [];
  let lastError: any = null;

  for (let attemptIdx = 0; attemptIdx < ttsPlan.length; attemptIdx++) {
    const model = ttsPlan[attemptIdx];
    const role: 'Primary' | 'Fallback' = attemptIdx === 0 ? 'Primary' : 'Fallback';
    let emittedAnyAudio = false;

    const attemptAbort = new AbortController();
    let timedOut = false;
    const onParentAbort = () => attemptAbort.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });

    let firstByteTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timedOut = true;
      attemptAbort.abort();
    }, 6500);

    const clearTimer = () => {
      if (firstByteTimer) {
        clearTimeout(firstByteTimer);
        firstByteTimer = null;
      }
    };

    try {
      const openTtsStream = (includeLanguage: boolean) =>
        audioAi.interactions.create(
          {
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
          },
          {
            signal: attemptAbort.signal,
            timeout: 15000,
          }
        );

      let stream;
      try {
        stream = await openTtsStream(true);
      } catch (openErr: any) {
        if (extractStatusCode(openErr) === 400) {
          stream = await openTtsStream(false);
        } else {
          throw openErr;
        }
      }

      for await (const event of stream) {
        if (attemptAbort.signal.aborted) break;
        if (
          event.event_type === 'step.delta' &&
          event.delta?.type === 'audio' &&
          typeof event.delta.data === 'string' &&
          event.delta.data.length > 0
        ) {
          if (!emittedAnyAudio) {
            clearTimer();
            emittedAnyAudio = true;
          }
          onAudioChunk(event.delta.data);
        }
      }

      clearTimer();

      if (!emittedAnyAudio) {
        throw new GeminiServiceError('Kein Audio-Stream vom Modell erhalten.', {
          status: 503,
          code: 'OVERLOADED',
          retryable: true,
          endpoint: endpointLabel,
        });
      }

      return { voice, modelUsed: model };
    } catch (err: any) {
      clearTimer();
      lastError = err;
      if (signal?.aborted && !timedOut) {
        throw new GeminiServiceError('Anfrage abgebrochen.', {
          status: 499,
          code: 'ABORTED',
          retryable: false,
          endpoint: endpointLabel,
        });
      }
      const status = timedOut ? 504 : extractStatusCode(err);
      const errorCode = timedOut ? 'TIMEOUT' : extractErrorCode(err, status);
      attempts.push({ role, model, status, errorCode });
      if (emittedAnyAudio || status === 404 || status === 400 || status === 401 || status === 403) {
        break;
      }
    } finally {
      clearTimer();
      signal?.removeEventListener('abort', onParentAbort);
    }
  }

  throw normalizeFinalError(lastError, attempts, endpointLabel, {
    errorSource: 'google',
    requestUrl: extractUpstreamUrl(lastError),
    httpMethod: 'POST',
    rawErrorBody: extractRawResponseBody(lastError),
  });
}
