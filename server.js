require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const qrcode = require('qrcode');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');

// Resolve Chrome executable path — works on Render.com free tier
function getChromePath() {
  if (process.env.PUPPETEER_EXECUTABLE_PATH) return process.env.PUPPETEER_EXECUTABLE_PATH;
  try {
    // Use puppeteer package (in our dependencies) to find downloaded Chrome
    return require('puppeteer').executablePath();
  } catch (e) {
    console.warn('[Chrome] Could not resolve via puppeteer.executablePath():', e.message);
    return undefined;
  }
}
const CHROME_PATH = getChromePath();
console.log('[Chrome] executablePath:', CHROME_PATH || '(puppeteer default)');

const app = express();
const PORT = process.env.PORT || 3000;
const APP_PASSWORD = process.env.APP_PASSWORD || 'admin123';

// ─── State ────────────────────────────────────────────────────────────────────
let currentQR = null;
let clientReady = false;
let clientStatus = 'initializing'; // initializing | qr | ready | disconnected

// ─── WhatsApp Client ──────────────────────────────────────────────────────────
const client = new Client({
  authStrategy: new LocalAuth({ dataPath: '/opt/render/project/src/.wwebjs_auth' }),
  puppeteer: {
    headless: true,
    executablePath: CHROME_PATH,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-accelerated-2d-canvas',
      '--no-first-run',
      '--no-zygote',
      '--single-process',
      '--disable-gpu',
    ],
  },
});

client.on('qr', async (qr) => {
  console.log('[WhatsApp] QR code received');
  clientStatus = 'qr';
  clientReady = false;
  try {
    currentQR = await qrcode.toDataURL(qr);
  } catch (err) {
    console.error('[WhatsApp] Failed to generate QR data URL:', err);
  }
});

client.on('ready', () => {
  console.log('[WhatsApp] Client is ready!');
  clientReady = true;
  clientStatus = 'ready';
  currentQR = null;
});

client.on('authenticated', () => {
  console.log('[WhatsApp] Authenticated');
  clientStatus = 'authenticated';
});

client.on('auth_failure', (msg) => {
  console.error('[WhatsApp] Auth failure:', msg);
  clientStatus = 'auth_failure';
  clientReady = false;
});

client.on('disconnected', (reason) => {
  console.log('[WhatsApp] Disconnected:', reason);
  clientStatus = 'disconnected';
  clientReady = false;
  currentQR = null;
  // Attempt reconnect after 5 seconds
  setTimeout(() => {
    console.log('[WhatsApp] Attempting to reinitialize...');
    client.initialize().catch(console.error);
  }, 5000);
});

console.log('[WhatsApp] Initializing client...');
client.initialize().catch((err) => {
  console.error('[WhatsApp] Initialization error:', err);
  clientStatus = 'error';
});

// ─── Middleware ───────────────────────────────────────────────────────────────
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'x-app-password'],
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// File upload — store to /tmp
const upload = multer({
  dest: '/tmp/uploads/',
  limits: { fileSize: 64 * 1024 * 1024 }, // 64 MB
});

// ─── Auth Middleware ──────────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  const password = req.headers['x-app-password'];
  if (!password || password !== APP_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized: invalid password' });
  }
  next();
}

// ─── Routes ───────────────────────────────────────────────────────────────────

// Health check — no auth
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', ready: clientReady, waStatus: clientStatus });
});

// QR code — no auth (needed before login)
app.get('/api/qr', (req, res) => {
  if (clientReady) {
    return res.json({ connected: true, qr: null });
  }
  if (!currentQR) {
    return res.json({ connected: false, qr: null, message: 'QR not yet generated, please wait...' });
  }
  res.json({ connected: false, qr: currentQR });
});

// WhatsApp status — auth required
app.get('/api/status', requireAuth, (req, res) => {
  res.json({
    status: clientStatus,
    ready: clientReady,
    hasQR: !!currentQR,
  });
});

// List all chats — auth required
app.get('/api/chats', requireAuth, async (req, res) => {
  if (!clientReady) {
    return res.status(503).json({ error: 'WhatsApp not connected yet' });
  }
  try {
    const chats = await client.getChats();
    const chatList = chats.map((c) => ({
      id: c.id._serialized,
      name: c.name || c.id.user,
      isGroup: c.isGroup,
    }));
    // Sort: groups first, then alphabetical
    chatList.sort((a, b) => {
      if (a.isGroup !== b.isGroup) return a.isGroup ? -1 : 1;
      return (a.name || '').localeCompare(b.name || '');
    });
    res.json({ chats: chatList });
  } catch (err) {
    console.error('[API] /api/chats error:', err);
    res.status(500).json({ error: 'Failed to fetch chats', details: err.message });
  }
});

// Send text message — auth required
app.post('/api/send', requireAuth, async (req, res) => {
  if (!clientReady) {
    return res.status(503).json({ error: 'WhatsApp not connected yet' });
  }
  const { chatId, message } = req.body;
  if (!chatId || !message) {
    return res.status(400).json({ error: 'chatId and message are required' });
  }
  try {
    await client.sendMessage(chatId, message);
    res.json({ success: true, message: 'Message sent successfully' });
  } catch (err) {
    console.error('[API] /api/send error:', err);
    res.status(500).json({ error: 'Failed to send message', details: err.message });
  }
});

// Send file — auth required
app.post('/api/send-file', requireAuth, upload.single('file'), async (req, res) => {
  if (!clientReady) {
    return res.status(503).json({ error: 'WhatsApp not connected yet' });
  }
  const { chatId, caption } = req.body;
  if (!chatId) {
    return res.status(400).json({ error: 'chatId is required' });
  }
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }

  const filePath = req.file.path;
  const originalName = req.file.originalname;
  const mimeType = req.file.mimetype;

  try {
    const media = MessageMedia.fromFilePath(filePath);
    // Override filename to original name
    media.filename = originalName;

    await client.sendMessage(chatId, media, {
      caption: caption || '',
      sendMediaAsDocument: shouldSendAsDocument(mimeType),
    });

    res.json({ success: true, message: `File "${originalName}" sent successfully` });
  } catch (err) {
    console.error('[API] /api/send-file error:', err);
    res.status(500).json({ error: 'Failed to send file', details: err.message });
  } finally {
    // Cleanup temp file
    fs.unlink(filePath, (e) => { if (e) console.warn('Could not delete temp file:', e.message); });
  }
});

// Determine whether to send as document (preserves filename)
function shouldSendAsDocument(mimeType) {
  const documentTypes = [
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-powerpoint',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'text/plain',
    'text/csv',
    'application/zip',
    'application/x-rar-compressed',
  ];
  return documentTypes.includes(mimeType);
}

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'Route not found' });
});

// Error handler
app.use((err, req, res, next) => {
  console.error('[Express] Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error', details: err.message });
});

// ─── Start Server ─────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`[Server] Running on port ${PORT}`);
  console.log(`[Server] Health check: http://localhost:${PORT}/api/health`);
  if (!process.env.APP_PASSWORD) {
    console.warn('[Server] WARNING: APP_PASSWORD not set, using default "admin123"');
  }
});
