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
import { UserSettings, ConversationMessage, AiVoiceName, AI_VOICE_OPTIONS } from '../types/index.ts';
import { speechService, VoiceCommandType, type BargeInDetails } from '../services/speechService.ts';
import { wakeLockService } from '../services/wakeLockService.ts';
import {
  geminiClientService,
  GeminiClientError,
  formatErrorDiagnostics,
  type FormattedErrorDiagnostics,
} from '../services/geminiClientService.ts';

// Snappy response turn-around (~1.1s) for fluid back-and-forth conversation
const CONVERSATION_PAUSE_MS = 1100;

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

  // 3.5s Denkpause (Extended thinking buffer before sending to Gemini)
  const [silenceCountdown, setSilenceCountdown] = useState<number | null>(null);
  const [bufferedUserSpeech, setBufferedUserSpeech] = useState<string>('');
  const speechBufferRef = useRef<string>('');
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const countdownIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Non-blocking initial UI text so "Starting conversation..." never blocks the cockpit
  const [lastAiResponse, setLastAiResponse] = useState<{
    english: string;
    german?: string;
    correctionFeedback?: string;
  }>({
    english: 'Bereit zum Losfahren – du kannst sofort sprechen oder kurz auf die Begrüßung warten.',
  });

  // Voice, Rate & Barge-In Control (persisted immediately; allowBargeIn defaults to false)
  const [selectedVoice, setSelectedVoice] = useState<AiVoiceName>(settings.aiVoice || 'Kore');
  const [currentSpeed, setCurrentSpeed] = useState<number>(settings.speechRate);
  const [allowBargeIn, setAllowBargeIn] = useState<boolean>(Boolean(settings.allowBargeIn));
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
    });
    setCommandFeedback(next ? 'Unterbrechen: AN' : 'Unterbrechen: AUS (Echo-Schutz)');
    setTimeout(() => setCommandFeedback(null), 2200);
  }, [onUpdateSettings, settings]);

  const handleSelectVoice = useCallback(
    (voice: AiVoiceName) => {
      setSelectedVoice(voice);
      selectedVoiceRef.current = voice;
      onUpdateSettings({
        ...settings,
        aiVoice: voice,
        speechRate: currentSpeedRef.current,
        allowBargeIn: allowBargeInRef.current,
      });
      setCommandFeedback(`Stimme: ${voice}`);
      setTimeout(() => setCommandFeedback(null), 2000);
    },
    [onUpdateSettings, settings]
  );

  const isUserPausedRef = useRef<boolean>(false);
  useEffect(() => {
    isUserPausedRef.current = isUserPaused;
  }, [isUserPaused]);

  const updateSessionPhase = useCallback((next: SessionPhase) => {
    sessionPhaseRef.current = next;
    setSessionPhase(next);
  }, []);

  useEffect(() => {
    secondsRemainingRef.current = secondsRemaining;
  }, [secondsRemaining]);

  const isAiThinking = sessionPhase === 'thinking';
  const isAiSpeaking = sessionPhase === 'speaking';

  // Wake Lock & Lifecycle Cleanup (no parallel getUserMedia stream so Android Chrome Web Speech API has exclusive mic access)
  useEffect(() => {
    wakeLockService.acquire();
    speechService.setAutoListen(true);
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
    if (countdownIntervalRef.current) {
      clearInterval(countdownIntervalRef.current);
      countdownIntervalRef.current = null;
    }
    setSilenceCountdown(null);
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

  // Primary natural Gemini TTS playback (browser TTS only as silent fallback if no audio arrives)
  const speakAiText = useCallback(
    (english: string, onComplete?: () => void) => {
      updateSessionPhase('speaking');
      setStatusMessage(`KI spricht (${selectedVoiceRef.current})...`);

      speechService.speakNatural(english, {
        aiVoice: selectedVoiceRef.current,
        level: settings.level,
        voiceURI: settings.voiceURI,
        rate: currentSpeedRef.current,
        lang: 'en-US',
        onStart: () => {
          updateSessionPhase('speaking');
          setIsListening(false);
        },
        onEnd: () => {
          updateSessionPhase('ready');
          if (!isUserPausedRef.current) {
            speechService.setAutoListen(true);
            setStatusMessage('Höre zu (Du kannst sprechen)...');
          }
          onComplete?.();
        },
        onError: () => {
          updateSessionPhase('ready');
          if (!isUserPausedRef.current) {
            speechService.setAutoListen(true);
            setStatusMessage('Höre zu (Du kannst sprechen)...');
          }
          onComplete?.();
        },
      });
    },
    [settings.level, settings.voiceURI, updateSessionPhase]
  );

  /**
   * Streams text live from the server with explicit model fallback & AbortController timeout,
   * then plays natural Gemini native audio using the selected AI voice and speed.
   */
  const sendToGemini = useCallback(
    async (
      userText?: string,
      overrideTopicMode?: string,
      isInitialGreeting = false,
      alreadyAppendedUserMsg = false
    ) => {
      // Cancel any superseded in-flight request cleanly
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

      // Only show "Überlegt..." for active user turns; keep initial greeting non-blocking
      if (isInitialGreeting) {
        updateSessionPhase('initializing');
        setStatusMessage('Verbinde – du kannst schon sprechen');
      } else {
        updateSessionPhase('thinking');
        setStatusMessage('KI überlegt...');
        speechService.abortListening();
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
            if (!controller.signal.aborted) {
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

        // Speak reply using natural Gemini AI voice (browser TTS only as silent fallback)
        speakAiText(assistantText);
      } catch (err: any) {
        if (controller.signal.aborted || err?.code === 'ABORTED') {
          return;
        }
        console.error('Gemini turn failed:', err);
        speechService.cancelSpeech();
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

  // Manual Retry handler (retries exact failed turn without duplicating history)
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
    setStatusMessage('Höre zu (Du kannst sprechen)...');
    speechService.startListening(true, 'dismiss_error');
  }, [updateSessionPhase]);

  // Execute Voice Command
  const handleVoiceCommand = useCallback(
    (command: VoiceCommandType) => {
      const commandPlaybackCallbacks = {
        onStart: () => {
          updateSessionPhase('speaking');
          setIsListening(false);
        },
        onEnd: () => {
          updateSessionPhase('ready');
          if (!isUserPausedRef.current) {
            speechService.setAutoListen(true);
            setStatusMessage('Höre zu (Du kannst sprechen)...');
          }
        },
        onError: () => {
          updateSessionPhase('ready');
          if (!isUserPausedRef.current) {
            speechService.setAutoListen(true);
            setStatusMessage('Höre zu (Du kannst sprechen)...');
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
        });
        setCommandFeedback(`Sprechtempo: ${newSpeed.toFixed(2)}x`);
        updateSessionPhase('speaking');
        speechService.speakNatural('Okay. I will speak more slowly and clearly now.', {
          aiVoice: selectedVoiceRef.current,
          level: settings.level,
          voiceURI: settings.voiceURI,
          rate: newSpeed,
          ...commandPlaybackCallbacks,
        });
        setTimeout(() => setCommandFeedback(null), 3000);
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
        });
        setCommandFeedback(`Sprechtempo: ${newSpeed.toFixed(2)}x`);
        updateSessionPhase('speaking');
        speechService.speakNatural('Okay, speeding up a little.', {
          aiVoice: selectedVoiceRef.current,
          level: settings.level,
          voiceURI: settings.voiceURI,
          rate: newSpeed,
          ...commandPlaybackCallbacks,
        });
        setTimeout(() => setCommandFeedback(null), 3000);
      } else if (command === 'repeat') {
        setCommandFeedback('Wiederhole Aussage');
        if (lastAiResponse.english) {
          speakAiText(lastAiResponse.english);
        }
        setTimeout(() => setCommandFeedback(null), 3000);
      } else if (command === 'translate') {
        setCommandFeedback('Deutsche Übersetzung');
        if (lastAiResponse.german) {
          updateSessionPhase('speaking');
          speechService.speakNatural(lastAiResponse.german, {
            aiVoice: selectedVoiceRef.current,
            lang: 'de-DE',
            rate: 1.0,
            ...commandPlaybackCallbacks,
          });
        } else {
          sendToGemini('Please translate your last statement into German.');
        }
        setTimeout(() => setCommandFeedback(null), 3500);
      } else if (command === 'new_topic') {
        setCommandFeedback('Themenwechsel...');
        sendToGemini("Let's switch to a completely new, exciting topic!", 'random');
        setTimeout(() => setCommandFeedback(null), 3000);
      } else if (command === 'finish') {
        setCommandFeedback('Fahrt wird beendet...');
        handleWrapUpAndFinish();
      }
    },
    [
      handleWrapUpAndFinish,
      lastAiResponse,
      onUpdateSettings,
      sendToGemini,
      settings,
      speakAiText,
      updateSessionPhase,
    ]
  );

  // Barge-In handler: logs trigger cause and stops TTS & in-flight stream cleanly
  const triggerBargeIn = useCallback(
    (details?: BargeInDetails, isManual = false) => {
      const wasActive =
        speechService.isSpeakingAudio() ||
        sessionPhaseRef.current === 'speaking' ||
        sessionPhaseRef.current === 'initializing' ||
        sessionPhaseRef.current === 'thinking';

      if (!wasActive) return;

      // If not triggered manually and barge-in toggle is OFF, never interrupt speaking audio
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
      updateSessionPhase('ready');
      setApiError(null);
      setApiErrorDiag(null);
      setStatusMessage('Unterbrochen – Höre dir zu...');
      speechService.startListening(true, isManual ? 'manual_barge_in' : 'voice_barge_in');
    },
    [updateSessionPhase]
  );

  // Commit buffered speech after brief pause (~1.1s) or manual button press
  const commitBufferedSpeech = useCallback(() => {
    clearSilenceDebounce();
    const textToSend = speechBufferRef.current.trim();
    speechBufferRef.current = '';
    setBufferedUserSpeech('');
    setInterimTranscript('');
    setSilenceCountdown(null);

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
      clearSilenceDebounce();
    },
    [apiError, clearSilenceDebounce, updateSessionPhase]
  );

  // Handle Final Speech Chunk (accepted unconditionally once audio output has finished)
  const handleFinalSpeechChunk = useCallback(
    (chunk: string) => {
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

      // Immediate voice commands execute right away with zero pause
      const detected = speechService.detectVoiceCommand(newFull);
      if (detected) {
        clearSilenceDebounce();
        speechBufferRef.current = '';
        setBufferedUserSpeech('');
        handleVoiceCommand(detected.command);
        return;
      }

      // Snappy ~1.1s pause so conversation flows naturally without sluggish delays
      clearSilenceDebounce();
      setSilenceCountdown(1);
      setStatusMessage('Sende Antwort...');

      silenceTimerRef.current = setTimeout(() => {
        commitBufferedSpeech();
      }, CONVERSATION_PAUSE_MS);
    },
    [clearSilenceDebounce, commitBufferedSpeech, handleVoiceCommand, updateSessionPhase]
  );

  // Keep SpeechRecognition callbacks continuously fresh (prevents stale React closures)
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
          silenceTimerRef.current === null
        ) {
          setStatusMessage('Höre zu (Du kannst sprechen)...');
        }
      },
      onError: (err) => {
        if (err === 'not-allowed' || err === 'service-not-allowed') {
          setStatusMessage('Mikrofon-Zugriff blockiert – bitte erlauben');
        }
      },
    });
  }, [handleInterimSpeech, handleFinalSpeechChunk, triggerBargeIn]);

  // Decoupled Startup: Initialize audio + microphone immediately, run greeting asynchronously
  useEffect(() => {
    // 1. Prime Audio Ready-State & start microphone immediately (never blocked by API init)
    speechService.ensureAudioReady();
    speechService.initRecognition({
      onInterim: handleInterimSpeech,
      onFinal: handleFinalSpeechChunk,
      onBargeIn: triggerBargeIn,
      onStateChange: (listening) => {
        setIsListening(listening);
        if (listening && sessionPhaseRef.current === 'ready' && silenceTimerRef.current === null) {
          setStatusMessage('Höre zu (Du kannst sprechen)...');
        }
      },
      onError: (err) => {
        if (err === 'not-allowed' || err === 'service-not-allowed') {
          setStatusMessage('Mikrofon-Zugriff blockiert – bitte erlauben');
        }
      },
    });
    speechService.startListening(false, 'initial_mount');

    // 2. Kick off greeting in background without locking mic or UI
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

  // Toggle Pause Mic or Manual Barge-In / Send immediately / Cancel hanging request
  const handleTogglePause = () => {
    if (isAiSpeaking || speechService.isSpeakingAudio() || isAiThinking) {
      triggerBargeIn(undefined, true);
      return;
    }

    if (silenceCountdown !== null || speechBufferRef.current.trim().length > 0) {
      commitBufferedSpeech();
      return;
    }

    if (isUserPaused) {
      setIsUserPaused(false);
      isUserPausedRef.current = false;
      speechService.setAutoListen(true);
      setStatusMessage('Höre zu (Du kannst sprechen)...');
      speechService.startListening(true, 'resume_from_pause');
    } else {
      setIsUserPaused(true);
      isUserPausedRef.current = true;
      clearSilenceDebounce();
      activeRequestAbortRef.current?.abort();
      speechService.setAutoListen(false);
      setStatusMessage('Mikrofon pausiert');
      speechService.cancelSpeech();
      speechService.abortListening();
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col justify-between p-4 select-none overflow-hidden relative">
      {/* 1. TOP CAR DASHBOARD BAR (Extra high contrast) */}
      <div className="z-20 flex items-center justify-between bg-slate-900/95 border border-slate-800 rounded-3xl p-3 sm:p-4 shadow-xl">
        {/* Left: Level & Topic Badges */}
        <div className="flex items-center gap-2">
          <span className="px-3 py-1.5 rounded-xl bg-cyan-500 text-slate-950 font-black text-sm tracking-wide">
            {settings.level}
          </span>
          <span className="hidden xs:inline-block px-2.5 py-1 rounded-xl bg-slate-800 text-slate-300 font-semibold text-xs border border-slate-700 capitalize">
            {settings.topicMode === 'news'
              ? '🌐 News'
              : settings.topicMode === 'business'
              ? '📈 Business'
              : settings.topicMode === 'society'
              ? '☕ Alltag'
              : settings.topicMode === 'custom'
              ? '✍️ Thema'
              : '🎲 Zufall'}
          </span>
          <span className="px-2 py-1 rounded-xl bg-slate-800 text-cyan-400 font-mono text-xs border border-slate-700">
            {currentSpeed.toFixed(1)}x
          </span>
          <select
            aria-label="KI-Stimme wählen"
            value={selectedVoice}
            onChange={(e) => handleSelectVoice(e.target.value as AiVoiceName)}
            className="px-2 py-1 rounded-xl bg-slate-800 text-slate-200 font-semibold text-xs border border-slate-700 focus:outline-none focus:border-cyan-400 cursor-pointer"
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
            role="switch"
            aria-checked={allowBargeIn}
            onClick={handleToggleAllowBargeIn}
            className={`px-2.5 py-1 rounded-xl text-[11px] font-bold border transition cursor-pointer ${
              allowBargeIn
                ? 'bg-amber-500/20 text-amber-300 border-amber-500/50'
                : 'bg-slate-800 text-slate-300 border-slate-700 hover:border-slate-600'
            }`}
            title="Unterbrechen erlauben (Standard: AUS zum Echo-Schutz)"
          >
            Unterbrechen: {allowBargeIn ? 'AN' : 'AUS'}
          </button>
        </div>

        {/* Center: Drive Countdown Timer */}
        <div className="flex items-center gap-2">
          <div
            className={`flex items-center gap-2 px-4 py-1.5 rounded-2xl font-mono font-black text-xl sm:text-2xl tracking-wider transition ${
              secondsRemaining <= 120
                ? 'bg-rose-500/20 text-rose-400 border border-rose-500/50 animate-pulse'
                : 'bg-slate-950 text-cyan-300 border border-cyan-500/30 shadow-inner'
            }`}
          >
            <Clock className="w-5 h-5 text-cyan-400" />
            <span>{formatTime(secondsRemaining)}</span>
          </div>
        </div>

        {/* Right: WakeLock & Exit */}
        <div className="flex items-center gap-2">
          <div
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-xs font-bold"
            title="Screen Wake Lock ist aktiv"
          >
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-ping" />
            <span className="hidden sm:inline">Display Aktiv</span>
          </div>

          <button
            onClick={onExitWithoutSave}
            className="p-2 rounded-xl text-slate-400 hover:text-white hover:bg-slate-800 text-xs cursor-pointer"
            title="Zurück zum Setup"
          >
            ✕
          </button>
        </div>
      </div>

      {/* Voice Command Toast notification */}
      {commandFeedback && (
        <div className="z-30 absolute top-20 left-1/2 -translate-x-1/2 px-6 py-2.5 rounded-full bg-cyan-500 text-slate-950 font-extrabold text-sm shadow-2xl flex items-center gap-2 animate-bounce">
          <Sparkles className="w-4 h-4 fill-current" />
          <span>{commandFeedback}</span>
        </div>
      )}

      {/* 2. CENTER STAGE: AUDIO LOOP & SUBTITLES / ERROR DISPLAY */}
      <div className="z-10 flex-1 flex flex-col items-center justify-center py-4 px-2 max-w-2xl mx-auto w-full text-center">
        {/* Pulsating Visual Indicator */}
        <div className="relative mb-6 flex items-center justify-center">
          {isListening && !isUserPaused && !apiError && (
            <>
              <div className="absolute w-44 h-44 rounded-full bg-cyan-500/20 animate-ping opacity-75" />
              <div className="absolute w-56 h-56 rounded-full bg-cyan-400/10 animate-pulse" />
            </>
          )}

          {isAiSpeaking && !apiError && (
            <>
              <div className="absolute w-44 h-44 rounded-full bg-purple-500/20 animate-ping opacity-60" />
              <div className="absolute w-56 h-56 rounded-full bg-indigo-500/10 animate-pulse" />
            </>
          )}

          {/* Central status orb / Touch to Barge-In, Retry, or Send */}
          <button
            onClick={() => {
              if (apiError) {
                handleManualRetry();
              } else if (isAiSpeaking || speechService.isSpeakingAudio() || isAiThinking) {
                triggerBargeIn(undefined, true);
              } else if (silenceCountdown !== null || speechBufferRef.current.trim().length > 0) {
                commitBufferedSpeech();
              } else {
                handleTogglePause();
              }
            }}
            className={`w-32 h-32 rounded-full flex flex-col items-center justify-center shadow-2xl transition duration-500 border-4 cursor-pointer active:scale-95 ${
              apiError
                ? 'bg-rose-950/80 border-rose-500 text-rose-300 shadow-rose-500/40'
                : isAiSpeaking
                ? 'bg-gradient-to-tr from-purple-600 to-indigo-600 border-purple-300 text-white shadow-purple-500/40 scale-105'
                : silenceCountdown !== null
                ? 'bg-gradient-to-tr from-cyan-400 to-blue-600 border-cyan-200 text-slate-950 shadow-cyan-400/50 scale-105 animate-pulse'
                : isUserPaused
                ? 'bg-slate-900 border-amber-500/50 text-amber-400 shadow-amber-500/20'
                : isAiThinking
                ? 'bg-slate-900 border-amber-400 text-amber-400 animate-pulse shadow-amber-500/30'
                : isListening
                ? 'bg-gradient-to-tr from-cyan-500 to-blue-600 border-cyan-200 text-slate-950 shadow-cyan-500/50 scale-110'
                : 'bg-slate-900 border-slate-700 text-slate-400'
            }`}
          >
            {apiError ? (
              <>
                <RefreshCw className="w-10 h-10" />
                <span className="text-[10px] font-black uppercase tracking-wider mt-1">Retry</span>
              </>
            ) : isAiSpeaking ? (
              <>
                <Volume2 className="w-10 h-10 animate-pulse" />
                <span className="text-[10px] font-black uppercase tracking-wider mt-1">
                  Unterbrechen
                </span>
              </>
            ) : silenceCountdown !== null ? (
              <>
                <Sparkles className="w-10 h-10 animate-bounce" />
                <span className="text-[10px] font-black uppercase tracking-wider mt-1">
                  Sende in {silenceCountdown}s
                </span>
              </>
            ) : isUserPaused ? (
              <>
                <MicOff className="w-10 h-10" />
                <span className="text-[10px] font-black uppercase tracking-wider mt-1">
                  Pausiert
                </span>
              </>
            ) : isAiThinking ? (
              <>
                <Sparkles className="w-10 h-10 animate-spin" />
                <span className="text-[10px] font-black uppercase tracking-wider mt-1">
                  Überlegt...
                </span>
              </>
            ) : isListening ? (
              <>
                <Mic className="w-10 h-10 animate-bounce" />
                <span className="text-[10px] font-black uppercase tracking-wider mt-1">
                  Höre zu
                </span>
              </>
            ) : (
              <>
                <Radio className="w-10 h-10" />
                <span className="text-[10px] font-black uppercase tracking-wider mt-1">Bereit</span>
              </>
            )}
          </button>
        </div>

        {/* Concise Status Text + Live Interim Transcript */}
        <div className="mb-3 flex flex-col items-center gap-1.5 w-full">
          <span
            className={`inline-block text-xs uppercase font-extrabold tracking-widest px-3 py-1 rounded-full ${
              apiError
                ? 'bg-rose-500/20 text-rose-300 border border-rose-500/50'
                : isAiSpeaking
                ? 'bg-purple-500/20 text-purple-300 border border-purple-500/40'
                : silenceCountdown !== null
                ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
                : isUserPaused
                ? 'bg-amber-500/20 text-amber-400 border border-amber-500/40'
                : isAiThinking
                ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                : isListening
                ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
                : 'bg-slate-800 text-slate-400'
            }`}
          >
            {statusMessage}
          </span>

          {/* Live Zwischentext directly under "Höre zu" */}
          {!isAiSpeaking && !isAiThinking && !apiError && !isUserPaused && (
            <div className="min-h-[24px] px-3 py-1 rounded-xl bg-slate-900/75 border border-slate-800/80 max-w-full flex items-center justify-center gap-2 text-xs sm:text-sm">
              <span
                className={`w-2 h-2 rounded-full shrink-0 ${
                  interimTranscript || bufferedUserSpeech
                    ? 'bg-cyan-400 animate-ping'
                    : isListening
                    ? 'bg-emerald-400 animate-pulse'
                    : 'bg-amber-400 animate-pulse'
                }`}
              />
              {interimTranscript || bufferedUserSpeech ? (
                <span className="text-cyan-200 font-medium italic break-words">
                  „{[bufferedUserSpeech, interimTranscript].filter(Boolean).join(' ')}“
                </span>
              ) : (
                <span className="text-slate-400">
                  {isListening
                    ? 'Mikrofon aktiv – spreche jetzt…'
                    : 'Mikrofon wird gestartet…'}
                </span>
              )}
            </div>
          )}
        </div>

        {/* Brief Send Confirmation Bar (~1.1s pause for fluid conversation) */}
        {silenceCountdown !== null && !isAiSpeaking && !apiError && (
          <div className="w-full mb-3 bg-cyan-950/90 border border-cyan-400/70 rounded-2xl px-3.5 py-2.5 flex items-center justify-between shadow-lg">
            <div className="flex items-center gap-2 text-left">
              <Sparkles className="w-4 h-4 text-cyan-400 shrink-0" />
              <div className="text-xs font-bold text-cyan-200">
                Antwort erkannt – sende gleich...
              </div>
            </div>
            <button
              onClick={commitBufferedSpeech}
              className="py-1.5 px-3 rounded-xl bg-cyan-400 text-slate-950 font-black text-xs hover:bg-cyan-300 active:scale-95 transition shrink-0 ml-2 shadow cursor-pointer"
            >
              Jetzt senden
            </button>
          </div>
        )}

        {/* CLEAN ERROR CARD (No persistent retry banner / no hang) */}
        {apiError ? (
          <div className="w-full bg-rose-950/80 border-2 border-rose-500 rounded-3xl p-5 sm:p-6 shadow-2xl backdrop-blur-md text-left space-y-3">
            <div className="flex items-center gap-2.5 text-rose-300">
              <AlertTriangle className="w-6 h-6 shrink-0" />
              <h3 className="font-extrabold text-base sm:text-lg text-white">
                {apiError}
              </h3>
            </div>
            <p className="text-xs sm:text-sm text-rose-200/90">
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
              <div className="px-2.5 py-2 rounded-lg bg-rose-950/90 border border-rose-500/40 font-mono text-[11px] leading-snug text-rose-200 break-words space-y-1">
                {apiErrorDiag.sourceLine && (
                  <div className="font-bold text-rose-100">{apiErrorDiag.sourceLine}</div>
                )}
                {apiErrorDiag.urlLine && (
                  <div className="text-rose-200 break-all">{apiErrorDiag.urlLine}</div>
                )}
                {apiErrorDiag.statusLine && <div>{apiErrorDiag.statusLine}</div>}
                {apiErrorDiag.modelsLine && (
                  <div className="text-rose-300/90">{apiErrorDiag.modelsLine}</div>
                )}
                {apiErrorDiag.bodyLine && (
                  <div className="text-amber-200/95 break-words">{apiErrorDiag.bodyLine}</div>
                )}
                {apiErrorDiag.endpointLine && (
                  <div className="text-rose-300/75">{apiErrorDiag.endpointLine}</div>
                )}
              </div>
            )}
            <div className="flex flex-col sm:flex-row gap-2 pt-1">
              <button
                onClick={handleManualRetry}
                className="flex-1 py-3 px-4 rounded-xl bg-rose-500 hover:bg-rose-400 text-slate-950 font-bold text-xs sm:text-sm flex items-center justify-center gap-2 transition cursor-pointer"
              >
                <RefreshCw className="w-4 h-4" />
                <span>Erneut versuchen</span>
              </button>
              <button
                onClick={handleDismissErrorAndListen}
                className="py-3 px-4 rounded-xl bg-slate-900 border border-slate-700 hover:bg-slate-800 text-slate-200 font-bold text-xs sm:text-sm transition cursor-pointer"
              >
                Weiter sprechen
              </button>
            </div>
          </div>
        ) : (
          /* Normal Live Streaming Subtitle Card */
          <div className="w-full bg-slate-900/90 border border-slate-800/80 rounded-3xl p-5 sm:p-6 shadow-2xl backdrop-blur-md">
            {/* Spoken English Utterance (updates live while streaming) */}
            <div className="text-xl sm:text-2xl font-extrabold text-white leading-relaxed tracking-tight">
              {lastAiResponse.english}
            </div>

            {/* Strict correction tip (if applicable) */}
            {lastAiResponse.correctionFeedback && (
              <div className="mt-3 pt-2.5 border-t border-slate-800 text-xs sm:text-sm font-medium text-amber-300">
                💡 {lastAiResponse.correctionFeedback}
              </div>
            )}

            {/* German Translation (if enabled) */}
            {lastAiResponse.german && settings.translationMode !== 'english_only' && (
              <div className="mt-3 pt-3 border-t border-slate-800 text-sm sm:text-base font-medium text-cyan-300/90 flex items-start justify-center gap-2">
                <Languages className="w-4 h-4 shrink-0 text-cyan-400 mt-0.5" />
                <span>{lastAiResponse.german}</span>
              </div>
            )}

            {/* Live User Speech Bubble / Buffered Speech */}
            {(bufferedUserSpeech || interimTranscript || lastUserSpeech) && (
              <div className="mt-4 pt-3 border-t border-slate-800/60 text-xs sm:text-sm text-slate-300 flex items-center justify-center gap-2">
                <span className="text-cyan-400 font-bold">Du:</span>
                <span className="italic text-slate-200 font-medium">
                  "{bufferedUserSpeech || interimTranscript || lastUserSpeech}"
                </span>
              </div>
            )}
          </div>
        )}

        {/* Spoken Command Reminders Pill */}
        <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5 text-[11px] text-slate-400">
          <span className="text-slate-400">Sprachbefehle:</span>
          <span className="px-2 py-0.5 rounded-md bg-slate-900 border border-slate-800 text-cyan-300">
            "Langsamer"
          </span>
          <span className="px-2 py-0.5 rounded-md bg-slate-900 border border-slate-800 text-cyan-300">
            "Schneller"
          </span>
          <span className="px-2 py-0.5 rounded-md bg-slate-900 border border-slate-800 text-cyan-300">
            "Wiederholen"
          </span>
          <span className="px-2 py-0.5 rounded-md bg-slate-900 border border-slate-800 text-cyan-300">
            "Übersetzen"
          </span>
          <span className="px-2 py-0.5 rounded-md bg-slate-900 border border-slate-800 text-cyan-300">
            "Neues Thema"
          </span>
        </div>
      </div>

      {/* 3. BOTTOM CAR COCKPIT CONTROLS (Extra-Large thumb-friendly buttons 64px - 84px) */}
      <div className="z-20 max-w-2xl mx-auto w-full space-y-3 pb-2">
        {/* Giant Contextual Cockpit Button */}
        <button
          onClick={handleTogglePause}
          className={`w-full h-20 rounded-3xl font-black text-lg sm:text-xl flex items-center justify-center gap-3 shadow-2xl transition active:scale-[0.98] cursor-pointer ${
            isAiSpeaking
              ? 'bg-gradient-to-r from-purple-500 to-indigo-600 text-white shadow-purple-500/40 animate-pulse'
              : isAiThinking
              ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-slate-950 shadow-amber-500/30'
              : silenceCountdown !== null
              ? 'bg-gradient-to-r from-cyan-400 to-blue-500 text-slate-950 shadow-cyan-400/40 animate-bounce'
              : isUserPaused
              ? 'bg-gradient-to-r from-emerald-500 to-teal-600 text-slate-950 shadow-emerald-500/30'
              : 'bg-gradient-to-r from-amber-500 to-orange-600 text-slate-950 shadow-amber-500/30'
          }`}
        >
          {isAiSpeaking ? (
            <>
              <Mic className="w-8 h-8" />
              <span>KI UNTERBRECHEN (Barge-in)</span>
            </>
          ) : isAiThinking ? (
            <>
              <Mic className="w-8 h-8" />
              <span>ABBRECHEN & SPRECHEN</span>
            </>
          ) : silenceCountdown !== null ? (
            <>
              <Sparkles className="w-8 h-8" />
              <span>SOFORT SENDEN ({silenceCountdown}s)</span>
            </>
          ) : isUserPaused ? (
            <>
              <Mic className="w-8 h-8" />
              <span>Mikrofon FORTSETZEN</span>
            </>
          ) : (
            <>
              <MicOff className="w-8 h-8" />
              <span>Mikrofon PAUSIEREN</span>
            </>
          )}
        </button>

        {/* 4-Grid of Glanceable 1-Click Quick Controls (Height 68px each) */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
          <button
            onClick={() => handleVoiceCommand('slower')}
            className="h-18 rounded-2xl bg-slate-900 border border-slate-800 hover:border-cyan-500/50 hover:bg-slate-850 p-2 text-center flex flex-col items-center justify-center gap-1 active:scale-95 transition cursor-pointer shadow-lg"
          >
            <Gauge className="w-5 h-5 text-cyan-400" />
            <span className="text-xs font-bold text-white leading-tight">Langsamer</span>
            <span className="text-[10px] text-slate-400">-0.15x Tempo</span>
          </button>

          <button
            onClick={() => handleVoiceCommand('repeat')}
            className="h-18 rounded-2xl bg-slate-900 border border-slate-800 hover:border-cyan-500/50 hover:bg-slate-850 p-2 text-center flex flex-col items-center justify-center gap-1 active:scale-95 transition cursor-pointer shadow-lg"
          >
            <RotateCcw className="w-5 h-5 text-cyan-400" />
            <span className="text-xs font-bold text-white leading-tight">Wiederholen</span>
            <span className="text-[10px] text-slate-400">Noch mal sagen</span>
          </button>

          <button
            onClick={() => handleVoiceCommand('translate')}
            className="h-18 rounded-2xl bg-slate-900 border border-slate-800 hover:border-cyan-500/50 hover:bg-slate-850 p-2 text-center flex flex-col items-center justify-center gap-1 active:scale-95 transition cursor-pointer shadow-lg"
          >
            <Languages className="w-5 h-5 text-cyan-400" />
            <span className="text-xs font-bold text-white leading-tight">Übersetzen</span>
            <span className="text-[10px] text-slate-400">Auf Deutsch</span>
          </button>

          <button
            onClick={() => handleVoiceCommand('new_topic')}
            className="h-18 rounded-2xl bg-slate-900 border border-slate-800 hover:border-cyan-500/50 hover:bg-slate-850 p-2 text-center flex flex-col items-center justify-center gap-1 active:scale-95 transition cursor-pointer shadow-lg"
          >
            <Shuffle className="w-5 h-5 text-cyan-400" />
            <span className="text-xs font-bold text-white leading-tight">Thema wechseln</span>
            <span className="text-[10px] text-slate-400">Neuer Impuls</span>
          </button>
        </div>

        {/* 1-Click Finish & Evaluate Button (Height 64px) */}
        <button
          onClick={handleWrapUpAndFinish}
          className="w-full h-16 rounded-2xl bg-slate-900/90 hover:bg-rose-950/40 border border-slate-800 hover:border-rose-500/40 text-rose-300 font-extrabold text-base flex items-center justify-center gap-2.5 transition active:scale-[0.99] cursor-pointer"
        >
          <Flag className="w-5 h-5 text-rose-400" />
          <span>Fahrt beenden & Auswertung erstellen</span>
        </button>
      </div>
    </div>
  );
};
