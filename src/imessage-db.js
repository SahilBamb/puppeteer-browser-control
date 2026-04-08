const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.join(process.cwd(), 'data');
const DB_PATH = path.join(DATA_DIR, 'imessage-app.sqlite');

let db;

function ensureDb() {
  if (db) {
    return db;
  }

  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  db = new DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS campaigns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      recipient_handle TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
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

    CREATE TABLE IF NOT EXISTS send_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER,
      recipient_handle TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'sent',
      message_count INTEGER NOT NULL DEFAULT 0,
      cli_output TEXT,
      error_text TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      number TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_imessage_campaigns_updated_at
      ON campaigns(updated_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_imessage_campaign_messages_campaign
      ON campaign_messages(campaign_id, position, id);
    CREATE INDEX IF NOT EXISTS idx_imessage_send_runs_campaign
      ON send_runs(campaign_id, created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_imessage_contacts_sort
      ON contacts(sort_order ASC, id ASC);
  `);

  return db;
}

function listCampaigns(limit = 50) {
  const database = ensureDb();
  const campaigns = database.prepare(`
    SELECT id, name, recipient_handle, notes, created_at, updated_at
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
  const getLatestRun = database.prepare(`
    SELECT id, recipient_handle, status, message_count, cli_output, error_text, created_at
    FROM send_runs
    WHERE campaign_id = ?
    ORDER BY id DESC
    LIMIT 1
  `);
  const getRecentRuns = database.prepare(`
    SELECT id, recipient_handle, status, message_count, cli_output, error_text, created_at
    FROM send_runs
    WHERE campaign_id = ?
    ORDER BY id DESC
    LIMIT 5
  `);
  const getRunCount = database.prepare(`
    SELECT COUNT(*) AS count
    FROM send_runs
    WHERE campaign_id = ? AND status = 'sent'
  `);

  return campaigns.map((campaign) => ({
    ...campaign,
    messages: getMessages.all(campaign.id),
    sentCount: getRunCount.get(campaign.id)?.count || 0,
    latestRun: getLatestRun.get(campaign.id) || null,
    sendRuns: getRecentRuns.all(campaign.id),
  }));
}

function getCampaignById(id) {
  const database = ensureDb();
  const campaign = database.prepare(`
    SELECT id, name, recipient_handle, notes, created_at, updated_at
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

  const sendRuns = database.prepare(`
    SELECT id, recipient_handle, status, message_count, cli_output, error_text, created_at
    FROM send_runs
    WHERE campaign_id = ?
    ORDER BY id DESC
    LIMIT 10
  `).all(id);

  return {
    ...campaign,
    messages,
    sendRuns,
  };
}

function saveCampaign({ name, recipientHandle, notes = '', messages }) {
  const cleanName = String(name || '').trim();
  const cleanRecipientHandle = String(recipientHandle || '').trim();
  const cleanNotes = String(notes || '').trim();
  const cleanMessages = Array.isArray(messages)
    ? messages.map((message) => String(message || '').trim()).filter(Boolean)
    : [];

  if (!cleanName) {
    throw new Error('Campaign name is required.');
  }
  if (!cleanRecipientHandle) {
    throw new Error('Recipient number or handle is required.');
  }
  if (!cleanMessages.length) {
    throw new Error('At least one message is required.');
  }

  const database = ensureDb();
  const info = database.prepare(`
    INSERT INTO campaigns (name, recipient_handle, notes, updated_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
  `).run(cleanName, cleanRecipientHandle, cleanNotes);
  const campaignId = Number(info.lastInsertRowid);

  const insertMessage = database.prepare(`
    INSERT INTO campaign_messages (campaign_id, position, body)
    VALUES (?, ?, ?)
  `);

  cleanMessages.forEach((body, index) => {
    insertMessage.run(campaignId, index + 1, body);
  });

  return getCampaignById(campaignId);
}

function deleteCampaign(id) {
  const database = ensureDb();
  const existing = database.prepare('SELECT id FROM campaigns WHERE id = ?').get(id);
  if (!existing) {
    throw new Error('Campaign not found.');
  }

  database.prepare('DELETE FROM campaign_messages WHERE campaign_id = ?').run(id);
  database.prepare('DELETE FROM send_runs WHERE campaign_id = ?').run(id);
  database.prepare('DELETE FROM campaigns WHERE id = ?').run(id);
}

function recordSendRun({ campaignId = null, recipientHandle, status, messageCount, cliOutput = null, errorText = null }) {
  const database = ensureDb();
  const info = database.prepare(`
    INSERT INTO send_runs (campaign_id, recipient_handle, status, message_count, cli_output, error_text)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    campaignId,
    recipientHandle,
    status,
    messageCount,
    cliOutput,
    errorText
  );

  if (campaignId) {
    database.prepare(`
      UPDATE campaigns
      SET updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(campaignId);
  }

  return Number(info.lastInsertRowid);
}

function normalizeContactRow(row) {
  return {
    ...row,
    tagList: String(row.tags || '')
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean),
  };
}

function listContacts() {
  const database = ensureDb();
  return database.prepare(`
    SELECT id, name, number, tags, notes, sort_order, created_at, updated_at
    FROM contacts
    ORDER BY sort_order ASC, id ASC
  `).all().map(normalizeContactRow);
}

function getContactById(id) {
  const database = ensureDb();
  const row = database.prepare(`
    SELECT id, name, number, tags, notes, sort_order, created_at, updated_at
    FROM contacts
    WHERE id = ?
  `).get(id);

  return row ? normalizeContactRow(row) : null;
}

function listContactTags() {
  const tagSet = new Set();
  listContacts().forEach((contact) => {
    contact.tagList.forEach((tag) => tagSet.add(tag));
  });
  return Array.from(tagSet).sort((a, b) => a.localeCompare(b));
}

function getContactsByTag(tag) {
  const cleanTag = String(tag || '').trim().toLowerCase();
  if (!cleanTag) {
    return [];
  }

  return listContacts().filter((contact) =>
    contact.tagList.some((item) => item.toLowerCase() === cleanTag)
  );
}

function getNextContactOrder(database) {
  const row = database.prepare('SELECT COALESCE(MAX(sort_order), 0) AS max_order FROM contacts').get();
  return Number(row?.max_order || 0) + 1;
}

function saveContact({ name, number, tags = '', notes = '' }) {
  const cleanName = String(name || '').trim();
  const cleanNumber = String(number || '').trim();
  const cleanTags = String(tags || '')
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean)
    .join(', ');
  const cleanNotes = String(notes || '').trim();

  if (!cleanName) {
    throw new Error('Contact name is required.');
  }
  if (!cleanNumber) {
    throw new Error('Contact number is required.');
  }

  const database = ensureDb();
  const info = database.prepare(`
    INSERT INTO contacts (name, number, tags, notes, sort_order, updated_at)
    VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
  `).run(
    cleanName,
    cleanNumber,
    cleanTags,
    cleanNotes,
    getNextContactOrder(database)
  );

  return getContactById(Number(info.lastInsertRowid));
}

function updateContact(id, { name, number, tags = '', notes = '' }) {
  const cleanName = String(name || '').trim();
  const cleanNumber = String(number || '').trim();
  const cleanTags = String(tags || '')
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean)
    .join(', ');
  const cleanNotes = String(notes || '').trim();

  if (!cleanName) {
    throw new Error('Contact name is required.');
  }
  if (!cleanNumber) {
    throw new Error('Contact number is required.');
  }

  const database = ensureDb();
  const existing = database.prepare('SELECT id FROM contacts WHERE id = ?').get(id);
  if (!existing) {
    throw new Error('Contact not found.');
  }

  database.prepare(`
    UPDATE contacts
    SET name = ?, number = ?, tags = ?, notes = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(cleanName, cleanNumber, cleanTags, cleanNotes, id);

  return getContactById(id);
}

function deleteContact(id) {
  const database = ensureDb();
  const existing = database.prepare('SELECT id FROM contacts WHERE id = ?').get(id);
  if (!existing) {
    throw new Error('Contact not found.');
  }

  database.prepare('DELETE FROM contacts WHERE id = ?').run(id);
}

function reorderContacts(contactIds) {
  if (!Array.isArray(contactIds) || !contactIds.length) {
    throw new Error('Contact order is required.');
  }

  const database = ensureDb();
  const existingIds = new Set(database.prepare('SELECT id FROM contacts').all().map((row) => Number(row.id)));
  const uniqueIds = contactIds.map((id) => Number(id));

  if (uniqueIds.some((id) => !existingIds.has(id))) {
    throw new Error('Contact order contains an unknown contact.');
  }
  if (uniqueIds.length !== existingIds.size) {
    throw new Error('Contact order must include every contact exactly once.');
  }

  const updateStmt = database.prepare(`
    UPDATE contacts
    SET sort_order = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `);

  uniqueIds.forEach((id, index) => {
    updateStmt.run(index + 1, id);
  });

  return listContacts();
}

module.exports = {
  DB_PATH,
  deleteCampaign,
  deleteContact,
  ensureDb,
  getCampaignById,
  getContactById,
  getContactsByTag,
  listCampaigns,
  listContacts,
  listContactTags,
  recordSendRun,
  reorderContacts,
  saveCampaign,
  saveContact,
  updateContact,
};
