import { AiVoiceName, CEFRLevel } from '../types/index.ts';
import { geminiClientService } from './geminiClientService.ts';

// Web Speech API interface definitions for TypeScript
declare global {
  interface Window {
    SpeechRecognition: any;
    webkitSpeechRecognition: any;
  }
}

export type VoiceCommandType =
  | 'slower'
  | 'faster'
  | 'repeat'
  | 'translate'
  | 'new_topic'
  | 'finish';

export interface VoiceCommandDetection {
  command: VoiceCommandType;
  matchedPhrase: string;
  cleanTranscript: string;
}

export interface BargeInDetails {
  reason: 'voice_transcript' | 'manual_button';
  recognizedText: string;
  sustainedMs: number;
  msSinceSpeechStart: number;
  timestamp: string;
}

export interface RecognitionCallbacks {
  onInterim: (text: string) => void;
  onFinal: (text: string) => void;
  onStateChange: (isListening: boolean) => void;
  onError: (error: string) => void;
  onBargeIn?: (details: BargeInDetails) => void;
}

export interface SpeakOptions {
  voiceURI?: string | null;
  rate?: number;
  lang?: string;
  onStart?: () => void;
  onEnd?: () => void;
  onError?: (err: any) => void;
}

export interface NaturalSpeakOptions extends SpeakOptions {
  aiVoice?: AiVoiceName;
  level?: CEFRLevel;
  allowBrowserFallback?: boolean;
}

interface QueuedChunk {
  text: string;
  options: SpeakOptions;
}

// Echo protection & robust barge-in tuning constants
const POST_SPEECH_RESUME_MS = 300; // Wait ~300ms after TTS ends before restarting recognition
const BARGE_IN_GRACE_MS = 1500; // Never interrupt during the first 1.5s of TTS playback
const BARGE_IN_SUSTAINED_MS = 700; // User must speak non-echo text for >= 700ms to barge in

class SpeechService {
  private recognition: any = null;
  private recognitionCallbacks: RecognitionCallbacks | null = null;
  private isRecognitionRunning: boolean = false;
  private isStartingRecognition: boolean = false;
  private isSpeaking: boolean = false;
  private currentUtterance: SpeechSynthesisUtterance | null = null;
  private isIntentionalAbort: boolean = false;
  private autoListenEnabled: boolean = true;
  private restartTimeout: ReturnType<typeof setTimeout> | null = null;
  private bargeInGraceTimeout: ReturnType<typeof setTimeout> | null = null;

  // Barge-in & Echo-Protection state (default: OFF; Echo-Filter only active when speaking AND allowBargeIn === true)
  private allowBargeIn: boolean = false;
  private speechStartedAt: number = 0;
  private currentSpokenText: string = '';
  private bargeInSpeechStartAt: number | null = null;

  // Native Gemini Audio Playback state
  private activeAudio: HTMLAudioElement | null = null;
  private activeAudioUrl: string | null = null;
  private ttsAbortController: AbortController | null = null;

  // Ready-State & Streaming Speech Queue
  private isAudioReady: boolean = false;
  private readyPromise: Promise<void> | null = null;
  private speechQueue: QueuedChunk[] = [];
  private streamActive: boolean = false;
  private streamSessionId: number = 0;
  private onStreamPlaybackStart?: () => void;
  private onStreamPlaybackEnd?: () => void;
  private hasNotifiedStreamStart: boolean = false;

  public isSpeechRecognitionSupported(): boolean {
    return (
      typeof window !== 'undefined' &&
      Boolean(window.SpeechRecognition || window.webkitSpeechRecognition)
    );
  }

  public isSpeechSynthesisSupported(): boolean {
    return typeof window !== 'undefined' && 'speechSynthesis' in window;
  }

  public isReady(): boolean {
    return this.isAudioReady;
  }

  public setAutoListen(enabled: boolean): void {
    this.autoListenEnabled = enabled;
    if (!enabled && this.restartTimeout) {
      clearTimeout(this.restartTimeout);
      this.restartTimeout = null;
    }
  }

  public setAllowBargeIn(enabled: boolean): void {
    this.allowBargeIn = Boolean(enabled);
    if (!this.allowBargeIn && this.isSpeakingAudio()) {
      // Immediately pause recognition if barge-in was switched off mid-playback
      if (this.bargeInGraceTimeout) {
        clearTimeout(this.bargeInGraceTimeout);
        this.bargeInGraceTimeout = null;
      }
      this.bargeInSpeechStartAt = null;
      this.abortListening();
    }
  }

  public getAllowBargeIn(): boolean {
    return this.allowBargeIn;
  }

  public getMsSinceSpeechStart(): number {
    return this.speechStartedAt > 0 ? Math.max(0, Date.now() - this.speechStartedAt) : 0;
  }

  private normalizeWords(text: string): string[] {
    return text
      .toLowerCase()
      .replace(/[^a-zäöüß0-9\s]/gi, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 2);
  }

  /**
   * Echo-Filter: ONLY active while TTS playback is actively running AND allowBargeIn === true.
   * Completely disabled when allowBargeIn is OFF or after playback has ended ("Höre zu").
   */
  private isLikelyTtsEchoDuringPlayback(recognizedText: string): boolean {
    if (!this.allowBargeIn || !this.isSpeakingAudio()) {
      return false;
    }

    const cleanRecognized = recognizedText.trim();
    if (!cleanRecognized || !this.currentSpokenText) return false;

    const spokenWords = new Set(this.normalizeWords(this.currentSpokenText));
    if (spokenWords.size === 0) return false;

    const recognizedWords = this.normalizeWords(cleanRecognized);
    if (recognizedWords.length === 0) return false;

    const matchedWords = recognizedWords.filter((w) => spokenWords.has(w));
    const hasSignificantMatch = matchedWords.some((w) => w.length >= 3);
    const overlapRatio = matchedWords.length / recognizedWords.length;

    return hasSignificantMatch || overlapRatio >= 0.4;
  }

  private triggerVoiceBargeIn(recognizedText: string, sustainedMs: number): void {
    const details: BargeInDetails = {
      reason: 'voice_transcript',
      recognizedText: recognizedText.trim() || '(kein Text erkannt)',
      sustainedMs: Math.round(sustainedMs),
      msSinceSpeechStart: this.getMsSinceSpeechStart(),
      timestamp: new Date().toISOString(),
    };

    console.info('[Barge-in ausgelöst]', details);

    this.bargeInSpeechStartAt = null;
    this.cancelSpeech();
    this.recognitionCallbacks?.onBargeIn?.(details);
  }

  private canListenNow(allowDuringSpeaking = false): boolean {
    if (!this.autoListenEnabled) return false;
    if (this.isSpeakingAudio()) {
      return (
        allowDuringSpeaking &&
        this.allowBargeIn &&
        this.getMsSinceSpeechStart() >= BARGE_IN_GRACE_MS
      );
    }
    return true;
  }

  private scheduleRestart(delayMs: number, reason: string, allowDuringSpeaking = false): void {
    if (this.restartTimeout) {
      clearTimeout(this.restartTimeout);
      this.restartTimeout = null;
    }

    this.restartTimeout = setTimeout(() => {
      this.restartTimeout = null;
      if (!this.canListenNow(allowDuringSpeaking)) {
        return;
      }
      if (!this.isRecognitionRunning && !this.isStartingRecognition) {
        this.startListening(allowDuringSpeaking, reason);
      }
    }, delayMs);
  }

  private markSpeechStarted(spokenText: string, sessionId: number): void {
    this.isSpeaking = true;
    this.speechStartedAt = Date.now();
    this.currentSpokenText = spokenText;
    this.bargeInSpeechStartAt = null;

    // Pause SpeechRecognition while app is speaking so speaker/Bluetooth echo cannot interrupt
    this.abortListening();

    if (this.bargeInGraceTimeout) {
      clearTimeout(this.bargeInGraceTimeout);
      this.bargeInGraceTimeout = null;
    }

    // Only if user explicitly enabled "Unterbrechen erlauben": re-enable recognition after 1.5s grace period
    if (this.allowBargeIn && this.autoListenEnabled) {
      this.bargeInGraceTimeout = setTimeout(() => {
        this.bargeInGraceTimeout = null;
        if (
          sessionId === this.streamSessionId &&
          this.isSpeakingAudio() &&
          this.allowBargeIn &&
          this.autoListenEnabled
        ) {
          this.startListening(true, 'barge_in_grace_elapsed');
        }
      }, BARGE_IN_GRACE_MS);
    }
  }

  private markSpeechEnded(resumeListening = true): void {
    if (this.bargeInGraceTimeout) {
      clearTimeout(this.bargeInGraceTimeout);
      this.bargeInGraceTimeout = null;
    }

    this.isSpeaking = false;
    this.currentUtterance = null;
    this.currentSpokenText = '';
    this.bargeInSpeechStartAt = null;
    // Allow recognition & auto-restart again immediately after audio output ends
    this.isIntentionalAbort = false;

    if (this.restartTimeout) {
      clearTimeout(this.restartTimeout);
      this.restartTimeout = null;
    }

    if (resumeListening && this.autoListenEnabled) {
      this.scheduleRestart(POST_SPEECH_RESUME_MS, 'post_speech_resume', false);
    }
  }

  /**
   * Ensures TTS voices are loaded before playback.
   * Resolves within max 350ms so browsers without onvoiceschanged never block.
   */
  public ensureAudioReady(): Promise<void> {
    if (this.isAudioReady) return Promise.resolve();
    if (!this.isSpeechSynthesisSupported()) {
      this.isAudioReady = true;
      return Promise.resolve();
    }
    if (this.readyPromise) return this.readyPromise;

    this.readyPromise = new Promise<void>((resolve) => {
      let resolved = false;
      const markReady = () => {
        if (resolved) return;
        resolved = true;
        this.isAudioReady = true;
        resolve();
        if (this.speechQueue.length > 0 && !this.isSpeaking) {
          this.drainNextChunk(this.streamSessionId);
        }
      };

      const voices = window.speechSynthesis.getVoices();
      if (voices.length > 0) {
        markReady();
        return;
      }

      const prevHandler = window.speechSynthesis.onvoiceschanged;
      window.speechSynthesis.onvoiceschanged = (ev) => {
        if (typeof prevHandler === 'function') {
          prevHandler.call(window.speechSynthesis, ev);
        }
        markReady();
      };

      setTimeout(markReady, 350);
    });

    return this.readyPromise;
  }

  public async getAvailableVoices(): Promise<SpeechSynthesisVoice[]> {
    if (!this.isSpeechSynthesisSupported()) return [];

    return new Promise((resolve) => {
      let voices = window.speechSynthesis.getVoices();
      if (voices.length > 0) {
        resolve(voices);
        return;
      }
      window.speechSynthesis.onvoiceschanged = () => {
        voices = window.speechSynthesis.getVoices();
        resolve(voices);
      };
      setTimeout(() => {
        resolve(window.speechSynthesis.getVoices());
      }, 500);
    });
  }

  public getEnglishVoices(voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice[] {
    return voices.filter(
      (v) =>
        v.lang === 'en-US' ||
        v.lang === 'en-GB' ||
        v.lang.startsWith('en_US') ||
        v.lang.startsWith('en_GB') ||
        v.lang.startsWith('en')
    );
  }

  public detectVoiceCommand(transcript: string): VoiceCommandDetection | null {
    const text = transcript.toLowerCase().trim();

    const slowerMatch =
      /(sprich\s+langsamer|langsamer\s+bitte|langsamer|speak\s+slower|slow\s+down|a\s+bit\s+slower)/i;
    if (slowerMatch.test(text)) {
      return {
        command: 'slower',
        matchedPhrase: text.match(slowerMatch)![0],
        cleanTranscript: text.replace(slowerMatch, '').trim(),
      };
    }

    const fasterMatch =
      /(sprich\s+schneller|schneller\s+bitte|schneller|speak\s+faster|speed\s+up|a\s+bit\s+faster)/i;
    if (fasterMatch.test(text)) {
      return {
        command: 'faster',
        matchedPhrase: text.match(fasterMatch)![0],
        cleanTranscript: text.replace(fasterMatch, '').trim(),
      };
    }

    const repeatMatch =
      /(wiederhole\s+das|wiederholen|noch\s+einmal|sag\s+das\s+nochmal|repeat\s+that|say\s+again|repeat\s+please|one\s+more\s+time)/i;
    if (repeatMatch.test(text)) {
      return {
        command: 'repeat',
        matchedPhrase: text.match(repeatMatch)![0],
        cleanTranscript: text.replace(repeatMatch, '').trim(),
      };
    }

    const translateMatch =
      /(übersetze\s+das|was\s+heißt\s+das|auf\s+deutsch|translate\s+to\s+german|translate\s+that|translate\s+please)/i;
    if (translateMatch.test(text)) {
      return {
        command: 'translate',
        matchedPhrase: text.match(translateMatch)![0],
        cleanTranscript: text.replace(translateMatch, '').trim(),
      };
    }

    const topicMatch =
      /(neues\s+thema|thema\s+wechseln|anderes\s+thema|change\s+topic|switch\s+topic|next\s+topic)/i;
    if (topicMatch.test(text)) {
      return {
        command: 'new_topic',
        matchedPhrase: text.match(topicMatch)![0],
        cleanTranscript: text.replace(topicMatch, '').trim(),
      };
    }

    const finishMatch =
      /(fahrt\s+beenden|gespräch\s+beenden|training\s+beenden|stop\s+training|finish\s+session|end\s+conversation)/i;
    if (finishMatch.test(text)) {
      return {
        command: 'finish',
        matchedPhrase: text.match(finishMatch)![0],
        cleanTranscript: text.replace(finishMatch, '').trim(),
      };
    }

    return null;
  }

  public isSpeakingAudio(): boolean {
    const isNativePlaying = Boolean(
      this.activeAudio && !this.activeAudio.paused && !this.activeAudio.ended
    );
    // Only trust speechSynthesis.speaking if we actually have an active browser utterance
    // (avoids Android Chrome bug where speechSynthesis.speaking stays stuck at true)
    const isBrowserUtterancePlaying = Boolean(
      this.currentUtterance &&
        typeof window !== 'undefined' &&
        window.speechSynthesis?.speaking
    );
    return this.isSpeaking || isNativePlaying || isBrowserUtterancePlaying;
  }

  public setActivePlaybackRate(rate: number): void {
    if (this.activeAudio) {
      this.activeAudio.playbackRate = Math.max(0.65, Math.min(1.35, rate));
    }
  }

  /**
   * Allows React components to keep callbacks fresh without tearing down SpeechRecognition.
   */
  public updateRecognitionCallbacks(callbacks: RecognitionCallbacks): void {
    this.recognitionCallbacks = callbacks;
  }

  public initRecognition(callbacks: RecognitionCallbacks) {
    this.recognitionCallbacks = callbacks;

    if (!this.isSpeechRecognitionSupported()) {
      callbacks.onError('Web SpeechRecognition wird von diesem Browser leider nicht unterstützt.');
      return;
    }

    if (this.recognition) {
      this.abortListening();
    }

    const SpeechRecClass = window.SpeechRecognition || window.webkitSpeechRecognition;
    this.recognition = new SpeechRecClass();
    this.recognition.continuous = true;
    this.recognition.interimResults = true;
    this.recognition.lang = 'en-US';

    this.recognition.onstart = () => {
      this.isRecognitionRunning = true;
      this.isStartingRecognition = false;
      this.isIntentionalAbort = false;
      console.info('[SpeechRecognition] onstart – Mikrofon aktiv', {
        timestamp: new Date().toISOString(),
      });
      this.recognitionCallbacks?.onStateChange(true);
    };

    this.recognition.onresult = (event: any) => {
      const now = Date.now();
      let interim = '';
      let final = '';

      for (let i = event.resultIndex; i < event.results.length; ++i) {
        const result = event.results[i];
        if (result.isFinal) {
          final += result[0].transcript;
        } else {
          interim += result[0].transcript;
        }
      }

      const combined = (final || interim).trim();
      if (!combined) return;

      const speakingNow = this.isSpeakingAudio();

      console.info('[SpeechRecognition] Text erkannt', {
        interim: interim.trim(),
        final: final.trim(),
        isSpeaking: speakingNow,
        allowBargeIn: this.allowBargeIn,
        timestamp: new Date().toISOString(),
      });

      // ONLY guard/filter while audio output is actively running
      if (speakingNow) {
        if (!this.allowBargeIn) {
          console.info('[SpeechRecognition] Text verworfen: Audioausgabe läuft und Unterbrechen ist AUS', {
            recognizedText: combined,
          });
          return;
        }

        const msSinceStart = now - this.speechStartedAt;
        if (msSinceStart < BARGE_IN_GRACE_MS) {
          console.info(
            '[SpeechRecognition] Text verworfen: innerhalb der 1,5s Sperrfrist nach Ausgabestart',
            { recognizedText: combined, msSinceSpeechStart: msSinceStart }
          );
          return;
        }

        // Echo-Filter runs ONLY here (active playback + allowBargeIn === true)
        if (this.isLikelyTtsEchoDuringPlayback(combined)) {
          console.info(
            '[SpeechRecognition] Text verworfen: Echo-Filter (enthält Wörter der aktuellen Ausgabe)',
            { recognizedText: combined, msSinceSpeechStart: msSinceStart }
          );
          this.bargeInSpeechStartAt = null;
          return;
        }

        if (this.bargeInSpeechStartAt === null) {
          this.bargeInSpeechStartAt = now;
        }
        const sustainedMs = now - this.bargeInSpeechStartAt;

        if (sustainedMs < BARGE_IN_SUSTAINED_MS) {
          console.info(
            '[SpeechRecognition] Barge-in wartet noch auf durchgehendes Sprechen (>= 700ms)',
            { recognizedText: combined, sustainedMs }
          );
          return;
        }

        this.triggerVoiceBargeIn(combined, sustainedMs);
        if (interim.trim()) this.recognitionCallbacks?.onInterim(interim.trim());
        if (final.trim()) this.recognitionCallbacks?.onFinal(final.trim());
        return;
      }

      // Audio playback is NOT running ("Höre zu"): Echo-Filter is completely inactive -> accept ALL input
      if (interim.trim()) {
        this.recognitionCallbacks?.onInterim(interim.trim());
      }
      if (final.trim()) {
        this.recognitionCallbacks?.onFinal(final.trim());
      }
    };

    this.recognition.onerror = (event: any) => {
      const errorCode = event?.error || 'unknown';
      this.isStartingRecognition = false;

      const isFatalPermissionError =
        errorCode === 'not-allowed' || errorCode === 'service-not-allowed';
      const willRestart =
        !isFatalPermissionError &&
        !this.isIntentionalAbort &&
        this.canListenNow(this.allowBargeIn);

      console.warn('[SpeechRecognition] onerror', {
        errorCode,
        message: event?.message || '',
        isIntentionalAbort: this.isIntentionalAbort,
        isSpeaking: this.isSpeakingAudio(),
        autoListenEnabled: this.autoListenEnabled,
        willRestart,
        timestamp: new Date().toISOString(),
      });

      if (willRestart) {
        const retryDelay =
          errorCode === 'audio-capture' || errorCode === 'network' ? 700 : 300;
        this.scheduleRestart(retryDelay, `onerror:${errorCode}`, this.allowBargeIn);
      }

      if (isFatalPermissionError || (errorCode !== 'no-speech' && errorCode !== 'aborted')) {
        this.recognitionCallbacks?.onError(errorCode);
      }
    };

    this.recognition.onend = () => {
      this.isRecognitionRunning = false;
      this.isStartingRecognition = false;
      const willRestart = !this.isIntentionalAbort && this.canListenNow(this.allowBargeIn);

      console.info('[SpeechRecognition] onend', {
        isIntentionalAbort: this.isIntentionalAbort,
        isSpeaking: this.isSpeakingAudio(),
        autoListenEnabled: this.autoListenEnabled,
        willRestart,
        timestamp: new Date().toISOString(),
      });

      this.recognitionCallbacks?.onStateChange(false);

      if (willRestart) {
        this.scheduleRestart(250, 'onend_auto_restart', this.allowBargeIn);
      }
    };
  }

  public startListening(force = false, reason = 'manual'): void {
    if (!this.recognition) {
      console.warn('[SpeechRecognition] start() übersprungen: keine Instanz initialisiert');
      return;
    }

    if (this.isSpeakingAudio() && (!force || !this.allowBargeIn)) {
      console.info('[SpeechRecognition] start() übersprungen: Audioausgabe läuft', { reason });
      return;
    }

    if (this.isRecognitionRunning || this.isStartingRecognition) {
      console.info('[SpeechRecognition] start() übersprungen: bereits aktiv oder im Startvorgang', {
        reason,
        isRecognitionRunning: this.isRecognitionRunning,
        isStartingRecognition: this.isStartingRecognition,
      });
      return;
    }

    if (this.restartTimeout) {
      clearTimeout(this.restartTimeout);
      this.restartTimeout = null;
    }

    this.isIntentionalAbort = false;
    this.isStartingRecognition = true;

    console.info('[SpeechRecognition] start() aufgerufen', {
      reason,
      allowBargeIn: this.allowBargeIn,
      timestamp: new Date().toISOString(),
    });

    try {
      this.recognition.start();
    } catch (err: any) {
      this.isStartingRecognition = false;
      const isInvalidState =
        err?.name === 'InvalidStateError' || /already started/i.test(err?.message || '');

      if (isInvalidState) {
        console.info('[SpeechRecognition] InvalidStateError abgefangen (bereits aktiv/im Übergang)', {
          reason,
        });
        if (!this.isRecognitionRunning && this.canListenNow(force)) {
          this.scheduleRestart(350, 'retry_after_invalid_state', force);
        }
      } else {
        console.warn('[SpeechRecognition] start() fehlgeschlagen:', {
          reason,
          name: err?.name,
          message: err?.message,
        });
        if (this.canListenNow(force)) {
          this.scheduleRestart(600, 'retry_after_start_error', force);
        }
      }
    }
  }

  public abortListening(): void {
    if (this.restartTimeout) {
      clearTimeout(this.restartTimeout);
      this.restartTimeout = null;
    }
    if (this.bargeInGraceTimeout) {
      clearTimeout(this.bargeInGraceTimeout);
      this.bargeInGraceTimeout = null;
    }

    this.isIntentionalAbort = true;

    if (this.recognition && (this.isRecognitionRunning || this.isStartingRecognition)) {
      console.info('[SpeechRecognition] stop/abort aufgerufen (pausiert)', {
        timestamp: new Date().toISOString(),
      });
      try {
        this.recognition.abort();
      } catch {
        try {
          this.recognition.stop();
        } catch {
          // Ignore
        }
      }
      this.isRecognitionRunning = false;
      this.isStartingRecognition = false;
      this.recognitionCallbacks?.onStateChange(false);
    }
  }

  public stopListening(): void {
    this.abortListening();
  }

  private cleanupActiveAudio(): void {
    if (this.ttsAbortController) {
      this.ttsAbortController.abort();
      this.ttsAbortController = null;
    }
    if (this.activeAudio) {
      try {
        this.activeAudio.onplay = null;
        this.activeAudio.onended = null;
        this.activeAudio.onerror = null;
        this.activeAudio.pause();
        this.activeAudio.currentTime = 0;
        this.activeAudio.src = '';
      } catch {
        // Ignore cleanup errors
      }
      this.activeAudio = null;
    }
    if (this.activeAudioUrl) {
      URL.revokeObjectURL(this.activeAudioUrl);
      this.activeAudioUrl = null;
    }
  }

  public cancelSpeech(): void {
    this.streamSessionId += 1;
    this.speechQueue = [];
    this.streamActive = false;
    this.hasNotifiedStreamStart = false;
    this.onStreamPlaybackStart = undefined;
    this.onStreamPlaybackEnd = undefined;

    if (this.restartTimeout) {
      clearTimeout(this.restartTimeout);
      this.restartTimeout = null;
    }
    if (this.bargeInGraceTimeout) {
      clearTimeout(this.bargeInGraceTimeout);
      this.bargeInGraceTimeout = null;
    }

    this.cleanupActiveAudio();

    if (this.isSpeechSynthesisSupported()) {
      window.speechSynthesis.cancel();
      this.currentUtterance = null;
    }
    this.isSpeaking = false;
    this.currentSpokenText = '';
    this.bargeInSpeechStartAt = null;
  }

  private pickVoice(voiceURI?: string | null, lang?: string): SpeechSynthesisVoice | null {
    const voices = window.speechSynthesis.getVoices();
    if (voiceURI) {
      const selected = voices.find((v) => v.voiceURI === voiceURI);
      if (selected) return selected;
    }
    if (lang && lang.startsWith('de')) {
      return voices.find((v) => v.lang.startsWith('de')) || null;
    }
    return (
      voices.find(
        (v) =>
          (v.lang === 'en-US' || v.lang === 'en-GB') &&
          (v.name.includes('Google') ||
            v.name.includes('Natural') ||
            v.name.includes('Samantha') ||
            v.name.includes('Daniel') ||
            v.name.includes('Siri'))
      ) ||
      voices.find((v) => v.lang === 'en-US' || v.lang === 'en-GB') ||
      voices.find((v) => v.lang.startsWith('en')) ||
      null
    );
  }

  public beginStreamSession(callbacks: {
    onPlaybackStart?: () => void;
    onPlaybackEnd?: () => void;
  }): number {
    this.cancelSpeech();
    this.streamActive = true;
    this.hasNotifiedStreamStart = false;
    this.onStreamPlaybackStart = callbacks.onPlaybackStart;
    this.onStreamPlaybackEnd = callbacks.onPlaybackEnd;
    this.ensureAudioReady();
    return this.streamSessionId;
  }

  public enqueueStreamChunk(
    sessionId: number,
    text: string,
    options: Pick<SpeakOptions, 'voiceURI' | 'rate' | 'lang'> = {}
  ): void {
    if (sessionId !== this.streamSessionId) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    if (!this.isSpeechSynthesisSupported()) return;

    this.speechQueue.push({ text: trimmed, options });
    if (this.isAudioReady && !this.isSpeaking) {
      this.drainNextChunk(sessionId);
    }
  }

  public endStreamSession(sessionId: number): void {
    if (sessionId !== this.streamSessionId) return;
    this.streamActive = false;
    if (!this.isSpeaking && this.speechQueue.length === 0) {
      this.finishStreamPlayback(sessionId);
    }
  }

  private finishStreamPlayback(sessionId: number): void {
    if (sessionId !== this.streamSessionId) return;
    const onEnd = this.onStreamPlaybackEnd;
    this.onStreamPlaybackStart = undefined;
    this.onStreamPlaybackEnd = undefined;
    this.hasNotifiedStreamStart = false;
    this.markSpeechEnded(true);
    onEnd?.();
  }

  private drainNextChunk(sessionId: number): void {
    if (sessionId !== this.streamSessionId) return;
    if (!this.isAudioReady) return;

    const next = this.speechQueue.shift();
    if (!next) {
      this.isSpeaking = false;
      this.currentUtterance = null;
      if (!this.streamActive) {
        this.finishStreamPlayback(sessionId);
      }
      return;
    }

    if (!this.hasNotifiedStreamStart) {
      this.abortListening();
      window.speechSynthesis.cancel();
    }

    const utterance = new SpeechSynthesisUtterance(next.text);
    this.currentUtterance = utterance;
    utterance.rate = Math.max(0.6, Math.min(1.4, next.options.rate ?? 1.0));
    utterance.pitch = 1.0;
    utterance.lang = next.options.lang || 'en-US';

    const voice = this.pickVoice(next.options.voiceURI, utterance.lang);
    if (voice) utterance.voice = voice;

    this.isSpeaking = true;

    utterance.onstart = () => {
      if (sessionId !== this.streamSessionId) return;
      if (!this.hasNotifiedStreamStart) {
        this.hasNotifiedStreamStart = true;
        this.markSpeechStarted(next.text, sessionId);
        this.onStreamPlaybackStart?.();
      } else {
        this.currentSpokenText = `${this.currentSpokenText} ${next.text}`.trim();
      }
    };

    const advance = () => {
      if (sessionId !== this.streamSessionId) return;
      this.isSpeaking = false;
      this.currentUtterance = null;
      this.drainNextChunk(sessionId);
    };

    utterance.onend = advance;
    utterance.onerror = (e) => {
      console.warn('Speech synthesis chunk warning:', e);
      advance();
    };

    window.speechSynthesis.speak(utterance);
  }

  /**
   * Single-shot browser TTS fallback.
   */
  public speak(text: string, options: SpeakOptions = {}): void {
    if (!this.isSpeechSynthesisSupported()) {
      this.markSpeechEnded(true);
      options.onEnd?.();
      return;
    }

    const runSpeak = () => {
      this.abortListening();
      this.cancelSpeech();
      const mySessionId = this.streamSessionId;

      const utterance = new SpeechSynthesisUtterance(text);
      this.currentUtterance = utterance;
      utterance.rate = Math.max(0.6, Math.min(1.4, options.rate ?? 1.0));
      utterance.pitch = 1.0;
      utterance.lang = options.lang || 'en-US';

      const voice = this.pickVoice(options.voiceURI, utterance.lang);
      if (voice) utterance.voice = voice;

      utterance.onstart = () => {
        if (mySessionId !== this.streamSessionId) return;
        this.markSpeechStarted(text, mySessionId);
        options.onStart?.();
      };

      const done = (isErr = false, err?: any) => {
        if (mySessionId !== this.streamSessionId) return;
        this.currentUtterance = null;
        this.markSpeechEnded(true);
        if (isErr) {
          options.onError?.(err);
        } else {
          options.onEnd?.();
        }
      };

      utterance.onend = () => done(false);
      utterance.onerror = (e) => {
        console.warn('Speech synthesis error:', e);
        done(true, e);
      };

      window.speechSynthesis.speak(utterance);
    };

    if (this.isAudioReady) {
      runSpeak();
    } else {
      this.ensureAudioReady().then(runSpeak);
    }
  }

  /**
   * Primary natural audio playback using Gemini native TTS (/api/tts, audio/wav).
   * Pauses SpeechRecognition during playback and reliably restarts it ~300ms after audio ends.
   * No parallel getUserMedia stream is opened, avoiding microphone conflicts on Android Chrome.
   */
  public async speakNatural(text: string, options: NaturalSpeakOptions = {}): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) {
      this.markSpeechEnded(true);
      options.onEnd?.();
      return;
    }

    // Pause recognition immediately so mic doesn't listen while TTS loads/starts
    this.abortListening();
    this.cancelSpeech();
    const mySessionId = this.streamSessionId;
    this.isSpeaking = true;
    this.currentSpokenText = trimmed;

    const controller = new AbortController();
    this.ttsAbortController = controller;
    const rate = Math.max(0.6, Math.min(1.4, options.rate ?? 1.0));

    try {
      const tts = await geminiClientService.synthesizeSpeech({
        text: trimmed,
        voice: options.aiVoice || 'Kore',
        language: options.lang || 'en-US',
        rate,
        level: options.level,
        signal: controller.signal,
      });

      if (mySessionId !== this.streamSessionId || controller.signal.aborted) {
        return;
      }

      const binary = atob(tts.audioBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }

      const blob = new Blob([bytes], { type: tts.mimeType || 'audio/wav' });
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      (audio as any).preservesPitch = true;
      audio.playbackRate = Math.max(0.7, Math.min(1.3, rate));

      this.activeAudio = audio;
      this.activeAudioUrl = url;
      this.ttsAbortController = null;

      await new Promise<void>((resolve) => {
        let finished = false;
        const finish = (isErr = false, err?: any) => {
          if (finished) return;
          finished = true;
          if (this.activeAudio === audio) {
            this.cleanupActiveAudio();
          } else {
            URL.revokeObjectURL(url);
          }
          if (mySessionId !== this.streamSessionId) {
            resolve();
            return;
          }
          this.markSpeechEnded(true);
          if (isErr) {
            options.onError?.(err);
          } else {
            options.onEnd?.();
          }
          resolve();
        };

        audio.onplay = () => {
          if (mySessionId !== this.streamSessionId) return;
          this.markSpeechStarted(trimmed, mySessionId);
          options.onStart?.();
        };

        audio.onended = () => finish(false);
        audio.onerror = (e) => finish(true, e);

        audio.play().catch((playErr) => {
          console.warn('Native audio play() blocked/failed:', playErr);
          finish(true, playErr);
        });
      });
    } catch (err: any) {
      if (
        mySessionId !== this.streamSessionId ||
        controller.signal.aborted ||
        err?.code === 'ABORTED'
      ) {
        return;
      }
      console.warn(
        'Gemini native TTS unavailable, using silent browser fallback:',
        err?.status || err?.code
      );
      if (options.allowBrowserFallback !== false && this.isSpeechSynthesisSupported()) {
        this.speak(trimmed, options);
      } else {
        this.markSpeechEnded(true);
        options.onEnd?.();
      }
    }
  }
}

export const speechService = new SpeechService();
