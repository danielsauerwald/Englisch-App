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
const POST_SPEECH_RESUME_MS = 300; // Wait ~300ms after TTS ends before accepting mic input again
const BARGE_IN_GRACE_MS = 1500; // Never interrupt during the first 1.5s of TTS playback
const BARGE_IN_SUSTAINED_MS = 700; // User must speak non-echo text for >= 700ms to barge in

class SpeechService {
  private recognition: any = null;
  private recognitionCallbacks: RecognitionCallbacks | null = null;
  private isRecognitionRunning: boolean = false;
  private isStartingRecognition: boolean = false;
  private isSpeaking: boolean = false;
  private isPreparingAudio: boolean = false;
  private isMicInputMuted: boolean = false;
  private currentUtterance: SpeechSynthesisUtterance | null = null;
  private isIntentionalAbort: boolean = false;
  private autoListenEnabled: boolean = true;
  private restartTimeout: ReturnType<typeof setTimeout> | null = null;
  private bargeInGraceTimeout: ReturnType<typeof setTimeout> | null = null;

  // Barge-in & Echo-Protection state (default: OFF; Echo-Filter only active when speaking AND allowBargeIn === true)
  private allowBargeIn: boolean = false;
  private speechStartedAt: number = 0;
  private postSpeechIgnoreUntil: number = 0;
  private currentSpokenText: string = '';
  private bargeInSpeechStartAt: number | null = null;
  private ignoredResultIndexes: Set<number> = new Set();
  private consumedResultIndexes: Set<number> = new Set();
  private lastResultCount: number = 0;

  // Native Gemini Audio Playback state & pipelined fast-start streaming PCM queue
  private activeAudio: HTMLAudioElement | null = null;
  private activeAudioUrl: string | null = null;
  private ttsAbortController: AbortController | null = null;
  private audioCtx: AudioContext | null = null;
  private activePcmSources: Set<AudioBufferSourceNode> = new Set();
  private pcmEndResolvers: Set<() => void> = new Set();
  private pcmNextStartTime: number = 0;
  private naturalQueueAbortControllers: Set<AbortController> = new Set();
  private naturalQueue: Array<{
    text: string;
    lang?: string;
    chunks: Array<{ pcmBase64: string; sampleRate: number }>;
    done: boolean;
    failed: boolean;
    notify: (() => void) | null;
  }> = [];
  private naturalQueueOptions: NaturalSpeakOptions | null = null;
  private naturalQueueStreamEnded: boolean = false;
  private isDrainingNaturalQueue: boolean = false;
  private hasNotifiedNaturalQueueStart: boolean = false;

  // Ready-State & Streaming Speech Queue
  private isAudioReady: boolean = false;
  private readyPromise: Promise<void> | null = null;
  private speechQueue: QueuedChunk[] = [];
  private streamActive: boolean = false;
  private streamSessionId: number = 0;
  private onStreamPlaybackStart?: () => void;
  private onStreamPlaybackEnd?: () => void;
  private hasNotifiedStreamStart: boolean = false;

  /**
   * Creates and resumes the shared Web Audio AudioContext (call inside user gesture for mobile autoplay).
   */
  public unlockAudioContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    const AudioCtxClass =
      window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtxClass) return null;
    if (!this.audioCtx || this.audioCtx.state === 'closed') {
      try {
        this.audioCtx = new AudioCtxClass();
      } catch {
        return null;
      }
    }
    if (this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().catch(() => {});
    }
    return this.audioCtx;
  }

  private decodePcmBase64ToAudioBuffer(
    ctx: AudioContext,
    pcmBase64: string,
    sampleRate = 24000
  ): AudioBuffer | null {
    try {
      const binary = atob(pcmBase64);
      const byteLength = binary.length - (binary.length % 2);
      if (byteLength <= 0) return null;
      const bytes = new Uint8Array(byteLength);
      for (let i = 0; i < byteLength; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const sampleCount = byteLength / 2;
      const buffer = ctx.createBuffer(1, sampleCount, sampleRate);
      const channelData = buffer.getChannelData(0);
      const view = new DataView(bytes.buffer);
      for (let i = 0; i < sampleCount; i++) {
        channelData[i] = view.getInt16(i * 2, true) / 32768;
      }
      return buffer;
    } catch {
      return null;
    }
  }

  private stopAllPcmSources(): void {
    this.activePcmSources.forEach((src) => {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {
        // Ignore already stopped sources
      }
    });
    this.activePcmSources.clear();
    this.pcmEndResolvers.forEach((resolve) => resolve());
    this.pcmEndResolvers.clear();
    this.pcmNextStartTime = 0;
  }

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

  /**
   * Soft-mutes incoming recognition results in software without calling recognition.abort()/start(),
   * preventing Android Chrome's repeated start/stop chime sound between turns.
   */
  public setMicInputMuted(muted: boolean): void {
    this.isMicInputMuted = Boolean(muted);
    if (this.isMicInputMuted && this.lastResultCount > 0) {
      for (let i = 0; i < this.lastResultCount; ++i) {
        this.ignoredResultIndexes.add(i);
      }
    }
    if (!this.isMicInputMuted && this.autoListenEnabled && !this.isSpeakingAudio()) {
      if (!this.isRecognitionRunning && !this.isStartingRecognition) {
        this.scheduleRestart(200, 'unmute_ensure_listening', false);
      }
    }
  }

  public setAllowBargeIn(enabled: boolean): void {
    this.allowBargeIn = Boolean(enabled);
    if (!this.allowBargeIn) {
      if (this.bargeInGraceTimeout) {
        clearTimeout(this.bargeInGraceTimeout);
        this.bargeInGraceTimeout = null;
      }
      this.bargeInSpeechStartAt = null;
    }
  }

  public getAllowBargeIn(): boolean {
    return this.allowBargeIn;
  }

  public getMsSinceSpeechStart(): number {
    return this.speechStartedAt > 0 ? Math.max(0, Date.now() - this.speechStartedAt) : 0;
  }

  public isPreparingSpeechAudio(): boolean {
    return this.isPreparingAudio;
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
    this.isMicInputMuted = false;
    this.postSpeechIgnoreUntil = 0;
    this.cancelSpeech();
    this.recognitionCallbacks?.onBargeIn?.(details);
  }

  private canListenNow(allowDuringSpeaking = false): boolean {
    if (!this.autoListenEnabled) return false;
    if (this.isMicInputMuted || this.isPreparingAudio) return false;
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
    this.isPreparingAudio = false;
    this.isSpeaking = true;
    this.speechStartedAt = Date.now();
    this.currentSpokenText = spokenText;
    this.bargeInSpeechStartAt = null;

    // Keep SpeechRecognition softly open in mute mode (no abort/start cycle -> avoids Android chime)
    if (this.bargeInGraceTimeout) {
      clearTimeout(this.bargeInGraceTimeout);
      this.bargeInGraceTimeout = null;
    }

    // If recognition was already stopped by Android and barge-in is enabled, start it after 1.5s grace
    if (
      this.allowBargeIn &&
      this.autoListenEnabled &&
      !this.isRecognitionRunning &&
      !this.isStartingRecognition
    ) {
      this.bargeInGraceTimeout = setTimeout(() => {
        this.bargeInGraceTimeout = null;
        if (
          sessionId === this.streamSessionId &&
          this.isSpeakingAudio() &&
          this.allowBargeIn &&
          this.autoListenEnabled &&
          !this.isRecognitionRunning &&
          !this.isStartingRecognition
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

    this.isPreparingAudio = false;
    this.isSpeaking = false;
    this.isMicInputMuted = false;
    this.currentUtterance = null;
    this.currentSpokenText = '';
    this.bargeInSpeechStartAt = null;
    this.isIntentionalAbort = false;
    // Brief 300ms tail guard so residual speaker output doesn't slip in when recognition stayed open
    this.postSpeechIgnoreUntil = Date.now() + POST_SPEECH_RESUME_MS;

    if (this.restartTimeout) {
      clearTimeout(this.restartTimeout);
      this.restartTimeout = null;
    }

    if (resumeListening && this.autoListenEnabled) {
      if (this.isRecognitionRunning) {
        // Already running silently -> no recognition.start() needed, zero Android chime!
        this.recognitionCallbacks?.onStateChange(true);
      } else {
        this.scheduleRestart(POST_SPEECH_RESUME_MS, 'post_speech_resume', false);
      }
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
      /(übersetzen|übersetze(\s+das)?|was\s+heißt\s+das|auf\s+deutsch|german\s+translation|translate(\s+to\s+german|\s+that|\s+please|\s+it)?)/i;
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
    const isPcmPlaying = this.activePcmSources.size > 0;
    const isNativePlaying = Boolean(
      this.activeAudio && !this.activeAudio.paused && !this.activeAudio.ended
    );
    const isBrowserUtterancePlaying = Boolean(
      this.currentUtterance &&
        typeof window !== 'undefined' &&
        window.speechSynthesis?.speaking
    );
    return this.isSpeaking || isPcmPlaying || isNativePlaying || isBrowserUtterancePlaying;
  }

  public setActivePlaybackRate(rate: number): void {
    const clamped = Math.max(0.65, Math.min(1.35, rate));
    if (this.activeAudio) {
      this.activeAudio.playbackRate = clamped;
    }
    this.activePcmSources.forEach((src) => {
      try {
        src.playbackRate.value = clamped;
      } catch {
        // Ignore
      }
    });
  }

  public updateRecognitionCallbacks(callbacks: RecognitionCallbacks): void {
    this.recognitionCallbacks = callbacks;
  }

  private markIndexesIgnored(event: any): void {
    for (let i = event.resultIndex; i < event.results.length; ++i) {
      this.ignoredResultIndexes.add(i);
    }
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
      this.ignoredResultIndexes.clear();
      this.consumedResultIndexes.clear();
      this.lastResultCount = 0;
      console.info('[SpeechRecognition] onstart – Mikrofon aktiv', {
        timestamp: new Date().toISOString(),
      });
      this.recognitionCallbacks?.onStateChange(true);
    };

    this.recognition.onresult = (event: any) => {
      const now = Date.now();
      const speakingNow = this.isSpeakingAudio();
      this.lastResultCount = event.results?.length || 0;

      // 1. Software-muted during AI thinking / TTS preparation or 300ms post-speech cooldown
      if (this.isMicInputMuted || this.isPreparingAudio || now < this.postSpeechIgnoreUntil) {
        this.markIndexesIgnored(event);
        console.info('[SpeechRecognition] Text verworfen: Mikrofon während Antwort/Nachlauf stummgeschaltet', {
          isMicInputMuted: this.isMicInputMuted,
          isPreparingAudio: this.isPreparingAudio,
          inPostSpeechCooldown: now < this.postSpeechIgnoreUntil,
        });
        return;
      }

      const finalParts: string[] = [];
      const interimParts: string[] = [];
      const newFinalIndexes: number[] = [];

      // Collect ALL unignored results from 0 so multi-segment interim speech is never truncated
      for (let i = 0; i < event.results.length; ++i) {
        if (!speakingNow && (this.ignoredResultIndexes.has(i) || this.consumedResultIndexes.has(i))) {
          continue;
        }
        const result = event.results[i];
        const transcript = (result?.[0]?.transcript || '').trim();
        if (!transcript) continue;

        if (result.isFinal) {
          finalParts.push(transcript);
          newFinalIndexes.push(i);
        } else {
          interimParts.push(transcript);
        }
      }

      const final = finalParts.join(' ').trim();
      const interim = interimParts.join(' ').trim();
      const combined = [final, interim].filter(Boolean).join(' ').trim();
      if (!combined) return;

      console.info('[SpeechRecognition] Text erkannt', {
        interim,
        final,
        isSpeaking: speakingNow,
        allowBargeIn: this.allowBargeIn,
        timestamp: new Date().toISOString(),
      });

      // 2. Active TTS playback: guard against echo (Echo-Filter runs ONLY here when allowBargeIn === true)
      if (speakingNow) {
        if (!this.allowBargeIn) {
          this.markIndexesIgnored(event);
          console.info(
            '[SpeechRecognition] Text verworfen: Audioausgabe läuft und Unterbrechen ist AUS',
            { recognizedText: combined }
          );
          return;
        }

        const msSinceStart = now - this.speechStartedAt;
        if (msSinceStart < BARGE_IN_GRACE_MS) {
          this.markIndexesIgnored(event);
          console.info(
            '[SpeechRecognition] Text verworfen: innerhalb der 1,5s Sperrfrist nach Ausgabestart',
            { recognizedText: combined, msSinceSpeechStart: msSinceStart }
          );
          return;
        }

        if (this.isLikelyTtsEchoDuringPlayback(combined)) {
          this.markIndexesIgnored(event);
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
        newFinalIndexes.forEach((idx) => this.consumedResultIndexes.add(idx));
        // Always emit onFinal BEFORE onInterim so ongoing interim words are never overwritten
        if (final) this.recognitionCallbacks?.onFinal(final);
        if (interim) this.recognitionCallbacks?.onInterim(interim);
        return;
      }

      // 3. Listening state ("Höre zu"): Echo-Filter is completely inactive -> accept ALL new input
      newFinalIndexes.forEach((idx) => this.consumedResultIndexes.add(idx));
      // Always emit onFinal BEFORE onInterim so ongoing interim words are preserved and keep resetting silence timer
      if (final) {
        this.recognitionCallbacks?.onFinal(final);
      }
      if (interim) {
        this.recognitionCallbacks?.onInterim(interim);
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
          errorCode === 'audio-capture' || errorCode === 'network' ? 700 : 350;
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
        this.scheduleRestart(300, 'onend_auto_restart', this.allowBargeIn);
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
        console.info(
          '[SpeechRecognition] InvalidStateError abgefangen (bereits aktiv/im Übergang)',
          { reason }
        );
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

    // Abort any prefetched natural queue TTS calls
    this.naturalQueueAbortControllers.forEach((ctrl) => {
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    });
    this.naturalQueueAbortControllers.clear();
    this.naturalQueue.forEach((item) => item.notify?.());
    this.naturalQueue = [];
    this.naturalQueueOptions = null;
    this.naturalQueueStreamEnded = false;
    this.isDrainingNaturalQueue = false;
    this.hasNotifiedNaturalQueueStart = false;

    if (this.restartTimeout) {
      clearTimeout(this.restartTimeout);
      this.restartTimeout = null;
    }
    if (this.bargeInGraceTimeout) {
      clearTimeout(this.bargeInGraceTimeout);
      this.bargeInGraceTimeout = null;
    }

    this.stopAllPcmSources();
    this.cleanupActiveAudio();

    if (this.isSpeechSynthesisSupported()) {
      window.speechSynthesis.cancel();
      this.currentUtterance = null;
    }
    this.isPreparingAudio = false;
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
   * Single-text natural audio playback using streaming Gemini TTS (zero wait for full WAV).
   */
  public async speakNatural(text: string, options: NaturalSpeakOptions = {}): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) {
      this.markSpeechEnded(true);
      options.onEnd?.();
      return;
    }

    await new Promise<void>((resolve) => {
      const qId = this.beginNaturalQueue({
        ...options,
        onEnd: () => {
          options.onEnd?.();
          resolve();
        },
        onError: (err) => {
          options.onError?.(err);
          resolve();
        },
      });
      this.enqueueNaturalChunk(qId, trimmed);
      this.endNaturalQueue(qId);
    });
  }

  /**
   * Starts a pipelined streaming natural TTS session:
   * - Sentence 1 starts streaming raw 24kHz PCM the instant it arrives from chat SSE
   * - The VERY FIRST ~150ms PCM chunk plays immediately via Web Audio AudioContext
   * - Subsequent chunks and sentences schedule back-to-back with zero gap.
   */
  public beginNaturalQueue(options: NaturalSpeakOptions = {}): number {
    this.cancelSpeech();
    const mySessionId = this.streamSessionId;
    this.isPreparingAudio = true;
    this.naturalQueueOptions = options;
    this.naturalQueue = [];
    this.naturalQueueStreamEnded = false;
    this.isDrainingNaturalQueue = false;
    this.hasNotifiedNaturalQueueStart = false;
    this.pcmNextStartTime = 0;
    this.unlockAudioContext();
    return mySessionId;
  }

  public enqueueNaturalChunk(sessionId: number, text: string, langOverride?: string): void {
    if (sessionId !== this.streamSessionId) return;
    const trimmed = text.trim();
    if (!trimmed) return;

    const options = this.naturalQueueOptions || {};
    const chunkLang = langOverride || options.lang || 'en-US';
    const rate = Math.max(0.6, Math.min(1.4, options.rate ?? 1.0));
    const controller = new AbortController();
    this.naturalQueueAbortControllers.add(controller);

    const item: {
      text: string;
      lang?: string;
      chunks: Array<{ pcmBase64: string; sampleRate: number }>;
      done: boolean;
      failed: boolean;
      notify: (() => void) | null;
    } = {
      text: trimmed,
      lang: chunkLang,
      chunks: [],
      done: false,
      failed: false,
      notify: null,
    };

    const wake = () => {
      const fn = item.notify;
      item.notify = null;
      fn?.();
    };

    geminiClientService
      .synthesizeSpeechStream({
        text: trimmed,
        voice: options.aiVoice || 'Kore',
        language: chunkLang,
        rate,
        level: options.level,
        signal: controller.signal,
        onAudioChunk: (pcmBase64, sampleRate) => {
          if (sessionId !== this.streamSessionId || controller.signal.aborted) return;
          item.chunks.push({ pcmBase64, sampleRate });
          wake();
        },
      })
      .then(() => {
        item.done = true;
        wake();
      })
      .catch((err) => {
        if (!controller.signal.aborted && err?.code !== 'ABORTED') {
          console.warn('Streaming TTS chunk fallback:', err?.status || err?.code);
        }
        item.failed = true;
        item.done = true;
        wake();
      })
      .finally(() => {
        this.naturalQueueAbortControllers.delete(controller);
      });

    this.naturalQueue.push(item);
    void this.drainNaturalQueue(sessionId);
  }

  public endNaturalQueue(sessionId: number): void {
    if (sessionId !== this.streamSessionId) return;
    this.naturalQueueStreamEnded = true;
    if (!this.isDrainingNaturalQueue && this.naturalQueue.length === 0) {
      const opts = this.naturalQueueOptions;
      this.naturalQueueOptions = null;
      this.markSpeechEnded(true);
      opts?.onEnd?.();
    }
  }

  private async playBrowserFallbackText(
    sessionId: number,
    text: string,
    options: NaturalSpeakOptions,
    rate: number,
    langOverride?: string
  ): Promise<void> {
    if (options.allowBrowserFallback === false || !this.isSpeechSynthesisSupported()) {
      return;
    }
    await new Promise<void>((resolve) => {
      const utterance = new SpeechSynthesisUtterance(text);
      this.currentUtterance = utterance;
      utterance.rate = Math.max(0.6, Math.min(1.4, rate));
      utterance.pitch = 1.0;
      utterance.lang = langOverride || options.lang || 'en-US';
      const voice = this.pickVoice(options.voiceURI, utterance.lang);
      if (voice) utterance.voice = voice;

      utterance.onstart = () => {
        if (sessionId !== this.streamSessionId) return;
        if (!this.hasNotifiedNaturalQueueStart) {
          this.hasNotifiedNaturalQueueStart = true;
          this.markSpeechStarted(text, sessionId);
          options.onStart?.();
        } else {
          this.currentSpokenText = `${this.currentSpokenText} ${text}`.trim();
        }
      };
      utterance.onend = () => {
        this.currentUtterance = null;
        resolve();
      };
      utterance.onerror = () => {
        this.currentUtterance = null;
        resolve();
      };
      window.speechSynthesis.speak(utterance);
    });
  }

  private async drainNaturalQueue(sessionId: number): Promise<void> {
    if (this.isDrainingNaturalQueue || sessionId !== this.streamSessionId) return;
    this.isDrainingNaturalQueue = true;

    const options = this.naturalQueueOptions || {};
    const rate = Math.max(0.7, Math.min(1.3, options.rate ?? 1.0));

    try {
      while (sessionId === this.streamSessionId && this.naturalQueue.length > 0) {
        const item = this.naturalQueue.shift()!;
        const ctx = this.unlockAudioContext();
        let scheduledAnyChunk = false;
        let lastSourceEndedPromise: Promise<void> | null = null;

        if (ctx) {
          if (ctx.state === 'suspended') {
            try {
              await ctx.resume();
            } catch {
              // ignore; will fall back if still suspended
            }
          }

          if (ctx.state === 'running') {
            while (sessionId === this.streamSessionId) {
              while (item.chunks.length > 0 && sessionId === this.streamSessionId) {
                const chunk = item.chunks.shift()!;
                const audioBuffer = this.decodePcmBase64ToAudioBuffer(
                  ctx,
                  chunk.pcmBase64,
                  chunk.sampleRate
                );
                if (!audioBuffer) continue;

                const source = ctx.createBufferSource();
                source.buffer = audioBuffer;
                source.playbackRate.value = rate;
                source.connect(ctx.destination);

                const now = ctx.currentTime;
                const startAt = Math.max(now + 0.015, this.pcmNextStartTime);
                const scaledDuration = audioBuffer.duration / rate;
                this.pcmNextStartTime = startAt + scaledDuration;

                this.activePcmSources.add(source);
                lastSourceEndedPromise = new Promise<void>((resolve) => {
                  const finishSource = () => {
                    this.pcmEndResolvers.delete(finishSource);
                    this.activePcmSources.delete(source);
                    try {
                      source.disconnect();
                    } catch {
                      // ignore
                    }
                    resolve();
                  };
                  this.pcmEndResolvers.add(finishSource);
                  source.onended = finishSource;
                });

                source.start(startAt);

                if (!scheduledAnyChunk) {
                  scheduledAnyChunk = true;
                  if (!this.hasNotifiedNaturalQueueStart) {
                    this.hasNotifiedNaturalQueueStart = true;
                    this.markSpeechStarted(item.text, sessionId);
                    options.onStart?.();
                  } else {
                    this.currentSpokenText = `${this.currentSpokenText} ${item.text}`.trim();
                  }
                }
              }

              if (item.done) break;

              await new Promise<void>((resolve) => {
                item.notify = resolve;
              });
            }
          }
        }

        if (sessionId !== this.streamSessionId) return;

        if (scheduledAnyChunk) {
          // If no more sentences are waiting in queue, wait for the final scheduled PCM buffer to finish playing
          if (this.naturalQueue.length === 0 && lastSourceEndedPromise) {
            await lastSourceEndedPromise;
          }
        } else {
          // Streaming PCM unavailable or failed -> instant browser speech fallback (no silent stall)
          await this.playBrowserFallbackText(sessionId, item.text, options, rate, item.lang);
        }
      }

      // Ensure all scheduled PCM buffers finish before re-opening mic
      if (sessionId === this.streamSessionId && this.activePcmSources.size > 0 && this.audioCtx) {
        const remainingSec = Math.max(0, this.pcmNextStartTime - this.audioCtx.currentTime);
        if (remainingSec > 0.02) {
          await new Promise<void>((resolve) => setTimeout(resolve, Math.ceil(remainingSec * 1000) + 40));
        }
      }
    } finally {
      this.isDrainingNaturalQueue = false;
      if (sessionId === this.streamSessionId) {
        if (this.naturalQueue.length > 0) {
          void this.drainNaturalQueue(sessionId);
        } else if (this.naturalQueueStreamEnded) {
          const opts = this.naturalQueueOptions;
          this.naturalQueueOptions = null;
          this.markSpeechEnded(true);
          opts?.onEnd?.();
        }
      }
    }
  }
}

export const speechService = new SpeechService();
