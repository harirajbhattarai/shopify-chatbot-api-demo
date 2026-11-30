import dotenv from 'dotenv';
dotenv.config();

import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { createClient } from '@supabase/supabase-js';
import OpenAI from 'openai';

const app = express();
const PORT = process.env.PORT || 3001;

const DEFAULT_ALLOWED_ORIGINS = [
  'http://localhost:3000',
  `http://localhost:${PORT}`,
  'http://localhost:5173',
  'http://127.0.0.1:3000',
  `http://127.0.0.1:${PORT}`,
  'http://127.0.0.1:5173',
];

const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
  : DEFAULT_ALLOWED_ORIGINS;

app.use(
  cors({
    origin(origin, callback) {
      // Allow non-browser server-to-server/health requests with no Origin header
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error('Origin not allowed by CORS'));
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-session-id', 'x-session-token'],
  })
);

app.use(express.json({ limit: '16kb' }));

// Signed session tokens protect GET /messages from unauthorized access (IDOR)
const SESSION_SIGNING_SECRET =
  process.env.SESSION_SIGNING_SECRET || crypto.randomBytes(32).toString('hex');

if (!process.env.SESSION_SIGNING_SECRET) {
  console.warn(
    '[security] SESSION_SIGNING_SECRET is not set; using an ephemeral secret for this process.'
  );
}

function signSessionId(sessionId) {
  return crypto
    .createHmac('sha256', SESSION_SIGNING_SECRET)
    .update(String(sessionId))
    .digest('hex');
}

function verifySessionToken(sessionId, token) {
  if (!sessionId || !token || typeof token !== 'string') return false;
  const expected = signSessionId(sessionId);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(token.trim(), 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

function readSessionToken(req) {
  const authHeader = req.get('Authorization') || '';
  return authHeader.startsWith('Bearer ')
    ? authHeader.slice(7)
    : req.get('x-session-token');
}

function isValidSessionId(value) {
  return (
    typeof value === 'string' &&
    value.length >= 12 &&
    value.length <= 128 &&
    /^[a-zA-Z0-9_-]+$/.test(value) &&
    value !== 'anonymous-session'
  );
}

// Simple zero-dependency sliding-window rate limiter per client IP
function createRateLimiter({ windowMs, maxRequests }) {
  const buckets = new Map();

  return (req, res, next) => {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    const cutoff = now - windowMs;

    let timestamps = buckets.get(ip) || [];
    timestamps = timestamps.filter((ts) => ts > cutoff);

    if (timestamps.length >= maxRequests) {
      const retryAfterSec = Math.ceil((timestamps[0] + windowMs - now) / 1000);
      res.set('Retry-After', String(Math.max(1, retryAfterSec)));
      return res.status(429).json({ error: 'Too many requests. Please try again shortly.' });
    }

    timestamps.push(now);
    buckets.set(ip, timestamps);

    // Periodic cleanup to avoid unbounded memory growth
    if (buckets.size > 5000) {
      for (const [key, list] of buckets.entries()) {
        if (list.length === 0 || list[list.length - 1] <= cutoff) {
          buckets.delete(key);
        }
      }
    }

    next();
  };
}

const chatRateLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 20 });
const messagesRateLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 60 });

const MAX_MESSAGE_LENGTH = 1000;

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

app.get('/', (req, res) => {
  res.json({ ok: true, message: 'Chatbot API is running' });
});

app.get('/demo', (req, res) => {
  res.sendFile(fileURLToPath(new URL('./widget.html', import.meta.url)));
});

app.post('/chat', chatRateLimiter, async (req, res) => {
  try {
    const rawQuestion = req.body?.message;
    const requestedSessionId = req.body?.sessionId || req.headers['x-session-id'];

    if (!rawQuestion || typeof rawQuestion !== 'string') {
      return res.status(400).json({ error: 'Message is required' });
    }

    const question = rawQuestion.trim();
    if (!question) {
      return res.status(400).json({ error: 'Message cannot be empty' });
    }
    if (question.length > MAX_MESSAGE_LENGTH) {
      return res
        .status(400)
        .json({ error: `Message must be ${MAX_MESSAGE_LENGTH} characters or fewer` });
    }

    if (
      requestedSessionId &&
      (!isValidSessionId(requestedSessionId) ||
        !verifySessionToken(requestedSessionId, readSessionToken(req)))
    ) {
      return res.status(401).json({ error: 'Unauthorized session access' });
    }

    const sessionId = requestedSessionId || `sess_${crypto.randomUUID()}`;
    const sessionToken = signSessionId(sessionId);

    const normalizedQuestion = question.toLowerCase();

    // 1. HUMAN TAKEOVER CHECK FIRST
    const { data: lastHuman, error: lastHumanError } = await supabase
      .from('chat_logs')
      .select('sender, created_at')
      .eq('session_id', sessionId)
      .eq('sender', 'human')
      .order('created_at', { ascending: false })
      .limit(1);

    if (lastHumanError) {
      console.error('Human takeover check error:', lastHumanError);
    }

    if (lastHuman && lastHuman.length > 0) {
      const answer =
        'A support agent has joined the chat. Please wait for a reply.';

      const { error: logError } = await supabase.from('chat_logs').insert([
        {
          session_id: String(sessionId),
          user_message: question,
          assistant_message: answer,
          matched_sources: [],
          confidence: 1.0,
          escalated: false,
          sender: 'bot',
        },
      ]);

      if (logError) {
        console.error('Takeover log insert error:', logError);
      }

      return res.json({
        answer,
        sources: [],
        sessionId,
        sessionToken,
      });
    }

    // 2. GREETING HANDLING
    const greetingMessages = [
      'hi',
      'hello',
      'hey',
      'hiya',
      'good morning',
      'good afternoon',
      'good evening',
    ];

    if (greetingMessages.includes(normalizedQuestion)) {
      const answer =
        'Hi! How can I help you today? You can ask about delivery, returns, warranty, or products.';

      const { error: logError } = await supabase.from('chat_logs').insert([
        {
          session_id: String(sessionId),
          user_message: question,
          assistant_message: answer,
          matched_sources: [],
          confidence: 1.0,
          escalated: false,
          sender: 'bot',
        },
      ]);

      if (logError) {
        console.error('Greeting log insert error:', logError);
      }

      return res.json({
        answer,
        sources: [],
        sessionId,
        sessionToken,
      });
    }

    // 3. CREATE EMBEDDING
    const embeddingRes = await openai.embeddings.create({
      model: process.env.OPENAI_EMBEDDING_MODEL || 'text-embedding-3-small',
      input: question,
    });

    const queryEmbedding = embeddingRes.data[0].embedding;

    // 4. SEARCH DOCUMENTS
    const { data: matches, error: matchError } = await supabase.rpc(
      'match_documents',
      {
        query_embedding: queryEmbedding,
        match_count: 5,
      }
    );

    if (matchError) {
      console.error('Supabase search error:', matchError);
      return res.status(500).json({ error: 'Search failed' });
    }

    const safeMatches = matches || [];

    let answer =
      "I'm not sure based on the available store information. Please contact support for help.";

    // 5. GENERATE AI ANSWER
    if (safeMatches.length > 0) {
      const context = safeMatches.map((m) => m.content).join('\n\n');

      const response = await openai.chat.completions.create({
        model: process.env.OPENAI_CHAT_MODEL || 'gpt-4o-mini',
        messages: [
          {
            role: 'system',
            content: `
You are a customer support assistant for an example online store.

STRICT RULES:
- ONLY answer using the provided context
- DO NOT give generic answers
- DO NOT act like a general chatbot
- If the answer is not clearly in the context, say:
  "I'm not sure, please contact our support team."

STYLE:
- Be clear and helpful
- Include specific details like delivery time, refund timing, warranty limits, and dispatch rules
- Keep answers short, practical, and customer-friendly
`,
          },
          {
            role: 'user',
            content: `Context:\n${context}\n\nQuestion:\n${question}`,
          },
        ],
      });

      answer =
        response.choices?.[0]?.message?.content ||
        "I'm not sure, please contact our support team.";
    }

    const matchedSources = safeMatches.map((m) => ({
      title: m.title,
      source_type: m.source_type,
      source_id: m.source_id,
      similarity: m.similarity,
    }));

    // 6. SAVE CHAT LOG
    const { error: logError } = await supabase.from('chat_logs').insert([
      {
        session_id: String(sessionId),
        user_message: question,
        assistant_message: answer,
        matched_sources: matchedSources,
        confidence: safeMatches.length > 0 ? 0.9 : 0.2,
        escalated: safeMatches.length === 0,
        sender: 'bot',
      },
    ]);

    if (logError) {
      console.error('Chat log insert error:', logError);
    }

    return res.json({
      answer,
      sources: matchedSources,
      sessionId,
      sessionToken,
    });
  } catch (err) {
    console.error('Server error:', err);
    return res.status(500).json({ error: 'Something went wrong' });
  }
});

app.get('/messages', messagesRateLimiter, async (req, res) => {
  try {
    const sessionId = req.query.sessionId;

    if (!isValidSessionId(sessionId)) {
      return res.status(400).json({ error: 'Valid sessionId required' });
    }

    if (!verifySessionToken(sessionId, readSessionToken(req))) {
      return res.status(401).json({ error: 'Unauthorized session access' });
    }

    const { data, error } = await supabase
      .from('chat_logs')
      .select('id, session_id, user_message, assistant_message, sender, created_at')
      .eq('session_id', sessionId)
      .order('created_at', { ascending: true });

    if (error) {
      console.error('Fetch messages error:', error);
      return res.status(500).json({ error: 'Failed to fetch messages' });
    }

    return res.json({ messages: data });
  } catch (err) {
    console.error('Server error:', err);
    return res.status(500).json({ error: 'Something went wrong' });
  }
});

app.use((err, req, res, next) => {
  if (err && err.message === 'Origin not allowed by CORS') {
    return res.status(403).json({ error: 'Forbidden origin' });
  }
  return next(err);
});

app.listen(PORT, '127.0.0.1', () => {
  console.log(`Chatbot API running at http://127.0.0.1:${PORT}/demo`);
});
