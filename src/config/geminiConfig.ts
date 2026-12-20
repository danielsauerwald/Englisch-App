/**
 * Centralized Gemini model, endpoint, transport mode, and voice configuration.
 * Single source of truth for server and client (never contains API keys).
 */
export const MODEL_ID = 'gemini-3.7-flash' as const;
export const FALLBACK_MODEL_ID = 'gemini-3.5-flash-lite' as const;
export const TTS_MODEL_ID = 'gemini-3.8-flash-lite-tts' as const;
export const TTS_FALLBACK_MODEL_ID = 'gemini-3.8-flash-tts' as const;

export const GOOGLE_INTERACTIONS_URL =
  'https://generativelanguage.googleapis.com/v1beta/interactions' as const;
export const GOOGLE_MODELS_URL =
  'https://generativelanguage.googleapis.com/v1beta/models' as const;

export const AI_VOICE_OPTIONS = [
  { id: 'Kore', label: 'Kore', description: 'Klar & warm (Standard)' },
  { id: 'Puck', label: 'Puck', description: 'Lebendig & freundlich' },
  { id: 'Charon', label: 'Charon', description: 'Ruhig & tief' },
  { id: 'Fenrir', label: 'Fenrir', description: 'Prägnant & deutlich' },
  { id: 'Aoede', label: 'Aoede', description: 'Sanft & natürlich' },
] as const;

export type AiVoiceName = (typeof AI_VOICE_OPTIONS)[number]['id'];

export const ALLOWED_AI_VOICES: ReadonlyArray<AiVoiceName> = AI_VOICE_OPTIONS.map((v) => v.id);

export const GEMINI_CONFIG = {
  chat: {
    endpoint: '/api/chat/stream',
    apiMode: 'REST (Interactions API)',
    primaryModel: MODEL_ID,
    fallbackModel: FALLBACK_MODEL_ID,
  },
  evaluate: {
    endpoint: '/api/evaluate',
    apiMode: 'REST (Interactions API)',
    primaryModel: MODEL_ID,
    fallbackModel: FALLBACK_MODEL_ID,
  },
  tts: {
    endpoint: '/api/tts',
    apiMode: 'REST (Interactions API v1beta)',
    primaryModel: TTS_MODEL_ID,
    fallbackModel: TTS_FALLBACK_MODEL_ID,
    defaultVoice: 'Kore' as AiVoiceName,
  },
} as const;
