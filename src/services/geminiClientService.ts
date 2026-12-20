import {
  ConversationMessage,
  CEFRLevel,
  TopicMode,
  CorrectionMode,
  TranslationMode,
} from '../types/index.ts';
import { GEMINI_CONFIG } from '../config/geminiConfig.ts';

export interface ChatResponse {
  englishText: string;
  germanTranslation?: string;
  correctionFeedback?: string;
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

export class GeminiClientError extends Error {
  public readonly code: ClientErrorCode;
  public readonly retryable: boolean;
  public readonly status?: number;
  public readonly attempts?: ModelAttemptDiagnostic[];
  public readonly modelsCalled?: string[];
  public readonly endpoint?: string;

  constructor(
    message: string,
    code: ClientErrorCode = 'UNKNOWN',
    retryable = true,
    details?: {
      status?: number;
      attempts?: ModelAttemptDiagnostic[];
      modelsCalled?: string[];
      endpoint?: string;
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
  }
}

export function formatErrorDiagnostics(err: unknown): {
  statusLine: string | null;
  modelsLine: string | null;
  endpointLine: string | null;
} {
  if (!(err instanceof GeminiClientError)) {
    return { statusLine: null, modelsLine: null, endpointLine: null };
  }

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
  const endpointLine = err.endpoint ? `Endpunkt/Modus: ${err.endpoint}` : null;

  return { statusLine, modelsLine, endpointLine };
}

const DEFAULT_OVERLOAD_MESSAGE = 'Modell vorübergehend ausgelastet – erneut versuchen';
const DEFAULT_NOT_FOUND_MESSAGE = 'Modell nicht gefunden (404) – Modell-ID prüfen';

/**
 * Hard client-side timeouts to guarantee UI never hangs on "Starting conversation..." or "Überlegt...".
 */
const CLIENT_CONNECT_TIMEOUT_MS = 11000;
const CLIENT_TOTAL_TURN_TIMEOUT_MS = 22000;
const CLIENT_EVAL_TIMEOUT_MS = 26000;
const CLIENT_TTS_TIMEOUT_MS = 11000;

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

  public push(chunk: string): { partialEnglish: string; completeSentences: string[] } {
    this.rawBuffer += chunk;

    const deIdx = this.rawBuffer.indexOf('[DE]');
    const tipIdx = this.rawBuffer.indexOf('[TIP]');
    const markers = [deIdx, tipIdx].filter((i) => i !== -1);

    let safeEnd = this.rawBuffer.length;
    if (markers.length > 0) {
      this.reachedMetaSection = true;
      safeEnd = Math.min(...markers);
    } else {
      // Hold back trailing partial marker prefix like "[", "[D", "[DE", "[T", "[TI", "[TIP"
      const lastBracket = this.rawBuffer.lastIndexOf('[');
      if (lastBracket !== -1 && this.rawBuffer.length - lastBracket <= 5) {
        safeEnd = lastBracket;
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
      // Only flush a sentence before meta-section if followed by whitespace or meta marker
      const hasTrailingSpace = endPos < unemitted.length && /\s/.test(unemitted[endPos]);
      if (candidate.length > 0 && (hasTrailingSpace || this.reachedMetaSection)) {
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

export const geminiClientService = {
  /**
   * Streams a low-latency voice turn from the server SSE endpoint (/api/chat/stream).
   * Server handles explicit model routing (primary -> fallback), max 2 retries, and backoff+jitter.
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
    currentSpeed?: number;
    isInitial?: boolean;
    signal?: AbortSignal;
    onStatusUpdate?: (status: string) => void;
    onPartialText?: (englishSoFar: string) => void;
    onSentenceReady?: (sentence: string) => void;
  }): Promise<ChatResponse> {
    const {
      messages,
      level,
      topicMode,
      customTopic,
      correctionMode,
      translationMode,
      timeRemainingMinutes,
      currentSpeed,
      isInitial,
      signal,
      onStatusUpdate,
      onPartialText,
      onSentenceReady,
    } = params;

    // Total turn timeout + separate connect timeout until response headers arrive
    const totalGuard = createLinkedController(signal, CLIENT_TOTAL_TURN_TIMEOUT_MS);
    let connectTimedOut = false;
    const connectTimer = setTimeout(() => {
      connectTimedOut = true;
      totalGuard.controller.abort();
    }, CLIENT_CONNECT_TIMEOUT_MS);

    const chatEndpointLabel = `${GEMINI_CONFIG.chat.apiMode} → ${GEMINI_CONFIG.chat.endpoint}`;

    try {
      const response = await fetch(GEMINI_CONFIG.chat.endpoint, {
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
          currentSpeed,
          isInitial,
        }),
        signal: totalGuard.controller.signal,
      });

      clearTimeout(connectTimer);

      if (!response.ok) {
        const errBody = await response.json().catch(() => null);
        const attempts = Array.isArray(errBody?.attempts)
          ? (errBody.attempts as ModelAttemptDiagnostic[])
          : undefined;
        const modelsCalled = Array.isArray(errBody?.modelsCalled)
          ? (errBody.modelsCalled as string[])
          : [GEMINI_CONFIG.chat.primaryModel];
        const endpoint =
          typeof errBody?.endpoint === 'string' ? errBody.endpoint : chatEndpointLabel;

        if (response.status === 404) {
          throw new GeminiClientError(
            errBody?.error || DEFAULT_NOT_FOUND_MESSAGE,
            'NOT_FOUND',
            false,
            { status: 404, attempts, modelsCalled, endpoint }
          );
        }
        if (response.status === 429 || response.status === 503 || response.status === 504) {
          throw new GeminiClientError(
            errBody?.error || DEFAULT_OVERLOAD_MESSAGE,
            response.status === 504 ? 'TIMEOUT' : 'OVERLOADED',
            true,
            { status: response.status, attempts, modelsCalled, endpoint }
          );
        }
        throw new GeminiClientError(
          errBody?.error || DEFAULT_OVERLOAD_MESSAGE,
          response.status === 403 || response.status === 401 ? 'AUTH' : 'UNKNOWN',
          response.status >= 500,
          { status: response.status, attempts, modelsCalled, endpoint }
        );
      }

      if (!response.body) {
        throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'NETWORK', true, {
          modelsCalled: [GEMINI_CONFIG.chat.primaryModel],
          endpoint: chatEndpointLabel,
        });
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      const extractor = new EnglishStreamSentenceExtractor();

      let sseBuffer = '';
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
          const { partialEnglish, completeSentences } = extractor.push(parsed.text);
          if (partialEnglish) {
            onPartialText?.(partialEnglish);
          }
          for (const sentence of completeSentences) {
            onSentenceReady?.(sentence);
          }
        } else if (eventName === 'done') {
          streamState.finalPayload = parsed as ChatResponse;
        } else if (eventName === 'error') {
          const errStatus = typeof parsed?.status === 'number' ? parsed.status : undefined;
          const isNotFound = errStatus === 404 || parsed?.code === 'NOT_FOUND';
          streamState.streamError = new GeminiClientError(
            parsed?.message || (isNotFound ? DEFAULT_NOT_FOUND_MESSAGE : DEFAULT_OVERLOAD_MESSAGE),
            (parsed?.code as ClientErrorCode) || (isNotFound ? 'NOT_FOUND' : 'OVERLOADED'),
            isNotFound ? false : parsed?.retryable ?? true,
            {
              status: errStatus,
              attempts: Array.isArray(parsed?.attempts)
                ? (parsed.attempts as ModelAttemptDiagnostic[])
                : undefined,
              modelsCalled: Array.isArray(parsed?.modelsCalled)
                ? (parsed.modelsCalled as string[])
                : [GEMINI_CONFIG.chat.primaryModel],
              endpoint:
                typeof parsed?.endpoint === 'string' ? parsed.endpoint : chatEndpointLabel,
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
          modelsCalled: [GEMINI_CONFIG.chat.primaryModel],
          endpoint: chatEndpointLabel,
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
        throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'TIMEOUT', true, {
          status: 504,
          modelsCalled: [GEMINI_CONFIG.chat.primaryModel],
          endpoint: chatEndpointLabel,
        });
      }

      throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'NETWORK', true, {
        modelsCalled: [GEMINI_CONFIG.chat.primaryModel],
        endpoint: chatEndpointLabel,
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

    const evalEndpointLabel = `${GEMINI_CONFIG.evaluate.apiMode} → ${GEMINI_CONFIG.evaluate.endpoint}`;

    try {
      const response = await fetch(GEMINI_CONFIG.evaluate.endpoint, {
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

      const data = await response.json().catch(() => null);

      if (!response.ok) {
        const isNotFound = response.status === 404;
        throw new GeminiClientError(
          data?.error || (isNotFound ? DEFAULT_NOT_FOUND_MESSAGE : DEFAULT_OVERLOAD_MESSAGE),
          (data?.code as ClientErrorCode) ||
            (isNotFound
              ? 'NOT_FOUND'
              : response.status === 429 || response.status === 503
              ? 'OVERLOADED'
              : 'UNKNOWN'),
          isNotFound ? false : data?.retryable ?? true,
          {
            status: response.status,
            attempts: Array.isArray(data?.attempts)
              ? (data.attempts as ModelAttemptDiagnostic[])
              : undefined,
            modelsCalled: Array.isArray(data?.modelsCalled)
              ? (data.modelsCalled as string[])
              : [GEMINI_CONFIG.evaluate.primaryModel],
            endpoint: typeof data?.endpoint === 'string' ? data.endpoint : evalEndpointLabel,
          }
        );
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
          modelsCalled: [GEMINI_CONFIG.evaluate.primaryModel],
          endpoint: evalEndpointLabel,
        });
      }
      throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'NETWORK', true, {
        modelsCalled: [GEMINI_CONFIG.evaluate.primaryModel],
        endpoint: evalEndpointLabel,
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
    const ttsEndpointLabel = `${GEMINI_CONFIG.tts.apiMode} → ${GEMINI_CONFIG.tts.endpoint}`;

    try {
      const response = await fetch(GEMINI_CONFIG.tts.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, voice, language, rate, level }),
        signal: guard.controller.signal,
      });

      const data = await response.json().catch(() => null);

      if (!response.ok || !data?.audioBase64) {
        const isNotFound = response.status === 404;
        throw new GeminiClientError(
          data?.error || (isNotFound ? DEFAULT_NOT_FOUND_MESSAGE : DEFAULT_OVERLOAD_MESSAGE),
          (data?.code as ClientErrorCode) || (isNotFound ? 'NOT_FOUND' : 'OVERLOADED'),
          isNotFound ? false : data?.retryable ?? true,
          {
            status: response.status || 503,
            attempts: Array.isArray(data?.attempts)
              ? (data.attempts as ModelAttemptDiagnostic[])
              : undefined,
            modelsCalled: Array.isArray(data?.modelsCalled)
              ? (data.modelsCalled as string[])
              : [GEMINI_CONFIG.tts.primaryModel],
            endpoint: typeof data?.endpoint === 'string' ? data.endpoint : ttsEndpointLabel,
          }
        );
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
          modelsCalled: [GEMINI_CONFIG.tts.primaryModel],
          endpoint: ttsEndpointLabel,
        });
      }
      throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'NETWORK', true, {
        modelsCalled: [GEMINI_CONFIG.tts.primaryModel],
        endpoint: ttsEndpointLabel,
      });
    } finally {
      guard.cleanup();
    }
  },
};
