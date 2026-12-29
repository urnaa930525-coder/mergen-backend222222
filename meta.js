// Shared Meta (Facebook / Instagram) helpers: Graph calls, webhook signature check, webhook subscriptions.
const crypto = require('crypto');
const { pool } = require('./db');

const GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v25.0';
const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
const VERIFY_TOKEN = process.env.META_VERIFY_TOKEN || 'mergen-verify-token';

// Calls the Graph API with the token in a header (never in the URL, so it cannot end up in logs).
// Throws an Error with Meta's own message when the call fails.
async function graph(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${GRAPH}/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const e = data.error || {};
    throw new Error(`Meta ${method} ${path.split('?')[0]}: ${e.message || res.status} (code ${e.code || res.status})`);
  }
  return data;
}

// Meta signs every webhook with the app secret. Without this check anyone could post fake comments and messages.
function validSignature(req) {
  const secret = process.env.FACEBOOK_APP_SECRET;
  if (!secret || !req.rawBody) return false;
  const expected = Buffer.from(`sha256=${crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex')}`);
  const given = Buffer.from(String(req.get('x-hub-signature-256') || ''));
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

// App level: tells Meta where to send events. Leaves a subscription alone if it already points to another address.
async function ensureAppWebhooks(baseUrl) {
  const { FACEBOOK_APP_ID: id, FACEBOOK_APP_SECRET: secret } = process.env;
  const token = `${id}|${secret}`;
  const callback = `${baseUrl}/api/social/webhook/meta`;
  const wanted = { page: ['feed', 'messages', 'message_echoes'], instagram: ['comments', 'messages'] };
  const { data = [] } = await graph(`${id}/subscriptions`, { token });
  for (const [object, fields] of Object.entries(wanted)) {
    const now = data.find((s) => s.object === object);
    if (now && now.callback_url && now.callback_url !== callback) {
      console.error(`Meta webhook for "${object}" points to another address, left as it is`);
      continue;
    }
    const have = (now && now.active !== false ? now.fields || [] : []).map((f) => f.name || f);
    if (fields.every((f) => have.includes(f))) continue;
    try {
      await graph(`${id}/subscriptions`, {
        method: 'POST',
        token,
        body: { object, callback_url: callback, verify_token: VERIFY_TOKEN, fields: [...new Set([...have, ...fields])].join(',') },
      });
    } catch (e) {
      console.error('App webhook setup failed:', e.message);
    }
  }
}

// Page level: without this Meta sends nothing for the connected Page or its linked Instagram account.
// Falls back to comments only when the messaging permission was not granted. Returns the fields that are on.
async function subscribePage(pageId, token) {
  for (const fields of ['feed,messages,message_echoes', 'feed']) {
    try {
      await graph(`${pageId}/subscribed_apps`, { method: 'POST', token, body: { subscribed_fields: fields } });
      return fields;
    } catch (e) {
      console.error('Page subscription failed:', e.message);
    }
  }
  return '';
}

// Saves the connection (one Page per business) and switches its webhooks on.
async function connectPage({ businessId, page, adAccountId = null, baseUrl }) {
  const igId = page.instagram_business_account ? page.instagram_business_account.id : null;
  try {
    await ensureAppWebhooks(baseUrl);
  } catch (e) {
    console.error('App webhook check failed:', e.message);
  }
  const fields = await subscribePage(page.id, page.access_token);
  const values = [page.id, page.name || null, igId, page.access_token, adAccountId, fields, businessId];
  const updated = await pool.query(
    `UPDATE social_accounts SET page_id=$1, page_name=$2, ig_business_id=$3, access_token=$4,
       ad_account_id=COALESCE($5, ad_account_id), webhook_fields=$6, connected_at=NOW() WHERE business_id=$7`,
    values
  );
  if (updated.rowCount === 0) {
    await pool.query(
      `INSERT INTO social_accounts (page_id, page_name, ig_business_id, access_token, ad_account_id, webhook_fields, business_id, connected_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())`,
      values
    );
  }
  return fields;
}

module.exports = { GRAPH, GRAPH_VERSION, VERIFY_TOKEN, graph, validSignature, connectPage };
