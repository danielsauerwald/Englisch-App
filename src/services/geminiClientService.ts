import {
  ConversationMessage,
  CEFRLevel,
  TopicMode,
  CorrectionMode,
  TranslationMode,
} from '../types/index.ts';
import { GEMINI_CONFIG } from '../config/geminiConfig.ts';

export interface DriveMemoryUpdate {
  covered_topics: string[];
  angles: string[];
  banned_next: string[];
  follow_up: string;
}

export interface ChatResponse {
  englishText: string;
  germanTranslation?: string;
  correctionFeedback?: string;
  memoryUpdate?: DriveMemoryUpdate;
  detectedCommand?: string;
  commandAcknowledgement?: string;
  suggestedFollowUp?: string;
  modelUsed?: string;
}

export interface EvaluationResponse {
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
  memoryUpdate?: DriveMemoryUpdate;
}

export type ClientErrorCode =
  | 'OVERLOADED'
  | 'TIMEOUT'
  | 'NOT_FOUND'
  | 'AUTH'
  | 'ABORTED'
  | 'NETWORK'
  | 'UNKNOWN';

export interface ModelAttemptDiagnostic {
  role: 'Primary' | 'Fallback';
  model: string;
  status: number;
  errorCode: string;
}

export interface SpeechResponse {
  audioBase64: string;
  mimeType: string;
  voice: string;
  modelUsed: string;
}

export type ErrorSource = 'google' | 'server' | 'client';

export class GeminiClientError extends Error {
  public readonly code: ClientErrorCode;
  public readonly retryable: boolean;
  public readonly status?: number;
  public readonly attempts?: ModelAttemptDiagnostic[];
  public readonly modelsCalled?: string[];
  public readonly endpoint?: string;
  public readonly errorSource?: ErrorSource;
  public readonly requestUrl?: string;
  public readonly httpMethod?: string;
  public readonly rawErrorBody?: string;

  constructor(
    message: string,
    code: ClientErrorCode = 'UNKNOWN',
    retryable = true,
    details?: {
      status?: number;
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
    this.name = 'GeminiClientError';
    this.code = code;
    this.retryable = retryable;
    this.status = details?.status;
    this.attempts = details?.attempts;
    this.modelsCalled = details?.modelsCalled;
    this.endpoint = details?.endpoint;
    this.errorSource = details?.errorSource;
    this.requestUrl = details?.requestUrl;
    this.httpMethod = details?.httpMethod;
    this.rawErrorBody = details?.rawErrorBody;
  }
}

export interface FormattedErrorDiagnostics {
  sourceLine: string | null;
  urlLine: string | null;
  statusLine: string | null;
  modelsLine: string | null;
  bodyLine: string | null;
  endpointLine: string | null;
}

function sanitizeClientUrl(url?: string): string {
  if (!url) return '';
  return url.replace(/([?&]key=)[^&]+/gi, '$1***REDACTED***');
}

function resolveFullUrl(endpointPath: string, responseUrl?: string): string {
  if (responseUrl && responseUrl.trim()) {
    return sanitizeClientUrl(responseUrl.trim());
  }
  if (typeof window !== 'undefined' && window.location?.origin) {
    try {
      return sanitizeClientUrl(new URL(endpointPath, window.location.origin).href);
    } catch {
      return sanitizeClientUrl(endpointPath);
    }
  }
  return sanitizeClientUrl(endpointPath);
}

function extractSnippetFromRawBody(rawBody: string): string {
  if (!rawBody) return '';
  const trimmed = rawBody.trim();
  try {
    const parsed = JSON.parse(trimmed);
    const msg =
      parsed?.error?.message ||
      parsed?.message ||
      (typeof parsed?.error === 'string' ? parsed.error : null);
    if (typeof msg === 'string' && msg.trim()) {
      return msg.trim();
    }
  } catch {
    // Plain text or HTML body
  }
  const withoutTags = trimmed
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const display = withoutTags || trimmed;
  return display.length > 260 ? `${display.slice(0, 260)}...` : display;
}

export function formatErrorDiagnostics(err: unknown): FormattedErrorDiagnostics {
  if (!(err instanceof GeminiClientError)) {
    return {
      sourceLine: null,
      urlLine: null,
      statusLine: null,
      modelsLine: null,
      bodyLine: null,
      endpointLine: null,
    };
  }

  const sourceLine =
    err.errorSource === 'google'
      ? 'Fehlerquelle: Google Gemini API'
      : err.errorSource === 'server'
      ? 'Fehlerquelle: Eigener Server / Hosting (nicht Google API)'
      : err.errorSource === 'client'
      ? 'Fehlerquelle: Netzwerk / Browser'
      : null;

  const urlLine = err.requestUrl
    ? `URL: ${err.httpMethod || 'POST'} ${sanitizeClientUrl(err.requestUrl)}`
    : null;

  const statusLine =
    err.attempts && err.attempts.length > 0
      ? err.attempts.map((a) => `${a.role}: ${a.model} (${a.status} ${a.errorCode})`).join(' | ')
      : err.status
      ? `HTTP ${err.status} (${err.code})`
      : err.code && err.code !== 'UNKNOWN'
      ? err.code
      : null;

  const uniqueModels =
    err.modelsCalled && err.modelsCalled.length > 0
      ? err.modelsCalled
      : err.attempts && err.attempts.length > 0
      ? Array.from(new Set(err.attempts.map((a) => a.model)))
      : [];

  const modelsLine = uniqueModels.length > 0 ? `Modell-ID: ${uniqueModels.join(', ')}` : null;

  const snippet = err.rawErrorBody ? extractSnippetFromRawBody(err.rawErrorBody) : '';
  const bodyLine = snippet && snippet !== err.message ? `Antwort-Body: ${snippet}` : null;

  const endpointLine = err.endpoint ? `Endpunkt/Modus: ${err.endpoint}` : null;

  return { sourceLine, urlLine, statusLine, modelsLine, bodyLine, endpointLine };
}

const DEFAULT_OVERLOAD_MESSAGE = 'Modell vorübergehend ausgelastet – erneut versuchen';

/**
 * Hard client-side timeouts to guarantee UI never hangs on "Starting conversation..." or "Überlegt...".
 */
const CLIENT_CONNECT_TIMEOUT_MS = 9000;
const CLIENT_TOTAL_TURN_TIMEOUT_MS = 18000;
const CLIENT_EVAL_TIMEOUT_MS = 26000;
const CLIENT_TTS_TIMEOUT_MS = 6500;
const CLIENT_TTS_FIRST_CHUNK_TIMEOUT_MS = 5000;

function createLinkedController(
  externalSignal?: AbortSignal,
  timeoutMs?: number
): {
  controller: AbortController;
  isTimedOut: () => boolean;
  cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  if (typeof timeoutMs === 'number' && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  return {
    controller,
    isTimedOut: () => timedOut,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

/**
 * Splits incoming streamed text into complete spoken English sentences
 * while holding back any trailing "[DE]" / "[TIP]" section markers.
 */
class EnglishStreamSentenceExtractor {
  private rawBuffer = '';
  private emittedUpTo = 0;
  private reachedMetaSection = false;

  public push(chunk: string): {
    partialEnglish: string;
    completeSentences: string[];
    englishFinished: boolean;
  } {
    this.rawBuffer += chunk;

    const deMatch =
      this.rawBuffer.match(/(?:^|\n)\s*(?:\[DE\]|DE:|Deutsch:)/i) || this.rawBuffer.match(/\[DE\]/i);
    const tipMatch =
      this.rawBuffer.match(/(?:^|\n)\s*(?:\[TIP\]|TIP:)/i) || this.rawBuffer.match(/\[TIP\]/i);
    const memMatch = this.rawBuffer.match(/(?:^|\n)\s*MEMORY_UPDATE:/i);
    const markers = [
      deMatch?.index ?? -1,
      tipMatch?.index ?? -1,
      memMatch?.index ?? -1,
    ].filter((i) => i !== -1);

    let safeEnd = this.rawBuffer.length;
    if (markers.length > 0) {
      this.reachedMetaSection = true;
      safeEnd = Math.min(...markers);
    } else {
      // Hold back trailing partial marker prefix like "[", "[D", "[DE", "[T", "[TI", "[TIP", "\nDE", "\nDeut", "\nMEMORY"
      const lastBracket = this.rawBuffer.lastIndexOf('[');
      if (lastBracket !== -1 && this.rawBuffer.length - lastBracket <= 5) {
        safeEnd = lastBracket;
      } else {
        const lastNewline = this.rawBuffer.lastIndexOf('\n');
        if (lastNewline !== -1 && this.rawBuffer.length - lastNewline <= 16) {
          const tail = this.rawBuffer.slice(lastNewline + 1).trim();
          if (/^(de|deutsch|tip|mem|memory|memory_update)/i.test(tail)) {
            safeEnd = lastNewline;
          }
        }
      }
    }

    const englishSlice = this.rawBuffer.slice(0, safeEnd).replace(/\*\*/g, '');
    const completeSentences: string[] = [];

    const unemitted = englishSlice.slice(this.emittedUpTo);
    const sentenceRegex = /[^.!?]+[.!?]+(?=\s+|$)/g;
    let match: RegExpExecArray | null;
    let lastMatchEnd = 0;

    while ((match = sentenceRegex.exec(unemitted)) !== null) {
      const candidate = match[0].trim();
      const endPos = match.index + match[0].length;
      const hasTrailingSpace = endPos < unemitted.length && /\s/.test(unemitted[endPos]);
      const isAbbreviation = /\b(mr|mrs|ms|dr|prof|st|vs|etc|e\.g|i\.e|u\.s)\.$/i.test(candidate);
      // Flush Sentence 1 immediately upon punctuation (without waiting for the next word/space)
      const isFastFirstSentence =
        this.emittedUpTo === 0 && candidate.length >= 6 && !isAbbreviation;
      if (candidate.length > 0 && (hasTrailingSpace || this.reachedMetaSection || isFastFirstSentence)) {
        completeSentences.push(candidate);
        lastMatchEnd = endPos;
      }
    }

    if (lastMatchEnd > 0) {
      this.emittedUpTo += lastMatchEnd;
      while (this.emittedUpTo < englishSlice.length && /\s/.test(englishSlice[this.emittedUpTo])) {
        this.emittedUpTo++;
      }
    }

    return {
      partialEnglish: englishSlice.trim(),
      completeSentences,
      englishFinished: this.reachedMetaSection,
    };
  }

  public flushRemaining(finalEnglishText?: string): string | null {
    const source = (finalEnglishText ?? this.rawBuffer.split(/\[DE\]|\[TIP\]/)[0])
      .replace(/\*\*/g, '')
      .trim();
    if (!source) return null;
    if (this.emittedUpTo >= source.length) return null;
    const remainder = source.slice(this.emittedUpTo).trim();
    this.emittedUpTo = source.length;
    return remainder || null;
  }
}

async function buildHttpError(
  response: Response,
  endpointPath: string,
  fallbackEndpointLabel: string,
  method = 'POST'
): Promise<GeminiClientError> {
  const rawBody = await response.text().catch(() => '');
  let errBody: any = null;
  if (rawBody.trim()) {
    try {
      errBody = JSON.parse(rawBody);
    } catch {
      errBody = null;
    }
  }

  const attempts = Array.isArray(errBody?.attempts)
    ? (errBody.attempts as ModelAttemptDiagnostic[])
    : undefined;

  const isFromGoogle =
    errBody?.errorSource === 'google' || (Array.isArray(attempts) && attempts.length > 0);
  const errorSource: ErrorSource = isFromGoogle ? 'google' : 'server';

  const calledEndpointUrl = resolveFullUrl(endpointPath, response.url);
  const requestUrl =
    isFromGoogle && typeof errBody?.requestUrl === 'string' && errBody.requestUrl.trim()
      ? sanitizeClientUrl(errBody.requestUrl)
      : calledEndpointUrl;
  const httpMethod = typeof errBody?.httpMethod === 'string' ? errBody.httpMethod : method;
  const modelsCalled = Array.isArray(errBody?.modelsCalled)
    ? (errBody.modelsCalled as string[])
    : undefined;
  const endpoint =
    typeof errBody?.endpoint === 'string'
      ? errBody.endpoint
      : isFromGoogle
      ? fallbackEndpointLabel
      : `Eigener Server → ${endpointPath}`;
  const rawErrorBody =
    typeof errBody?.rawErrorBody === 'string' && errBody.rawErrorBody.trim()
      ? errBody.rawErrorBody
      : rawBody;

  console.error('[API HTTP Error]', {
    source: errorSource,
    httpMethod,
    requestUrl,
    calledEndpointUrl,
    status: response.status,
    backendHeader: response.headers.get('X-DriveEnglish-Backend'),
    responseBody: rawErrorBody || rawBody || '(leer)',
  });

  const bodySnippet = extractSnippetFromRawBody(rawErrorBody || rawBody);
  const serverOrGoogleLabel = isFromGoogle ? 'Google API' : 'Eigener Server';

  let message: string;
  if (typeof errBody?.error === 'string' && errBody.error.trim()) {
    message = errBody.error.trim();
  } else if (typeof errBody?.message === 'string' && errBody.message.trim()) {
    message = errBody.message.trim();
  } else if (response.status === 404) {
    message = isFromGoogle
      ? `HTTP 404 (Google API): ${bodySnippet || 'Ressource nicht gefunden'}`
      : `HTTP 404 (Eigener Server): Route ${endpointPath} nicht gefunden`;
  } else if (response.status === 429 || response.status === 503 || response.status === 504) {
    message = bodySnippet || DEFAULT_OVERLOAD_MESSAGE;
  } else {
    message = `HTTP ${response.status} (${serverOrGoogleLabel}): ${bodySnippet || response.statusText || 'Unbekannter Fehler'}`;
  }

  const code: ClientErrorCode =
    (errBody?.code as ClientErrorCode) ||
    (response.status === 404
      ? 'NOT_FOUND'
      : response.status === 504
      ? 'TIMEOUT'
      : response.status === 429 || response.status === 503
      ? 'OVERLOADED'
      : response.status === 401 || response.status === 403
      ? 'AUTH'
      : 'UNKNOWN');

  const retryable =
    typeof errBody?.retryable === 'boolean'
      ? errBody.retryable
      : response.status === 429 || response.status >= 500;

  return new GeminiClientError(message, code, retryable, {
    status: response.status,
    attempts,
    modelsCalled,
    endpoint,
    errorSource,
    requestUrl,
    httpMethod,
    rawErrorBody: rawErrorBody || rawBody || undefined,
  });
}

export const geminiClientService = {
  /**
   * Streams a low-latency voice turn from the server SSE endpoint (/api/chat/stream).
   * Server handles explicit model routing (primary -> fallback), max 1 retry, and backoff+jitter.
   * Client enforces hard connect + turn timeouts via AbortController.
   */
  async chatStream(params: {
    messages: ConversationMessage[];
    level: CEFRLevel;
    topicMode: TopicMode;
    customTopic?: string;
    correctionMode: CorrectionMode;
    translationMode: TranslationMode;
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
    signal?: AbortSignal;
    onStatusUpdate?: (status: string) => void;
    onPartialText?: (englishSoFar: string) => void;
    onSentenceReady?: (sentence: string) => void;
    onEnglishComplete?: (fullEnglishText: string) => void;
  }): Promise<ChatResponse> {
    const {
      messages,
      level,
      topicMode,
      customTopic,
      correctionMode,
      translationMode,
      timeRemainingMinutes,
      targetDurationMinutes,
      elapsedMinutes,
      exchangeCount,
      currentSpeed,
      isInitial,
      sessionSeedTopics,
      recentHistorySummary,
      bannedThisSession,
      requestMemoryWrapUp,
      signal,
      onStatusUpdate,
      onPartialText,
      onSentenceReady,
      onEnglishComplete,
    } = params;

    // Total turn timeout + separate connect timeout until response headers arrive
    const totalGuard = createLinkedController(signal, CLIENT_TOTAL_TURN_TIMEOUT_MS);
    let connectTimedOut = false;
    const connectTimer = setTimeout(() => {
      connectTimedOut = true;
      totalGuard.controller.abort();
    }, topicMode === 'news' ? 12000 : CLIENT_CONNECT_TIMEOUT_MS);

    const chatEndpointPath = GEMINI_CONFIG.chat.endpoint;
    const chatEndpointLabel = `${GEMINI_CONFIG.chat.apiMode} → ${chatEndpointPath}`;
    const fullChatEndpointUrl = resolveFullUrl(chatEndpointPath);

    try {
      const response = await fetch(chatEndpointPath, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({
          messages: messages.map((m) => ({ role: m.role, content: m.content })),
          level,
          topicMode,
          customTopic,
          correctionMode,
          translationMode,
          timeRemainingMinutes,
          targetDurationMinutes,
          elapsedMinutes,
          exchangeCount,
          currentSpeed,
          isInitial,
          sessionSeedTopics,
          recentHistorySummary,
          bannedThisSession,
          requestMemoryWrapUp,
        }),
        signal: totalGuard.controller.signal,
      });

      clearTimeout(connectTimer);

      if (!response.ok) {
        throw await buildHttpError(response, chatEndpointPath, chatEndpointLabel, 'POST');
      }

      if (!response.body) {
        throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'NETWORK', true, {
          endpoint: chatEndpointLabel,
          errorSource: 'server',
          requestUrl: resolveFullUrl(chatEndpointPath, response.url),
          httpMethod: 'POST',
        });
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      const extractor = new EnglishStreamSentenceExtractor();

      let sseBuffer = '';
      let hasNotifiedEnglishComplete = false;
      const streamState: {
        finalPayload: ChatResponse | null;
        streamError: GeminiClientError | null;
      } = {
        finalPayload: null,
        streamError: null,
      };

      const handleSseBlock = (block: string) => {
        const lines = block.split(/\r?\n/);
        let eventName = 'message';
        const dataLines: string[] = [];

        for (const line of lines) {
          if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trim());
          }
        }

        if (dataLines.length === 0) return;
        const dataStr = dataLines.join('\n');
        let parsed: any;
        try {
          parsed = JSON.parse(dataStr);
        } catch {
          return;
        }

        if (eventName === 'status' && parsed?.message) {
          onStatusUpdate?.(parsed.message);
        } else if (eventName === 'delta' && typeof parsed?.text === 'string') {
          const { partialEnglish, completeSentences, englishFinished } = extractor.push(
            parsed.text
          );
          if (partialEnglish) {
            onPartialText?.(partialEnglish);
          }
          for (const sentence of completeSentences) {
            onSentenceReady?.(sentence);
          }
          if (englishFinished && !hasNotifiedEnglishComplete && partialEnglish) {
            hasNotifiedEnglishComplete = true;
            onEnglishComplete?.(partialEnglish);
          }
        } else if (eventName === 'done') {
          streamState.finalPayload = parsed as ChatResponse;
          if (!hasNotifiedEnglishComplete && parsed?.englishText?.trim()) {
            hasNotifiedEnglishComplete = true;
            onEnglishComplete?.(parsed.englishText.trim());
          }
        } else if (eventName === 'error') {
          const errStatus = typeof parsed?.status === 'number' ? parsed.status : undefined;
          const isNotFound = errStatus === 404 || parsed?.code === 'NOT_FOUND';
          const errorSource: ErrorSource =
            parsed?.errorSource === 'server' ? 'server' : 'google';
          const requestUrl =
            typeof parsed?.requestUrl === 'string' && parsed.requestUrl.trim()
              ? sanitizeClientUrl(parsed.requestUrl)
              : resolveFullUrl(chatEndpointPath, response.url);
          const httpMethod = typeof parsed?.httpMethod === 'string' ? parsed.httpMethod : 'POST';
          const rawErrorBody =
            typeof parsed?.rawErrorBody === 'string' ? parsed.rawErrorBody : dataStr;

          console.error('[API SSE Stream Error]', {
            source: errorSource,
            httpMethod,
            requestUrl,
            status: errStatus,
            code: parsed?.code,
            attempts: parsed?.attempts,
            responseBody: rawErrorBody,
          });

          const fallbackMsg = isNotFound
            ? `HTTP 404 (${errorSource === 'google' ? 'Google API' : 'Eigener Server'}): ${extractSnippetFromRawBody(rawErrorBody) || 'Nicht gefunden'}`
            : DEFAULT_OVERLOAD_MESSAGE;

          streamState.streamError = new GeminiClientError(
            parsed?.message || parsed?.error || fallbackMsg,
            (parsed?.code as ClientErrorCode) || (isNotFound ? 'NOT_FOUND' : 'OVERLOADED'),
            isNotFound ? false : parsed?.retryable ?? true,
            {
              status: errStatus,
              attempts: Array.isArray(parsed?.attempts)
                ? (parsed.attempts as ModelAttemptDiagnostic[])
                : undefined,
              modelsCalled: Array.isArray(parsed?.modelsCalled)
                ? (parsed.modelsCalled as string[])
                : undefined,
              endpoint:
                typeof parsed?.endpoint === 'string' ? parsed.endpoint : chatEndpointLabel,
              errorSource,
              requestUrl,
              httpMethod,
              rawErrorBody,
            }
          );
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        sseBuffer += decoder.decode(value, { stream: true });
        const blocks = sseBuffer.split(/\r?\n\r?\n/);
        sseBuffer = blocks.pop() || '';

        for (const block of blocks) {
          if (block.trim()) {
            handleSseBlock(block);
          }
        }
      }

      if (sseBuffer.trim()) {
        handleSseBlock(sseBuffer);
      }

      if (streamState.streamError) {
        throw streamState.streamError;
      }

      const payload = streamState.finalPayload;
      if (!payload || !payload.englishText) {
        throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'OVERLOADED', true, {
          endpoint: chatEndpointLabel,
          errorSource: 'server',
          requestUrl: resolveFullUrl(chatEndpointPath, response.url),
          httpMethod: 'POST',
        });
      }

      const trailingSentence = extractor.flushRemaining(payload.englishText);
      if (trailingSentence) {
        onSentenceReady?.(trailingSentence);
      }

      return payload;
    } catch (err: any) {
      clearTimeout(connectTimer);

      if (err instanceof GeminiClientError) {
        throw err;
      }

      if (signal?.aborted) {
        throw new GeminiClientError('Anfrage abgebrochen.', 'ABORTED', false);
      }

      if (connectTimedOut || totalGuard.isTimedOut() || err?.name === 'AbortError') {
        console.error('[API Timeout]', {
          source: 'client',
          httpMethod: 'POST',
          requestUrl: fullChatEndpointUrl,
          status: 504,
          responseBody: 'Client-seitiges Timeout überschritten',
        });
        throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'TIMEOUT', true, {
          status: 504,
          endpoint: chatEndpointLabel,
          errorSource: 'client',
          requestUrl: fullChatEndpointUrl,
          httpMethod: 'POST',
        });
      }

      console.error('[API Network Error]', {
        source: 'client',
        httpMethod: 'POST',
        requestUrl: fullChatEndpointUrl,
        responseBody: String(err?.message || err),
      });
      throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'NETWORK', true, {
        endpoint: chatEndpointLabel,
        errorSource: 'client',
        requestUrl: fullChatEndpointUrl,
        httpMethod: 'POST',
        rawErrorBody: String(err?.message || err),
      });
    } finally {
      clearTimeout(connectTimer);
      totalGuard.cleanup();
    }
  },

  async evaluate(params: {
    messages: ConversationMessage[];
    level: string;
    topic: string;
    durationMinutes: number;
    signal?: AbortSignal;
  }): Promise<EvaluationResponse> {
    const { messages, level, topic, durationMinutes, signal } = params;
    const guard = createLinkedController(signal, CLIENT_EVAL_TIMEOUT_MS);

    const evalEndpointPath = GEMINI_CONFIG.evaluate.endpoint;
    const evalEndpointLabel = `${GEMINI_CONFIG.evaluate.apiMode} → ${evalEndpointPath}`;
    const fullEvalEndpointUrl = resolveFullUrl(evalEndpointPath);

    try {
      const response = await fetch(evalEndpointPath, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: messages.map((m) => ({ role: m.role, content: m.content })),
          level,
          topic,
          durationMinutes,
        }),
        signal: guard.controller.signal,
      });

      if (!response.ok) {
        throw await buildHttpError(response, evalEndpointPath, evalEndpointLabel, 'POST');
      }

      const data = await response.json().catch(() => null);
      if (!data) {
        throw new GeminiClientError('Ungültige JSON-Antwort vom Server.', 'UNKNOWN', true, {
          status: response.status,
          endpoint: evalEndpointLabel,
          errorSource: 'server',
          requestUrl: resolveFullUrl(evalEndpointPath, response.url),
          httpMethod: 'POST',
        });
      }

      return data as EvaluationResponse;
    } catch (err: any) {
      if (err instanceof GeminiClientError) throw err;
      if (signal?.aborted) {
        throw new GeminiClientError('Auswertung abgebrochen.', 'ABORTED', false);
      }
      if (guard.isTimedOut() || err?.name === 'AbortError') {
        throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'TIMEOUT', true, {
          status: 504,
          endpoint: evalEndpointLabel,
          errorSource: 'client',
          requestUrl: fullEvalEndpointUrl,
          httpMethod: 'POST',
        });
      }
      throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'NETWORK', true, {
        endpoint: evalEndpointLabel,
        errorSource: 'client',
        requestUrl: fullEvalEndpointUrl,
        httpMethod: 'POST',
        rawErrorBody: String(err?.message || err),
      });
    } finally {
      guard.cleanup();
    }
  },

  /**
   * Generates natural spoken WAV audio via server-side Gemini TTS (/api/tts).
   */
  async synthesizeSpeech(params: {
    text: string;
    voice: string;
    language?: string;
    rate?: number;
    level?: CEFRLevel;
    signal?: AbortSignal;
  }): Promise<SpeechResponse> {
    const { text, voice, language = 'en-US', rate = 1.0, level, signal } = params;
    const guard = createLinkedController(signal, CLIENT_TTS_TIMEOUT_MS);
    const ttsEndpointPath = GEMINI_CONFIG.tts.endpoint;
    const ttsEndpointLabel = `${GEMINI_CONFIG.tts.apiMode} → ${ttsEndpointPath}`;
    const fullTtsEndpointUrl = resolveFullUrl(ttsEndpointPath);

    try {
      const response = await fetch(ttsEndpointPath, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, voice, language, rate, level }),
        signal: guard.controller.signal,
      });

      if (!response.ok) {
        throw await buildHttpError(response, ttsEndpointPath, ttsEndpointLabel, 'POST');
      }

      const data = await response.json().catch(() => null);
      if (!data?.audioBase64) {
        throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'OVERLOADED', true, {
          status: response.status || 503,
          endpoint: ttsEndpointLabel,
          errorSource: 'server',
          requestUrl: resolveFullUrl(ttsEndpointPath, response.url),
          httpMethod: 'POST',
        });
      }

      return data as SpeechResponse;
    } catch (err: any) {
      if (err instanceof GeminiClientError) throw err;
      if (signal?.aborted) {
        throw new GeminiClientError('Sprachausgabe abgebrochen.', 'ABORTED', false);
      }
      if (guard.isTimedOut() || err?.name === 'AbortError') {
        throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'TIMEOUT', true, {
          status: 504,
          endpoint: ttsEndpointLabel,
          errorSource: 'client',
          requestUrl: fullTtsEndpointUrl,
          httpMethod: 'POST',
        });
      }
      throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'NETWORK', true, {
        endpoint: ttsEndpointLabel,
        errorSource: 'client',
        requestUrl: fullTtsEndpointUrl,
        httpMethod: 'POST',
        rawErrorBody: String(err?.message || err),
      });
    } finally {
      guard.cleanup();
    }
  },

  /**
   * Streams raw 24kHz mono 16-bit LE PCM audio chunks from /api/tts (stream: true)
   * so playback starts immediately upon the first ~150ms chunk instead of waiting for a full WAV.
   */
  async synthesizeSpeechStream(params: {
    text: string;
    voice: string;
    language?: string;
    rate?: number;
    level?: CEFRLevel;
    signal?: AbortSignal;
    onAudioChunk: (pcmBase64: string, sampleRate: number) => void;
  }): Promise<{ voice: string; modelUsed?: string; chunksReceived: number }> {
    const { text, voice, language = 'en-US', rate = 1.0, level, signal, onAudioChunk } = params;
    const guard = createLinkedController(signal, 16000);
    let firstChunkTimedOut = false;
    let chunksReceived = 0;

    let firstChunkTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      if (chunksReceived === 0) {
        firstChunkTimedOut = true;
        guard.controller.abort();
      }
    }, CLIENT_TTS_FIRST_CHUNK_TIMEOUT_MS);

    const clearFirstChunkTimer = () => {
      if (firstChunkTimer) {
        clearTimeout(firstChunkTimer);
        firstChunkTimer = null;
      }
    };

    const ttsEndpointPath = GEMINI_CONFIG.tts.endpoint;
    const ttsEndpointLabel = `${GEMINI_CONFIG.tts.apiMode} → ${ttsEndpointPath}`;
    const fullTtsEndpointUrl = resolveFullUrl(ttsEndpointPath);

    try {
      const response = await fetch(ttsEndpointPath, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({ text, voice, language, rate, level, stream: true }),
        signal: guard.controller.signal,
      });

      if (!response.ok) {
        clearFirstChunkTimer();
        throw await buildHttpError(response, ttsEndpointPath, ttsEndpointLabel, 'POST');
      }

      if (!response.body) {
        clearFirstChunkTimer();
        throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'NETWORK', true, {
          endpoint: ttsEndpointLabel,
          errorSource: 'server',
          requestUrl: resolveFullUrl(ttsEndpointPath, response.url),
          httpMethod: 'POST',
        });
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let sseBuffer = '';
      let modelUsed: string | undefined;
      let streamError: GeminiClientError | null = null;

      const handleBlock = (block: string) => {
        const lines = block.split(/\r?\n/);
        let eventName = 'message';
        const dataLines: string[] = [];
        for (const line of lines) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length === 0) return;
        let parsed: any;
        try {
          parsed = JSON.parse(dataLines.join('\n'));
        } catch {
          return;
        }

        if (eventName === 'audio' && typeof parsed?.pcmBase64 === 'string' && parsed.pcmBase64) {
          if (chunksReceived === 0) {
            clearFirstChunkTimer();
          }
          chunksReceived += 1;
          onAudioChunk(parsed.pcmBase64, typeof parsed.sampleRate === 'number' ? parsed.sampleRate : 24000);
        } else if (eventName === 'done') {
          modelUsed = parsed?.modelUsed;
        } else if (eventName === 'error') {
          streamError = new GeminiClientError(
            parsed?.message || DEFAULT_OVERLOAD_MESSAGE,
            (parsed?.code as ClientErrorCode) || 'OVERLOADED',
            true,
            {
              status: parsed?.status || 503,
              endpoint: ttsEndpointLabel,
              errorSource: 'google',
              requestUrl: fullTtsEndpointUrl,
              httpMethod: 'POST',
            }
          );
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
        const blocks = sseBuffer.split(/\r?\n\r?\n/);
        sseBuffer = blocks.pop() || '';
        for (const block of blocks) {
          if (block.trim()) handleBlock(block);
        }
      }

      if (sseBuffer.trim()) {
        handleBlock(sseBuffer);
      }

      clearFirstChunkTimer();

      if (streamError && chunksReceived === 0) {
        throw streamError;
      }

      if (chunksReceived === 0) {
        throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'OVERLOADED', true, {
          status: 503,
          endpoint: ttsEndpointLabel,
          errorSource: 'server',
          requestUrl: fullTtsEndpointUrl,
          httpMethod: 'POST',
        });
      }

      return { voice, modelUsed, chunksReceived };
    } catch (err: any) {
      clearFirstChunkTimer();
      if (err instanceof GeminiClientError) throw err;
      if (signal?.aborted) {
        throw new GeminiClientError('Sprachausgabe abgebrochen.', 'ABORTED', false);
      }
      if (firstChunkTimedOut || guard.isTimedOut() || err?.name === 'AbortError') {
        throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'TIMEOUT', true, {
          status: 504,
          endpoint: ttsEndpointLabel,
          errorSource: 'client',
          requestUrl: fullTtsEndpointUrl,
          httpMethod: 'POST',
        });
      }
      throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'NETWORK', true, {
        endpoint: ttsEndpointLabel,
        errorSource: 'client',
        requestUrl: fullTtsEndpointUrl,
        httpMethod: 'POST',
        rawErrorBody: String(err?.message || err),
      });
    } finally {
      clearFirstChunkTimer();
      guard.cleanup();
    }
  },
};
