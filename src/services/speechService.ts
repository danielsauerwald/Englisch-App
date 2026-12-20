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

export interface RecognitionCallbacks {
  onInterim: (text: string) => void;
  onFinal: (text: string) => void;
  onStateChange: (isListening: boolean) => void;
  onError: (error: string) => void;
  onBargeIn?: () => void;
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

class SpeechService {
  private recognition: any = null;
  private recognitionCallbacks: RecognitionCallbacks | null = null;
  private isRecognitionActive: boolean = false;
  private isSpeaking: boolean = false;
  private currentUtterance: SpeechSynthesisUtterance | null = null;
  private isIntentionalAbort: boolean = false;
  private autoListenEnabled: boolean = true;
  private restartTimeout: ReturnType<typeof setTimeout> | null = null;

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
    return typeof window !== 'undefined' && Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
  }

  public isSpeechSynthesisSupported(): boolean {
    return typeof window !== 'undefined' && 'speechSynthesis' in window;
  }

  public isReady(): boolean {
    return this.isAudioReady;
  }

  public setAutoListen(enabled: boolean) {
    this.autoListenEnabled = enabled;
  }

  /**
   * Ensures TTS voices are loaded before streaming chunks start playing.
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
        // Flush any streaming chunks buffered while audio was initializing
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
    const isNativePlaying = Boolean(this.activeAudio && !this.activeAudio.paused && !this.activeAudio.ended);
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

    // Tear down any previous instance cleanly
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

    // Barge-in: immediately cancel AI speech & stream queue if user starts speaking
    this.recognition.onspeechstart = () => {
      if (this.isSpeakingAudio()) {
        this.cancelSpeech();
        this.recognitionCallbacks?.onBargeIn?.();
      }
    };

    this.recognition.onresult = (event: any) => {
      if (this.isSpeakingAudio()) {
        this.cancelSpeech();
        this.recognitionCallbacks?.onBargeIn?.();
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
      // Auto-restart if listening should stay active
      if (!this.isIntentionalAbort && this.autoListenEnabled && !this.isSpeakingAudio()) {
        if (this.restartTimeout) clearTimeout(this.restartTimeout);
        this.restartTimeout = setTimeout(() => {
          this.startListening();
        }, 300);
      }
    };
  }

  public startListening(force = false): void {
    if (this.isSpeaking && !force) {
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

    this.cleanupActiveAudio();

    if (this.isSpeechSynthesisSupported()) {
      window.speechSynthesis.cancel();
      this.currentUtterance = null;
    }
    this.isSpeaking = false;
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

  /**
   * Begins a streaming playback session. Chunks are buffered until ensureAudioReady()
   * has reached Ready-State, then played sequentially without cutting off mid-sentence.
   */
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

  /**
   * Enqueues a streamed sentence chunk. Plays only once Audio Ready-State is achieved.
   */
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

    // Only play once Ready-State is confirmed
    if (this.isAudioReady && !this.isSpeaking) {
      this.drainNextChunk(sessionId);
    }
  }

  /**
   * Signals that no more streamed text chunks will arrive for this turn.
   */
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
    onEnd?.();

    if (this.restartTimeout) clearTimeout(this.restartTimeout);
    this.restartTimeout = setTimeout(() => {
      if (!this.isSpeaking && this.autoListenEnabled) {
        this.startListening();
      }
    }, 350);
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

    // Abort mic right before the first spoken chunk of this turn begins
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
      this.isSpeaking = true;
      if (!this.hasNotifiedStreamStart) {
        this.hasNotifiedStreamStart = true;
        this.onStreamPlaybackStart?.();

        // Allow hands-free barge-in shortly after TTS begins
        if (this.restartTimeout) clearTimeout(this.restartTimeout);
        this.restartTimeout = setTimeout(() => {
          if (sessionId === this.streamSessionId && this.isSpeaking && this.autoListenEnabled) {
            this.startListening(true);
          }
        }, 350);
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
   * Single-shot speak for voice commands, translations, and vocabulary playback.
   */
  public speak(text: string, options: SpeakOptions = {}): void {
    if (!this.isSpeechSynthesisSupported()) {
      options.onEnd?.();
      return;
    }

    const runSpeak = () => {
      this.abortListening();
      this.cancelSpeech();

      const utterance = new SpeechSynthesisUtterance(text);
      this.currentUtterance = utterance;
      utterance.rate = Math.max(0.6, Math.min(1.4, options.rate ?? 1.0));
      utterance.pitch = 1.0;
      utterance.lang = options.lang || 'en-US';

      const voice = this.pickVoice(options.voiceURI, utterance.lang);
      if (voice) utterance.voice = voice;

      utterance.onstart = () => {
        this.isSpeaking = true;
        options.onStart?.();

        if (this.restartTimeout) clearTimeout(this.restartTimeout);
        this.restartTimeout = setTimeout(() => {
          if (this.isSpeaking && this.autoListenEnabled) {
            this.startListening(true);
          }
        }, 350);
      };

      const done = (isErr = false, err?: any) => {
        this.isSpeaking = false;
        this.currentUtterance = null;
        if (isErr) {
          options.onError?.(err);
        } else {
          options.onEnd?.();
        }

        if (this.restartTimeout) clearTimeout(this.restartTimeout);
        this.restartTimeout = setTimeout(() => {
          if (!this.isSpeaking && this.autoListenEnabled) {
            this.startListening();
          }
        }, 350);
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
   * Falls back silently to browser speechSynthesis ONLY if Gemini audio is unavailable.
   */
  public async speakNatural(text: string, options: NaturalSpeakOptions = {}): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) {
      options.onEnd?.();
      return;
    }

    this.abortListening();
    this.cancelSpeech();
    const mySessionId = this.streamSessionId;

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
      // Preserve natural voice pitch while applying user speed preference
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
          this.isSpeaking = false;
          if (isErr) {
            options.onError?.(err);
          } else {
            options.onEnd?.();
          }

          if (this.restartTimeout) clearTimeout(this.restartTimeout);
          this.restartTimeout = setTimeout(() => {
            if (!this.isSpeaking && this.autoListenEnabled) {
              this.startListening();
            }
          }, 350);
          resolve();
        };

        audio.onplay = () => {
          if (mySessionId !== this.streamSessionId) return;
          this.isSpeaking = true;
          options.onStart?.();

          // Re-enable mic shortly after playback begins for hands-free barge-in
          if (this.restartTimeout) clearTimeout(this.restartTimeout);
          this.restartTimeout = setTimeout(() => {
            if (mySessionId === this.streamSessionId && this.isSpeaking && this.autoListenEnabled) {
              this.startListening(true);
            }
          }, 400);
        };

        audio.onended = () => finish(false);
        audio.onerror = (e) => finish(true, e);

        audio.play().catch((playErr) => {
          console.warn('Native audio play() blocked/failed:', playErr);
          finish(true, playErr);
        });
      });
    } catch (err: any) {
      if (mySessionId !== this.streamSessionId || controller.signal.aborted || err?.code === 'ABORTED') {
        return;
      }
      console.warn('Gemini native TTS unavailable, using silent browser fallback:', err?.status || err?.code);
      if (options.allowBrowserFallback !== false && this.isSpeechSynthesisSupported()) {
        this.speak(trimmed, options);
      } else {
        this.isSpeaking = false;
        options.onEnd?.();
      }
    }
  }
}

export const speechService = new SpeechService();
