import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import {
  GeminiServiceError,
  processChat,
  processChatStream,
  processEvaluation,
  synthesizeSpeech,
  synthesizeSpeechStream,
} from './src/server/geminiService.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = express();
  const port = parseInt(process.env.PORT || '3000', 10);
  const isDev = process.env.NODE_ENV !== 'production';

  app.use(express.json({ limit: '1mb' }));

  app.use('/api', (_req, res, next) => {
    res.setHeader('X-DriveEnglish-Backend', 'express');
    next();
  });

  const buildErrorPayload = (error: any, fallbackEndpoint: string) => {
    const status = error instanceof GeminiServiceError ? error.status : 500;
    const code = error instanceof GeminiServiceError ? error.code : 'UNKNOWN';
    const retryable = error instanceof GeminiServiceError ? error.retryable : true;
    const attempts = error instanceof GeminiServiceError ? error.attempts : undefined;
    const modelsCalled = error instanceof GeminiServiceError ? error.modelsCalled : undefined;
    const endpoint = error instanceof GeminiServiceError ? error.endpoint : fallbackEndpoint;
    const errorSource = error instanceof GeminiServiceError ? error.errorSource : 'server';
    const requestUrl = error instanceof GeminiServiceError ? error.requestUrl : undefined;
    const httpMethod = error instanceof GeminiServiceError ? error.httpMethod : 'POST';
    const rawErrorBody = error instanceof GeminiServiceError ? error.rawErrorBody : String(error?.message || '');
    const message = error?.message || 'Modell vorübergehend ausgelastet – erneut versuchen';

    return {
      error: message,
      message,
      status,
      code,
      retryable,
      attempts,
      modelsCalled,
      endpoint,
      errorSource,
      requestUrl,
      httpMethod,
      rawErrorBody,
    };
  };

  // API Endpoints
  app.get('/api/version', (_req, res) => {
    res.json({
      version: '1.1.0',
      buildTime: new Date().toISOString(),
      name: 'DriveEnglish Car Mode',
    });
  });

  // Low-latency SSE streaming chat endpoint
  app.post('/api/chat/stream', async (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const controller = new AbortController();
    let closed = false;

    res.on('close', () => {
      if (!res.writableEnded) {
        closed = true;
        controller.abort();
      }
    });

    const sendEvent = (eventName: string, data: unknown) => {
      if (closed || res.writableEnded) return;
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    try {
      const result = await processChatStream(
        req.body,
        {
          onStatus: (status) => sendEvent('status', status),
          onDelta: (text) => sendEvent('delta', { text }),
        },
        controller.signal
      );
      sendEvent('done', result);
    } catch (error: any) {
      if (!closed && error?.code !== 'ABORTED') {
        sendEvent('error', buildErrorPayload(error, 'REST (Interactions API) → /api/chat/stream'));
      }
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // Native Gemini TTS endpoint (supports both low-latency SSE PCM stream and unary WAV JSON)
  app.post('/api/tts', async (req, res) => {
    const controller = new AbortController();
    let closed = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        closed = true;
        controller.abort();
      }
    });

    if (req.body?.stream) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const sendEvent = (eventName: string, data: unknown) => {
        if (closed || res.writableEnded) return;
        res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      try {
        const meta = await synthesizeSpeechStream(
          req.body,
          (pcmBase64) => sendEvent('audio', { pcmBase64, sampleRate: 24000 }),
          controller.signal
        );
        sendEvent('done', meta);
      } catch (error: any) {
        if (!closed && error?.code !== 'ABORTED') {
          sendEvent('error', buildErrorPayload(error, 'REST (Interactions API v1beta) → /api/tts'));
        }
      } finally {
        if (!res.writableEnded) {
          res.end();
        }
      }
      return;
    }

    try {
      const result = await synthesizeSpeech(req.body, controller.signal);
      res.json(result);
    } catch (error: any) {
      if (res.writableEnded) return;
      const payload = buildErrorPayload(error, 'REST (Interactions API v1beta) → /api/tts');
      res.status(payload.status).json(payload);
    }
  });

  // Standard JSON chat endpoint (fallback / compatibility)
  app.post('/api/chat', async (req, res) => {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const result = await processChat(req.body, controller.signal);
      res.json(result);
    } catch (error: any) {
      if (res.writableEnded) return;
      const payload = buildErrorPayload(error, 'REST (Interactions API) → /api/chat');
      res.status(payload.status).json(payload);
    }
  });

  // Post-drive session evaluation endpoint
  app.post('/api/evaluate', async (req, res) => {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const result = await processEvaluation(req.body, controller.signal);
      res.json(result);
    } catch (error: any) {
      if (res.writableEnded) return;
      const payload = buildErrorPayload(error, 'REST (Interactions API) → /api/evaluate');
      res.status(payload.status).json(payload);
    }
  });

  // Explicit JSON 404 for any unmatched /api/* path so server routing errors are clearly identified
  app.use('/api', (req, res) => {
    const requestUrl = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
    const payload = {
      error: `Route auf eigenem Server nicht gefunden: ${req.method} ${req.originalUrl}`,
      message: `Route auf eigenem Server nicht gefunden: ${req.method} ${req.originalUrl}`,
      status: 404,
      code: 'NOT_FOUND',
      retryable: false,
      errorSource: 'server',
      requestUrl,
      httpMethod: req.method,
      endpoint: `Eigener Server → ${req.originalUrl}`,
      rawErrorBody: `Cannot ${req.method} ${req.originalUrl}`,
    };
    console.error('[DriveEnglish Backend 404]', payload);
    res.status(404).json(payload);
  });

  if (isDev) {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        watch: null,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`DriveEnglish server running on http://0.0.0.0:${port}`);
  });
}

startServer();
