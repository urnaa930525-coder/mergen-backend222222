// One place that answers a customer's message, used by the website widget, Messenger and Instagram.
const { pool } = require('./db');
const { callClaude, recordTokenUsage } = require('./claude');

async function findOrCreateConversation(agent, sessionId) {
  const found = await pool.query('SELECT * FROM conversations WHERE agent_id = $1 AND session_id = $2 ORDER BY id LIMIT 1', [agent.id, sessionId]);
  if (found.rows[0]) return found.rows[0];
  const made = await pool.query(
    'INSERT INTO conversations (agent_id, business_id, session_id) VALUES ($1, $2, $3) RETURNING *',
    [agent.id, agent.business_id, sessionId]
  );
  return made.rows[0];
}

const addMessage = (conversationId, role, content) =>
  pool.query('INSERT INTO messages (conversation_id, role, content) VALUES ($1, $2, $3)', [conversationId, role, content]);

async function answer(agent, conversation, message, maxTokens) {
  const prior = await pool.query(
    'SELECT role, content FROM messages WHERE conversation_id = $1 ORDER BY id DESC LIMIT 20',
    [conversation.id]
  );
  await addMessage(conversation.id, 'user', message);

  const system = `Чи бол "${agent.agent_name}" нэртэй, "${agent.business_name}" бизнесийн харилцагчийн үйлчилгээний AI туслах.
Дараах мэдлэгийн санд тулгуурлан хариулна уу:
---
${agent.knowledge_base || '(Мэдлэгийн сан хоосон байна — ерөнхий байдлаар эелдэгээр хариул.)'}
---
Дүрэм:
- Хэрэглэгч ямар хэлээр бичсэн бол чи мөн тэр хэлээр хариул (Монгол, Англи, Орос, Хятад г.м. — аль ч хэл дээр).
- Товч, эелдэг, тодорхой хариул.
- Мэдлэгийн санд байхгүй зүйлийг зохиож бүү хариул, мэдэхгүй бол шударгаар хэлж, холбогдох ажилтантай холбогдохыг санал болго.`;

  const history = prior.rows.reverse().map((m) => ({ role: m.role, content: m.content }));
  while (history.length && history[0].role !== 'user') history.shift();
  const { text, usage } = await callClaude({ system, messages: [...history, { role: 'user', content: message }], maxTokens });
  await recordTokenUsage(agent.business_id, usage.total);
  await addMessage(conversation.id, 'assistant', text);
  return text;
}

module.exports = { findOrCreateConversation, addMessage, answer };
