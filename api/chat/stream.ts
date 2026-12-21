/**
 * Vercel Node.js Serverless Function: POST /api/chat/stream
 * Streams Server-Sent Events directly from Google's Interactions API
 * (POST https://generativelanguage.googleapis.com/v1beta/interactions)
 * without buffering, using process.env.GEMINI_API_KEY server-side.
 */

export const maxDuration = 60;

const MODEL_ID = 'gemini-3.7-flash';
const FALLBACK_MODEL_ID = 'gemini-3.5-flash-lite';
const GOOGLE_INTERACTIONS_URL =
  'https://generativelanguage.googleapis.com/v1beta/interactions';
const GOOGLE_MODELS_URL =
  'https://generativelanguage.googleapis.com/v1beta/models';

const ENDPOINT_LABEL = 'REST (Interactions API) → /api/chat/stream';
const MAX_RETRIES_PER_TURN = 1;
const BASE_BACKOFF_MS = 200;
const BACKOFF_MULTIPLIER = 2;
const MAX_BACKOFF_MS = 800;
const JITTER_MS = 120;
const ATTEMPT_TIMEOUT_MS = 6500;

// Module-scoped cache in case a model ever rejects thinking_level: "minimal" with HTTP 400
const modelsRequiringLowThinking = new Set<string>();

interface DriveMemoryPayload {
  covered_topics: string[];
  angles: string[];
  banned_next: string[];
  follow_up: string;
}

interface ChatRequestPayload {
  messages?: Array<{ role: 'user' | 'assistant'; content: string }>;
  level?: 'A2' | 'B1' | 'B2' | 'C1' | 'C2';
  topicMode?: 'random' | 'news' | 'business' | 'society' | 'custom';
  customTopic?: string;
  correctionMode?: 'free' | 'gentle' | 'strict';
  translationMode?: 'english_only' | 'with_translation' | 'on_demand';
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

interface ModelAttemptDiagnostic {
  role: 'Primary' | 'Fallback';
  model: string;
  status: number;
  errorCode: string;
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

function getThinkingLevelForModel(model: string): 'minimal' | 'low' {
  return modelsRequiringLowThinking.has(model) ? 'low' : 'minimal';
}

function sanitizeUrl(url: string): string {
  return url.replace(/([?&]key=)[^&]+/gi, '$1***REDACTED***');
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
    // plain text body
  }
  return rawBody.length > 300 ? `${rawBody.slice(0, 300)}...` : rawBody;
}

function extractErrorCode(rawBody: string, status: number): string {
  const upper = rawBody.toUpperCase();
  const known = [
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
  for (const code of known) {
    if (upper.includes(code)) return code;
  }
  if (status === 429) return 'RESOURCE_EXHAUSTED';
  if (status === 503) return 'UNAVAILABLE';
  if (status === 504) return 'TIMEOUT';
  if (status === 404) return 'NOT_FOUND';
  if (status === 401 || status === 403) return 'PERMISSION_DENIED';
  if (status === 400) return 'INVALID_ARGUMENT';
  return 'UPSTREAM_ERROR';
}

function isRetryableStatus(status: number, rawBody: string): boolean {
  if (status === 429 || status === 503 || status === 504 || status === 408) return true;
  const lower = rawBody.toLowerCase();
  return (
    lower.includes('high demand') ||
    lower.includes('resource_exhausted') ||
    lower.includes('unavailable') ||
    lower.includes('overloaded') ||
    lower.includes('rate limit') ||
    lower.includes('timeout') ||
    lower.includes('timed out')
  );
}

function computeBackoffWithJitter(retryIndex: number): number {
  const exp = BASE_BACKOFF_MS * Math.pow(BACKOFF_MULTIPLIER, Math.max(0, retryIndex - 1));
  const capped = Math.min(MAX_BACKOFF_MS, exp);
  const jitter = Math.floor(Math.random() * JITTER_MS);
  return Math.min(MAX_BACKOFF_MS + JITTER_MS, capped + jitter);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('ABORTED'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('ABORTED'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function logAvailableModelsOn404(apiKey: string, failedModel: string): Promise<void> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(GOOGLE_MODELS_URL, {
        method: 'GET',
        headers: {
          'x-goog-api-key': apiKey,
          'User-Agent': 'aistudio-build',
        },
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        console.warn('[Vercel Gemini 404 safeguard] GET /v1beta/models failed:', {
          url: GOOGLE_MODELS_URL,
          method: 'GET',
          status: res.status,
          responseBody: errBody,
        });
        return;
      }
      const data = (await res.json()) as { models?: Array<{ name?: string }> };
      const names = (data.models || [])
        .map((m) => m.name?.replace(/^models\//, '') || '')
        .filter(Boolean);
      console.warn(
        `[Vercel Gemini 404 safeguard] 404 bei Modell-ID "${failedModel}". Verfügbare Modelle (${names.length}):`,
        names.join(', ')
      );
    } finally {
      clearTimeout(timer);
    }
  } catch (err: any) {
    console.warn('[Vercel Gemini 404 safeguard] Modell-Abfrage fehlgeschlagen:', err?.message);
  }
}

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
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const level = payload.level || 'B1';
  const topicMode = payload.topicMode || 'random';
  const customTopic = payload.customTopic?.trim();
  const seedHint =
    Array.isArray(payload.sessionSeedTopics) && payload.sessionSeedTopics.length > 0
      ? payload.sessionSeedTopics.join(' / ')
      : '';

  if (payload.requestMemoryWrapUp) {
    const recent = messages.slice(-10);
    const transcript = recent
      .map((m) => `${m.role === 'user' ? 'Driver' : 'Coach'}: ${m.content}`)
      .join('\n');
    return `Drive transcript:\n${transcript}\n\nWrap up this drive warmly in 1-2 sentences and append the exact single-line MEMORY_UPDATE JSON.`;
  }

  if (messages.length === 0) {
    if (topicMode === 'custom' && customTopic) {
      return `Open our ${level} drive immediately with a sharp, concrete hook anchored on "${customTopic}" and one trade-off or cause-and-effect question. No generic greeting.`;
    }
    if (topicMode === 'news') {
      return `Open our ${level} drive immediately with a concrete current-events hook grounded in today's news (preferring angles like ${seedHint || 'economy, geopolitics, or infrastructure'}) and one sharp question about incentives or second-order effects.`;
    }
    if (topicMode === 'random' && seedHint) {
      return `Open our ${level} drive immediately by combining two domains from (${seedHint}) into one crisp tension question. Skip generic small talk.`;
    }
    return `Open our ${level} drive immediately with a concrete hook from (${seedHint || topicMode}) and one sharp trade-off or comparison question. Skip generic small talk.`;
  }

  const recent = messages.slice(-6);
  const transcript = recent
    .map((m) => `${m.role === 'user' ? 'Driver' : 'Coach'}: ${m.content}`)
    .join('\n');

  return `Recent dialogue:\n${transcript}\n\nReply as Coach to the Driver's latest message:`;
}

function parseStructuredVoiceOutput(raw: string): {
  englishText: string;
  germanTranslation?: string;
  correctionFeedback?: string;
  memoryUpdate?: DriveMemoryPayload;
} {
  let cleaned = raw.trim();
  let memoryUpdate: DriveMemoryPayload | undefined;

  // Extract optional end-of-drive MEMORY_UPDATE: {...} line so it never leaks into spoken text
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

function methodNotAllowedResponse(): Response {
  return jsonResponse(
    {
      error: 'Nur POST-Anfragen sind für /api/chat/stream erlaubt.',
      status: 405,
      code: 'UNKNOWN',
      retryable: false,
      errorSource: 'server',
      endpoint: ENDPOINT_LABEL,
    },
    405,
    { Allow: 'POST' }
  );
}

export async function GET(): Promise<Response> {
  return methodNotAllowedResponse();
}

export async function PUT(): Promise<Response> {
  return methodNotAllowedResponse();
}

export async function DELETE(): Promise<Response> {
  return methodNotAllowedResponse();
}

export async function PATCH(): Promise<Response> {
  return methodNotAllowedResponse();
}

export async function POST(request: Request): Promise<Response> {
  if (request.method !== 'POST') {
    return methodNotAllowedResponse();
  }

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    const msg =
      'GEMINI_API_KEY fehlt auf dem Server. Bitte hinterlege GEMINI_API_KEY in den Vercel Project Settings unter Environment Variables und deploye neu.';
    console.error('[Vercel /api/chat/stream] Missing GEMINI_API_KEY');
    return jsonResponse(
      {
        error: msg,
        message: msg,
        status: 500,
        code: 'AUTH',
        retryable: false,
        errorSource: 'server',
        requestUrl: sanitizeUrl(request.url),
        httpMethod: 'POST',
        endpoint: ENDPOINT_LABEL,
        rawErrorBody: msg,
      },
      500
    );
  }

  let payload: ChatRequestPayload;
  try {
    payload = (await request.json()) as ChatRequestPayload;
  } catch {
    return jsonResponse(
      {
        error: 'Ungültiger JSON-Body in Anfrage an /api/chat/stream.',
        status: 400,
        code: 'UNKNOWN',
        retryable: false,
        errorSource: 'server',
        requestUrl: sanitizeUrl(request.url),
        httpMethod: 'POST',
        endpoint: ENDPOINT_LABEL,
      },
      400
    );
  }

  const systemInstruction = buildCompactVoiceSystemPrompt(payload);
  const input = buildCompactVoiceInput(payload);
  const plan: string[] = [MODEL_ID];
  for (let r = 1; r <= MAX_RETRIES_PER_TURN; r++) {
    plan.push(FALLBACK_MODEL_ID);
  }

  const encoder = new TextEncoder();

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
          // already closed
        }
      };

      const attempts: ModelAttemptDiagnostic[] = [];
      let lastStatus = 503;
      let lastCode = 'OVERLOADED';
      let lastRawBody = '';
      let lastMessage = 'Modell vorübergehend ausgelastet – erneut versuchen';

      try {
        for (let attemptIdx = 0; attemptIdx < plan.length; attemptIdx++) {
          if (request.signal.aborted || closed) {
            closeStream();
            return;
          }

          const model = plan[attemptIdx];
          const role: 'Primary' | 'Fallback' = attemptIdx === 0 ? 'Primary' : 'Fallback';
          let emittedAnyToken = false;
          let accumulated = '';

          if (attemptIdx > 0) {
            sendEvent('status', {
              message: `Wechsle auf Fallback-Modell (${attemptIdx}/${MAX_RETRIES_PER_TURN})...`,
              model,
              attempt: attemptIdx,
            });
          }

          const attemptAbort = new AbortController();
          let timedOut = false;
          const onClientAbort = () => attemptAbort.abort();
          request.signal.addEventListener('abort', onClientAbort, { once: true });
          const attemptTimeout = payload.topicMode === 'news' ? 9500 : ATTEMPT_TIMEOUT_MS;
          const timer = setTimeout(() => {
            timedOut = true;
            attemptAbort.abort();
          }, attemptTimeout);

          try {
            const attemptStartMs = Date.now();
            let thinkingLevel = getThinkingLevelForModel(model);
            let useSearchTool = payload.topicMode === 'news' && !payload.requestMemoryWrapUp;

            const executeUpstreamFetch = (levelToUse: 'minimal' | 'low', enableSearch: boolean) =>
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
                  input,
                  system_instruction: systemInstruction,
                  ...(enableSearch ? { tools: [{ type: 'google_search' }] } : {}),
                  generation_config: {
                    thinking_level: levelToUse,
                  },
                  stream: true,
                  store: false,
                }),
                signal: attemptAbort.signal,
              });

            let upstreamRes = await executeUpstreamFetch(thinkingLevel, useSearchTool);

            // Auto-fallback if a model rejects thinking_level: "minimal" or google_search tool with HTTP 400
            if (!upstreamRes.ok && upstreamRes.status === 400) {
              const probeBody = await upstreamRes.text().catch(() => '');
              const rejectedThinking = thinkingLevel === 'minimal' && /thinking/i.test(probeBody);
              const rejectedSearch = useSearchTool && /(tool|search|grounding)/i.test(probeBody);

              if (rejectedThinking || rejectedSearch) {
                if (rejectedThinking) {
                  console.warn(
                    `[Vercel /api/chat/stream] ${model} rejected thinking_level "minimal", switching to "low"`
                  );
                  modelsRequiringLowThinking.add(model);
                  thinkingLevel = 'low';
                }
                if (rejectedSearch) {
                  console.warn(
                    `[Vercel /api/chat/stream] ${model} rejected google_search tool, retrying without tool`
                  );
                  useSearchTool = false;
                }
                upstreamRes = await executeUpstreamFetch(thinkingLevel, useSearchTool);
              } else {
                upstreamRes = new Response(probeBody, {
                  status: 400,
                  headers: upstreamRes.headers,
                });
              }
            }

            if (!upstreamRes.ok) {
              const rawErrBody = await upstreamRes.text().catch(() => '');
              const status = upstreamRes.status;
              const errorCode = extractErrorCode(rawErrBody, status);
              attempts.push({ role, model, status, errorCode });
              lastStatus = status;
              lastCode = errorCode;
              lastRawBody = rawErrBody;

              console.error('[Google Gemini API Error] vercel /api/chat/stream', {
                source: 'google',
                httpMethod: 'POST',
                requestUrl: GOOGLE_INTERACTIONS_URL,
                status,
                errorCode,
                model,
                thinkingLevel,
                responseBody: rawErrBody,
              });

              if (status === 404) {
                await logAvailableModelsOn404(apiKey, model);
                const realMsg = extractHumanErrorMessage(rawErrBody, 'HTTP 404 (NOT_FOUND)');
                sendEvent('error', {
                  status: 404,
                  code: 'NOT_FOUND',
                  retryable: false,
                  attempts,
                  modelsCalled: Array.from(new Set(attempts.map((a) => a.model))),
                  endpoint: ENDPOINT_LABEL,
                  errorSource: 'google',
                  requestUrl: GOOGLE_INTERACTIONS_URL,
                  httpMethod: 'POST',
                  rawErrorBody: rawErrBody,
                  message: `HTTP 404 (Google API): ${realMsg}`,
                });
                closeStream();
                return;
              }

              if (status === 400 || status === 401 || status === 403) {
                const realMsg = extractHumanErrorMessage(rawErrBody, `HTTP ${status}`);
                sendEvent('error', {
                  status,
                  code: status === 401 || status === 403 ? 'AUTH' : 'UNKNOWN',
                  retryable: false,
                  attempts,
                  modelsCalled: Array.from(new Set(attempts.map((a) => a.model))),
                  endpoint: ENDPOINT_LABEL,
                  errorSource: 'google',
                  requestUrl: GOOGLE_INTERACTIONS_URL,
                  httpMethod: 'POST',
                  rawErrorBody: rawErrBody,
                  message: `HTTP ${status} (Google API): ${realMsg}`,
                });
                closeStream();
                return;
              }

              const isLast = attemptIdx >= plan.length - 1;
              if (!isLast && isRetryableStatus(status, rawErrBody)) {
                sendEvent('status', {
                  message: 'Kurzer Ausweichversuch...',
                  model: plan[attemptIdx + 1],
                  attempt: attemptIdx + 1,
                });
                await sleep(computeBackoffWithJitter(attemptIdx + 1), request.signal);
                continue;
              }

              lastMessage =
                status === 429 || status === 503 || status === 504
                  ? 'Modell vorübergehend ausgelastet – erneut versuchen'
                  : extractHumanErrorMessage(rawErrBody, `HTTP ${status} (Google API)`);
              break;
            }

            if (!upstreamRes.body) {
              throw new Error('Leerer Response-Stream von Google API.');
            }

            const reader = upstreamRes.body.getReader();
            const decoder = new TextDecoder('utf-8');
            let sseBuffer = '';
            let firstTokenAtMs: number | null = null;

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
                parsed?.delta?.type === 'text' &&
                typeof parsed?.delta?.text === 'string' &&
                parsed.delta.text.length > 0
              ) {
                if (!emittedAnyToken) {
                  firstTokenAtMs = Date.now() - attemptStartMs;
                }
                emittedAnyToken = true;
                accumulated += parsed.delta.text;
                sendEvent('delta', { text: parsed.delta.text });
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
                if (block.trim()) {
                  processBlock(block);
                }
              }
            }

            if (sseBuffer.trim()) {
              processBlock(sseBuffer);
            }

            if (!accumulated.trim()) {
              throw Object.assign(new Error('Leere Antwort vom Modell.'), {
                status: 503,
                rawBody: 'Empty stream response from model',
              });
            }

            console.info('[Vercel /api/chat/stream] timing', {
              model,
              thinkingLevel,
              ttftMs: firstTokenAtMs,
              totalMs: Date.now() - attemptStartMs,
            });

            const parsed = parseStructuredVoiceOutput(accumulated);
            sendEvent('done', {
              ...parsed,
              modelUsed: model,
            });
            closeStream();
            return;
          } catch (err: any) {
            if (request.signal.aborted && !timedOut) {
              closeStream();
              return;
            }

            const status = timedOut ? 504 : typeof err?.status === 'number' ? err.status : 503;
            const rawBody =
              typeof err?.rawBody === 'string'
                ? err.rawBody
                : timedOut
                ? `Attempt timeout after ${ATTEMPT_TIMEOUT_MS}ms`
                : String(err?.message || err);
            const errorCode = timedOut ? 'TIMEOUT' : extractErrorCode(rawBody, status);
            attempts.push({ role, model, status, errorCode });
            lastStatus = status;
            lastCode = errorCode;
            lastRawBody = rawBody;

            console.error('[Google Gemini API Error] vercel /api/chat/stream exception', {
              source: 'google',
              httpMethod: 'POST',
              requestUrl: GOOGLE_INTERACTIONS_URL,
              status,
              errorCode,
              model,
              responseBody: rawBody,
            });

            if (emittedAnyToken || attemptIdx >= plan.length - 1) {
              lastMessage = 'Modell vorübergehend ausgelastet – erneut versuchen';
              break;
            }

            sendEvent('status', {
              message: 'Kurzer Ausweichversuch...',
              model: plan[attemptIdx + 1],
              attempt: attemptIdx + 1,
            });
            await sleep(computeBackoffWithJitter(attemptIdx + 1), request.signal);
          } finally {
            clearTimeout(timer);
            request.signal.removeEventListener('abort', onClientAbort);
          }
        }

        sendEvent('error', {
          status: lastStatus,
          code: lastStatus === 504 ? 'TIMEOUT' : lastStatus === 404 ? 'NOT_FOUND' : 'OVERLOADED',
          retryable: lastStatus !== 404 && lastStatus !== 401 && lastStatus !== 403,
          attempts,
          modelsCalled: Array.from(new Set(attempts.map((a) => a.model))),
          endpoint: ENDPOINT_LABEL,
          errorSource: 'google',
          requestUrl: GOOGLE_INTERACTIONS_URL,
          httpMethod: 'POST',
          rawErrorBody: lastRawBody || lastCode,
          message: lastMessage,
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
