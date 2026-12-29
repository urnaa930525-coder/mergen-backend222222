const express = require('express');
const { pool } = require('./db');
const { isOverTokenLimit } = require('./claude');
const { findOrCreateConversation, answer } = require('./conversation');

const router = express.Router();

router.post('/:widgetKey', async (req, res) => {
  const { widgetKey } = req.params;
  const { session_id, message } = req.body;
  if (!session_id || !message || /^(messenger|instagram):/.test(session_id)) {
    return res.status(400).json({ error: 'session_id, message шаардлагатай' });
  }

  try {
    const agentResult = await pool.query(
      `SELECT a.*, b.business_name FROM agents a
       JOIN businesses b ON b.id = a.business_id
       WHERE a.widget_key = $1`,
      [widgetKey]
    );
    const agent = agentResult.rows[0];
    if (!agent) return res.status(404).json({ error: 'Agent олдсонгүй' });

    const limitCheck = await isOverTokenLimit(agent.business_id);
    if (limitCheck.over) {
      return res.status(200).json({
        reply: 'Уучлаарай, энэ сарын AI хэрэглээний хязгаар дүүрсэн байна. Бизнес эзэнтэй холбогдоно уу.',
        limit_reached: true,
      });
    }

    const conversation = await findOrCreateConversation(agent, session_id);
    const reply = await answer(agent, conversation, message);

    res.json({ reply });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Серверийн алдаа гарлаа. Дахин оролдоно уу.' });
  }
});

module.exports = router;
