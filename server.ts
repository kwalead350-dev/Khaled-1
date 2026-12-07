import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  containsOffensiveLanguage,
  isIgnoredModelOutput,
  normalizePhoneToWhatsAppJid,
  sanitizeMessageInput,
  validateAutoReplySettings,
  validateKeepAliveConfig,
  type AutoReplySettings,
  type KeepAliveConfig,
} from './src/utils/autoReplyRules.ts';
import {
  extractErrorStatus,
  generateHumanAutoReply,
  getGeminiClient,
  sanitizeHistory,
} from './src/services/geminiReply.ts';
import { whatsappManager } from './src/whatsapp/whatsappManager.ts';
import { buildProjectZipBuffer } from './src/utils/projectExport.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '64kb' }));

  app.get('/api/health', (_req, res) => {
    const waState = whatsappManager.getState();
    res.json({
      ok: true,
      whatsappStatus: waState.status,
      keepAliveEnabled: waState.keepAlive.enabled,
    });
  });

  app.get('/api/whatsapp/status', (_req, res) => {
    res.json(whatsappManager.getState());
  });

  app.get('/api/export-project', async (_req, res) => {
    try {
      const zipBuffer = await buildProjectZipBuffer(__dirname);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        'attachment; filename="raddad-whatsapp-bot.zip"',
      );
      res.setHeader('Cache-Control', 'no-store');
      res.send(zipBuffer);
    } catch (error) {
      console.error(
        'Project export failed:',
        error instanceof Error ? error.message : error,
      );
      res.status(500).json({ error: 'تعذر تجهيز ملفات المشروع للتحميل.' });
    }
  });

  app.post('/api/whatsapp/connect', async (_req, res) => {
    const state = await whatsappManager.connect();
    res.json(state);
  });

  app.post('/api/whatsapp/disconnect', async (req, res) => {
    const body = req.body as { clearSession?: unknown } | undefined;
    const clearSession = body?.clearSession === true;
    const state = await whatsappManager.disconnect(clearSession);
    res.json(state);
  });

  app.put('/api/whatsapp/settings', (req, res) => {
    const body = req.body as Partial<AutoReplySettings> | undefined;
    const updated = whatsappManager.updateSettings(body ?? {});
    res.json({ settings: updated });
  });

  app.put('/api/whatsapp/keepalive', (req, res) => {
    const body = req.body as Partial<KeepAliveConfig> | undefined;
    if (body?.targetPhone !== undefined) {
      const phoneCheck = normalizePhoneToWhatsAppJid(body.targetPhone);
      if (!phoneCheck.valid) {
        res.status(400).json({ error: phoneCheck.error ?? 'رقم الهاتف غير صالح.' });
        return;
      }
    }
    const validated = validateKeepAliveConfig({
      ...whatsappManager.getState().keepAlive,
      ...(body ?? {}),
    });
    const updated = whatsappManager.updateKeepAlive(validated);
    res.json({ keepAlive: updated });
  });

  app.post('/api/whatsapp/keepalive-now', async (_req, res) => {
    const result = await whatsappManager.sendKeepAliveNow();
    if (!result.ok) {
      res.status(400).json({ error: result.error, keepAlive: result.state });
      return;
    }
    res.json({ ok: true, keepAlive: result.state });
  });

  app.post('/api/auto-reply', async (req, res) => {
    const body = req.body as {
      message?: unknown;
      history?: unknown;
      settings?: Partial<AutoReplySettings>;
    };

    const sanitized = sanitizeMessageInput(body?.message);
    if (!sanitized.valid) {
      res.status(400).json({ error: sanitized.error ?? 'الرسالة غير صالحة.' });
      return;
    }

    const settings = validateAutoReplySettings(body?.settings);
    if (!settings.enabled) {
      res.status(409).json({ error: 'الرد التلقائي متوقف حالياً.' });
      return;
    }

    if (settings.ignoreOffensiveMessages && containsOffensiveLanguage(sanitized.text)) {
      res.json({
        ignored: true,
        reason: 'تم تجاهل الرسالة تلقائياً لاحتوائها على كلام غير لائق.',
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error: 'خدمة الرد الذكي غير متصلة بمفتاح التشغيل حالياً. يرجى ضبط GEMINI_API_KEY في الإعدادات.',
      });
      return;
    }

    const history = sanitizeHistory(body?.history);

    try {
      const reply = await generateHumanAutoReply(ai, sanitized.text, history, settings);
      if (settings.ignoreOffensiveMessages && isIgnoredModelOutput(reply)) {
        res.json({
          ignored: true,
          reason: 'تم تجاهل الرسالة تلقائياً لعدم لياقة محتواها.',
          timestamp: new Date().toISOString(),
        });
        return;
      }

      res.json({
        reply,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      const status = extractErrorStatus(error);
      const message = error instanceof Error ? error.message : String(error);
      console.error('Auto-reply generation failed:', status ?? '', message);

      if (
        status === 403 ||
        status === 400 ||
        message.includes('PERMISSION_DENIED') ||
        message.includes('API_KEY_INVALID')
      ) {
        res.status(502).json({
          error: 'تعذر التحقق من مفتاح الخدمة في الإعدادات. يرجى مراجعة المفتاح ثم المحاولة مرة أخرى.',
        });
        return;
      }

      if (status === 429 || message.includes('RESOURCE_EXHAUSTED') || message.includes('429')) {
        res.status(429).json({
          error: 'تم تجاوز حد الطلبات مؤقتاً، جرب مرة أخرى بعد لحظات.',
        });
        return;
      }

      res.status(502).json({
        error: 'حدث تعثر مؤقت أثناء توليد الرد التلقائي. حاول مرة أخرى.',
      });
    }
  });

  const distDir = path.resolve(__dirname, 'dist');
  const hasBuiltDist = fs.existsSync(path.join(distDir, 'index.html'));
  const useViteDev =
    process.env.NODE_ENV !== 'production' &&
    (!hasBuiltDist || process.env.npm_lifecycle_event === 'dev');

  if (useViteDev) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  whatsappManager.init();

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
