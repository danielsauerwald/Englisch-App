import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Mic,
  MicOff,
  Volume2,
  Gauge,
  RotateCcw,
  Languages,
  Shuffle,
  Flag,
  Clock,
  Sparkles,
  Radio,
  AlertTriangle,
  RefreshCw,
} from 'lucide-react';
import {
  UserSettings,
  ConversationMessage,
  AiVoiceName,
  AI_VOICE_OPTIONS,
  TranslationMode,
} from '../types/index.ts';
import {
  speechService,
  VoiceCommandType,
  type BargeInDetails,
} from '../services/speechService.ts';
import { wakeLockService } from '../services/wakeLockService.ts';
import {
  geminiClientService,
  GeminiClientError,
  formatErrorDiagnostics,
  type FormattedErrorDiagnostics,
} from '../services/geminiClientService.ts';
import { storageService } from '../services/storageService.ts';
import {
  pickSessionSeedTopics,
  formatRecentHistorySummary,
  buildInitialBannedTopics,
} from '../services/topicSeedService.ts';

interface CarModeScreenProps {
  settings: UserSettings;
  onUpdateSettings: (settings: UserSettings) => void;
  onFinishSession: (messages: ConversationMessage[], durationMinutes: number) => void;
  onExitWithoutSave: () => void;
}

type SessionPhase = 'initializing' | 'ready' | 'thinking' | 'speaking' | 'error';

interface PendingTurn {
  userText?: string;
  overrideTopicMode?: string;
  isInitialGreeting: boolean;
  alreadyAppendedUserMsg: boolean;
}

export const CarModeScreen: React.FC<CarModeScreenProps> = ({
  settings,
  onUpdateSettings,
  onFinishSession,
  onExitWithoutSave,
}) => {
  // Decoupled Session & Audio State
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [sessionPhase, setSessionPhase] = useState<SessionPhase>('initializing');
  const [isListening, setIsListening] = useState(false);
  const [isUserPaused, setIsUserPaused] = useState(false);
  const [interimTranscript, setInterimTranscript] = useState('');
  const [lastUserSpeech, setLastUserSpeech] = useState('');
  const [apiError, setApiError] = useState<string | null>(null);
  const [apiErrorDiag, setApiErrorDiag] = useState<FormattedErrorDiagnostics | null>(null);

  // Configurable pause after speaking so user can still add a thought
  const [isWaitingToSend, setIsWaitingToSend] = useState(false);
  const [bufferedUserSpeech, setBufferedUserSpeech] = useState<string>('');
  const speechBufferRef = useRef<string>('');
  const interimBufferRef = useRef<string>('');
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Non-blocking initial UI text
  const [lastAiResponse, setLastAiResponse] = useState<{
    english: string;
    german?: string;
    correctionFeedback?: string;
  }>({
    english:
      'Bereit zum Losfahren – du kannst sofort sprechen oder kurz auf die Begrüßung warten.',
  });

  // Voice, Rate, Response Pause, Translation Mode & Barge-In Control
  const [selectedVoice, setSelectedVoice] = useState<AiVoiceName>(settings.aiVoice || 'Kore');
  const [currentSpeed, setCurrentSpeed] = useState<number>(settings.speechRate);
  const [allowBargeIn, setAllowBargeIn] = useState<boolean>(Boolean(settings.allowBargeIn));
  const [translationMode, setTranslationMode] = useState<TranslationMode>(settings.translationMode);
  const [responsePauseSeconds, setResponsePauseSeconds] = useState<number>(
    settings.responsePauseSeconds ?? 1.0
  );
  const [statusMessage, setStatusMessage] = useState<string>('Bereit – du kannst sprechen');
  const [commandFeedback, setCommandFeedback] = useState<string | null>(null);

  // Drive Timer
  const totalSeconds = settings.durationMinutes * 60;
  const [secondsRemaining, setSecondsRemaining] = useState<number>(totalSeconds);
  const secondsRemainingRef = useRef<number>(totalSeconds);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const sessionStartTimeRef = useRef<number>(Date.now());
  const hasTriggeredEndRef = useRef<boolean>(false);

  // Active request AbortController, turn serialization & manual retry context
  const activeRequestAbortRef = useRef<AbortController | null>(null);
  const pendingRetryTurnRef = useRef<PendingTurn | null>(null);
  const sessionPhaseRef = useRef<SessionPhase>('initializing');
  const activeTurnIdRef = useRef<number>(0);
  const isFinishingRef = useRef<boolean>(false);

  // Anti-Loop & Diversity Runtime Context (persisted across last 3-5 drives)
  const initialMemoriesRef = useRef(storageService.loadDriveMemories());
  const recentHistorySummaryRef = useRef<string>(
    formatRecentHistorySummary(initialMemoriesRef.current)
  );
  const bannedThisSessionRef = useRef<string[]>(
    buildInitialBannedTopics(
      initialMemoriesRef.current,
      settings.topicMode,
      settings.customTopic
    )
  );
  const sessionSeedTopicsRef = useRef<string[]>(
    pickSessionSeedTopics(
      settings.topicMode,
      bannedThisSessionRef.current,
      settings.customTopic
    )
  );
  const hasSavedDriveMemoryRef = useRef<boolean>(false);

  // Keep refs fresh
  const messagesRef = useRef<ConversationMessage[]>([]);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  const currentSpeedRef = useRef<number>(currentSpeed);
  useEffect(() => {
    currentSpeedRef.current = currentSpeed;
  }, [currentSpeed]);

  const selectedVoiceRef = useRef<AiVoiceName>(selectedVoice);
  useEffect(() => {
    selectedVoiceRef.current = selectedVoice;
  }, [selectedVoice]);

  const allowBargeInRef = useRef<boolean>(allowBargeIn);
  useEffect(() => {
    allowBargeInRef.current = allowBargeIn;
    speechService.setAllowBargeIn(allowBargeIn);
  }, [allowBargeIn]);

  const translationModeRef = useRef<TranslationMode>(translationMode);
  useEffect(() => {
    setTranslationMode(settings.translationMode);
    translationModeRef.current = settings.translationMode;
  }, [settings.translationMode]);

  const responsePauseMsRef = useRef<number>(
    Math.max(400, Math.round((settings.responsePauseSeconds ?? 1.0) * 1000))
  );
  useEffect(() => {
    const clamped = Math.max(0.5, Math.min(4.0, settings.responsePauseSeconds ?? 1.0));
    setResponsePauseSeconds(clamped);
    responsePauseMsRef.current = Math.round(clamped * 1000);
  }, [settings.responsePauseSeconds]);

  const isUserPausedRef = useRef<boolean>(false);
  useEffect(() => {
    isUserPausedRef.current = isUserPaused;
  }, [isUserPaused]);

  const updateSessionPhase = useCallback((next: SessionPhase) => {
    sessionPhaseRef.current = next;
    setSessionPhase(next);
  }, []);

  const handleToggleAllowBargeIn = useCallback(() => {
    const next = !allowBargeInRef.current;
    setAllowBargeIn(next);
    allowBargeInRef.current = next;
    speechService.setAllowBargeIn(next);
    onUpdateSettings({
      ...settings,
      aiVoice: selectedVoiceRef.current,
      speechRate: currentSpeedRef.current,
      allowBargeIn: next,
      translationMode: translationModeRef.current,
      responsePauseSeconds,
    });
    setCommandFeedback(next ? 'Unterbrechen: AN' : 'Unterbrechen: AUS');
    setTimeout(() => setCommandFeedback(null), 2000);
  }, [onUpdateSettings, responsePauseSeconds, settings]);

  const handleSelectVoice = useCallback(
    (voice: AiVoiceName) => {
      setSelectedVoice(voice);
      selectedVoiceRef.current = voice;
      onUpdateSettings({
        ...settings,
        aiVoice: voice,
        speechRate: currentSpeedRef.current,
        allowBargeIn: allowBargeInRef.current,
        translationMode: translationModeRef.current,
        responsePauseSeconds,
      });
      setCommandFeedback(`Stimme: ${voice}`);
      setTimeout(() => setCommandFeedback(null), 1800);
    },
    [onUpdateSettings, responsePauseSeconds, settings]
  );

  const handleCyclePauseSeconds = useCallback(() => {
    const presets = [0.5, 1.0, 1.5, 2.0, 3.0];
    const currentIdx = presets.findIndex((p) => Math.abs(p - responsePauseSeconds) < 0.1);
    const next = presets[(currentIdx + 1) % presets.length];
    setResponsePauseSeconds(next);
    responsePauseMsRef.current = Math.round(next * 1000);
    onUpdateSettings({
      ...settings,
      aiVoice: selectedVoiceRef.current,
      speechRate: currentSpeedRef.current,
      allowBargeIn: allowBargeInRef.current,
      translationMode: translationModeRef.current,
      responsePauseSeconds: next,
    });
    setCommandFeedback(`Antwortpause: ${next.toFixed(1)} s`);
    setTimeout(() => setCommandFeedback(null), 1800);
  }, [onUpdateSettings, responsePauseSeconds, settings]);

  const handleCycleTranslationMode = useCallback(() => {
    const order: TranslationMode[] = ['with_translation', 'on_demand', 'english_only'];
    const labels: Record<TranslationMode, string> = {
      with_translation: 'Übersetzung: Englisch + Deutsch',
      on_demand: 'Übersetzung: Hilfe auf Abruf',
      english_only: 'Übersetzung: 100 % Englisch',
    };
    const currentIdx = order.indexOf(translationModeRef.current);
    const next = order[(currentIdx + 1) % order.length];
    setTranslationMode(next);
    translationModeRef.current = next;
    onUpdateSettings({
      ...settings,
      aiVoice: selectedVoiceRef.current,
      speechRate: currentSpeedRef.current,
      allowBargeIn: allowBargeInRef.current,
      translationMode: next,
      responsePauseSeconds,
    });
    setCommandFeedback(labels[next]);
    setTimeout(() => setCommandFeedback(null), 2200);
  }, [onUpdateSettings, responsePauseSeconds, settings]);

  useEffect(() => {
    secondsRemainingRef.current = secondsRemaining;
  }, [secondsRemaining]);

  const isAiThinking = sessionPhase === 'thinking';
  const isAiSpeaking = sessionPhase === 'speaking';

  // Wake Lock & Lifecycle Cleanup
  useEffect(() => {
    wakeLockService.acquire();
    speechService.setAutoListen(true);
    speechService.setMicInputMuted(false);
    speechService.setAllowBargeIn(Boolean(settings.allowBargeIn));

    return () => {
      isFinishingRef.current = true;
      activeTurnIdRef.current += 1;
      if (silenceTimerRef.current) {
        clearTimeout(silenceTimerRef.current);
        silenceTimerRef.current = null;
      }
      activeRequestAbortRef.current?.abort();
      wakeLockService.release();
      speechService.setAutoListen(false);
      speechService.setMicInputMuted(true);
      speechService.cancelSpeech();
      speechService.abortListening();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Format time mm:ss
  const formatTime = (secs: number) => {
    const mins = Math.floor(secs / 60);
    const s = secs % 60;
    return `${mins.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  };

  // Clear silence debounce timer
  const clearSilenceDebounce = useCallback(() => {
    if (silenceTimerRef.current) {
      clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    setIsWaitingToSend(false);
  }, []);

  // Wrap up & finish (idempotent: immediately kills all active turns, timers, audio & mic)
  const handleWrapUpAndFinish = useCallback(() => {
    if (isFinishingRef.current) return;
    isFinishingRef.current = true;
    hasTriggeredEndRef.current = true;
    activeTurnIdRef.current += 1;

    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    clearSilenceDebounce();
    speechBufferRef.current = '';
    interimBufferRef.current = '';
    setBufferedUserSpeech('');
    setInterimTranscript('');

    activeRequestAbortRef.current?.abort();
    activeRequestAbortRef.current = null;
    speechService.setAutoListen(false);
    speechService.setMicInputMuted(true);
    speechService.cancelSpeech();
    speechService.abortListening();

    const elapsedMinutes = Math.max(
      1,
      Math.round((Date.now() - sessionStartTimeRef.current) / 60000)
    );
    onFinishSession(messagesRef.current, elapsedMinutes);
  }, [clearSilenceDebounce, onFinishSession]);

  // Timer countdown (pure state decrement; finish side-effect runs cleanly in separate effect)
  useEffect(() => {
    timerRef.current = setInterval(() => {
      setSecondsRemaining((prev) => {
        if (prev <= 1) {
          if (timerRef.current) {
            clearInterval(timerRef.current);
            timerRef.current = null;
          }
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => {
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  // Trigger clean session finish once timer hits 0
  useEffect(() => {
    if (secondsRemaining <= 0 && !hasTriggeredEndRef.current) {
      handleWrapUpAndFinish();
    }
  }, [secondsRemaining, handleWrapUpAndFinish]);

  /**
   * Starts natural Gemini TTS playback.
   * Crucially, only switches UI status to "KI spricht" once audio.onplay actually begins sound,
   * avoiding any awkward silent pause while audio is still synthesizing.
   */
  const speakAiText = useCallback(
    (english: string, onComplete?: () => void, germanTranslation?: string) => {
      if (isFinishingRef.current || hasTriggeredEndRef.current) return;
      const myTurnId = ++activeTurnIdRef.current;
      clearSilenceDebounce();
      activeRequestAbortRef.current?.abort();
      speechService.setMicInputMuted(true);

      if (sessionPhaseRef.current !== 'thinking') {
        updateSessionPhase('thinking');
        setStatusMessage('Antwort wird vorbereitet…');
      }

      const isStale = () => isFinishingRef.current || myTurnId !== activeTurnIdRef.current;

      const qId = speechService.beginNaturalQueue({
        aiVoice: selectedVoiceRef.current,
        level: settings.level,
        voiceURI: settings.voiceURI,
        rate: currentSpeedRef.current,
        lang: 'en-US',
        onStart: () => {
          if (isStale()) return;
          updateSessionPhase('speaking');
          setStatusMessage(`KI spricht (${selectedVoiceRef.current})`);
        },
        onChunkStart: (lang) => {
          if (isStale()) return;
          if (lang.toLowerCase().startsWith('de')) {
            setStatusMessage('Übersetzung (Deutsch)');
          } else {
            setStatusMessage(`KI spricht (${selectedVoiceRef.current})`);
          }
        },
        onEnd: () => {
          if (isStale()) return;
          updateSessionPhase('ready');
          speechService.setMicInputMuted(false);
          if (!isUserPausedRef.current) {
            speechService.setAutoListen(true);
            setStatusMessage('Höre zu – du kannst sprechen');
          }
          onComplete?.();
        },
        onError: () => {
          if (isStale()) return;
          updateSessionPhase('ready');
          speechService.setMicInputMuted(false);
          if (!isUserPausedRef.current) {
            speechService.setAutoListen(true);
            setStatusMessage('Höre zu – du kannst sprechen');
          }
          onComplete?.();
        },
      });

      speechService.enqueueNaturalChunk(qId, english, 'en-US', currentSpeedRef.current);
      if (translationModeRef.current === 'with_translation' && germanTranslation?.trim()) {
        speechService.enqueueNaturalChunk(qId, germanTranslation.trim(), 'de-DE', 1.0);
      }
      speechService.endNaturalQueue(qId);
    },
    [clearSilenceDebounce, settings.level, settings.voiceURI, updateSessionPhase]
  );

  /**
   * Streams text from /api/chat/stream, pipelines Sentence 1 TTS immediately for minimal latency,
   * and reveals the new reply text at the exact instant the AI voice starts playing (0ms gap).
   */
  const sendToGemini = useCallback(
    async (
      userText?: string,
      overrideTopicMode?: string,
      isInitialGreeting = false,
      alreadyAppendedUserMsg = false
    ) => {
      // Never start a new AI question turn once the session timer has expired or is finishing
      if (isFinishingRef.current || hasTriggeredEndRef.current || secondsRemainingRef.current <= 2) {
        return;
      }

      const myTurnId = ++activeTurnIdRef.current;
      clearSilenceDebounce();
      speechBufferRef.current = '';
      interimBufferRef.current = '';
      setBufferedUserSpeech('');
      setInterimTranscript('');

      // Immediately stop any previous turn's network stream AND voice audio (Gemini PCM + browser fallback)
      activeRequestAbortRef.current?.abort();
      speechService.cancelSpeech();

      const controller = new AbortController();
      activeRequestAbortRef.current = controller;

      const isStaleTurn = () =>
        controller.signal.aborted || isFinishingRef.current || myTurnId !== activeTurnIdRef.current;

      setApiError(null);
      setApiErrorDiag(null);
      pendingRetryTurnRef.current = {
        userText,
        overrideTopicMode,
        isInitialGreeting,
        alreadyAppendedUserMsg: Boolean(userText),
      };

      if (isInitialGreeting) {
        updateSessionPhase('initializing');
        setStatusMessage('Verbinde – du kannst schon sprechen');
      } else {
        updateSessionPhase('thinking');
        setStatusMessage('KI antwortet…');
        // Soft-mute mic instead of aborting recognition -> avoids Android start/stop chime
        speechService.setMicInputMuted(true);
      }

      let currentHistory = messagesRef.current;
      if (userText && !alreadyAppendedUserMsg) {
        const userMsg: ConversationMessage = {
          id: `msg-${Date.now()}-user`,
          role: 'user',
          content: userText,
          timestamp: Date.now(),
        };
        currentHistory = [...currentHistory, userMsg];
        messagesRef.current = currentHistory;
        setMessages(currentHistory);
      }

      const minutesLeft = Math.max(1, Math.ceil(secondsRemainingRef.current / 60));
      const elapsedMinutes = Math.floor((Date.now() - sessionStartTimeRef.current) / 60000);
      const exchangeCount = currentHistory.filter((m) => m.role === 'user').length;

      const turnStartedAt = Date.now();
      let firstTokenLogged = false;

      // Pipelined TTS + synchronized text reveal state for this turn
      let pendingDisplay: {
        english: string;
        german?: string;
        correctionFeedback?: string;
      } | null = null;
      let hasRevealedDisplay = false;
      let naturalQueueId: number | null = null;
      let firstSentenceEnqueued = '';
      let hasEnqueuedRemainder = false;
      let hasEndedQueue = false;
      const activeTranslationMode = translationModeRef.current;

      const revealNow = () => {
        if (isStaleTurn() || !pendingDisplay) return;
        hasRevealedDisplay = true;
        setLastAiResponse({ ...pendingDisplay });
      };

      const ensureQueueStarted = (): number => {
        if (naturalQueueId !== null) return naturalQueueId;
        naturalQueueId = speechService.beginNaturalQueue({
          aiVoice: selectedVoiceRef.current,
          level: settings.level,
          voiceURI: settings.voiceURI,
          rate: currentSpeedRef.current,
          lang: 'en-US',
          onStart: () => {
            if (isStaleTurn()) return;
            console.info('[Turn Latency] audio started', {
              totalWaitMs: Date.now() - turnStartedAt,
            });
            updateSessionPhase('speaking');
            setStatusMessage(`KI spricht (${selectedVoiceRef.current})`);
            // Reveal the reply text at the EXACT millisecond voice audio starts playing!
            revealNow();
          },
          onChunkStart: (lang) => {
            if (isStaleTurn()) return;
            if (lang.toLowerCase().startsWith('de')) {
              setStatusMessage('Übersetzung (Deutsch)');
            } else {
              setStatusMessage(`KI spricht (${selectedVoiceRef.current})`);
            }
          },
          onEnd: () => {
            if (isStaleTurn()) return;
            if (!hasRevealedDisplay) revealNow();
            updateSessionPhase('ready');
            speechService.setMicInputMuted(false);
            if (!isUserPausedRef.current) {
              speechService.setAutoListen(true);
              setStatusMessage('Höre zu – du kannst sprechen');
            }
          },
          onError: () => {
            if (isStaleTurn()) return;
            if (!hasRevealedDisplay) revealNow();
            updateSessionPhase('ready');
            speechService.setMicInputMuted(false);
            if (!isUserPausedRef.current) {
              speechService.setAutoListen(true);
              setStatusMessage('Höre zu – du kannst sprechen');
            }
          },
        });
        return naturalQueueId;
      };

      try {
        const data = await geminiClientService.chatStream({
          messages: currentHistory,
          level: settings.level,
          topicMode: (overrideTopicMode as any) || settings.topicMode,
          customTopic: settings.customTopic,
          correctionMode: settings.correctionMode,
          translationMode: activeTranslationMode,
          timeRemainingMinutes: minutesLeft,
          targetDurationMinutes: settings.durationMinutes,
          elapsedMinutes,
          exchangeCount,
          currentSpeed: currentSpeedRef.current,
          isInitial: isInitialGreeting,
          sessionSeedTopics: sessionSeedTopicsRef.current,
          recentHistorySummary: recentHistorySummaryRef.current,
          bannedThisSession: bannedThisSessionRef.current,
          signal: controller.signal,
          onStatusUpdate: (msg: string) => {
            if (!isStaleTurn() && sessionPhaseRef.current !== 'speaking') {
              setStatusMessage(msg);
            }
          },
          onPartialText: (englishSoFar: string) => {
            if (isStaleTurn() || !englishSoFar.trim()) return;
            if (!firstTokenLogged) {
              firstTokenLogged = true;
              console.info('[Turn Latency] first text token', {
                ttftMs: Date.now() - turnStartedAt,
              });
            }
            pendingDisplay = {
              english: englishSoFar,
              german: pendingDisplay?.german,
              correctionFeedback: pendingDisplay?.correctionFeedback,
            };
            // Only live-update the card once audio playback has actually started
            if (hasRevealedDisplay) {
              setLastAiResponse({ ...pendingDisplay });
            }
          },
          onSentenceReady: (sentence: string) => {
            if (isStaleTurn()) return;
            const cleanSentence = sentence.trim();
            // Prefetch Sentence 1 immediately while the rest of the reply is still streaming
            if (!firstSentenceEnqueued && cleanSentence) {
              firstSentenceEnqueued = cleanSentence;
              console.info('[Turn Latency] sentence 1 ready -> starting streaming TTS', {
                msSinceSend: Date.now() - turnStartedAt,
              });
              const qId = ensureQueueStarted();
              speechService.enqueueNaturalChunk(qId, cleanSentence);
            }
          },
          onEnglishComplete: (fullEnglishText: string) => {
            if (isStaleTurn() || hasEnqueuedRemainder) return;
            const cleanFull = fullEnglishText.trim();
            if (!cleanFull) return;

            pendingDisplay = {
              english: cleanFull,
              german: pendingDisplay?.german,
              correctionFeedback: pendingDisplay?.correctionFeedback,
            };
            if (hasRevealedDisplay) {
              setLastAiResponse({ ...pendingDisplay });
            }

            hasEnqueuedRemainder = true;
            const qId = ensureQueueStarted();
            if (!firstSentenceEnqueued) {
              firstSentenceEnqueued = cleanFull;
              speechService.enqueueNaturalChunk(qId, cleanFull, 'en-US');
            } else {
              const remainder = cleanFull.startsWith(firstSentenceEnqueued)
                ? cleanFull.slice(firstSentenceEnqueued.length).trim()
                : cleanFull.replace(firstSentenceEnqueued, '').trim();
              if (remainder) {
                speechService.enqueueNaturalChunk(qId, remainder, 'en-US');
              }
            }
            // In 'with_translation' mode, keep queue open so the German translation plays seamlessly right after English
            if (activeTranslationMode !== 'with_translation') {
              hasEndedQueue = true;
              speechService.endNaturalQueue(qId);
            }
          },
        });

        if (isStaleTurn()) return;

        const assistantText = data.englishText?.trim();
        if (!assistantText) {
          throw new GeminiClientError(
            'Modell vorübergehend ausgelastet – erneut versuchen',
            'OVERLOADED',
            true
          );
        }

        const germanText = data.germanTranslation?.trim() || undefined;
        const correctionFeedback = data.correctionFeedback?.trim() || undefined;

        if (data.memoryUpdate && !hasSavedDriveMemoryRef.current) {
          hasSavedDriveMemoryRef.current = true;
          storageService.addDriveMemory({
            mode: settings.topicMode,
            ...data.memoryUpdate,
          });
        }

        const assistantMsg: ConversationMessage = {
          id: `msg-${Date.now()}-assistant`,
          role: 'assistant',
          content: assistantText,
          translation: germanText,
          correctionFeedback,
          timestamp: Date.now(),
        };

        setMessages((prev) => [...prev, assistantMsg]);
        pendingDisplay = {
          english: assistantText,
          german: germanText,
          correctionFeedback,
        };
        pendingRetryTurnRef.current = null;
        setApiError(null);
        setApiErrorDiag(null);

        // If audio already started speaking, immediately show full English + German translation
        if (hasRevealedDisplay) {
          setLastAiResponse({ ...pendingDisplay });
        }

        const qId = ensureQueueStarted();

        // Fallback if onEnglishComplete did not fire (e.g., short 1-chunk stream)
        if (!hasEnqueuedRemainder) {
          hasEnqueuedRemainder = true;
          if (!firstSentenceEnqueued) {
            speechService.enqueueNaturalChunk(qId, assistantText, 'en-US');
          } else {
            const remainder = assistantText.startsWith(firstSentenceEnqueued)
              ? assistantText.slice(firstSentenceEnqueued.length).trim()
              : assistantText.replace(firstSentenceEnqueued, '').trim();
            if (remainder) {
              speechService.enqueueNaturalChunk(qId, remainder, 'en-US');
            }
          }
        }

        // In 'with_translation' mode, always speak the German translation aloud directly after English
        const shouldSpeakGerman =
          (activeTranslationMode === 'with_translation' ||
            translationModeRef.current === 'with_translation') &&
          Boolean(germanText);

        if (shouldSpeakGerman && germanText) {
          console.info('[Translation TTS] Enqueueing German translation after English', {
            qId,
            chars: germanText.length,
          });
          speechService.enqueueNaturalChunk(qId, germanText, 'de-DE', 1.0);
        }

        if (!hasEndedQueue) {
          hasEndedQueue = true;
          speechService.endNaturalQueue(qId);
        }
      } catch (err: any) {
        if (isStaleTurn() || err?.code === 'ABORTED') {
          return;
        }
        console.error('Gemini turn failed:', err);
        speechService.cancelSpeech();
        speechService.setMicInputMuted(false);
        if (!isUserPausedRef.current) {
          speechService.setAutoListen(true);
        }
        const message =
          err instanceof GeminiClientError
            ? err.message
            : 'Modell vorübergehend ausgelastet – erneut versuchen';
        setApiError(message);
        setApiErrorDiag(formatErrorDiagnostics(err));
        updateSessionPhase('error');
        setStatusMessage(message);
      } finally {
        if (activeRequestAbortRef.current === controller) {
          activeRequestAbortRef.current = null;
        }
      }
    },
    [clearSilenceDebounce, settings, updateSessionPhase]
  );

  // Manual Retry handler
  const handleManualRetry = useCallback(() => {
    const pending = pendingRetryTurnRef.current;
    if (pending) {
      sendToGemini(
        pending.userText,
        pending.overrideTopicMode,
        pending.isInitialGreeting,
        pending.alreadyAppendedUserMsg
      );
    } else {
      sendToGemini(undefined, undefined, messagesRef.current.length === 0, false);
    }
  }, [sendToGemini]);

  // Dismiss error and continue speaking seamlessly
  const handleDismissErrorAndListen = useCallback(() => {
    setApiError(null);
    setApiErrorDiag(null);
    updateSessionPhase('ready');
    setIsUserPaused(false);
    isUserPausedRef.current = false;
    speechService.setAutoListen(true);
    speechService.setMicInputMuted(false);
    setStatusMessage('Höre zu – du kannst sprechen');
    speechService.startListening(true, 'dismiss_error');
  }, [updateSessionPhase]);

  // Dedicated on-demand translation helper (works in ALL translation modes without polluting conversation history)
  const translateLastAiResponse = useCallback(async () => {
    if (isFinishingRef.current || hasTriggeredEndRef.current) return;
    const lastAssistantMsg = [...messagesRef.current]
      .reverse()
      .find((m) => m.role === 'assistant');
    const englishToTranslate = lastAssistantMsg?.content?.trim() || '';

    if (!englishToTranslate) {
      speechService.setMicInputMuted(false);
      if (!isUserPausedRef.current) {
        speechService.setAutoListen(true);
      }
      setCommandFeedback('Noch keine Aussage zum Übersetzen');
      setTimeout(() => setCommandFeedback(null), 2200);
      return;
    }

    const myTurnId = ++activeTurnIdRef.current;
    clearSilenceDebounce();
    if (activeRequestAbortRef.current) {
      activeRequestAbortRef.current.abort();
    }
    const controller = new AbortController();
    activeRequestAbortRef.current = controller;

    const isStale = () =>
      controller.signal.aborted || isFinishingRef.current || myTurnId !== activeTurnIdRef.current;

    speechService.cancelSpeech();
    speechService.setMicInputMuted(true);
    updateSessionPhase('thinking');
    setStatusMessage('Übersetze auf Deutsch…');

    try {
      const data = await geminiClientService.chatStream({
        messages: [
          {
            id: `translate-${Date.now()}`,
            role: 'user',
            content: `Translate this exact English message into natural, idiomatic German. Keep your English line short and put the complete German translation right after [DE]: "${englishToTranslate}"`,
            timestamp: Date.now(),
          },
        ],
        level: settings.level,
        topicMode: settings.topicMode,
        customTopic: settings.customTopic,
        correctionMode: 'free',
        translationMode: 'with_translation',
        timeRemainingMinutes: Math.max(1, Math.ceil(secondsRemainingRef.current / 60)),
        currentSpeed: currentSpeedRef.current,
        isInitial: false,
        signal: controller.signal,
      });

      if (isStale()) return;

      const germanText = (data.germanTranslation || data.englishText || '').trim();
      if (!germanText) {
        updateSessionPhase('ready');
        speechService.setMicInputMuted(false);
        setStatusMessage('Höre zu – du kannst sprechen');
        return;
      }

      // Show German translation right below the original English sentence (without replacing English!)
      setLastAiResponse((prev) => ({
        ...prev,
        english: englishToTranslate,
        german: germanText,
      }));
      // Cache translation on the last assistant message
      setMessages((prev) => {
        const idx = [...prev].reverse().findIndex((m) => m.role === 'assistant');
        if (idx === -1) return prev;
        const targetIdx = prev.length - 1 - idx;
        return prev.map((m, i) => (i === targetIdx ? { ...m, translation: germanText } : m));
      });

      speechService.speakNatural(germanText, {
        aiVoice: selectedVoiceRef.current,
        lang: 'de-DE',
        rate: 1.0,
        onStart: () => {
          if (isStale()) return;
          updateSessionPhase('speaking');
          setStatusMessage('Deutsche Übersetzung');
        },
        onEnd: () => {
          if (isStale()) return;
          updateSessionPhase('ready');
          speechService.setMicInputMuted(false);
          if (!isUserPausedRef.current) {
            speechService.setAutoListen(true);
            setStatusMessage('Höre zu – du kannst sprechen');
          }
        },
        onError: () => {
          if (isStale()) return;
          updateSessionPhase('ready');
          speechService.setMicInputMuted(false);
          if (!isUserPausedRef.current) {
            speechService.setAutoListen(true);
            setStatusMessage('Höre zu – du kannst sprechen');
          }
        },
      });
    } catch (err: any) {
      if (isStale() || err?.code === 'ABORTED') return;
      console.error('On-demand translation failed:', err);
      updateSessionPhase('ready');
      speechService.setMicInputMuted(false);
      setCommandFeedback('Übersetzung fehlgeschlagen');
      setTimeout(() => setCommandFeedback(null), 2200);
      if (!isUserPausedRef.current) {
        speechService.setAutoListen(true);
        setStatusMessage('Höre zu – du kannst sprechen');
      }
    } finally {
      if (activeRequestAbortRef.current === controller) {
        activeRequestAbortRef.current = null;
      }
    }
  }, [clearSilenceDebounce, settings, updateSessionPhase]);

  // Execute Voice Command
  const handleVoiceCommand = useCallback(
    (command: VoiceCommandType) => {
      if (isFinishingRef.current || hasTriggeredEndRef.current) return;

      if (command === 'finish') {
        setCommandFeedback('Fahrt wird beendet…');
        handleWrapUpAndFinish();
        return;
      }

      const startCommandPlayback = (
        text: string,
        opts: { lang?: string; rate?: number; label?: string }
      ) => {
        const myTurnId = ++activeTurnIdRef.current;
        clearSilenceDebounce();
        activeRequestAbortRef.current?.abort();
        speechService.setMicInputMuted(true);
        updateSessionPhase('thinking');

        const isStale = () => isFinishingRef.current || myTurnId !== activeTurnIdRef.current;

        void speechService.speakNatural(text, {
          aiVoice: selectedVoiceRef.current,
          level: settings.level,
          voiceURI: settings.voiceURI,
          lang: opts.lang || 'en-US',
          rate: opts.rate ?? currentSpeedRef.current,
          onStart: () => {
            if (isStale()) return;
            updateSessionPhase('speaking');
            setStatusMessage(opts.label || `KI spricht (${selectedVoiceRef.current})`);
          },
          onEnd: () => {
            if (isStale()) return;
            updateSessionPhase('ready');
            speechService.setMicInputMuted(false);
            if (!isUserPausedRef.current) {
              speechService.setAutoListen(true);
              setStatusMessage('Höre zu – du kannst sprechen');
            }
          },
          onError: () => {
            if (isStale()) return;
            updateSessionPhase('ready');
            speechService.setMicInputMuted(false);
            if (!isUserPausedRef.current) {
              speechService.setAutoListen(true);
              setStatusMessage('Höre zu – du kannst sprechen');
            }
          },
        });
      };

      if (command === 'slower') {
        const newSpeed = Math.max(0.6, Number((currentSpeedRef.current - 0.15).toFixed(2)));
        setCurrentSpeed(newSpeed);
        currentSpeedRef.current = newSpeed;
        speechService.setActivePlaybackRate(newSpeed);
        onUpdateSettings({
          ...settings,
          aiVoice: selectedVoiceRef.current,
          speechRate: newSpeed,
          allowBargeIn: allowBargeInRef.current,
          translationMode: translationModeRef.current,
          responsePauseSeconds,
        });
        setCommandFeedback(`Sprechtempo: ${newSpeed.toFixed(2)}x`);
        startCommandPlayback('Okay. I will speak more slowly and clearly now.', {
          rate: newSpeed,
        });
        setTimeout(() => setCommandFeedback(null), 2500);
      } else if (command === 'faster') {
        const newSpeed = Math.min(1.4, Number((currentSpeedRef.current + 0.15).toFixed(2)));
        setCurrentSpeed(newSpeed);
        currentSpeedRef.current = newSpeed;
        speechService.setActivePlaybackRate(newSpeed);
        onUpdateSettings({
          ...settings,
          aiVoice: selectedVoiceRef.current,
          speechRate: newSpeed,
          allowBargeIn: allowBargeInRef.current,
          translationMode: translationModeRef.current,
          responsePauseSeconds,
        });
        setCommandFeedback(`Sprechtempo: ${newSpeed.toFixed(2)}x`);
        startCommandPlayback('Okay, speeding up a little.', {
          rate: newSpeed,
        });
        setTimeout(() => setCommandFeedback(null), 2500);
      } else if (command === 'repeat') {
        setCommandFeedback('Wiederhole Aussage');
        if (lastAiResponse.english) {
          speakAiText(lastAiResponse.english, undefined, lastAiResponse.german);
        } else {
          speechService.setMicInputMuted(false);
          if (!isUserPausedRef.current) {
            speechService.setAutoListen(true);
          }
        }
        setTimeout(() => setCommandFeedback(null), 2500);
      } else if (command === 'translate') {
        setCommandFeedback('Deutsche Übersetzung');
        if (lastAiResponse.german) {
          startCommandPlayback(lastAiResponse.german, {
            lang: 'de-DE',
            rate: 1.0,
            label: 'Übersetzung (Deutsch)',
          });
        } else {
          void translateLastAiResponse();
        }
        setTimeout(() => setCommandFeedback(null), 2800);
      } else if (command === 'new_topic') {
        setCommandFeedback('Themenwechsel…');
        // Ban previous seed topics for the rest of this drive and draw 3 fresh non-cliché domains
        const updatedBanned = Array.from(
          new Set([...bannedThisSessionRef.current, ...sessionSeedTopicsRef.current])
        ).slice(0, 30);
        bannedThisSessionRef.current = updatedBanned;
        const freshSeeds = pickSessionSeedTopics('random', updatedBanned);
        sessionSeedTopicsRef.current = freshSeeds;
        sendToGemini(
          `Let's pivot immediately to a completely new domain from (${freshSeeds.join(' | ')}) and ask one sharp trade-off question.`,
          'random'
        );
        setTimeout(() => setCommandFeedback(null), 2500);
      }
    },
    [
      clearSilenceDebounce,
      handleWrapUpAndFinish,
      lastAiResponse,
      onUpdateSettings,
      responsePauseSeconds,
      sendToGemini,
      settings,
      speakAiText,
      translateLastAiResponse,
      updateSessionPhase,
    ]
  );

  // Barge-In handler
  const triggerBargeIn = useCallback(
    (details?: BargeInDetails, isManual = false) => {
      const wasActive =
        speechService.isSpeakingAudio() ||
        speechService.isPreparingSpeechAudio() ||
        sessionPhaseRef.current === 'speaking' ||
        sessionPhaseRef.current === 'initializing' ||
        sessionPhaseRef.current === 'thinking';

      if (!wasActive) return;

      if (
        !isManual &&
        !allowBargeInRef.current &&
        (speechService.isSpeakingAudio() || sessionPhaseRef.current === 'speaking')
      ) {
        return;
      }

      if (isManual) {
        console.info('[Barge-in ausgelöst]', {
          reason: 'manual_button',
          recognizedText: '(Button getippt)',
          sustainedMs: 0,
          msSinceSpeechStart: speechService.getMsSinceSpeechStart(),
          timestamp: new Date().toISOString(),
        });
      } else if (!details) {
        console.info('[Barge-in ausgelöst]', {
          reason: 'voice_transcript',
          recognizedText: '(unbekannt)',
          sustainedMs: 0,
          msSinceSpeechStart: speechService.getMsSinceSpeechStart(),
          timestamp: new Date().toISOString(),
        });
      }

      activeTurnIdRef.current += 1;
      activeRequestAbortRef.current?.abort();
      speechService.cancelSpeech();
      speechService.setMicInputMuted(false);
      updateSessionPhase('ready');
      setApiError(null);
      setApiErrorDiag(null);
      setStatusMessage('Unterbrochen – höre dir zu');
      speechService.startListening(true, isManual ? 'manual_barge_in' : 'voice_barge_in');
    },
    [updateSessionPhase]
  );

  // Commit buffered speech (final + any unfinalized interim) after configurable response pause
  const commitBufferedSpeech = useCallback(() => {
    clearSilenceDebounce();
    if (isFinishingRef.current || hasTriggeredEndRef.current || isUserPausedRef.current) {
      speechBufferRef.current = '';
      interimBufferRef.current = '';
      setBufferedUserSpeech('');
      setInterimTranscript('');
      return;
    }
    if (
      sessionPhaseRef.current === 'thinking' ||
      sessionPhaseRef.current === 'speaking' ||
      speechService.isSpeakingAudio() ||
      speechService.isPreparingSpeechAudio()
    ) {
      speechBufferRef.current = '';
      interimBufferRef.current = '';
      setBufferedUserSpeech('');
      setInterimTranscript('');
      return;
    }

    const combinedText = `${speechBufferRef.current} ${interimBufferRef.current}`.trim();
    speechBufferRef.current = '';
    interimBufferRef.current = '';
    setBufferedUserSpeech('');
    setInterimTranscript('');

    if (!combinedText) return;

    // Ignore 1-character road/engine noise artifacts (e.g. ".", "m", "a") that could trigger phantom AI turns
    const letterCount = combinedText.replace(/[^a-zA-ZäöüÄÖÜß0-9]/g, '').length;
    if (letterCount < 2) {
      console.info('[SpeechRecognition] Störgeräusch verworfen (<2 Zeichen)', { combinedText });
      return;
    }

    console.info('[SpeechRecognition] Sende Nutzertext an KI', { combinedText });
    setLastUserSpeech(combinedText);
    // Soft-mute immediately so any delayed browser isFinal echo from this same utterance is ignored
    speechService.setMicInputMuted(true);

    const detected = speechService.detectVoiceCommand(combinedText);
    if (detected) {
      handleVoiceCommand(detected.command);
      return;
    }

    sendToGemini(combinedText);
  }, [clearSilenceDebounce, handleVoiceCommand, sendToGemini]);

  // Handle Interim Speech: never cuts off mid-sentence; uses generous safety fallback only if browser stalls on car noise
  const handleInterimSpeech = useCallback(
    (text: string) => {
      if (isFinishingRef.current || hasTriggeredEndRef.current || isUserPausedRef.current) return;
      if (
        speechService.isSpeakingAudio() ||
        speechService.isPreparingSpeechAudio() ||
        sessionPhaseRef.current === 'speaking' ||
        sessionPhaseRef.current === 'thinking'
      ) {
        console.info('[SpeechRecognition] Zwischentext im UI verworfen (App spricht/denkt noch)', {
          recognizedText: text,
          sessionPhase: sessionPhaseRef.current,
        });
        return;
      }
      if (sessionPhaseRef.current === 'initializing') {
        activeTurnIdRef.current += 1;
        activeRequestAbortRef.current?.abort();
        speechService.cancelSpeech();
        updateSessionPhase('ready');
      }
      if (apiError) {
        setApiError(null);
        setApiErrorDiag(null);
        updateSessionPhase('ready');
      }

      const cleanInterim = text.trim();
      const unchanged = cleanInterim === interimBufferRef.current;
      interimBufferRef.current = cleanInterim;
      setInterimTranscript(cleanInterim);

      if (!cleanInterim) return;

      // User is actively speaking -> cancel any short final-chunk countdown and use a generous interim safety fallback
      if (!unchanged || silenceTimerRef.current === null) {
        clearSilenceDebounce();
        setStatusMessage('Höre zu – sprich ruhig weiter…');
        const interimSafetyDelayMs = Math.max(2200, responsePauseMsRef.current + 1200);
        silenceTimerRef.current = setTimeout(() => {
          commitBufferedSpeech();
        }, interimSafetyDelayMs);
      }
    },
    [apiError, clearSilenceDebounce, commitBufferedSpeech, updateSessionPhase]
  );

  // Handle Final Speech Chunk: waits the full user-configured responsePauseSeconds so multi-clause sentences stay complete
  const handleFinalSpeechChunk = useCallback(
    (chunk: string) => {
      if (isFinishingRef.current || hasTriggeredEndRef.current || isUserPausedRef.current) return;
      if (
        speechService.isSpeakingAudio() ||
        speechService.isPreparingSpeechAudio() ||
        sessionPhaseRef.current === 'speaking' ||
        sessionPhaseRef.current === 'thinking'
      ) {
        console.info('[SpeechRecognition] Finaler Text im UI verworfen (App spricht/denkt noch)', {
          recognizedText: chunk,
          sessionPhase: sessionPhaseRef.current,
        });
        return;
      }
      if (sessionPhaseRef.current === 'initializing') {
        activeTurnIdRef.current += 1;
        activeRequestAbortRef.current?.abort();
        speechService.cancelSpeech();
        updateSessionPhase('ready');
      }

      const cleanChunk = chunk?.trim();
      if (!cleanChunk) return;

      // Avoid duplicate consecutive phrase append on Android Chrome reconnects
      const existing = speechBufferRef.current.trim();
      const newFull =
        existing && existing.toLowerCase().endsWith(cleanChunk.toLowerCase())
          ? existing
          : `${existing} ${cleanChunk}`.trim();

      speechBufferRef.current = newFull;
      interimBufferRef.current = '';
      setBufferedUserSpeech(newFull);
      setLastUserSpeech(newFull);
      setInterimTranscript('');
      setApiError(null);
      setApiErrorDiag(null);

      // Immediate voice commands execute right away
      const detected = speechService.detectVoiceCommand(newFull);
      if (detected) {
        clearSilenceDebounce();
        speechBufferRef.current = '';
        interimBufferRef.current = '';
        setBufferedUserSpeech('');
        speechService.setMicInputMuted(true);
        handleVoiceCommand(detected.command);
        return;
      }

      // Respect the full user-configured responsePauseSeconds so the driver can finish multi-part thoughts
      clearSilenceDebounce();
      setIsWaitingToSend(true);
      setStatusMessage('Höre zu – sende gleich…');

      silenceTimerRef.current = setTimeout(() => {
        commitBufferedSpeech();
      }, responsePauseMsRef.current);
    },
    [clearSilenceDebounce, commitBufferedSpeech, handleVoiceCommand, updateSessionPhase]
  );

  // Promote any unfinalized interim speech into the stable buffer when Android Chrome ends a recognition segment mid-sentence
  const handleRecognitionStateChange = useCallback(
    (listening: boolean) => {
      setIsListening(listening);
      if (listening) {
        if (
          sessionPhaseRef.current === 'ready' &&
          silenceTimerRef.current === null &&
          !isUserPausedRef.current
        ) {
          setStatusMessage('Höre zu – du kannst sprechen');
        }
        return;
      }

      // Recognition just ended (e.g. Android Chrome mid-sentence segment end):
      // preserve unfinalized interim words so the restarted recognition appends instead of overwriting them!
      const pendingInterim = interimBufferRef.current.trim();
      if (
        pendingInterim &&
        !isFinishingRef.current &&
        !hasTriggeredEndRef.current &&
        !isUserPausedRef.current &&
        sessionPhaseRef.current !== 'thinking' &&
        sessionPhaseRef.current !== 'speaking' &&
        !speechService.isSpeakingAudio() &&
        !speechService.isPreparingSpeechAudio()
      ) {
        const existing = speechBufferRef.current.trim();
        const promoted =
          existing && existing.toLowerCase().endsWith(pendingInterim.toLowerCase())
            ? existing
            : `${existing} ${pendingInterim}`.trim();
        speechBufferRef.current = promoted;
        interimBufferRef.current = '';
        setBufferedUserSpeech(promoted);
        setLastUserSpeech(promoted);
        setInterimTranscript('');

        clearSilenceDebounce();
        setIsWaitingToSend(true);
        setStatusMessage('Höre zu – sende gleich…');
        silenceTimerRef.current = setTimeout(() => {
          commitBufferedSpeech();
        }, responsePauseMsRef.current);
      }
    },
    [clearSilenceDebounce, commitBufferedSpeech]
  );

  // Self-healing mic watchdog: if UI is in "Höre zu" (ready) and not paused, ensure mic is unmuted & active
  useEffect(() => {
    if (sessionPhase !== 'ready' || isUserPaused) return;
    if (
      !isFinishingRef.current &&
      !hasTriggeredEndRef.current &&
      !speechService.isSpeakingAudio() &&
      !speechService.isPreparingSpeechAudio() &&
      speechService.isInputMuted()
    ) {
      speechService.setMicInputMuted(false);
    }
    if (isListening) return;

    const recoveryTimer = setTimeout(() => {
      if (
        !isFinishingRef.current &&
        !hasTriggeredEndRef.current &&
        !isUserPausedRef.current &&
        sessionPhaseRef.current === 'ready' &&
        !speechService.isSpeakingAudio() &&
        !speechService.isPreparingSpeechAudio()
      ) {
        if (speechService.isInputMuted()) {
          speechService.setMicInputMuted(false);
        }
        speechService.setAutoListen(true);
        if (!speechService.isRecognitionActive()) {
          speechService.startListening(false, 'ready_health_check');
        }
      }
    }, 1000);

    return () => clearTimeout(recoveryTimer);
  }, [sessionPhase, isUserPaused, isListening]);

  // Keep SpeechRecognition callbacks continuously fresh
  useEffect(() => {
    speechService.updateRecognitionCallbacks({
      onInterim: handleInterimSpeech,
      onFinal: handleFinalSpeechChunk,
      onBargeIn: triggerBargeIn,
      onStateChange: handleRecognitionStateChange,
      onError: (err) => {
        if (err === 'not-allowed' || err === 'service-not-allowed') {
          setStatusMessage('Mikrofon-Zugriff blockiert – bitte erlauben');
        }
      },
    });
  }, [handleInterimSpeech, handleFinalSpeechChunk, triggerBargeIn, handleRecognitionStateChange]);

  // Decoupled Startup
  useEffect(() => {
    speechService.ensureAudioReady();
    speechService.initRecognition({
      onInterim: handleInterimSpeech,
      onFinal: handleFinalSpeechChunk,
      onBargeIn: triggerBargeIn,
      onStateChange: handleRecognitionStateChange,
      onError: (err) => {
        if (err === 'not-allowed' || err === 'service-not-allowed') {
          setStatusMessage('Mikrofon-Zugriff blockiert – bitte erlauben');
        }
      },
    });
    speechService.startListening(false, 'initial_mount');

    const initTimer = setTimeout(() => {
      if (speechBufferRef.current.trim().length === 0 && messagesRef.current.length === 0) {
        sendToGemini(undefined, undefined, true, false);
      }
    }, 150);

    return () => {
      clearTimeout(initTimer);
      clearSilenceDebounce();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Toggle Pause Mic / Manual Barge-In / Send immediately
  const handleTogglePause = () => {
    speechService.unlockAudioContext();
    if (
      isAiSpeaking ||
      speechService.isSpeakingAudio() ||
      speechService.isPreparingSpeechAudio() ||
      isAiThinking
    ) {
      triggerBargeIn(undefined, true);
      return;
    }

    if (
      isWaitingToSend ||
      speechBufferRef.current.trim().length > 0 ||
      interimBufferRef.current.trim().length > 0
    ) {
      commitBufferedSpeech();
      return;
    }

    if (isUserPaused) {
      setIsUserPaused(false);
      isUserPausedRef.current = false;
      speechService.setAutoListen(true);
      speechService.setMicInputMuted(false);
      setStatusMessage('Höre zu – du kannst sprechen');
      speechService.startListening(true, 'resume_from_pause');
    } else {
      setIsUserPaused(true);
      isUserPausedRef.current = true;
      activeTurnIdRef.current += 1;
      clearSilenceDebounce();
      activeRequestAbortRef.current?.abort();
      speechService.setAutoListen(false);
      speechService.setMicInputMuted(true);
      setStatusMessage('Mikrofon pausiert');
      speechService.cancelSpeech();
      speechService.abortListening();
    }
  };

  return (
    <div className="min-h-screen w-full max-w-full bg-gradient-to-b from-slate-950 via-[#071428] to-slate-950 text-slate-100 flex flex-col justify-between p-3 sm:p-4 pb-5 select-none overflow-x-hidden relative">
      {/* Subtle blue ambient depth matching main page (low-glare for night driving) */}
      <div className="pointer-events-none fixed inset-0 overflow-hidden z-0">
        <div className="absolute -top-24 left-1/2 -translate-x-1/2 w-[420px] h-[260px] rounded-full bg-blue-600/[0.08] blur-3xl" />
        <div className="absolute bottom-10 right-0 w-[260px] h-[260px] rounded-full bg-cyan-500/[0.05] blur-3xl" />
      </div>

      {/* 1. COMPACT, RESPONSIVE TOP COCKPIT BAR (aligned with main page blue/cyan glass card) */}
      <div className="z-20 w-full max-w-2xl mx-auto bg-gradient-to-br from-slate-900/95 via-slate-900/95 to-blue-950/65 backdrop-blur-md border border-cyan-500/25 ring-1 ring-white/[0.03] rounded-2xl p-2.5 sm:p-3 shadow-xl space-y-2">
        {/* Row 1: Level | Countdown Timer (always fully visible) | WakeLock & Exit */}
        <div className="flex items-center justify-between gap-2 w-full min-w-0">
          <div className="flex items-center gap-1.5 shrink-0">
            <span className="px-2.5 py-1 rounded-lg bg-cyan-500/20 text-cyan-300 border border-cyan-400/40 font-extrabold text-xs tracking-wide">
              {settings.level}
            </span>
            <button
              type="button"
              onClick={handleCycleTranslationMode}
              className={`flex items-center gap-1 px-2 py-1 rounded-lg font-semibold text-[11px] border transition-colors cursor-pointer ${
                translationMode === 'with_translation'
                  ? 'bg-cyan-500/20 text-cyan-200 border-cyan-400/40'
                  : translationMode === 'on_demand'
                  ? 'bg-sky-500/15 text-sky-200 border-sky-400/35'
                  : 'bg-slate-950/80 text-slate-300 border-blue-500/20 hover:border-cyan-400/40'
              }`}
              title="Übersetzungsmodus umschalten (EN+DE / Abruf / 100% EN)"
            >
              <Languages className="w-3.5 h-3.5 text-cyan-300 shrink-0" />
              <span>
                {translationMode === 'with_translation'
                  ? 'EN+DE'
                  : translationMode === 'on_demand'
                  ? 'Abruf'
                  : 'EN'}
              </span>
            </button>
          </div>

          {/* Countdown Timer (centered, tabular-nums, never clipped) */}
          <div
            className={`flex items-center gap-1.5 px-3 py-1 rounded-xl font-mono font-bold text-lg sm:text-xl tracking-wider tabular-nums shrink-0 border transition-colors ${
              secondsRemaining <= 120
                ? 'bg-slate-950/90 text-amber-300 border-amber-500/40'
                : 'bg-slate-950/85 text-cyan-200 border-cyan-500/30'
            }`}
          >
            <Clock
              className={`w-4 h-4 shrink-0 ${
                secondsRemaining <= 120 ? 'text-amber-400/90' : 'text-cyan-400'
              }`}
            />
            <span>{formatTime(secondsRemaining)}</span>
          </div>

          {/* Right: Subtle WakeLock indicator & Exit button */}
          <div className="flex items-center gap-1.5 shrink-0">
            <div
              className="flex items-center gap-1.5 px-2 py-1 rounded-lg bg-emerald-500/10 text-emerald-300/90 border border-emerald-500/25 text-[11px] font-semibold"
              title="Display bleibt aktiv (Wake Lock)"
            >
              <span className="w-2 h-2 rounded-full bg-emerald-400/90" />
              <span className="hidden sm:inline">Aktiv</span>
            </div>

            <button
              onClick={() => {
                if (messagesRef.current.length >= 2 && !hasSavedDriveMemoryRef.current) {
                  hasSavedDriveMemoryRef.current = true;
                  storageService.addDriveMemory({
                    mode: settings.topicMode,
                    covered_topics: sessionSeedTopicsRef.current.slice(0, 3),
                    angles: [settings.topicMode === 'custom' && settings.customTopic ? settings.customTopic : settings.topicMode],
                    banned_next: ['food', 'gym', ...sessionSeedTopicsRef.current.slice(0, 2)],
                    follow_up: '',
                  });
                }
                onExitWithoutSave();
              }}
              className="w-8 h-8 flex items-center justify-center rounded-lg text-slate-400 hover:text-white hover:bg-blue-950/70 border border-blue-500/20 text-xs cursor-pointer shrink-0 transition-colors"
              title="Zurück zum Setup"
              aria-label="Zurück zum Setup"
            >
              ✕
            </button>
          </div>
        </div>

        {/* Row 2: Compact Audio/Voice Controls (wraps cleanly on small phones) */}
        <div className="flex items-center justify-between gap-1.5 flex-wrap pt-2 border-t border-blue-500/15">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="px-2 py-1 rounded-lg bg-slate-950/80 text-cyan-300 font-mono text-[11px] border border-blue-500/20">
              {currentSpeed.toFixed(1)}x
            </span>

            <select
              aria-label="KI-Stimme wählen"
              value={selectedVoice}
              onChange={(e) => handleSelectVoice(e.target.value as AiVoiceName)}
              className="px-2 py-1 rounded-lg bg-slate-950/80 text-slate-200 font-medium text-[11px] border border-blue-500/20 focus:outline-none focus:border-cyan-400/60 cursor-pointer"
              title="KI-Stimme für den nächsten Turn"
            >
              {AI_VOICE_OPTIONS.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.label}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={handleCyclePauseSeconds}
              className="px-2 py-1 rounded-lg bg-slate-950/80 text-sky-300 hover:text-cyan-200 hover:border-cyan-400/40 font-medium text-[11px] border border-blue-500/20 cursor-pointer transition-colors"
              title="Antwortpause nach dem Sprechen umschalten"
            >
              Pause: {responsePauseSeconds.toFixed(1)}s
            </button>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={allowBargeIn}
            onClick={handleToggleAllowBargeIn}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-colors cursor-pointer ${
              allowBargeIn
                ? 'bg-amber-500/15 text-amber-300 border-amber-500/40'
                : 'bg-slate-950/80 text-slate-300 border-blue-500/20 hover:border-cyan-500/35'
            }`}
            title="Unterbrechen erlauben (Standard: AUS zum Echo-Schutz)"
          >
            Unterbrechen: {allowBargeIn ? 'AN' : 'AUS'}
          </button>
        </div>
      </div>

      {/* Subtle Toast Notification */}
      {commandFeedback && (
        <div className="z-30 absolute top-28 left-1/2 -translate-x-1/2 px-4 py-1.5 rounded-full bg-slate-900/95 text-cyan-200 border border-cyan-400/45 font-semibold text-xs shadow-xl backdrop-blur-md flex items-center gap-2">
          <Sparkles className="w-3.5 h-3.5 text-cyan-400" />
          <span>{commandFeedback}</span>
        </div>
      )}

      {/* 2. CENTER STAGE: CLEARLY SPACED BLUE/CYAN RING ORB & SUBTITLES */}
      <div className="z-10 flex-1 flex flex-col items-center justify-center gap-4 pt-6 pb-4 px-1 max-w-2xl mx-auto w-full text-center">
        {/* Explicit box size (w-40 h-40) so the outer ambient ring never collides with the top banner */}
        <div className="relative w-40 h-40 sm:w-44 sm:h-44 flex items-center justify-center shrink-0">
          {/* Delicate ambient outer ring contained cleanly inside the wrapper */}
          <div
            className={`absolute inset-0 rounded-full border transition-all duration-700 pointer-events-none ${
              apiError
                ? 'border-rose-500/30 bg-rose-500/[0.04]'
                : isUserPaused
                ? 'border-slate-800/70 bg-transparent'
                : isAiSpeaking
                ? 'border-blue-400/30 bg-blue-500/[0.07]'
                : isAiThinking
                ? 'border-sky-400/25 bg-sky-500/[0.05]'
                : 'border-cyan-400/30 bg-cyan-500/[0.07]'
            }`}
          />

          {/* Gradient Ring Wrapper (matching Hauptseite cyan -> sky -> blue signature around dark core) */}
          <div
            className={`relative p-[3px] rounded-full transition-all duration-700 ${
              apiError
                ? 'bg-gradient-to-tr from-rose-500/85 via-rose-400/65 to-orange-400/55 shadow-[0_0_28px_-8px_rgba(244,63,94,0.45)]'
                : isUserPaused
                ? 'bg-gradient-to-tr from-slate-700 via-slate-800 to-blue-900/50 shadow-none'
                : isAiSpeaking
                ? 'bg-gradient-to-tr from-blue-600/90 via-sky-400/85 to-cyan-400/85 shadow-[0_0_32px_-8px_rgba(59,130,246,0.5)]'
                : isWaitingToSend
                ? 'bg-gradient-to-tr from-teal-400/90 via-cyan-400/90 to-blue-500/85 shadow-[0_0_30px_-8px_rgba(45,212,191,0.45)]'
                : isAiThinking
                ? 'bg-gradient-to-tr from-blue-600/70 via-sky-500/65 to-cyan-400/60 shadow-[0_0_24px_-10px_rgba(56,189,248,0.4)]'
                : 'bg-gradient-to-tr from-cyan-400 via-sky-500 to-blue-600 shadow-[0_0_32px_-8px_rgba(34,211,238,0.45)]'
            }`}
          >
            <button
              onClick={() => {
                if (apiError) {
                  handleManualRetry();
                } else if (
                  isAiSpeaking ||
                  speechService.isSpeakingAudio() ||
                  speechService.isPreparingSpeechAudio() ||
                  isAiThinking
                ) {
                  triggerBargeIn(undefined, true);
                } else if (isWaitingToSend || speechBufferRef.current.trim().length > 0) {
                  commitBufferedSpeech();
                } else {
                  handleTogglePause();
                }
              }}
              className="relative w-28 h-28 sm:w-32 sm:h-32 rounded-full bg-gradient-to-b from-slate-900 via-[#081529] to-slate-950 flex flex-col items-center justify-center cursor-pointer active:scale-95 transition-transform duration-200"
            >
              {apiError ? (
                <>
                  <RefreshCw className="w-8 h-8 text-rose-300" />
                  <span className="text-[10px] font-bold uppercase tracking-wider mt-1.5 text-rose-300/90">
                    Erneut
                  </span>
                </>
              ) : isAiSpeaking ? (
                <>
                  <Volume2 className="w-8 h-8 text-sky-300" />
                  <span className="text-[10px] font-bold uppercase tracking-wider mt-1.5 text-sky-200">
                    Spricht
                  </span>
                </>
              ) : isWaitingToSend ? (
                <>
                  <Sparkles className="w-8 h-8 text-teal-300" />
                  <span className="text-[10px] font-bold uppercase tracking-wider mt-1.5 text-teal-200">
                    Senden
                  </span>
                </>
              ) : isUserPaused ? (
                <>
                  <MicOff className="w-8 h-8 text-slate-400" />
                  <span className="text-[10px] font-bold uppercase tracking-wider mt-1.5 text-slate-400">
                    Pausiert
                  </span>
                </>
              ) : isAiThinking ? (
                <>
                  <Sparkles className="w-8 h-8 text-sky-300/90" />
                  <span className="text-[10px] font-bold uppercase tracking-wider mt-1.5 text-sky-200/85">
                    Antwortet…
                  </span>
                </>
              ) : isListening ? (
                <>
                  <Mic className="w-8 h-8 text-cyan-300" />
                  <span className="text-[10px] font-bold uppercase tracking-wider mt-1.5 text-cyan-200">
                    Höre zu
                  </span>
                </>
              ) : (
                <>
                  <Radio className="w-8 h-8 text-sky-300/80" />
                  <span className="text-[10px] font-bold uppercase tracking-wider mt-1.5 text-slate-300">
                    Bereit
                  </span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* Status Pill + Live Interim Transcript */}
        <div className="flex flex-col items-center gap-1.5 w-full">
          <span
            className={`inline-block text-xs uppercase font-bold tracking-wider px-3.5 py-1 rounded-full border transition-colors duration-500 ${
              apiError
                ? 'bg-rose-500/10 text-rose-300 border-rose-500/35'
                : isUserPaused
                ? 'bg-slate-900/90 text-slate-300 border-slate-700'
                : isAiSpeaking
                ? 'bg-blue-500/15 text-sky-200 border-blue-400/35'
                : isAiThinking
                ? 'bg-sky-500/12 text-sky-200 border-sky-400/30'
                : 'bg-cyan-500/12 text-cyan-200 border-cyan-400/35'
            }`}
          >
            {statusMessage}
          </span>

          {/* Live Zwischentext directly under "Höre zu" */}
          {!isAiSpeaking && !isAiThinking && !apiError && !isUserPaused && (
            <div
              className={`min-h-[26px] px-3 py-1 rounded-xl bg-slate-900/80 border max-w-full flex items-center justify-center gap-2 text-xs sm:text-sm transition-colors ${
                interimTranscript || bufferedUserSpeech
                  ? 'border-cyan-400/40'
                  : 'border-blue-500/20'
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full shrink-0 ${
                  interimTranscript || bufferedUserSpeech
                    ? 'bg-cyan-400'
                    : isListening
                    ? 'bg-emerald-400/85'
                    : 'bg-amber-400/75'
                }`}
              />
              {interimTranscript || bufferedUserSpeech ? (
                <span className="text-cyan-100 font-medium italic break-words">
                  „{[bufferedUserSpeech, interimTranscript].filter(Boolean).join(' ')}“
                </span>
              ) : (
                <span className="text-slate-400">
                  {isListening ? 'Mikrofon aktiv – spreche jetzt…' : 'Mikrofon wird gestartet…'}
                </span>
              )}
            </div>
          )}
        </div>

        {/* Send Confirmation Bar (during user-configured response pause) */}
        {isWaitingToSend && !isAiSpeaking && !apiError && (
          <div className="w-full bg-slate-900/95 border border-cyan-500/35 rounded-2xl px-3.5 py-2 flex items-center justify-between shadow-lg">
            <div className="text-xs font-medium text-cyan-200/90 text-left">
              Pause ({responsePauseSeconds.toFixed(1)} s) – du kannst noch etwas ergänzen…
            </div>
            <button
              onClick={commitBufferedSpeech}
              className="py-1.5 px-3 rounded-xl bg-cyan-500/20 hover:bg-cyan-500/30 text-cyan-200 border border-cyan-400/40 font-bold text-xs active:scale-95 transition shrink-0 ml-2 cursor-pointer"
            >
              Jetzt senden
            </button>
          </div>
        )}

        {/* REFINED ERROR CARD */}
        {apiError ? (
          <div className="w-full bg-slate-900/95 border border-rose-500/40 rounded-3xl p-4 sm:p-5 shadow-xl text-left space-y-3">
            <div className="flex items-center gap-2.5 text-rose-300">
              <AlertTriangle className="w-5 h-5 shrink-0" />
              <h3 className="font-bold text-base sm:text-lg text-slate-100">{apiError}</h3>
            </div>
            <p className="text-xs sm:text-sm text-slate-400">
              {apiErrorDiag?.sourceLine?.includes('Eigener Server')
                ? 'Der Fehler kam vom eigenen Server / Hosting (die Backend-Route hat diesen Status zurückgegeben, bevor Google erreicht wurde).'
                : apiErrorDiag?.sourceLine?.includes('Google Gemini API')
                ? 'Die Google Gemini API hat diesen Fehler zurückgegeben. Details siehe unten und in der Konsole.'
                : 'Der automatische Ausweichversuch war nicht erfolgreich. Du kannst den letzten Schritt manuell wiederholen oder einfach weitersprechen.'}
            </p>
            {(apiErrorDiag?.sourceLine ||
              apiErrorDiag?.urlLine ||
              apiErrorDiag?.statusLine ||
              apiErrorDiag?.modelsLine ||
              apiErrorDiag?.bodyLine ||
              apiErrorDiag?.endpointLine) && (
              <div className="px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-800 font-mono text-[11px] leading-snug text-slate-300 break-words space-y-1">
                {apiErrorDiag.sourceLine && (
                  <div className="font-semibold text-slate-200">{apiErrorDiag.sourceLine}</div>
                )}
                {apiErrorDiag.urlLine && (
                  <div className="text-slate-300 break-all">{apiErrorDiag.urlLine}</div>
                )}
                {apiErrorDiag.statusLine && <div>{apiErrorDiag.statusLine}</div>}
                {apiErrorDiag.modelsLine && (
                  <div className="text-slate-400">{apiErrorDiag.modelsLine}</div>
                )}
                {apiErrorDiag.bodyLine && (
                  <div className="text-amber-200/80 break-words">{apiErrorDiag.bodyLine}</div>
                )}
                {apiErrorDiag.endpointLine && (
                  <div className="text-slate-500">{apiErrorDiag.endpointLine}</div>
                )}
              </div>
            )}
            <div className="flex flex-col sm:flex-row gap-2 pt-1">
              <button
                onClick={handleManualRetry}
                className="flex-1 py-2.5 px-4 rounded-xl bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/40 text-rose-200 font-bold text-xs sm:text-sm flex items-center justify-center gap-2 transition cursor-pointer"
              >
                <RefreshCw className="w-4 h-4" />
                <span>Erneut versuchen</span>
              </button>
              <button
                onClick={handleDismissErrorAndListen}
                className="py-2.5 px-4 rounded-xl bg-slate-950 border border-slate-800 hover:bg-slate-800 text-slate-300 font-bold text-xs sm:text-sm transition cursor-pointer"
              >
                Weiter sprechen
              </button>
            </div>
          </div>
        ) : (
          /* Blue-Tinted Dark Glass Subtitle Card matching SetupScreen hero */
          <div className="w-full bg-gradient-to-br from-slate-900/90 via-slate-900/90 to-blue-950/55 backdrop-blur-md border border-blue-500/25 ring-1 ring-white/[0.03] rounded-3xl p-4 sm:p-5 shadow-xl">
            <div className="text-lg sm:text-2xl font-bold text-white leading-relaxed tracking-tight">
              {lastAiResponse.english}
            </div>

            {lastAiResponse.correctionFeedback && (
              <div className="mt-2.5 pt-2.5 border-t border-blue-500/15 text-xs sm:text-sm font-medium text-amber-300/90">
                💡 {lastAiResponse.correctionFeedback}
              </div>
            )}

            {lastAiResponse.german && (
              <div className="mt-2.5 pt-2.5 border-t border-blue-500/15 text-sm sm:text-base font-medium text-cyan-300/90 flex items-start justify-center gap-2">
                <Languages className="w-4 h-4 shrink-0 text-cyan-400/85 mt-0.5" />
                <span>{lastAiResponse.german}</span>
              </div>
            )}

            {(bufferedUserSpeech || interimTranscript || lastUserSpeech) && (
              <div className="mt-3 pt-2.5 border-t border-blue-500/15 text-xs sm:text-sm text-slate-300 flex items-center justify-center gap-2">
                <span className="text-cyan-400 font-semibold">Du:</span>
                <span className="italic text-slate-200 font-normal">
                  „{[bufferedUserSpeech, interimTranscript].filter(Boolean).join(' ') || lastUserSpeech}“
                </span>
              </div>
            )}
          </div>
        )}

        {/* Spoken Command Reminders */}
        <div className="flex flex-wrap items-center justify-center gap-1.5 text-[11px] text-slate-400">
          <span>Sprachbefehle:</span>
          <span className="px-2 py-0.5 rounded-md bg-slate-900/85 border border-blue-500/20 text-cyan-300/90">
            „Langsamer“
          </span>
          <span className="px-2 py-0.5 rounded-md bg-slate-900/85 border border-blue-500/20 text-cyan-300/90">
            „Schneller“
          </span>
          <span className="px-2 py-0.5 rounded-md bg-slate-900/85 border border-blue-500/20 text-cyan-300/90">
            „Wiederholen“
          </span>
          <span className="px-2 py-0.5 rounded-md bg-slate-900/85 border border-blue-500/20 text-cyan-300/90">
            „Übersetzen“
          </span>
          <span className="px-2 py-0.5 rounded-md bg-slate-900/85 border border-blue-500/20 text-cyan-300/90">
            „Neues Thema“
          </span>
        </div>
      </div>

      {/* 3. BOTTOM CAR COCKPIT CONTROLS (Aligned with Hauptseite blue/cyan, proportioned to fit cleanly on mobile) */}
      <div className="z-20 max-w-2xl mx-auto w-full space-y-2 pt-2">
        {/* Primary Contextual Cockpit Button */}
        <button
          onClick={handleTogglePause}
          className={`w-full h-14 sm:h-16 rounded-2xl font-bold text-base sm:text-lg flex items-center justify-center gap-3 shadow-lg border transition-all duration-300 active:scale-[0.98] cursor-pointer ${
            isAiSpeaking
              ? 'bg-gradient-to-r from-slate-900 via-[#0c1e3a] to-blue-950/90 border-blue-400/45 text-sky-100 hover:border-cyan-400/60'
              : isWaitingToSend
              ? 'bg-gradient-to-r from-slate-900 via-[#0a2335] to-cyan-950/80 border-cyan-400/50 text-cyan-100 hover:border-cyan-300/70'
              : isUserPaused
              ? 'bg-gradient-to-r from-slate-900 via-[#0b2330] to-emerald-950/60 border-emerald-500/40 text-emerald-100 hover:border-emerald-400/60'
              : 'bg-gradient-to-r from-slate-900 via-[#0b1f3a] to-blue-950/85 border-cyan-500/40 text-cyan-50 hover:border-cyan-400/65'
          }`}
        >
          {isAiSpeaking ? (
            <>
              <Mic className="w-5 h-5 text-sky-300" />
              <span>KI unterbrechen</span>
            </>
          ) : isAiThinking ? (
            <>
              <Mic className="w-5 h-5 text-sky-300" />
              <span>Abbrechen & sprechen</span>
            </>
          ) : isWaitingToSend ? (
            <>
              <Sparkles className="w-5 h-5 text-cyan-300" />
              <span>Sofort senden</span>
            </>
          ) : isUserPaused ? (
            <>
              <Mic className="w-5 h-5 text-emerald-400" />
              <span>Mikrofon fortsetzen</span>
            </>
          ) : (
            <>
              <MicOff className="w-5 h-5 text-cyan-400" />
              <span>Mikrofon pausieren</span>
            </>
          )}
        </button>

        {/* 4-Grid of Glanceable 1-Click Quick Controls */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <button
            onClick={() => handleVoiceCommand('slower')}
            className="h-14 rounded-2xl bg-slate-900/85 border border-blue-500/20 hover:border-cyan-400/45 hover:bg-blue-950/40 p-2 text-center flex flex-col items-center justify-center gap-0.5 active:scale-95 transition cursor-pointer"
          >
            <Gauge className="w-4 h-4 text-cyan-400" />
            <span className="text-xs font-semibold text-slate-100 leading-tight">Langsamer</span>
            <span className="text-[10px] text-slate-400">-0.15x Tempo</span>
          </button>

          <button
            onClick={() => handleVoiceCommand('repeat')}
            className="h-14 rounded-2xl bg-slate-900/85 border border-blue-500/20 hover:border-cyan-400/45 hover:bg-blue-950/40 p-2 text-center flex flex-col items-center justify-center gap-0.5 active:scale-95 transition cursor-pointer"
          >
            <RotateCcw className="w-4 h-4 text-cyan-400" />
            <span className="text-xs font-semibold text-slate-100 leading-tight">Wiederholen</span>
            <span className="text-[10px] text-slate-400">Noch mal sagen</span>
          </button>

          <button
            onClick={() => handleVoiceCommand('translate')}
            className="h-14 rounded-2xl bg-slate-900/85 border border-blue-500/20 hover:border-cyan-400/45 hover:bg-blue-950/40 p-2 text-center flex flex-col items-center justify-center gap-0.5 active:scale-95 transition cursor-pointer"
          >
            <Languages className="w-4 h-4 text-cyan-400" />
            <span className="text-xs font-semibold text-slate-100 leading-tight">Übersetzen</span>
            <span className="text-[10px] text-slate-400">Auf Deutsch</span>
          </button>

          <button
            onClick={() => handleVoiceCommand('new_topic')}
            className="h-14 rounded-2xl bg-slate-900/85 border border-blue-500/20 hover:border-cyan-400/45 hover:bg-blue-950/40 p-2 text-center flex flex-col items-center justify-center gap-0.5 active:scale-95 transition cursor-pointer"
          >
            <Shuffle className="w-4 h-4 text-cyan-400" />
            <span className="text-xs font-semibold text-slate-100 leading-tight">
              Thema wechseln
            </span>
            <span className="text-[10px] text-slate-400">Neuer Impuls</span>
          </button>
        </div>

        {/* 1-Click Finish & Evaluate Button */}
        <button
          onClick={handleWrapUpAndFinish}
          className="w-full h-12 rounded-2xl bg-slate-900/90 hover:bg-rose-950/30 border border-rose-500/25 hover:border-rose-500/45 text-rose-200/90 font-bold text-sm flex items-center justify-center gap-2 transition active:scale-[0.99] cursor-pointer"
        >
          <Flag className="w-4 h-4 text-rose-400/85" />
          <span>Fahrt beenden & Auswertung erstellen</span>
        </button>
      </div>
    </div>
  );
};
