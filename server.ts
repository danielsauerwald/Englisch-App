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
} from './src/server/geminiService.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = express();
  const port = parseInt(process.env.PORT || '3000', 10);
  const isDev = process.env.NODE_ENV !== 'production';

  app.use(express.json({ limit: '1mb' }));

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
        const status = error instanceof GeminiServiceError ? error.status : 500;
        const code = error instanceof GeminiServiceError ? error.code : 'UNKNOWN';
        const retryable = error instanceof GeminiServiceError ? error.retryable : true;
        const attempts = error instanceof GeminiServiceError ? error.attempts : undefined;
        const modelsCalled = error instanceof GeminiServiceError ? error.modelsCalled : undefined;
        const endpoint = error instanceof GeminiServiceError ? error.endpoint : 'REST (Interactions API) → /api/chat/stream';
        sendEvent('error', {
          status,
          code,
          retryable,
          attempts,
          modelsCalled,
          endpoint,
          message: error?.message || 'Modell vorübergehend ausgelastet – erneut versuchen',
        });
      }
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // Native Gemini TTS endpoint (natural voice output via v1beta Interactions API)
  app.post('/api/tts', async (req, res) => {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const result = await synthesizeSpeech(req.body, controller.signal);
      res.json(result);
    } catch (error: any) {
      if (res.writableEnded) return;
      const status = error instanceof GeminiServiceError ? error.status : 500;
      const code = error instanceof GeminiServiceError ? error.code : 'UNKNOWN';
      const retryable = error instanceof GeminiServiceError ? error.retryable : true;
      const attempts = error instanceof GeminiServiceError ? error.attempts : undefined;
      const modelsCalled = error instanceof GeminiServiceError ? error.modelsCalled : undefined;
      const endpoint = error instanceof GeminiServiceError ? error.endpoint : 'REST (Interactions API v1beta) → /api/tts';
      res.status(status).json({
        error: error?.message || 'Modell vorübergehend ausgelastet – erneut versuchen',
        status,
        code,
        retryable,
        attempts,
        modelsCalled,
        endpoint,
      });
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
      const status = error instanceof GeminiServiceError ? error.status : 500;
      const code = error instanceof GeminiServiceError ? error.code : 'UNKNOWN';
      const retryable = error instanceof GeminiServiceError ? error.retryable : true;
      const attempts = error instanceof GeminiServiceError ? error.attempts : undefined;
      const modelsCalled = error instanceof GeminiServiceError ? error.modelsCalled : undefined;
      const endpoint = error instanceof GeminiServiceError ? error.endpoint : 'REST (Interactions API) → /api/chat';
      res.status(status).json({
        error: error?.message || 'Modell vorübergehend ausgelastet – erneut versuchen',
        status,
        code,
        retryable,
        attempts,
        modelsCalled,
        endpoint,
      });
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
      const status = error instanceof GeminiServiceError ? error.status : 500;
      const code = error instanceof GeminiServiceError ? error.code : 'UNKNOWN';
      const retryable = error instanceof GeminiServiceError ? error.retryable : true;
      const attempts = error instanceof GeminiServiceError ? error.attempts : undefined;
      const modelsCalled = error instanceof GeminiServiceError ? error.modelsCalled : undefined;
      const endpoint = error instanceof GeminiServiceError ? error.endpoint : 'REST (Interactions API) → /api/evaluate';
      res.status(status).json({
        error: error?.message || 'Modell vorübergehend ausgelastet – erneut versuchen',
        status,
        code,
        retryable,
        attempts,
        modelsCalled,
        endpoint,
      });
    }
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
