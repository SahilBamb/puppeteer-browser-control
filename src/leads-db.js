const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.join(process.cwd(), 'data');
const DB_PATH = path.join(DATA_DIR, 'cmo.sqlite');

let db;

function ensureDb() {
  if (db) return db;

  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  db = new DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS search_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      query TEXT NOT NULL,
      search_url TEXT,
      pages_visited INTEGER NOT NULL DEFAULT 0,
      result_count INTEGER NOT NULL DEFAULT 0,
      output_path TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      external_key TEXT NOT NULL UNIQUE,
      name TEXT,
      sponsored INTEGER NOT NULL DEFAULT 0,
      rating TEXT,
      reviews TEXT,
      category TEXT,
      address TEXT,
      business_status TEXT,
      phone TEXT,
      snippet TEXT,
      website TEXT,
      directions TEXT,
      first_seen_query TEXT,
      last_seen_query TEXT,
      first_seen_run_id INTEGER,
      last_seen_run_id INTEGER,
      called INTEGER NOT NULL DEFAULT 0,
      texted INTEGER NOT NULL DEFAULT 0,
      video_generated INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'new',
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS lead_actions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER NOT NULL,
      action_type TEXT NOT NULL,
      detail TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS campaigns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      target_query TEXT NOT NULL,
      send_mode TEXT NOT NULL DEFAULT 'imessage',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS campaign_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER NOT NULL,
      position INTEGER NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS campaign_manual_recipients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER NOT NULL,
      recipient_handle TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS campaign_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER NOT NULL,
      lead_id INTEGER,
      manual_recipient TEXT,
      recipient_handle TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'sent',
      error_text TEXT,
      sent_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS ai_query_suggestions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_type TEXT NOT NULL,
      area_one TEXT NOT NULL,
      area_two TEXT NOT NULL,
      query_one TEXT NOT NULL,
      query_two TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      prompt_text TEXT NOT NULL DEFAULT '',
      response_json TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS video_assets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL DEFAULT '',
      original_prompt TEXT NOT NULL DEFAULT '',
      effective_prompt TEXT NOT NULL DEFAULT '',
      sora_prompt TEXT NOT NULL DEFAULT '',
      video_description TEXT NOT NULL DEFAULT '',
      sora_share_url TEXT,
      local_video_path TEXT,
      processed_video_url TEXT,
      imgur_url TEXT,
      uploaded_to_tiktok INTEGER NOT NULL DEFAULT 0,
      uploaded_to_imgur INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_leads_last_seen_run_id ON leads(last_seen_run_id);
    CREATE INDEX IF NOT EXISTS idx_leads_status ON leads(status);
    CREATE INDEX IF NOT EXISTS idx_search_runs_created_at ON search_runs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_lead_actions_lead_id ON lead_actions(lead_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_campaigns_updated_at ON campaigns(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_campaign_messages_campaign_id ON campaign_messages(campaign_id, position);
    CREATE INDEX IF NOT EXISTS idx_campaign_manual_recipients_campaign_id ON campaign_manual_recipients(campaign_id);
    CREATE INDEX IF NOT EXISTS idx_campaign_deliveries_campaign_id ON campaign_deliveries(campaign_id, sent_at DESC);
    CREATE INDEX IF NOT EXISTS idx_ai_query_suggestions_created_at ON ai_query_suggestions(created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_video_assets_created_at ON video_assets(created_at DESC, id DESC);
  `);

  return db;
}

function toLeadKey(result) {
  const bits = [result.name || '', result.phone || '', result.address || '', result.website || ''];
  return bits.join('|').trim().toLowerCase();
}

function normalizeLeadRow(row) {
  return {
    ...row,
    sponsored: Boolean(row.sponsored),
    called: Boolean(row.called),
    texted: Boolean(row.texted),
    videoGenerated: Boolean(row.video_generated),
  };
}

function recordSearch(payload) {
  const database = ensureDb();
  const insertRun = database.prepare(`
    INSERT INTO search_runs (query, search_url, pages_visited, result_count, output_path)
    VALUES (?, ?, ?, ?, ?)
  `);

  const runInfo = insertRun.run(
    payload.query,
    payload.searchUrl || null,
    payload.pagesVisited || 0,
    payload.results?.length || 0,
    payload.outputPath || null
  );

  const searchRunId = Number(runInfo.lastInsertRowid);

  const insertLead = database.prepare(`
    INSERT INTO leads (
      external_key, name, sponsored, rating, reviews, category, address, business_status, phone,
      snippet, website, directions, first_seen_query, last_seen_query, first_seen_run_id, last_seen_run_id,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(external_key) DO UPDATE SET
      name = excluded.name,
      sponsored = excluded.sponsored,
      rating = excluded.rating,
      reviews = excluded.reviews,
      category = excluded.category,
      address = excluded.address,
      business_status = excluded.business_status,
      phone = excluded.phone,
      snippet = excluded.snippet,
      website = excluded.website,
      directions = excluded.directions,
      last_seen_query = excluded.last_seen_query,
      last_seen_run_id = excluded.last_seen_run_id,
      updated_at = CURRENT_TIMESTAMP
  `);

  const selectLeadId = database.prepare('SELECT id FROM leads WHERE external_key = ?');
  const insertAction = database.prepare(`
    INSERT INTO lead_actions (lead_id, action_type, detail)
    VALUES (?, 'discovered', ?)
  `);

  for (const result of payload.results || []) {
    const leadKey = toLeadKey(result);
    if (!leadKey) continue;

    insertLead.run(
      leadKey,
      result.name || null,
      result.sponsored ? 1 : 0,
      result.rating || null,
      result.reviews || null,
      result.category || null,
      result.address || null,
      result.status || null,
      result.phone || null,
      result.snippet || null,
      result.website || null,
      result.directions || null,
      payload.query,
      payload.query,
      searchRunId,
      searchRunId
    );

    const leadRow = selectLeadId.get(leadKey);
    if (leadRow?.id) {
      insertAction.run(
        leadRow.id,
        JSON.stringify({
          query: payload.query,
          page: result.page || null,
        })
      );
    }
  }

  return searchRunId;
}

function listLeads(limit = 200) {
  const database = ensureDb();
  const stmt = database.prepare(`
    SELECT
      id, name, sponsored, rating, reviews, category, address, business_status, phone, snippet,
      website, directions, first_seen_query, last_seen_query, first_seen_run_id, last_seen_run_id,
      called, texted, video_generated, status, notes, created_at, updated_at
    FROM leads
    ORDER BY last_seen_run_id DESC, id DESC
    LIMIT ?
  `);

  return stmt.all(limit).map(normalizeLeadRow);
}

function listSearchRuns(limit = 20) {
  const database = ensureDb();
  return database.prepare(`
    SELECT id, query, search_url, pages_visited, result_count, output_path, created_at
    FROM search_runs
    ORDER BY id DESC
    LIMIT ?
  `).all(limit);
}

function getLeadSummary() {
  const database = ensureDb();
  const row = database.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN called = 1 THEN 1 ELSE 0 END) AS called_count,
      SUM(CASE WHEN texted = 1 THEN 1 ELSE 0 END) AS texted_count,
      SUM(CASE WHEN video_generated = 1 THEN 1 ELSE 0 END) AS video_count
    FROM leads
  `).get();

  return {
    total: row?.total || 0,
    calledCount: row?.called_count || 0,
    textedCount: row?.texted_count || 0,
    videoCount: row?.video_count || 0,
  };
}

function updateLead(id, changes) {
  const database = ensureDb();
  const current = database.prepare('SELECT * FROM leads WHERE id = ?').get(id);
  if (!current) {
    throw new Error('Lead not found.');
  }

  const next = {
    name: changes.name === undefined ? current.name : String(changes.name || ''),
    sponsored: changes.sponsored === undefined ? current.sponsored : (changes.sponsored ? 1 : 0),
    rating: changes.rating === undefined ? current.rating : String(changes.rating || ''),
    reviews: changes.reviews === undefined ? current.reviews : String(changes.reviews || ''),
    category: changes.category === undefined ? current.category : String(changes.category || ''),
    address: changes.address === undefined ? current.address : String(changes.address || ''),
    businessStatus:
      changes.businessStatus === undefined ? current.business_status : String(changes.businessStatus || ''),
    phone: changes.phone === undefined ? current.phone : String(changes.phone || ''),
    snippet: changes.snippet === undefined ? current.snippet : String(changes.snippet || ''),
    website: changes.website === undefined ? current.website : String(changes.website || ''),
    directions: changes.directions === undefined ? current.directions : String(changes.directions || ''),
    lastSeenQuery:
      changes.lastSeenQuery === undefined ? current.last_seen_query : String(changes.lastSeenQuery || ''),
    called: changes.called === undefined ? current.called : (changes.called ? 1 : 0),
    texted: changes.texted === undefined ? current.texted : (changes.texted ? 1 : 0),
    videoGenerated:
      changes.videoGenerated === undefined ? current.video_generated : (changes.videoGenerated ? 1 : 0),
    status: changes.status === undefined ? current.status : String(changes.status || 'new').trim() || 'new',
    notes: changes.notes === undefined ? current.notes : String(changes.notes || ''),
  };

  database.prepare(`
    UPDATE leads
    SET
      name = ?, sponsored = ?, rating = ?, reviews = ?, category = ?, address = ?, business_status = ?,
      phone = ?, snippet = ?, website = ?, directions = ?, last_seen_query = ?,
      called = ?, texted = ?, video_generated = ?, status = ?, notes = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(
    next.name,
    next.sponsored,
    next.rating,
    next.reviews,
    next.category,
    next.address,
    next.businessStatus,
    next.phone,
    next.snippet,
    next.website,
    next.directions,
    next.lastSeenQuery,
    next.called,
    next.texted,
    next.videoGenerated,
    next.status,
    next.notes,
    id
  );

  const actions = [];
  const textFieldChanges = [
    ['name', 'name_updated', current.name, changes.name],
    ['rating', 'rating_updated', current.rating, changes.rating],
    ['reviews', 'reviews_updated', current.reviews, changes.reviews],
    ['category', 'category_updated', current.category, changes.category],
    ['address', 'address_updated', current.address, changes.address],
    ['businessStatus', 'business_status_updated', current.business_status, changes.businessStatus],
    ['phone', 'phone_updated', current.phone, changes.phone],
    ['snippet', 'snippet_updated', current.snippet, changes.snippet],
    ['website', 'website_updated', current.website, changes.website],
    ['directions', 'directions_updated', current.directions, changes.directions],
    ['lastSeenQuery', 'query_updated', current.last_seen_query, changes.lastSeenQuery],
  ];

  for (const [_key, actionType, previousValue, changedValue] of textFieldChanges) {
    if (changedValue !== undefined && String(changedValue || '') !== String(previousValue || '')) {
      actions.push({ type: actionType, detail: String(changedValue || '') });
    }
  }
  if (changes.sponsored !== undefined && Boolean(changes.sponsored) !== Boolean(current.sponsored)) {
    actions.push({ type: changes.sponsored ? 'sponsored' : 'unsponsored', detail: null });
  }
  if (changes.called !== undefined && Boolean(changes.called) !== Boolean(current.called)) {
    actions.push({ type: changes.called ? 'called' : 'uncalled', detail: null });
  }
  if (changes.texted !== undefined && Boolean(changes.texted) !== Boolean(current.texted)) {
    actions.push({ type: changes.texted ? 'texted' : 'untexted', detail: null });
  }
  if (changes.videoGenerated !== undefined && Boolean(changes.videoGenerated) !== Boolean(current.video_generated)) {
    actions.push({ type: changes.videoGenerated ? 'video_generated' : 'video_removed', detail: null });
  }
  if (changes.status !== undefined && changes.status !== current.status) {
    actions.push({ type: 'status_changed', detail: String(changes.status || '') });
  }
  if (changes.notes !== undefined && changes.notes !== current.notes) {
    actions.push({ type: 'notes_updated', detail: String(changes.notes || '') });
  }

  if (actions.length) {
    const insertAction = database.prepare(`
      INSERT INTO lead_actions (lead_id, action_type, detail)
      VALUES (?, ?, ?)
    `);
    for (const action of actions) {
      insertAction.run(id, action.type, action.detail);
    }
  }

  return normalizeLeadRow(database.prepare(`
    SELECT
      id, name, sponsored, rating, reviews, category, address, business_status, phone, snippet,
      website, directions, first_seen_query, last_seen_query, first_seen_run_id, last_seen_run_id,
      called, texted, video_generated, status, notes, created_at, updated_at
    FROM leads WHERE id = ?
  `).get(id));
}

function deleteLead(id) {
  const database = ensureDb();
  const existing = database.prepare('SELECT id FROM leads WHERE id = ?').get(id);
  if (!existing) {
    throw new Error('Lead not found.');
  }

  database.prepare('DELETE FROM lead_actions WHERE lead_id = ?').run(id);
  database.prepare('DELETE FROM campaign_deliveries WHERE lead_id = ?').run(id);
  database.prepare('DELETE FROM leads WHERE id = ?').run(id);
}

function deleteAllLeads() {
  const database = ensureDb();
  database.prepare('DELETE FROM lead_actions').run();
  database.prepare('DELETE FROM campaign_deliveries WHERE lead_id IS NOT NULL').run();
  database.prepare('DELETE FROM leads').run();
}

function deleteLeadsByQuery(query) {
  const database = ensureDb();
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) {
    throw new Error('Lead query is required.');
  }

  const leadIds = database.prepare(`
    SELECT id FROM leads WHERE last_seen_query = ?
  `).all(cleanQuery);

  if (!leadIds.length) {
    return 0;
  }

  const deleteLeadActions = database.prepare('DELETE FROM lead_actions WHERE lead_id = ?');
  const deleteDeliveries = database.prepare('DELETE FROM campaign_deliveries WHERE lead_id = ?');
  const deleteLeadRow = database.prepare('DELETE FROM leads WHERE id = ?');

  for (const lead of leadIds) {
    deleteLeadActions.run(lead.id);
    deleteDeliveries.run(lead.id);
    deleteLeadRow.run(lead.id);
  }

  return leadIds.length;
}

function listLeadQueries() {
  const database = ensureDb();
  return database.prepare(`
    SELECT
      last_seen_query AS query,
      COUNT(*) AS lead_count
    FROM leads
    WHERE COALESCE(last_seen_query, '') <> ''
    GROUP BY last_seen_query
    ORDER BY last_seen_query COLLATE NOCASE ASC
  `).all();
}

function listLeadsByQuery(query, limit = 250) {
  const database = ensureDb();
  return database.prepare(`
    SELECT
      id, name, sponsored, rating, reviews, category, address, business_status, phone, snippet,
      website, directions, first_seen_query, last_seen_query, first_seen_run_id, last_seen_run_id,
      called, texted, video_generated, status, notes, created_at, updated_at
    FROM leads
    WHERE last_seen_query = ?
    ORDER BY id DESC
    LIMIT ?
  `).all(query, limit).map(normalizeLeadRow);
}

function getLeadCountForQuery(query) {
  const database = ensureDb();
  const row = database.prepare(`
    SELECT COUNT(*) AS lead_count
    FROM leads
    WHERE last_seen_query = ?
  `).get(query);
  return row?.lead_count || 0;
}

function listCampaigns(limit = 50) {
  const database = ensureDb();
  const campaigns = database.prepare(`
    SELECT id, name, target_query, send_mode, created_at, updated_at
    FROM campaigns
    ORDER BY updated_at DESC, id DESC
    LIMIT ?
  `).all(limit);

  const getMessages = database.prepare(`
    SELECT id, position, body
    FROM campaign_messages
    WHERE campaign_id = ?
    ORDER BY position ASC, id ASC
  `);
  const getManualRecipients = database.prepare(`
    SELECT id, recipient_handle
    FROM campaign_manual_recipients
    WHERE campaign_id = ?
    ORDER BY id ASC
  `);
  const getDeliverySummary = database.prepare(`
    SELECT COUNT(*) AS delivery_count
    FROM campaign_deliveries
    WHERE campaign_id = ? AND status = 'sent'
  `);

  return campaigns.map((campaign) => ({
    ...campaign,
    targetLeadCount: getLeadCountForQuery(campaign.target_query),
    messages: getMessages.all(campaign.id),
    manualRecipients: getManualRecipients.all(campaign.id),
    sentCount: getDeliverySummary.get(campaign.id)?.delivery_count || 0,
  }));
}

function getCampaignById(id) {
  const database = ensureDb();
  const campaign = database.prepare(`
    SELECT id, name, target_query, send_mode, created_at, updated_at
    FROM campaigns
    WHERE id = ?
  `).get(id);

  if (!campaign) {
    return null;
  }

  const messages = database.prepare(`
    SELECT id, position, body
    FROM campaign_messages
    WHERE campaign_id = ?
    ORDER BY position ASC, id ASC
  `).all(id);

  const manualRecipients = database.prepare(`
    SELECT id, recipient_handle
    FROM campaign_manual_recipients
    WHERE campaign_id = ?
    ORDER BY id ASC
  `).all(id);

  return {
    ...campaign,
    targetLeadCount: getLeadCountForQuery(campaign.target_query),
    messages,
    manualRecipients,
    leads: listLeadsByQuery(campaign.target_query, 500),
  };
}

function saveCampaign({ name, targetQuery, sendMode = 'imessage', messages, manualRecipients = [] }) {
  const cleanName = String(name || '').trim();
  const cleanQuery = String(targetQuery || '').trim();
  const cleanMode = String(sendMode || 'imessage').trim() || 'imessage';
  const cleanMessages = Array.isArray(messages)
    ? messages.map((message) => String(message || '').trim()).filter(Boolean)
    : [];
  const cleanManualRecipients = Array.isArray(manualRecipients)
    ? manualRecipients.map((recipient) => String(recipient || '').trim()).filter(Boolean)
    : [];

  if (!cleanName) {
    throw new Error('Campaign name is required.');
  }
  if (!cleanQuery) {
    throw new Error('Target query is required.');
  }
  if (!cleanMessages.length) {
    throw new Error('At least one campaign message is required.');
  }

  const database = ensureDb();
  const insertCampaign = database.prepare(`
    INSERT INTO campaigns (name, target_query, send_mode, updated_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
  `);
  const deleteMessages = database.prepare('DELETE FROM campaign_messages WHERE campaign_id = ?');
  const deleteManualRecipients = database.prepare('DELETE FROM campaign_manual_recipients WHERE campaign_id = ?');
  const insertMessage = database.prepare(`
    INSERT INTO campaign_messages (campaign_id, position, body)
    VALUES (?, ?, ?)
  `);
  const insertManualRecipient = database.prepare(`
    INSERT INTO campaign_manual_recipients (campaign_id, recipient_handle)
    VALUES (?, ?)
  `);

  const campaignInfo = insertCampaign.run(cleanName, cleanQuery, cleanMode);
  const campaignId = Number(campaignInfo.lastInsertRowid);
  deleteMessages.run(campaignId);
  deleteManualRecipients.run(campaignId);

  cleanMessages.forEach((body, index) => {
    insertMessage.run(campaignId, index + 1, body);
  });

  cleanManualRecipients.forEach((recipient) => {
    insertManualRecipient.run(campaignId, recipient);
  });

  return database.prepare(`
    SELECT id, name, target_query, send_mode, created_at, updated_at
    FROM campaigns
    WHERE id = ?
  `).get(campaignId);
}

function deleteCampaign(id) {
  const database = ensureDb();
  const existing = database.prepare('SELECT id FROM campaigns WHERE id = ?').get(id);
  if (!existing) {
    throw new Error('Campaign not found.');
  }

  database.prepare('DELETE FROM campaign_messages WHERE campaign_id = ?').run(id);
  database.prepare('DELETE FROM campaign_manual_recipients WHERE campaign_id = ?').run(id);
  database.prepare('DELETE FROM campaign_deliveries WHERE campaign_id = ?').run(id);
  database.prepare('DELETE FROM campaigns WHERE id = ?').run(id);
}

function saveAiQuerySuggestion(payload) {
  const businessType = String(payload?.businessType || '').trim();
  const targetAreas = Array.isArray(payload?.targetAreas)
    ? payload.targetAreas.map((value) => String(value || '').trim()).filter(Boolean)
    : [];
  const queries = Array.isArray(payload?.queries)
    ? payload.queries.map((value) => String(value || '').trim()).filter(Boolean)
    : [];
  const reason = String(payload?.reason || '').trim();
  const promptText = String(payload?.promptText || '').trim();
  const responseJson = String(payload?.responseJson || '').trim();

  if (!businessType) {
    throw new Error('AI suggestion business type is required.');
  }
  if (targetAreas.length < 2) {
    throw new Error('AI suggestion requires two target areas.');
  }
  if (queries.length < 2) {
    throw new Error('AI suggestion requires two lead queries.');
  }

  const database = ensureDb();
  const info = database.prepare(`
    INSERT INTO ai_query_suggestions (
      business_type, area_one, area_two, query_one, query_two, reason, prompt_text, response_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    businessType,
    targetAreas[0],
    targetAreas[1],
    queries[0],
    queries[1],
    reason,
    promptText,
    responseJson
  );

  return database.prepare(`
    SELECT
      id, business_type, area_one, area_two, query_one, query_two, reason, prompt_text, response_json, created_at
    FROM ai_query_suggestions
    WHERE id = ?
  `).get(Number(info.lastInsertRowid));
}

function listAiQuerySuggestions(limit = 12) {
  const database = ensureDb();
  return database.prepare(`
    SELECT
      id, business_type, area_one, area_two, query_one, query_two, reason, prompt_text, response_json, created_at
    FROM ai_query_suggestions
    ORDER BY id DESC
    LIMIT ?
  `).all(limit);
}

function deleteAiQuerySuggestion(id) {
  const database = ensureDb();
  const existing = database.prepare('SELECT id FROM ai_query_suggestions WHERE id = ?').get(id);
  if (!existing) {
    throw new Error('AI query suggestion not found.');
  }
  database.prepare('DELETE FROM ai_query_suggestions WHERE id = ?').run(id);
}

function clearAiQuerySuggestions() {
  const database = ensureDb();
  database.prepare('DELETE FROM ai_query_suggestions').run();
}

function saveVideoAsset(payload) {
  const database = ensureDb();
  const info = database.prepare(`
    INSERT INTO video_assets (
      title, original_prompt, effective_prompt, sora_prompt, video_description,
      sora_share_url, local_video_path, processed_video_url, imgur_url,
      uploaded_to_tiktok, uploaded_to_imgur
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    String(payload?.title || '').trim(),
    String(payload?.originalPrompt || '').trim(),
    String(payload?.effectivePrompt || '').trim(),
    String(payload?.soraPrompt || '').trim(),
    String(payload?.videoDescription || '').trim(),
    payload?.copiedLink || null,
    payload?.downloadedVideoPath || null,
    payload?.downloadedVideoUrl || null,
    payload?.imgurShareLink || null,
    payload?.uploadedToTikTok ? 1 : 0,
    payload?.uploadedToImgur ? 1 : 0
  );

  return database.prepare(`
    SELECT
      id, title, original_prompt, effective_prompt, sora_prompt, video_description,
      sora_share_url, local_video_path, processed_video_url, imgur_url,
      uploaded_to_tiktok, uploaded_to_imgur, created_at
    FROM video_assets
    WHERE id = ?
  `).get(Number(info.lastInsertRowid));
}

function listVideoAssets(limit = 20) {
  const database = ensureDb();
  return database.prepare(`
    SELECT
      id, title, original_prompt, effective_prompt, sora_prompt, video_description,
      sora_share_url, local_video_path, processed_video_url, imgur_url,
      uploaded_to_tiktok, uploaded_to_imgur, created_at
    FROM video_assets
    ORDER BY id DESC
    LIMIT ?
  `).all(limit).map((row) => ({
    ...row,
    uploaded_to_tiktok: Boolean(row.uploaded_to_tiktok),
    uploaded_to_imgur: Boolean(row.uploaded_to_imgur),
  }));
}

function recordCampaignDelivery({ campaignId, leadId = null, manualRecipient = null, recipientHandle, status = 'sent', errorText = null }) {
  const database = ensureDb();
  if (!campaignId) {
    throw new Error('Campaign id is required.');
  }
  if (!recipientHandle) {
    throw new Error('Recipient handle is required.');
  }

  const info = database.prepare(`
    INSERT INTO campaign_deliveries (campaign_id, lead_id, manual_recipient, recipient_handle, status, error_text)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    campaignId,
    leadId,
    manualRecipient,
    recipientHandle,
    status,
    errorText
  );

  return Number(info.lastInsertRowid);
}

module.exports = {
  DB_PATH,
  clearAiQuerySuggestions,
  deleteAiQuerySuggestion,
  deleteCampaign,
  deleteAllLeads,
  deleteLead,
  deleteLeadsByQuery,
  ensureDb,
  getCampaignById,
  getLeadSummary,
  listAiQuerySuggestions,
  listVideoAssets,
  getLeadCountForQuery,
  listLeads,
  listLeadsByQuery,
  listLeadQueries,
  listCampaigns,
  listSearchRuns,
  recordCampaignDelivery,
  recordSearch,
  saveAiQuerySuggestion,
  saveCampaign,
  saveVideoAsset,
  updateLead,
};
