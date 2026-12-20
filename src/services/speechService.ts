import { AiVoiceName, CEFRLevel } from '../types/index.ts';
import { geminiClientService } from './geminiClientService.ts';

// Web Speech API interface definitions for TypeScript
declare global {
  interface Window {
    SpeechRecognition: any;
    webkitSpeechRecognition: any;
    webkitAudioContext?: typeof AudioContext;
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
  reason: 'voice_sustained_volume' | 'voice_transcript' | 'manual_button';
  recognizedText: string;
  volume: number;
  outputBaselineVolume: number;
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
const POST_SPEECH_RESUME_MS = 300; // Wait ~300ms after TTS ends before re-enabling recognition
const BARGE_IN_GRACE_MS = 1500; // Never interrupt during the first 1.5s of TTS playback
const BARGE_IN_SUSTAINED_MS = 700; // User must speak continuously for >= 700ms above output level
const BARGE_IN_GAP_TOLERANCE_MS = 180; // Allow brief consonant gaps within sustained speech
const TRAILING_ECHO_WINDOW_MS = 900; // Filter residual room/Bluetooth echo right after TTS ends

class SpeechService {
  private recognition: any = null;
  private recognitionCallbacks: RecognitionCallbacks | null = null;
  private isRecognitionActive: boolean = false;
  private isSpeaking: boolean = false;
  private currentUtterance: SpeechSynthesisUtterance | null = null;
  private isIntentionalAbort: boolean = false;
  private autoListenEnabled: boolean = true;
  private restartTimeout: ReturnType<typeof setTimeout> | null = null;
  private bargeInGraceTimeout: ReturnType<typeof setTimeout> | null = null;

  // Barge-in & Echo-Protection state (default: OFF to prevent speaker/Bluetooth echo cutoffs)
  private allowBargeIn: boolean = false;
  private speechStartedAt: number = 0;
  private postSpeechIgnoreUntil: number = 0;
  private currentSpokenText: string = '';
  private recentSpokenText: string = '';
  private recentSpokenUntil: number = 0;

  // Echo-cancelled microphone stream & RMS volume analyser
  private micStream: MediaStream | null = null;
  private audioContext: AudioContext | null = null;
  private analyserNode: AnalyserNode | null = null;
  private analyserData: Float32Array<ArrayBuffer> | null = null;
  private volumePollInterval: ReturnType<typeof setInterval> | null = null;
  private currentMicRms: number = 0;
  private ttsEchoBaselineRms: number = 0.015;
  private sustainedLoudStartAt: number | null = null;
  private lastLoudSampleAt: number = 0;
  private pendingBargeInText: string = '';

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
  }

  public setAllowBargeIn(enabled: boolean): void {
    this.allowBargeIn = Boolean(enabled);
    if (!this.allowBargeIn && this.isSpeakingAudio()) {
      // Immediately pause recognition if barge-in was switched off mid-playback
      if (this.bargeInGraceTimeout) {
        clearTimeout(this.bargeInGraceTimeout);
        this.bargeInGraceTimeout = null;
      }
      this.sustainedLoudStartAt = null;
      this.pendingBargeInText = '';
      this.abortListening();
    }
  }

  public getAllowBargeIn(): boolean {
    return this.allowBargeIn;
  }

  public getCurrentMicVolume(): number {
    return this.currentMicRms;
  }

  public getOutputBaselineVolume(): number {
    return this.ttsEchoBaselineRms;
  }

  public getMsSinceSpeechStart(): number {
    return this.speechStartedAt > 0 ? Math.max(0, Date.now() - this.speechStartedAt) : 0;
  }

  /**
   * Opens the microphone with browser hardware echo cancellation, noise suppression,
   * and auto gain control, and monitors live RMS volume for robust barge-in detection.
   */
  public async initEchoCancelledMic(): Promise<boolean> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      return false;
    }

    if (this.micStream && this.micStream.active) {
      if (this.audioContext && this.audioContext.state === 'suspended') {
        this.audioContext.resume().catch(() => {});
      }
      return true;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });

      this.micStream = stream;

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx();
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0.2;
        source.connect(analyser);

        this.audioContext = ctx;
        this.analyserNode = analyser;
        this.analyserData = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));

        this.startVolumeMonitor();
      }

      console.info('[Mikrofon] Echo-Unterdrückung aktiv (echoCancellation, noiseSuppression, autoGainControl).');
      return true;
    } catch (err) {
      console.warn('[Mikrofon] getUserMedia mit Echo-Unterdrückung nicht verfügbar:', err);
      return false;
    }
  }

  public releaseMicMonitor(): void {
    if (this.volumePollInterval) {
      clearInterval(this.volumePollInterval);
      this.volumePollInterval = null;
    }
    if (this.micStream) {
      this.micStream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // ignore
        }
      });
      this.micStream = null;
    }
    if (this.audioContext) {
      this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }
    this.analyserNode = null;
    this.analyserData = null;
    this.currentMicRms = 0;
    this.sustainedLoudStartAt = null;
    this.pendingBargeInText = '';
  }

  private startVolumeMonitor(): void {
    if (this.volumePollInterval) {
      clearInterval(this.volumePollInterval);
    }

    this.volumePollInterval = setInterval(() => {
      if (!this.analyserNode || !this.analyserData) return;

      this.analyserNode.getFloatTimeDomainData(this.analyserData);
      let sumSquares = 0;
      for (let i = 0; i < this.analyserData.length; i++) {
        const sample = this.analyserData[i];
        sumSquares += sample * sample;
      }
      const rms = Math.sqrt(sumSquares / this.analyserData.length);
      this.currentMicRms = rms;

      if (!this.isSpeakingAudio()) {
        this.sustainedLoudStartAt = null;
        return;
      }

      const now = Date.now();
      const msSinceStart = now - this.speechStartedAt;

      // First 1.5s grace period: never interrupt, calibrate speaker echo baseline instead
      if (msSinceStart < BARGE_IN_GRACE_MS) {
        this.ttsEchoBaselineRms = Math.max(this.ttsEchoBaselineRms * 0.92, rms);
        this.sustainedLoudStartAt = null;
        return;
      }

      if (!this.allowBargeIn) {
        this.sustainedLoudStartAt = null;
        return;
      }

      // Dynamic volume threshold clearly above speaker/Bluetooth echo floor
      const volumeThreshold = Math.max(0.055, this.ttsEchoBaselineRms * 1.85 + 0.025);

      if (rms >= volumeThreshold) {
        if (this.sustainedLoudStartAt === null) {
          this.sustainedLoudStartAt = now;
        }
        this.lastLoudSampleAt = now;
        const sustainedMs = now - this.sustainedLoudStartAt;

        if (sustainedMs >= BARGE_IN_SUSTAINED_MS) {
          // If speech recognition already saw text that looks like TTS echo, suppress trigger
          if (this.pendingBargeInText && this.isLikelyTtsEcho(this.pendingBargeInText)) {
            console.info('[Barge-in Echo-Filter] Lautstärke-Trigger wegen Echo-Text ignoriert:', {
              recognizedText: this.pendingBargeInText,
              volume: Number(rms.toFixed(4)),
              outputBaselineVolume: Number(this.ttsEchoBaselineRms.toFixed(4)),
            });
            this.sustainedLoudStartAt = null;
            this.pendingBargeInText = '';
            return;
          }

          this.triggerVoiceBargeIn(
            'voice_sustained_volume',
            this.pendingBargeInText,
            rms,
            sustainedMs
          );
        }
      } else {
        if (
          this.sustainedLoudStartAt !== null &&
          now - this.lastLoudSampleAt > BARGE_IN_GAP_TOLERANCE_MS
        ) {
          this.sustainedLoudStartAt = null;
        }
        // Track gentle baseline drift while speaker plays without loud user voice
        this.ttsEchoBaselineRms = Math.max(0.01, this.ttsEchoBaselineRms * 0.95 + rms * 0.05);
      }
    }, 50);
  }

  private normalizeWords(text: string): string[] {
    return text
      .toLowerCase()
      .replace(/[^a-zäöüß0-9\s]/gi, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 2);
  }

  /**
   * Echo-Filter: returns true if recognized text contains words from the currently
   * (or very recently) spoken TTS sentence, preventing self-interruption from speakers/Bluetooth.
   */
  private isLikelyTtsEcho(recognizedText: string, includeRecentWindow = false): boolean {
    const cleanRecognized = recognizedText.trim();
    if (!cleanRecognized) return false;

    // Never filter out explicit German/English voice commands after playback
    if (!this.isSpeakingAudio() && this.detectVoiceCommand(cleanRecognized)) {
      return false;
    }

    const referenceText = this.currentSpokenText
      ? this.currentSpokenText
      : includeRecentWindow && Date.now() <= this.recentSpokenUntil
      ? this.recentSpokenText
      : '';

    if (!referenceText) return false;

    const spokenWords = new Set(this.normalizeWords(referenceText));
    if (spokenWords.size === 0) return false;

    const recognizedWords = this.normalizeWords(cleanRecognized);
    if (recognizedWords.length === 0) return false;

    const matchedWords = recognizedWords.filter((w) => spokenWords.has(w));
    const hasSignificantMatch = matchedWords.some((w) => w.length >= 3);
    const overlapRatio = matchedWords.length / recognizedWords.length;

    // During active playback: any significant word from the spoken TTS sentence indicates echo
    if (this.isSpeakingAudio()) {
      return hasSignificantMatch || overlapRatio >= 0.4;
    }

    // Right after playback ends: filter only high-overlap residual reverberation
    return overlapRatio >= 0.6 && matchedWords.length >= 2;
  }

  private triggerVoiceBargeIn(
    reason: 'voice_sustained_volume' | 'voice_transcript',
    recognizedText: string,
    volume: number,
    sustainedMs: number
  ): void {
    const details: BargeInDetails = {
      reason,
      recognizedText: recognizedText.trim() || '(kein Text erkannt)',
      volume: Number(volume.toFixed(4)),
      outputBaselineVolume: Number(this.ttsEchoBaselineRms.toFixed(4)),
      sustainedMs: Math.round(sustainedMs),
      msSinceSpeechStart: this.getMsSinceSpeechStart(),
      timestamp: new Date().toISOString(),
    };

    console.info('[Barge-in ausgelöst]', details);

    this.sustainedLoudStartAt = null;
    this.pendingBargeInText = '';
    this.cancelSpeech();
    this.recognitionCallbacks?.onBargeIn?.(details);
  }

  private markSpeechStarted(spokenText: string, sessionId: number): void {
    this.isSpeaking = true;
    this.speechStartedAt = Date.now();
    this.currentSpokenText = spokenText;
    this.ttsEchoBaselineRms = Math.max(0.015, this.currentMicRms);
    this.sustainedLoudStartAt = null;
    this.lastLoudSampleAt = 0;
    this.pendingBargeInText = '';

    // Always pause SpeechRecognition when audio output starts
    this.abortListening();

    if (this.bargeInGraceTimeout) {
      clearTimeout(this.bargeInGraceTimeout);
      this.bargeInGraceTimeout = null;
    }

    if (this.audioContext && this.audioContext.state === 'suspended') {
      this.audioContext.resume().catch(() => {});
    }

    // Only if user explicitly enabled "Unterbrechen erlauben": re-enable recognition after 1.5s grace period
    if (this.allowBargeIn && this.autoListenEnabled) {
      this.bargeInGraceTimeout = setTimeout(() => {
        if (
          sessionId === this.streamSessionId &&
          this.isSpeakingAudio() &&
          this.allowBargeIn &&
          this.autoListenEnabled
        ) {
          this.startListening(true);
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
    this.recentSpokenText = this.currentSpokenText;
    this.recentSpokenUntil = Date.now() + TRAILING_ECHO_WINDOW_MS;
    this.currentSpokenText = '';
    this.sustainedLoudStartAt = null;
    this.pendingBargeInText = '';
    this.postSpeechIgnoreUntil = Date.now() + POST_SPEECH_RESUME_MS;

    if (this.restartTimeout) clearTimeout(this.restartTimeout);
    if (resumeListening && this.autoListenEnabled) {
      this.restartTimeout = setTimeout(() => {
        if (!this.isSpeakingAudio() && this.autoListenEnabled) {
          this.startListening();
        }
      }, POST_SPEECH_RESUME_MS);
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

    const slowerMatch = /(sprich\s+langsamer|langsamer\s+bitte|langsamer|speak\s+slower|slow\s+down|a\s+bit\s+slower)/i;
    if (slowerMatch.test(text)) {
      return {
        command: 'slower',
        matchedPhrase: text.match(slowerMatch)![0],
        cleanTranscript: text.replace(slowerMatch, '').trim(),
      };
    }

    const fasterMatch = /(sprich\s+schneller|schneller\s+bitte|schneller|speak\s+faster|speed\s+up|a\s+bit\s+faster)/i;
    if (fasterMatch.test(text)) {
      return {
        command: 'faster',
        matchedPhrase: text.match(fasterMatch)![0],
        cleanTranscript: text.replace(fasterMatch, '').trim(),
      };
    }

    const repeatMatch = /(wiederhole\s+das|wiederholen|noch\s+einmal|sag\s+das\s+nochmal|repeat\s+that|say\s+again|repeat\s+please|one\s+more\s+time)/i;
    if (repeatMatch.test(text)) {
      return {
        command: 'repeat',
        matchedPhrase: text.match(repeatMatch)![0],
        cleanTranscript: text.replace(repeatMatch, '').trim(),
      };
    }

    const translateMatch = /(übersetze\s+das|was\s+heißt\s+das|auf\s+deutsch|translate\s+to\s+german|translate\s+that|translate\s+please)/i;
    if (translateMatch.test(text)) {
      return {
        command: 'translate',
        matchedPhrase: text.match(translateMatch)![0],
        cleanTranscript: text.replace(translateMatch, '').trim(),
      };
    }

    const topicMatch = /(neues\s+thema|thema\s+wechseln|anderes\s+thema|change\s+topic|switch\s+topic|next\s+topic)/i;
    if (topicMatch.test(text)) {
      return {
        command: 'new_topic',
        matchedPhrase: text.match(topicMatch)![0],
        cleanTranscript: text.replace(topicMatch, '').trim(),
      };
    }

    const finishMatch = /(fahrt\s+beenden|gespräch\s+beenden|training\s+beenden|stop\s+training|finish\s+session|end\s+conversation)/i;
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
    return (
      this.isSpeaking ||
      isNativePlaying ||
      (typeof window !== 'undefined' && Boolean(window.speechSynthesis?.speaking))
    );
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
      this.isRecognitionActive = true;
      this.isIntentionalAbort = false;
      this.recognitionCallbacks?.onStateChange(true);
    };

    // Never blind-interrupt on onspeechstart (causes instant speaker/Bluetooth echo cutoffs)
    this.recognition.onspeechstart = () => {
      if (this.isSpeakingAudio() || Date.now() < this.postSpeechIgnoreUntil) {
        return;
      }
    };

    this.recognition.onresult = (event: any) => {
      const now = Date.now();

      // Ignore any buffered/residual recognition input during the 300ms post-speech cooldown
      if (now < this.postSpeechIgnoreUntil) {
        return;
      }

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

      // While TTS is playing: strictly guard against echo
      if (this.isSpeakingAudio()) {
        if (!this.allowBargeIn) {
          return;
        }

        const msSinceStart = now - this.speechStartedAt;
        if (msSinceStart < BARGE_IN_GRACE_MS) {
          return;
        }

        if (this.isLikelyTtsEcho(combined)) {
          console.info('[Barge-in Echo-Filter] Erkannter TTS-Echo-Text ignoriert:', {
            recognizedText: combined,
            volume: Number(this.currentMicRms.toFixed(4)),
            msSinceSpeechStart: msSinceStart,
          });
          return;
        }

        this.pendingBargeInText = combined;

        // Require sustained user speech (>= 700ms) AND volume clearly above output baseline
        const volumeThreshold = Math.max(0.055, this.ttsEchoBaselineRms * 1.85 + 0.025);
        const sustainedMs =
          this.sustainedLoudStartAt !== null ? now - this.sustainedLoudStartAt : 0;

        if (sustainedMs >= BARGE_IN_SUSTAINED_MS && this.currentMicRms >= volumeThreshold) {
          this.triggerVoiceBargeIn('voice_transcript', combined, this.currentMicRms, sustainedMs);
          if (interim) this.recognitionCallbacks?.onInterim(interim);
          if (final) this.recognitionCallbacks?.onFinal(final.trim());
        }
        return;
      }

      // Filter trailing room/Bluetooth reverberation right after playback ends
      if (this.isLikelyTtsEcho(combined, true)) {
        console.info('[Echo-Filter] Nachhall-Text ignoriert:', {
          recognizedText: combined,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      if (interim) {
        this.recognitionCallbacks?.onInterim(interim);
      }
      if (final) {
        this.recognitionCallbacks?.onFinal(final.trim());
      }
    };

    this.recognition.onerror = (event: any) => {
      if (this.isIntentionalAbort || event.error === 'aborted') {
        return;
      }
      if (event.error === 'no-speech') {
        return;
      }
      console.warn('Speech recognition event error:', event.error);
      this.recognitionCallbacks?.onError(event.error);
    };

    this.recognition.onend = () => {
      this.isRecognitionActive = false;
      this.recognitionCallbacks?.onStateChange(false);

      if (!this.isIntentionalAbort && this.autoListenEnabled && !this.isSpeakingAudio()) {
        if (this.restartTimeout) clearTimeout(this.restartTimeout);
        this.restartTimeout = setTimeout(() => {
          if (!this.isSpeakingAudio() && this.autoListenEnabled) {
            this.startListening();
          }
        }, POST_SPEECH_RESUME_MS);
      }
    };
  }

  public startListening(force = false): void {
    if (this.isSpeakingAudio() && (!force || !this.allowBargeIn)) {
      return;
    }
    if (this.recognition && !this.isRecognitionActive) {
      try {
        this.isIntentionalAbort = false;
        this.recognition.start();
      } catch {
        // Recognition might already be transitioning
      }
    }
  }

  public abortListening(): void {
    if (this.restartTimeout) {
      clearTimeout(this.restartTimeout);
      this.restartTimeout = null;
    }
    if (this.recognition && this.isRecognitionActive) {
      this.isIntentionalAbort = true;
      try {
        this.recognition.abort();
      } catch {
        try {
          this.recognition.stop();
        } catch {
          // Ignore
        }
      }
      this.isRecognitionActive = false;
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
    this.sustainedLoudStartAt = null;
    this.pendingBargeInText = '';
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
   * Pauses SpeechRecognition during playback and resumes ~300ms after audio ends
   * (or after 1.5s grace period with sustained volume + echo filter when allowBargeIn is enabled).
   */
  public async speakNatural(text: string, options: NaturalSpeakOptions = {}): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) {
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
