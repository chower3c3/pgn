// api/auth/provision-member.js
// POST /api/auth/provision-member
// Called by a GHL Workflow when a new subscription becomes Active
// GHL Workflow: Trigger = Subscription Active → Action = Inbound Webhook → this URL
// Body sent from GHL: { contactId, email, firstName, lastName }

const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  // Optional: Verify a shared secret from GHL to prevent abuse
  const secret = req.headers['x-pgn-secret'];
  if (process.env.GHL_WEBHOOK_SECRET && secret !== process.env.GHL_WEBHOOK_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  // GHL's standard Webhook action sends contact fields at the top level in
  // snake_case (contact_id, email, first_name, last_name) and nests any
  // "Custom Data" key/value pairs under body.customData. Accept all shapes.
  let body = req.body || {};
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  const custom = body.customData || {};
  const pick = (...vals) => vals.find(v => typeof v === 'string' && v.trim() !== '');

  const contactId = pick(custom.contactId, body.contactId, body.contact_id, body.contact?.id, custom.id);
  const email = pick(custom.email, body.email, body.contact?.email);
  const firstName = pick(custom.firstName, body.firstName, body.first_name) || '';
  const lastName = pick(custom.lastName, body.lastName, body.last_name) || '';

  if (!contactId || !email) {
    console.error('provision-member: missing fields', { keys: Object.keys(body), customKeys: Object.keys(custom) });
    return res.status(400).json({ error: 'contactId and email required' });
  }

  const normalizedEmail = email.toLowerCase().trim();

  // Check if user already exists (e.g. reactivation)
  const { data: existing } = await supabase
    .from('users')
    .select('id, password_hash')
    .eq('email', normalizedEmail)
    .maybeSingle();

  if (existing?.password_hash) {
    // Member already has a password — just ensure contactId is current
    await supabase
      .from('users')
      .update({ ghl_contact_id: contactId })
      .eq('email', normalizedEmail);
    return res.status(200).json({ success: true, message: 'Existing member updated' });
  }

  // Generate setup token
  const setupToken = crypto.randomBytes(32).toString('hex');
  const setupExpiry = new Date(Date.now() + 1000 * 60 * 60 * 48); // 48 hours

  if (existing) {
    // Update existing record (re-activation without password)
    await supabase
      .from('users')
      .update({
        ghl_contact_id: contactId,
        setup_token: setupToken,
        setup_token_expiry: setupExpiry.toISOString(),
      })
      .eq('email', normalizedEmail);
  } else {
    // Create new user record
    const { error } = await supabase.from('users').insert({
      email: normalizedEmail,
      ghl_contact_id: contactId,
      setup_token: setupToken,
      setup_token_expiry: setupExpiry.toISOString(),
    });
    if (error) return res.status(500).json({ error: 'Failed to create user record' });
  }

  const setupUrl = `https://pittsburghgolfnetwork.com/members?setup=${setupToken}`;

  // Trigger GHL workflow to send the welcome/setup email
  // GHL: Create a workflow with Inbound Webhook trigger → Email action
  // Email template should include {{custom_values.setup_url}} or similar
  if (process.env.GHL_WELCOME_WEBHOOK_URL) {
    await fetch(process.env.GHL_WELCOME_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: normalizedEmail,
        firstName,
        lastName,
        setupUrl,
        contactId,
      }),
    });
  }

  return res.status(200).json({ success: true, message: 'Member provisioned', setupUrl });
};
