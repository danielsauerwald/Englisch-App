/**
 * Centralized Gemini model, endpoint, transport mode, and voice configuration.
 * Shared single source of truth for server and client (never contains API keys).
 */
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
    primaryModel: 'gemini-helium',
    fallbackModel: 'gemini-3.5-flash-lite',
  },
  evaluate: {
    endpoint: '/api/evaluate',
    apiMode: 'REST (Interactions API)',
    primaryModel: 'gemini-helium',
    fallbackModel: 'gemini-3.5-flash-lite',
  },
  tts: {
    endpoint: '/api/tts',
    apiMode: 'REST (Interactions API v1beta)',
    primaryModel: 'gemini-3.8-flash-lite-tts',
    fallbackModel: 'gemini-3.8-flash-tts',
    defaultVoice: 'Kore' as AiVoiceName,
  },
} as const;
