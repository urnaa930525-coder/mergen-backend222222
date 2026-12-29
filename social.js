const express = require('express');
const { pool } = require('./db');
const { callClaude, recordTokenUsage, isOverTokenLimit } = require('./claude');
const { requireAuth, requireOwner } = require('./authMiddleware');
const { VERIFY_TOKEN, graph, validSignature, connectPage } = require('./meta');
const { findOrCreateConversation, addMessage, answer } = require('./conversation');

const router = express.Router();

// ---- Business-side settings (dashboard) ----

router.post('/connect', requireAuth, requireOwner, async (req, res) => {
  const { page_id, access_token } = req.body;
  if (!page_id || !access_token) {
    return res.status(400).json({ error: 'page_id, access_token шаардлагатай' });
  }
  // The token has to belong to this very Page. Otherwise someone could register another business's Page id
  // and receive its comments and messages.
  let page;
  try {
    page = await graph('me?fields=id,name,instagram_business_account', { token: access_token });
  } catch (e) {
    return res.status(400).json({ error: 'Token хүчингүй байна. Page Access Token-оо шалгана уу.' });
  }
  if (page.id !== String(page_id).trim()) {
    return res.status(400).json({ error: 'Энэ token уг Page-ийнх биш байна.' });
  }
  try {
    const baseUrl = process.env.APP_BASE_URL || `${req.protocol}://${req.get('host')}`;
    const fields = await connectPage({ businessId: req.businessId, page: { ...page, access_token }, baseUrl });
    res.json({ ok: true, webhook_fields: fields });
  } catch (e) {
    console.error('Manual connect error:', e);
    res.status(500).json({ error: 'Серверийн алдаа' });
  }
});

router.get('/', requireAuth, async (req, res) => {
  const result = await pool.query(
    `SELECT id, platform, page_id, page_name, ig_business_id, trollguard_enabled, auto_reply_enabled, dm_reply_enabled, webhook_fields, created_at
     FROM social_accounts WHERE business_id = $1`,
    [req.businessId]
  );
  res.json({ account: result.rows[0] || null });
});

router.put('/settings', requireAuth, requireOwner, async (req, res) => {
  const { trollguard_enabled, auto_reply_enabled, dm_reply_enabled } = req.body;
  await pool.query(
    `UPDATE social_accounts SET
       trollguard_enabled = COALESCE($1, trollguard_enabled),
       auto_reply_enabled = COALESCE($2, auto_reply_enabled),
       dm_reply_enabled = COALESCE($3, dm_reply_enabled)
     WHERE business_id = $4`,
    [trollguard_enabled, auto_reply_enabled, dm_reply_enabled, req.businessId]
  );
  res.json({ ok: true });
});

router.get('/logs', requireAuth, async (req, res) => {
  const result = await pool.query(
    `SELECT * FROM comment_logs WHERE business_id = $1 ORDER BY created_at DESC LIMIT 100`,
    [req.businessId]
  );
  res.json({ logs: result.rows });
});

// ---- Meta webhook ----

// Verification handshake (Meta calls this once when you register the webhook URL)
router.get('/webhook/meta', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

// Incoming comments and messages
router.post('/webhook/meta', (req, res) => {
  if (!validSignature(req)) return res.sendStatus(403);
  res.sendStatus(200); // ack immediately, Meta requires a fast response

  const { object, entry = [] } = req.body;
  if (object !== 'page' && object !== 'instagram') return;
  for (const e of entry) {
    for (const change of e.changes || []) {
      const comment = readComment(object, e.id, change);
      if (comment) handleComment(comment).catch((err) => console.error('Comment error:', err.message));
    }
    for (const event of e.messaging || []) {
      inOrder(`${object}:${customerOf(event)}`, () => handleMessage(object, e.id, event)).catch((err) =>
        console.error('Message error:', err.message)
      );
    }
  }
});

// Page comments arrive as "feed" events, Instagram ones as "comments", each in its own shape.
function readComment(object, accountId, change) {
  const v = change.value || {};
  const from = v.from || {};
  const base = { object, accountId, fromId: from.id };
  if (object === 'page') {
    if (change.field !== 'feed' || v.item !== 'comment' || v.verb !== 'add') return null;
    return { ...base, id: v.comment_id, text: v.message || '', author: from.name || from.id || 'unknown' };
  }
  if (change.field !== 'comments' || from.self_ig_scoped_id) return null;
  return { ...base, id: v.id, text: v.text || '', author: from.username || from.id || 'unknown' };
}

const customerOf = (event) =>
  event.message && event.message.is_echo ? event.recipient && event.recipient.id : event.sender && event.sender.id;

// Messages of one customer are answered one after another, so the replies keep their order.
const queues = new Map();
function inOrder(key, job) {
  const next = (queues.get(key) || Promise.resolve()).catch(() => {}).then(job);
  queues.set(key, next);
  const done = () => queues.get(key) === next && queues.delete(key);
  next.then(done, done);
  return next;
}

async function firstTime(id) {
  pool.query(`DELETE FROM meta_events WHERE created_at < NOW() - INTERVAL '7 days'`).catch(() => {});
  const r = await pool.query('INSERT INTO meta_events (id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
  return r.rowCount === 1;
}

async function accountFor(object, accountId) {
  const column = object === 'instagram' ? 'ig_business_id' : 'page_id';
  const r = await pool.query(
    `SELECT * FROM social_accounts WHERE ${column} = $1 ORDER BY connected_at DESC NULLS LAST, id DESC LIMIT 1`,
    [String(accountId)]
  );
  return r.rows[0];
}

async function primaryAgent(businessId) {
  const r = await pool.query(
    `SELECT a.*, b.business_name FROM agents a JOIN businesses b ON b.id = a.business_id
     WHERE a.business_id = $1 ORDER BY a.is_primary DESC, a.created_at ASC LIMIT 1`,
    [businessId]
  );
  return r.rows[0];
}

async function handleComment({ object, accountId, id, text, author, fromId }) {
  if (!id || !text.trim()) return;
  const account = await accountFor(object, accountId);
  if (!account) return; // unregistered account, ignore
  // The business's own comments, the bot's replies among them, come back as events: answering them would never end.
  if (fromId && [account.page_id, account.ig_business_id].includes(String(fromId))) return;
  if (!account.trollguard_enabled && !account.auto_reply_enabled) return;
  const own = await pool.query(
    `SELECT 1 FROM comment_logs WHERE business_id = $1 AND reply_text = $2 AND created_at > NOW() - INTERVAL '1 day' LIMIT 1`,
    [account.business_id, text]
  );
  if (own.rows[0]) return;
  if (!(await firstTime(`comment:${id}`))) return;

  const limitCheck = await isOverTokenLimit(account.business_id);
  if (limitCheck.over) return; // out of monthly AI quota — skip silently, comment stays as-is

  const agent = (await primaryAgent(account.business_id)) || {};
  const classification = await classifyComment(account.business_id, text);

  const hide = classification === 'troll' && account.trollguard_enabled;
  const reply = classification === 'question' && account.auto_reply_enabled;
  const replyText = reply ? await generateReply(account.business_id, text, agent.knowledge_base, agent.agent_name) : null;

  // Logged before it is sent, so that the reply is recognised when it comes back as an event.
  const log = await pool.query(
    `INSERT INTO comment_logs (business_id, comment_id, author, comment_text, classification, action_taken, reply_text)
     VALUES ($1,$2,$3,$4,$5,'none',$6) RETURNING id`,
    [account.business_id, id, author, text, classification, replyText]
  );
  if (!hide && !reply) return;
  let action = hide ? 'hidden' : 'replied';
  try {
    if (hide) await hideComment(object, id, account.access_token);
    else await replyToComment(object, id, replyText, account.access_token);
  } catch (e) {
    action = 'failed';
    console.error(e.message);
  }
  await pool.query('UPDATE comment_logs SET action_taken = $1 WHERE id = $2', [action, log.rows[0].id]);
}

const HUMAN_PAUSE = '3 hours';

async function handleMessage(object, accountId, event) {
  const msg = event.message;
  const customer = customerOf(event);
  if (!msg || !msg.mid || !msg.text || !customer || msg.is_deleted || msg.is_self) return;
  const account = await accountFor(object, accountId);
  if (!account || !account.dm_reply_enabled) return;
  if (!(await firstTime(`message:${msg.mid}`))) return;
  const agent = await primaryAgent(account.business_id);
  if (!agent) return;
  const channel = object === 'instagram' ? 'instagram' : 'messenger';
  const conversation = await findOrCreateConversation(agent, `${channel}:${customer}`);

  if (msg.is_echo) {
    // Something the business sent. If it was not the bot, a person has taken over: stay quiet for a while.
    if (msg.app_id && String(msg.app_id) === process.env.FACEBOOK_APP_ID) return;
    const bot = await pool.query(
      `SELECT 1 FROM messages WHERE conversation_id = $1 AND role = 'assistant' AND POSITION($2 IN content) > 0
       AND created_at > NOW() - INTERVAL '10 minutes' LIMIT 1`,
      [conversation.id, msg.text]
    );
    if (bot.rows[0]) return;
    await addMessage(conversation.id, 'assistant', msg.text);
    await pool.query(`UPDATE conversations SET paused_until = NOW() + $1::interval WHERE id = $2`, [HUMAN_PAUSE, conversation.id]);
    return;
  }

  const paused = await pool.query('SELECT paused_until > NOW() AS on FROM conversations WHERE id = $1', [conversation.id]);
  if (paused.rows[0] && paused.rows[0].on) {
    await addMessage(conversation.id, 'user', msg.text);
    return;
  }
  if ((await isOverTokenLimit(account.business_id)).over) return;

  const reply = await answer(agent, conversation, msg.text, 400);
  for (const text of splitMessage(reply, channel === 'instagram' ? 1000 : 1900)) {
    await graph(`${account.page_id}/messages`, {
      method: 'POST',
      token: account.access_token,
      body: { recipient: { id: customer }, messaging_type: 'RESPONSE', message: { text } },
    });
  }
}

// Instagram allows 1,000 bytes a message, and a Cyrillic letter takes two.
function splitMessage(text, maxBytes) {
  const parts = [];
  let part = '';
  for (const word of text.trim().split(/(?<=\s)/)) {
    if (part && Buffer.byteLength((part + word).trim()) > maxBytes) {
      parts.push(part.trim());
      part = '';
    }
    part += word;
  }
  if (part.trim()) parts.push(part.trim());
  return parts;
}

async function classifyComment(businessId, text) {
  const system = `Чи бол Instagram/Facebook коммент ангилагч. Өгөгдсөн коммент-ийг яг эдгээр 3 категорийн ЗӨВХӨН НЭГ үгээр ангилж хариул (өөр юу ч бичихгүй):
- troll: доромжлол, спам, муу санаатай, зохисгүй үг, худал мэдээлэл тараах
- question: жинхэнэ асуулт, тодруулга хэрэгтэй сэтгэгдэл
- positive: эерэг, магтаал, урамшуулал, хариулт заавал биш сэтгэгдэл

Зөвхөн нэг үг буц: troll, question, эсвэл positive.`;
  const { text: result, usage } = await callClaude({
    system,
    messages: [{ role: 'user', content: text }],
    maxTokens: 10,
  });
  await recordTokenUsage(businessId, usage.total);
  const cleaned = result.trim().toLowerCase();
  if (cleaned.includes('troll')) return 'troll';
  if (cleaned.includes('question')) return 'question';
  return 'positive';
}

async function generateReply(businessId, text, knowledgeBase, agentName) {
  const system = `Чи бол "${agentName || 'NextBot'}" нэртэй Instagram/Facebook-ийн AI хариулагч.
Мэдлэгийн сан:
---
${knowledgeBase || '(хоосон)'}
---
Хэрэглэгчийн коммент бичсэн хэлээр нь, товч (1-2 өгүүлбэр), эелдэг хариул.
Мэдлэгийн санд байхгүй зүйлийг (үнэ, хугацаа, нөхцөл) бүү зохио. Мэдэхгүй бол чатаар бичихийг санал болго.`;
  const { text: reply, usage } = await callClaude({
    system,
    messages: [{ role: 'user', content: text }],
    maxTokens: 200,
  });
  await recordTokenUsage(businessId, usage.total);
  return reply;
}

const hideComment = (object, id, token) =>
  graph(id, { method: 'POST', token, body: object === 'instagram' ? { hide: true } : { is_hidden: true } });

const replyToComment = (object, id, message, token) =>
  graph(`${id}/${object === 'instagram' ? 'replies' : 'comments'}`, { method: 'POST', token, body: { message } });

module.exports = router;
