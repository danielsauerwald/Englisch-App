import {
  ConversationMessage,
  CEFRLevel,
  TopicMode,
  CorrectionMode,
  TranslationMode,
} from '../types/index.ts';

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

export class GeminiClientError extends Error {
  public readonly code: ClientErrorCode;
  public readonly retryable: boolean;
  public readonly status?: number;
  public readonly attempts?: ModelAttemptDiagnostic[];

  constructor(
    message: string,
    code: ClientErrorCode = 'UNKNOWN',
    retryable = true,
    details?: { status?: number; attempts?: ModelAttemptDiagnostic[] }
  ) {
    super(message);
    this.name = 'GeminiClientError';
    this.code = code;
    this.retryable = retryable;
    this.status = details?.status;
    this.attempts = details?.attempts;
  }
}

export function formatErrorDiagnostics(err: unknown): string | null {
  if (!(err instanceof GeminiClientError)) return null;
  if (err.attempts && err.attempts.length > 0) {
    return err.attempts
      .map((a) => `${a.role}: ${a.model} (${a.status} ${a.errorCode})`)
      .join(' | ');
  }
  if (err.status) {
    return `HTTP ${err.status} (${err.code})`;
  }
  return err.code && err.code !== 'UNKNOWN' ? err.code : null;
}

const DEFAULT_OVERLOAD_MESSAGE = 'Modell vorübergehend ausgelastet – erneut versuchen';

/**
 * Hard client-side timeouts to guarantee UI never hangs on "Starting conversation..." or "Überlegt...".
 */
const CLIENT_CONNECT_TIMEOUT_MS = 11000;
const CLIENT_TOTAL_TURN_TIMEOUT_MS = 22000;
const CLIENT_EVAL_TIMEOUT_MS = 26000;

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

    try {
      const response = await fetch('/api/chat/stream', {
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
        if (response.status === 429 || response.status === 503 || response.status === 504) {
          throw new GeminiClientError(
            errBody?.error || DEFAULT_OVERLOAD_MESSAGE,
            response.status === 504 ? 'TIMEOUT' : 'OVERLOADED',
            true,
            { status: response.status, attempts }
          );
        }
        throw new GeminiClientError(
          errBody?.error || DEFAULT_OVERLOAD_MESSAGE,
          response.status === 404
            ? 'NOT_FOUND'
            : response.status === 403 || response.status === 401
            ? 'AUTH'
            : 'UNKNOWN',
          response.status >= 500 || response.status === 404,
          { status: response.status, attempts }
        );
      }

      if (!response.body) {
        throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'NETWORK', true);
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
          streamState.streamError = new GeminiClientError(
            parsed?.message || DEFAULT_OVERLOAD_MESSAGE,
            (parsed?.code as ClientErrorCode) || 'OVERLOADED',
            parsed?.retryable ?? true,
            {
              status: typeof parsed?.status === 'number' ? parsed.status : undefined,
              attempts: Array.isArray(parsed?.attempts)
                ? (parsed.attempts as ModelAttemptDiagnostic[])
                : undefined,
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
        throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'OVERLOADED', true);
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
        throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'TIMEOUT', true, { status: 504 });
      }

      throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'NETWORK', true);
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

    try {
      const response = await fetch('/api/evaluate', {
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
        throw new GeminiClientError(
          data?.error || DEFAULT_OVERLOAD_MESSAGE,
          (data?.code as ClientErrorCode) ||
            (response.status === 429 || response.status === 503 ? 'OVERLOADED' : 'UNKNOWN'),
          data?.retryable ?? true,
          {
            status: response.status,
            attempts: Array.isArray(data?.attempts)
              ? (data.attempts as ModelAttemptDiagnostic[])
              : undefined,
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
        throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'TIMEOUT', true, { status: 504 });
      }
      throw new GeminiClientError(DEFAULT_OVERLOAD_MESSAGE, 'NETWORK', true);
    } finally {
      guard.cleanup();
    }
  },
};
