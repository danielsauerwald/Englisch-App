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

  // Voice, Rate, Response Pause & Barge-In Control
  const [selectedVoice, setSelectedVoice] = useState<AiVoiceName>(settings.aiVoice || 'Kore');
  const [currentSpeed, setCurrentSpeed] = useState<number>(settings.speechRate);
  const [allowBargeIn, setAllowBargeIn] = useState<boolean>(Boolean(settings.allowBargeIn));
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

  // Active request AbortController & manual retry context
  const activeRequestAbortRef = useRef<AbortController | null>(null);
  const pendingRetryTurnRef = useRef<PendingTurn | null>(null);
  const sessionPhaseRef = useRef<SessionPhase>('initializing');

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
      responsePauseSeconds: next,
    });
    setCommandFeedback(`Antwortpause: ${next.toFixed(1)} s`);
    setTimeout(() => setCommandFeedback(null), 1800);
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
      activeRequestAbortRef.current?.abort();
      wakeLockService.release();
      speechService.cancelSpeech();
      speechService.abortListening();
      speechService.setAutoListen(false);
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

  // Wrap up & finish
  const handleWrapUpAndFinish = useCallback(() => {
    clearSilenceDebounce();
    activeRequestAbortRef.current?.abort();
    speechService.cancelSpeech();
    speechService.abortListening();
    speechService.setAutoListen(false);
    const elapsedMinutes = Math.max(
      1,
      Math.round((Date.now() - sessionStartTimeRef.current) / 60000)
    );
    onFinishSession(messagesRef.current, elapsedMinutes);
  }, [clearSilenceDebounce, onFinishSession]);

  // Timer countdown
  useEffect(() => {
    timerRef.current = setInterval(() => {
      setSecondsRemaining((prev) => {
        if (prev <= 1) {
          if (timerRef.current) clearInterval(timerRef.current);
          if (!hasTriggeredEndRef.current) {
            hasTriggeredEndRef.current = true;
            handleWrapUpAndFinish();
          }
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [handleWrapUpAndFinish]);

  /**
   * Starts natural Gemini TTS playback.
   * Crucially, only switches UI status to "KI spricht" once audio.onplay actually begins sound,
   * avoiding any awkward silent pause while audio is still synthesizing.
   */
  const speakAiText = useCallback(
    (english: string, onComplete?: () => void) => {
      if (sessionPhaseRef.current !== 'thinking') {
        updateSessionPhase('thinking');
        setStatusMessage('Antwort wird vorbereitet…');
      }

      speechService.speakNatural(english, {
        aiVoice: selectedVoiceRef.current,
        level: settings.level,
        voiceURI: settings.voiceURI,
        rate: currentSpeedRef.current,
        lang: 'en-US',
        onStart: () => {
          updateSessionPhase('speaking');
          setStatusMessage(`KI spricht (${selectedVoiceRef.current})`);
        },
        onEnd: () => {
          updateSessionPhase('ready');
          speechService.setMicInputMuted(false);
          if (!isUserPausedRef.current) {
            speechService.setAutoListen(true);
            setStatusMessage('Höre zu – du kannst sprechen');
          }
          onComplete?.();
        },
        onError: () => {
          updateSessionPhase('ready');
          speechService.setMicInputMuted(false);
          if (!isUserPausedRef.current) {
            speechService.setAutoListen(true);
            setStatusMessage('Höre zu – du kannst sprechen');
          }
          onComplete?.();
        },
      });
    },
    [settings.level, settings.voiceURI, updateSessionPhase]
  );

  /**
   * Streams text live from /api/chat/stream and starts TTS synthesis immediately
   * as soon as the English reply finishes streaming (in parallel with German translation).
   */
  const sendToGemini = useCallback(
    async (
      userText?: string,
      overrideTopicMode?: string,
      isInitialGreeting = false,
      alreadyAppendedUserMsg = false
    ) => {
      activeRequestAbortRef.current?.abort();
      const controller = new AbortController();
      activeRequestAbortRef.current = controller;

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
      let hasStartedEarlyTts = false;

      try {
        const data = await geminiClientService.chatStream({
          messages: currentHistory,
          level: settings.level,
          topicMode: (overrideTopicMode as any) || settings.topicMode,
          customTopic: settings.customTopic,
          correctionMode: settings.correctionMode,
          translationMode: settings.translationMode,
          timeRemainingMinutes: minutesLeft,
          currentSpeed: currentSpeedRef.current,
          isInitial: isInitialGreeting,
          signal: controller.signal,
          onStatusUpdate: (msg: string) => {
            if (!controller.signal.aborted && sessionPhaseRef.current !== 'speaking') {
              setStatusMessage(msg);
            }
          },
          onPartialText: (englishSoFar: string) => {
            if (!controller.signal.aborted) {
              setLastAiResponse((prev) => ({
                ...prev,
                english: englishSoFar,
                german: undefined,
                correctionFeedback: undefined,
              }));
            }
          },
          onEnglishComplete: (fullEnglishText: string) => {
            if (!controller.signal.aborted && !hasStartedEarlyTts && fullEnglishText.trim()) {
              hasStartedEarlyTts = true;
              speakAiText(fullEnglishText.trim());
            }
          },
        });

        if (controller.signal.aborted) return;

        const assistantText = data.englishText?.trim();
        if (!assistantText) {
          throw new GeminiClientError(
            'Modell vorübergehend ausgelastet – erneut versuchen',
            'OVERLOADED',
            true
          );
        }

        const germanText = data.germanTranslation || undefined;
        const correctionFeedback = data.correctionFeedback || undefined;

        const assistantMsg: ConversationMessage = {
          id: `msg-${Date.now()}-assistant`,
          role: 'assistant',
          content: assistantText,
          translation: germanText,
          correctionFeedback,
          timestamp: Date.now(),
        };

        setMessages((prev) => [...prev, assistantMsg]);
        setLastAiResponse({
          english: assistantText,
          german: germanText,
          correctionFeedback,
        });
        pendingRetryTurnRef.current = null;
        setApiError(null);
        setApiErrorDiag(null);

        // If English didn't already trigger early TTS (e.g. english_only mode), start TTS now
        if (!hasStartedEarlyTts) {
          hasStartedEarlyTts = true;
          speakAiText(assistantText);
        }
      } catch (err: any) {
        if (controller.signal.aborted || err?.code === 'ABORTED') {
          return;
        }
        console.error('Gemini turn failed:', err);
        speechService.cancelSpeech();
        speechService.setMicInputMuted(false);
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
    [settings, speakAiText, updateSessionPhase]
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

  // Execute Voice Command
  const handleVoiceCommand = useCallback(
    (command: VoiceCommandType) => {
      const commandPlaybackCallbacks = {
        onStart: () => {
          updateSessionPhase('speaking');
          setStatusMessage(`KI spricht (${selectedVoiceRef.current})`);
        },
        onEnd: () => {
          updateSessionPhase('ready');
          speechService.setMicInputMuted(false);
          if (!isUserPausedRef.current) {
            speechService.setAutoListen(true);
            setStatusMessage('Höre zu – du kannst sprechen');
          }
        },
        onError: () => {
          updateSessionPhase('ready');
          speechService.setMicInputMuted(false);
          if (!isUserPausedRef.current) {
            speechService.setAutoListen(true);
            setStatusMessage('Höre zu – du kannst sprechen');
          }
        },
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
          responsePauseSeconds,
        });
        setCommandFeedback(`Sprechtempo: ${newSpeed.toFixed(2)}x`);
        updateSessionPhase('thinking');
        speechService.speakNatural('Okay. I will speak more slowly and clearly now.', {
          aiVoice: selectedVoiceRef.current,
          level: settings.level,
          voiceURI: settings.voiceURI,
          rate: newSpeed,
          ...commandPlaybackCallbacks,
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
          responsePauseSeconds,
        });
        setCommandFeedback(`Sprechtempo: ${newSpeed.toFixed(2)}x`);
        updateSessionPhase('thinking');
        speechService.speakNatural('Okay, speeding up a little.', {
          aiVoice: selectedVoiceRef.current,
          level: settings.level,
          voiceURI: settings.voiceURI,
          rate: newSpeed,
          ...commandPlaybackCallbacks,
        });
        setTimeout(() => setCommandFeedback(null), 2500);
      } else if (command === 'repeat') {
        setCommandFeedback('Wiederhole Aussage');
        if (lastAiResponse.english) {
          speakAiText(lastAiResponse.english);
        }
        setTimeout(() => setCommandFeedback(null), 2500);
      } else if (command === 'translate') {
        setCommandFeedback('Deutsche Übersetzung');
        if (lastAiResponse.german) {
          updateSessionPhase('thinking');
          speechService.speakNatural(lastAiResponse.german, {
            aiVoice: selectedVoiceRef.current,
            lang: 'de-DE',
            rate: 1.0,
            ...commandPlaybackCallbacks,
          });
        } else {
          sendToGemini('Please translate your last statement into German.');
        }
        setTimeout(() => setCommandFeedback(null), 2800);
      } else if (command === 'new_topic') {
        setCommandFeedback('Themenwechsel…');
        sendToGemini("Let's switch to a completely new, exciting topic!", 'random');
        setTimeout(() => setCommandFeedback(null), 2500);
      } else if (command === 'finish') {
        setCommandFeedback('Fahrt wird beendet…');
        handleWrapUpAndFinish();
      }
    },
    [
      handleWrapUpAndFinish,
      lastAiResponse,
      onUpdateSettings,
      responsePauseSeconds,
      sendToGemini,
      settings,
      speakAiText,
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

  // Commit buffered speech after configurable response pause
  const commitBufferedSpeech = useCallback(() => {
    clearSilenceDebounce();
    const textToSend = speechBufferRef.current.trim();
    speechBufferRef.current = '';
    setBufferedUserSpeech('');
    setInterimTranscript('');

    if (!textToSend) return;

    const detected = speechService.detectVoiceCommand(textToSend);
    if (detected) {
      handleVoiceCommand(detected.command);
      return;
    }

    sendToGemini(textToSend);
  }, [clearSilenceDebounce, handleVoiceCommand, sendToGemini]);

  // Handle Interim Speech (accepted unconditionally once audio output has finished)
  const handleInterimSpeech = useCallback(
    (text: string) => {
      if (isUserPausedRef.current) return;
      if (speechService.isSpeakingAudio() || sessionPhaseRef.current === 'speaking') {
        console.info('[SpeechRecognition] Zwischentext im UI verworfen (App spricht noch)', {
          recognizedText: text,
          sessionPhase: sessionPhaseRef.current,
        });
        return;
      }
      if (sessionPhaseRef.current === 'initializing') {
        activeRequestAbortRef.current?.abort();
        updateSessionPhase('ready');
      }
      if (apiError) {
        setApiError(null);
        setApiErrorDiag(null);
        updateSessionPhase('ready');
      }
      setInterimTranscript(text);
      // User keeps talking -> reset response pause timer so they can finish their thought
      clearSilenceDebounce();
    },
    [apiError, clearSilenceDebounce, updateSessionPhase]
  );

  // Handle Final Speech Chunk (waits user-configured responsePauseSeconds before sending)
  const handleFinalSpeechChunk = useCallback(
    (chunk: string) => {
      if (isUserPausedRef.current) return;
      if (speechService.isSpeakingAudio() || sessionPhaseRef.current === 'speaking') {
        console.info('[SpeechRecognition] Finaler Text im UI verworfen (App spricht noch)', {
          recognizedText: chunk,
          sessionPhase: sessionPhaseRef.current,
        });
        return;
      }
      if (sessionPhaseRef.current === 'initializing') {
        activeRequestAbortRef.current?.abort();
        updateSessionPhase('ready');
      }

      if (!chunk || chunk.trim().length === 0) return;

      const newFull = (speechBufferRef.current + ' ' + chunk).trim();
      speechBufferRef.current = newFull;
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
        setBufferedUserSpeech('');
        handleVoiceCommand(detected.command);
        return;
      }

      // User-configurable short pause so they can still add something
      clearSilenceDebounce();
      setIsWaitingToSend(true);
      setStatusMessage('Höre zu – sende gleich…');

      silenceTimerRef.current = setTimeout(() => {
        commitBufferedSpeech();
      }, responsePauseMsRef.current);
    },
    [clearSilenceDebounce, commitBufferedSpeech, handleVoiceCommand, updateSessionPhase]
  );

  // Keep SpeechRecognition callbacks continuously fresh
  useEffect(() => {
    speechService.updateRecognitionCallbacks({
      onInterim: handleInterimSpeech,
      onFinal: handleFinalSpeechChunk,
      onBargeIn: triggerBargeIn,
      onStateChange: (listening) => {
        setIsListening(listening);
        if (
          listening &&
          sessionPhaseRef.current === 'ready' &&
          silenceTimerRef.current === null &&
          !isUserPausedRef.current
        ) {
          setStatusMessage('Höre zu – du kannst sprechen');
        }
      },
      onError: (err) => {
        if (err === 'not-allowed' || err === 'service-not-allowed') {
          setStatusMessage('Mikrofon-Zugriff blockiert – bitte erlauben');
        }
      },
    });
  }, [handleInterimSpeech, handleFinalSpeechChunk, triggerBargeIn]);

  // Decoupled Startup
  useEffect(() => {
    speechService.ensureAudioReady();
    speechService.initRecognition({
      onInterim: handleInterimSpeech,
      onFinal: handleFinalSpeechChunk,
      onBargeIn: triggerBargeIn,
      onStateChange: (listening) => {
        setIsListening(listening);
        if (
          listening &&
          sessionPhaseRef.current === 'ready' &&
          silenceTimerRef.current === null &&
          !isUserPausedRef.current
        ) {
          setStatusMessage('Höre zu – du kannst sprechen');
        }
      },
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
    if (
      isAiSpeaking ||
      speechService.isSpeakingAudio() ||
      speechService.isPreparingSpeechAudio() ||
      isAiThinking
    ) {
      triggerBargeIn(undefined, true);
      return;
    }

    if (isWaitingToSend || speechBufferRef.current.trim().length > 0) {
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
    <div className="min-h-screen w-full max-w-full bg-slate-950 text-slate-200 flex flex-col justify-between p-3 sm:p-4 select-none overflow-x-hidden relative">
      {/* 1. COMPACT, RESPONSIVE TOP COCKPIT BAR (fits 100% on narrow phone screens, calm night colors) */}
      <div className="z-20 w-full max-w-2xl mx-auto bg-slate-900/90 border border-slate-800/90 rounded-2xl p-2.5 sm:p-3 shadow-lg space-y-2">
        {/* Row 1: Level | Countdown Timer (always fully visible) | WakeLock & Exit */}
        <div className="flex items-center justify-between gap-2 w-full min-w-0">
          <div className="flex items-center gap-1.5 shrink-0">
            <span className="px-2.5 py-1 rounded-lg bg-slate-800 text-slate-200 border border-slate-700 font-bold text-xs tracking-wide">
              {settings.level}
            </span>
            <span className="hidden sm:inline-block px-2 py-1 rounded-lg bg-slate-950/70 text-slate-400 font-medium text-xs border border-slate-800">
              {settings.topicMode === 'news'
                ? 'News'
                : settings.topicMode === 'business'
                ? 'Business'
                : settings.topicMode === 'society'
                ? 'Alltag'
                : settings.topicMode === 'custom'
                ? 'Thema'
                : 'Zufall'}
            </span>
          </div>

          {/* Countdown Timer (centered, tabular-nums, never clipped) */}
          <div
            className={`flex items-center gap-1.5 px-3 py-1 rounded-xl font-mono font-bold text-lg sm:text-xl tracking-wider tabular-nums shrink-0 border transition-colors ${
              secondsRemaining <= 120
                ? 'bg-slate-950 text-amber-300/90 border-amber-500/40'
                : 'bg-slate-950 text-slate-100 border-slate-700/80'
            }`}
          >
            <Clock className="w-4 h-4 text-slate-400 shrink-0" />
            <span>{formatTime(secondsRemaining)}</span>
          </div>

          {/* Right: Calm WakeLock indicator & Exit button */}
          <div className="flex items-center gap-1.5 shrink-0">
            <div
              className="flex items-center gap-1.5 px-2 py-1 rounded-lg bg-slate-950/70 text-slate-400 border border-slate-800 text-[11px] font-medium"
              title="Display bleibt aktiv (Wake Lock)"
            >
              <span className="w-2 h-2 rounded-full bg-slate-400" />
              <span className="hidden sm:inline">Aktiv</span>
            </div>

            <button
              onClick={onExitWithoutSave}
              className="w-8 h-8 flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 border border-slate-800 text-xs cursor-pointer shrink-0"
              title="Zurück zum Setup"
              aria-label="Zurück zum Setup"
            >
              ✕
            </button>
          </div>
        </div>

        {/* Row 2: Compact Audio/Voice Controls (wraps cleanly on small phones) */}
        <div className="flex items-center justify-between gap-1.5 flex-wrap pt-2 border-t border-slate-800/70">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="px-2 py-1 rounded-lg bg-slate-950/80 text-slate-300 font-mono text-[11px] border border-slate-800">
              {currentSpeed.toFixed(1)}x
            </span>

            <select
              aria-label="KI-Stimme wählen"
              value={selectedVoice}
              onChange={(e) => handleSelectVoice(e.target.value as AiVoiceName)}
              className="px-2 py-1 rounded-lg bg-slate-950/80 text-slate-200 font-medium text-[11px] border border-slate-800 focus:outline-none focus:border-slate-600 cursor-pointer"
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
              className="px-2 py-1 rounded-lg bg-slate-950/80 text-slate-300 hover:text-slate-100 hover:border-slate-700 font-medium text-[11px] border border-slate-800 cursor-pointer transition-colors"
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
                ? 'bg-slate-800 text-slate-100 border-slate-600'
                : 'bg-slate-950/80 text-slate-400 border-slate-800 hover:border-slate-700'
            }`}
            title="Unterbrechen erlauben (Standard: AUS zum Echo-Schutz)"
          >
            Unterbrechen: {allowBargeIn ? 'AN' : 'AUS'}
          </button>
        </div>
      </div>

      {/* Subtle Toast Notification (no bouncing) */}
      {commandFeedback && (
        <div className="z-30 absolute top-28 left-1/2 -translate-x-1/2 px-4 py-1.5 rounded-full bg-slate-800 text-slate-100 border border-slate-600 font-semibold text-xs shadow-xl flex items-center gap-2">
          <span>{commandFeedback}</span>
        </div>
      )}

      {/* 2. CENTER STAGE: CALM NIGHT-DRIVING ORB & SUBTITLES */}
      <div className="z-10 flex-1 flex flex-col items-center justify-center py-4 px-1 max-w-2xl mx-auto w-full text-center">
        {/* Calm, low-glare central status orb (unified dark slate palette across all states) */}
        <div className="relative mb-5 flex items-center justify-center">
          <div
            className={`absolute w-36 h-36 rounded-full border transition-opacity duration-700 pointer-events-none ${
              isListening && !isUserPaused && !apiError
                ? 'border-slate-700/70 bg-slate-800/20 opacity-100'
                : isAiSpeaking && !apiError
                ? 'border-slate-600/60 bg-slate-800/25 opacity-100'
                : 'border-slate-800/40 bg-transparent opacity-40'
            }`}
          />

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
            className={`relative w-28 h-28 sm:w-32 sm:h-32 rounded-full flex flex-col items-center justify-center shadow-xl transition-colors duration-500 border-2 cursor-pointer active:scale-95 ${
              apiError
                ? 'bg-slate-900 border-rose-500/40 text-rose-300'
                : isUserPaused
                ? 'bg-slate-950 border-slate-800 text-slate-500'
                : isAiSpeaking
                ? 'bg-slate-900 border-slate-500 text-slate-100'
                : isAiThinking
                ? 'bg-slate-900 border-slate-700 text-slate-300'
                : 'bg-slate-900 border-slate-600 text-slate-100'
            }`}
          >
            {apiError ? (
              <>
                <RefreshCw className="w-8 h-8" />
                <span className="text-[10px] font-bold uppercase tracking-wider mt-1.5">
                  Erneut
                </span>
              </>
            ) : isAiSpeaking ? (
              <>
                <Volume2 className="w-8 h-8 text-slate-200" />
                <span className="text-[10px] font-bold uppercase tracking-wider mt-1.5 text-slate-300">
                  Spricht
                </span>
              </>
            ) : isWaitingToSend ? (
              <>
                <Sparkles className="w-8 h-8 text-slate-200" />
                <span className="text-[10px] font-bold uppercase tracking-wider mt-1.5 text-slate-300">
                  Senden
                </span>
              </>
            ) : isUserPaused ? (
              <>
                <MicOff className="w-8 h-8" />
                <span className="text-[10px] font-bold uppercase tracking-wider mt-1.5">
                  Pausiert
                </span>
              </>
            ) : isAiThinking ? (
              <>
                <Sparkles className="w-8 h-8 text-slate-400" />
                <span className="text-[10px] font-bold uppercase tracking-wider mt-1.5 text-slate-400">
                  Antwortet…
                </span>
              </>
            ) : isListening ? (
              <>
                <Mic className="w-8 h-8 text-slate-100" />
                <span className="text-[10px] font-bold uppercase tracking-wider mt-1.5 text-slate-300">
                  Höre zu
                </span>
              </>
            ) : (
              <>
                <Radio className="w-8 h-8 text-slate-400" />
                <span className="text-[10px] font-bold uppercase tracking-wider mt-1.5 text-slate-400">
                  Bereit
                </span>
              </>
            )}
          </button>
        </div>

        {/* Concise Calm Status Label + Live Interim Transcript */}
        <div className="mb-3 flex flex-col items-center gap-1.5 w-full">
          <span
            className={`inline-block text-xs uppercase font-bold tracking-wider px-3 py-1 rounded-full border transition-colors duration-300 ${
              apiError
                ? 'bg-slate-900 text-rose-300 border-rose-500/40'
                : 'bg-slate-900 text-slate-300 border-slate-800'
            }`}
          >
            {statusMessage}
          </span>

          {/* Live Zwischentext directly under "Höre zu" */}
          {!isAiSpeaking && !isAiThinking && !apiError && !isUserPaused && (
            <div className="min-h-[26px] px-3 py-1 rounded-xl bg-slate-900/70 border border-slate-800/80 max-w-full flex items-center justify-center gap-2 text-xs sm:text-sm">
              <span
                className={`w-2 h-2 rounded-full shrink-0 ${
                  interimTranscript || bufferedUserSpeech
                    ? 'bg-slate-200'
                    : isListening
                    ? 'bg-slate-400'
                    : 'bg-slate-600'
                }`}
              />
              {interimTranscript || bufferedUserSpeech ? (
                <span className="text-slate-200 font-medium italic break-words">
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

        {/* Calm Send Confirmation Bar (during user-configured response pause) */}
        {isWaitingToSend && !isAiSpeaking && !apiError && (
          <div className="w-full mb-3 bg-slate-900 border border-slate-700 rounded-2xl px-3.5 py-2 flex items-center justify-between shadow-md">
            <div className="text-xs font-medium text-slate-300 text-left">
              Pause ({responsePauseSeconds.toFixed(1)} s) – du kannst noch etwas ergänzen…
            </div>
            <button
              onClick={commitBufferedSpeech}
              className="py-1.5 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-600 font-bold text-xs active:scale-95 transition shrink-0 ml-2 cursor-pointer"
            >
              Jetzt senden
            </button>
          </div>
        )}

        {/* CALM ERROR CARD */}
        {apiError ? (
          <div className="w-full bg-slate-900 border border-rose-500/40 rounded-3xl p-5 sm:p-6 shadow-xl text-left space-y-3">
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
                className="flex-1 py-3 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-600 text-slate-100 font-bold text-xs sm:text-sm flex items-center justify-center gap-2 transition cursor-pointer"
              >
                <RefreshCw className="w-4 h-4" />
                <span>Erneut versuchen</span>
              </button>
              <button
                onClick={handleDismissErrorAndListen}
                className="py-3 px-4 rounded-xl bg-slate-950 border border-slate-800 hover:bg-slate-800 text-slate-300 font-bold text-xs sm:text-sm transition cursor-pointer"
              >
                Weiter sprechen
              </button>
            </div>
          </div>
        ) : (
          /* Calm Dark Subtitle Card */
          <div className="w-full bg-slate-900/85 border border-slate-800/90 rounded-3xl p-4 sm:p-6 shadow-xl">
            <div className="text-lg sm:text-2xl font-bold text-slate-100 leading-relaxed tracking-tight">
              {lastAiResponse.english}
            </div>

            {lastAiResponse.correctionFeedback && (
              <div className="mt-3 pt-2.5 border-t border-slate-800 text-xs sm:text-sm font-medium text-amber-200/80">
                💡 {lastAiResponse.correctionFeedback}
              </div>
            )}

            {lastAiResponse.german && settings.translationMode !== 'english_only' && (
              <div className="mt-3 pt-3 border-t border-slate-800 text-sm sm:text-base font-normal text-slate-400 flex items-start justify-center gap-2">
                <Languages className="w-4 h-4 shrink-0 text-slate-500 mt-0.5" />
                <span>{lastAiResponse.german}</span>
              </div>
            )}

            {(bufferedUserSpeech || interimTranscript || lastUserSpeech) && (
              <div className="mt-3.5 pt-3 border-t border-slate-800/60 text-xs sm:text-sm text-slate-400 flex items-center justify-center gap-2">
                <span className="text-slate-300 font-semibold">Du:</span>
                <span className="italic text-slate-300 font-normal">
                  „{bufferedUserSpeech || interimTranscript || lastUserSpeech}“
                </span>
              </div>
            )}
          </div>
        )}

        {/* Spoken Command Reminders */}
        <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5 text-[11px] text-slate-500">
          <span>Sprachbefehle:</span>
          <span className="px-2 py-0.5 rounded-md bg-slate-900 border border-slate-800 text-slate-300">
            „Langsamer“
          </span>
          <span className="px-2 py-0.5 rounded-md bg-slate-900 border border-slate-800 text-slate-300">
            „Schneller“
          </span>
          <span className="px-2 py-0.5 rounded-md bg-slate-900 border border-slate-800 text-slate-300">
            „Wiederholen“
          </span>
          <span className="px-2 py-0.5 rounded-md bg-slate-900 border border-slate-800 text-slate-300">
            „Übersetzen“
          </span>
          <span className="px-2 py-0.5 rounded-md bg-slate-900 border border-slate-800 text-slate-300">
            „Neues Thema“
          </span>
        </div>
      </div>

      {/* 3. BOTTOM CAR COCKPIT CONTROLS (Low-glare dark night palette, no harsh color flashing) */}
      <div className="z-20 max-w-2xl mx-auto w-full space-y-2.5 pb-2">
        {/* Primary Contextual Cockpit Button (consistent calm dark surface across all states) */}
        <button
          onClick={handleTogglePause}
          className={`w-full h-16 sm:h-18 rounded-2xl font-bold text-base sm:text-lg flex items-center justify-center gap-3 shadow-lg border transition-colors duration-300 active:scale-[0.98] cursor-pointer ${
            isUserPaused
              ? 'bg-slate-900 border-slate-600 text-slate-100 hover:bg-slate-800'
              : 'bg-slate-800/95 border-slate-700 text-slate-100 hover:bg-slate-800'
          }`}
        >
          {isAiSpeaking ? (
            <>
              <Mic className="w-6 h-6 text-slate-200" />
              <span>KI unterbrechen</span>
            </>
          ) : isAiThinking ? (
            <>
              <Mic className="w-6 h-6 text-slate-300" />
              <span>Abbrechen & sprechen</span>
            </>
          ) : isWaitingToSend ? (
            <>
              <Sparkles className="w-6 h-6 text-slate-200" />
              <span>Sofort senden</span>
            </>
          ) : isUserPaused ? (
            <>
              <Mic className="w-6 h-6 text-slate-200" />
              <span>Mikrofon fortsetzen</span>
            </>
          ) : (
            <>
              <MicOff className="w-6 h-6 text-slate-300" />
              <span>Mikrofon pausieren</span>
            </>
          )}
        </button>

        {/* 4-Grid of Glanceable 1-Click Quick Controls */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <button
            onClick={() => handleVoiceCommand('slower')}
            className="h-16 rounded-2xl bg-slate-900 border border-slate-800 hover:border-slate-700 hover:bg-slate-800/80 p-2 text-center flex flex-col items-center justify-center gap-0.5 active:scale-95 transition cursor-pointer"
          >
            <Gauge className="w-4 h-4 text-slate-300" />
            <span className="text-xs font-semibold text-slate-200 leading-tight">Langsamer</span>
            <span className="text-[10px] text-slate-500">-0.15x Tempo</span>
          </button>

          <button
            onClick={() => handleVoiceCommand('repeat')}
            className="h-16 rounded-2xl bg-slate-900 border border-slate-800 hover:border-slate-700 hover:bg-slate-800/80 p-2 text-center flex flex-col items-center justify-center gap-0.5 active:scale-95 transition cursor-pointer"
          >
            <RotateCcw className="w-4 h-4 text-slate-300" />
            <span className="text-xs font-semibold text-slate-200 leading-tight">Wiederholen</span>
            <span className="text-[10px] text-slate-500">Noch mal sagen</span>
          </button>

          <button
            onClick={() => handleVoiceCommand('translate')}
            className="h-16 rounded-2xl bg-slate-900 border border-slate-800 hover:border-slate-700 hover:bg-slate-800/80 p-2 text-center flex flex-col items-center justify-center gap-0.5 active:scale-95 transition cursor-pointer"
          >
            <Languages className="w-4 h-4 text-slate-300" />
            <span className="text-xs font-semibold text-slate-200 leading-tight">Übersetzen</span>
            <span className="text-[10px] text-slate-500">Auf Deutsch</span>
          </button>

          <button
            onClick={() => handleVoiceCommand('new_topic')}
            className="h-16 rounded-2xl bg-slate-900 border border-slate-800 hover:border-slate-700 hover:bg-slate-800/80 p-2 text-center flex flex-col items-center justify-center gap-0.5 active:scale-95 transition cursor-pointer"
          >
            <Shuffle className="w-4 h-4 text-slate-300" />
            <span className="text-xs font-semibold text-slate-200 leading-tight">
              Thema wechseln
            </span>
            <span className="text-[10px] text-slate-500">Neuer Impuls</span>
          </button>
        </div>

        {/* 1-Click Finish & Evaluate Button */}
        <button
          onClick={handleWrapUpAndFinish}
          className="w-full h-14 rounded-2xl bg-slate-900/90 hover:bg-slate-800 border border-slate-800 text-slate-300 font-bold text-sm sm:text-base flex items-center justify-center gap-2 transition active:scale-[0.99] cursor-pointer"
        >
          <Flag className="w-4 h-4 text-slate-400" />
          <span>Fahrt beenden & Auswertung erstellen</span>
        </button>
      </div>
    </div>
  );
};
