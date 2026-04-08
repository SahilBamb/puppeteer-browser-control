const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { URL } = require('url');
const {
  DB_PATH,
  ensureDb,
  listContacts,
  listContactTags,
  recordSendRun,
  reorderContacts,
  saveContact,
  updateContact,
  deleteContact,
} = require('./imessage-db');

const PORT = Number(process.env.IMESSAGE_APP_PORT || 3010);
const IMESSAGE_CLI_PATH = path.join(process.cwd(), 'imessage_cli.py');

let activeSendJob = null;
let latestSendResult = null;

ensureDb();

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += String(chunk);
      if (body.length > 1_000_000) {
        reject(new Error('Request body is too large.'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!body.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch (_error) {
        reject(new Error('Request body must be valid JSON.'));
      }
    });
    req.on('error', reject);
  });
}

function getDashboardPayload() {
  return {
    activeSendJob,
    latestSendResult,
    contacts: listContacts(),
    tags: listContactTags(),
    dbPath: DB_PATH,
  };
}

function runIMessageCli(recipientHandle, messages) {
  return new Promise((resolve, reject) => {
    const args = [
      IMESSAGE_CLI_PATH,
      'send-ui',
      recipientHandle,
      '--messages-json',
      JSON.stringify(messages),
      '--between-seconds',
      '1.8',
      '--send-delay',
      '0.5',
    ];

    const child = spawn('python3', args, {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (error) => {
      reject(error);
    });
    child.on('close', (code) => {
      if (code === 0) {
        resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
        return;
      }
      reject(new Error((stderr || stdout || `imessage_cli.py exited with code ${code}`).trim()));
    });
  });
}

function normalizeRecipients(recipientHandles) {
  const rawList = Array.isArray(recipientHandles)
    ? recipientHandles
    : String(recipientHandles || '')
      .split(/[\n,]+/g);

  const seen = new Set();
  return rawList
    .map((item) => String(item || '').trim())
    .filter(Boolean)
    .filter((item) => {
      if (seen.has(item)) {
        return false;
      }
      seen.add(item);
      return true;
    });
}

async function sendAdHoc(recipientHandles, messages) {
  const cleanRecipients = normalizeRecipients(recipientHandles);
  const cleanMessages = Array.isArray(messages)
    ? messages.map((message) => String(message || '').trim()).filter(Boolean)
    : [];

  if (!cleanRecipients.length) {
    throw new Error('Add at least one recipient before sending.');
  }
  if (!cleanMessages.length) {
    throw new Error('Add at least one message before sending.');
  }

  activeSendJob = {
    recipientHandle: cleanRecipients.join(', '),
    recipientCount: cleanRecipients.length,
    messageCount: cleanMessages.length,
    statusText: `Sending ${cleanMessages.length} message(s) to ${cleanRecipients.length} recipient(s)...`,
    startedAt: Date.now(),
  };
  latestSendResult = null;

  const results = [];

  try {
    for (let index = 0; index < cleanRecipients.length; index += 1) {
      const recipientHandle = cleanRecipients[index];
      activeSendJob.statusText = `Sending ${index + 1} of ${cleanRecipients.length} to ${recipientHandle}...`;

      try {
        const cliResult = await runIMessageCli(recipientHandle, cleanMessages);
        recordSendRun({
          campaignId: null,
          recipientHandle,
          status: 'sent',
          messageCount: cleanMessages.length,
          cliOutput: cliResult.stdout || cliResult.stderr || null,
          errorText: null,
        });
        results.push({
          recipientHandle,
          ok: true,
          output: cliResult.stdout || cliResult.stderr || '',
        });
      } catch (error) {
        recordSendRun({
          campaignId: null,
          recipientHandle,
          status: 'failed',
          messageCount: cleanMessages.length,
          cliOutput: null,
          errorText: error.message || 'Unknown send failure.',
        });
        results.push({
          recipientHandle,
          ok: false,
          error: error.message || 'Unknown send failure.',
        });
      }
    }

    const successCount = results.filter((item) => item.ok).length;
    const failedCount = results.length - successCount;
    latestSendResult = {
      ok: failedCount === 0,
      recipientHandles: cleanRecipients,
      messageCount: cleanMessages.length,
      successCount,
      failedCount,
      results,
      completedAt: Date.now(),
    };
    return latestSendResult;
  } finally {
    activeSendJob = null;
  }
}

function renderHtml() {
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>iMessage Campaign Sender</title>
    <style>
      :root {
        --bg: #e9ebfb;
        --panel: rgba(255, 255, 255, 0.64);
        --panel-strong: rgba(255, 255, 255, 0.82);
        --panel-soft: rgba(248, 249, 255, 0.78);
        --ink: #171a2f;
        --muted: #66708f;
        --line: rgba(44, 53, 94, 0.1);
        --accent: #1c8dff;
        --accent-strong: #135ddf;
        --accent-lilac: #8f73ff;
        --accent-peach: #ffd98a;
        --ok: #0f9b6f;
        --danger: #c04343;
        --shadow: 0 30px 80px rgba(44, 53, 94, 0.14);
        --shadow-soft: 0 18px 48px rgba(44, 53, 94, 0.1);
        --radius-xl: 34px;
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        font-family: "Avenir Next", "Helvetica Neue", sans-serif;
        color: var(--ink);
        background:
          radial-gradient(circle at 10% 10%, rgba(143, 115, 255, 0.23), transparent 26%),
          radial-gradient(circle at 88% 14%, rgba(255, 217, 138, 0.24), transparent 22%),
          radial-gradient(circle at 50% 90%, rgba(28, 141, 255, 0.14), transparent 30%),
          var(--bg);
        overflow-x: hidden;
      }
      body::before,
      body::after {
        content: '';
        position: fixed;
        pointer-events: none;
        border-radius: 999px;
        filter: blur(18px);
        opacity: 0.8;
      }
      body::before {
        width: 520px;
        height: 520px;
        top: -180px;
        right: -120px;
        background: radial-gradient(circle, rgba(255, 245, 203, 0.9), rgba(255, 245, 203, 0));
      }
      body::after {
        width: 460px;
        height: 460px;
        left: -120px;
        bottom: -160px;
        background: radial-gradient(circle, rgba(173, 192, 255, 0.9), rgba(173, 192, 255, 0));
      }
      .shell {
        width: min(1460px, calc(100% - 40px));
        margin: 32px auto;
        display: grid;
        grid-template-columns: 88px minmax(0, 1fr);
        gap: 20px;
        align-items: stretch;
      }
      .rail,
      .workspace {
        background: var(--panel);
        border: 1px solid var(--line);
        box-shadow: var(--shadow);
        backdrop-filter: blur(24px);
      }
      .rail {
        border-radius: 32px;
        padding: 20px 14px;
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 14px;
      }
      .rail-spacer { flex: 1; }
      .rail-button {
        width: 48px;
        height: 48px;
        border-radius: 18px;
        border: 1px solid var(--line);
        background: rgba(255, 255, 255, 0.72);
        color: var(--ink);
        display: grid;
        place-items: center;
        font-size: 22px;
        font-weight: 500;
        box-shadow: var(--shadow-soft);
        cursor: pointer;
        transition: transform 180ms ease, box-shadow 180ms ease, background 180ms ease;
      }
      .rail-button:hover,
      .rail-button.active {
        transform: translateY(-1px);
      }
      .rail-button.primary,
      .rail-button.active {
        background: linear-gradient(180deg, rgba(34, 37, 64, 0.98), rgba(23, 26, 47, 0.98));
        color: white;
        border-color: transparent;
      }
      .workspace {
        border-radius: 40px;
        padding: 28px;
        display: grid;
        gap: 24px;
      }
      .topbar {
        display: flex;
        justify-content: space-between;
        gap: 16px;
        align-items: center;
        flex-wrap: wrap;
      }
      .brand-row,
      .topbar-actions,
      .mode-toggle,
      .composer-actions,
      .contacts-toolbar,
      .modal-actions,
      .contact-row-actions {
        display: flex;
        gap: 12px;
        align-items: center;
        flex-wrap: wrap;
      }
      .brand-badge,
      .soft-chip,
      .status-pill {
        border: 1px solid var(--line);
        background: rgba(255, 255, 255, 0.72);
        border-radius: 999px;
        padding: 10px 14px;
        font-size: 13px;
        color: var(--muted);
      }
      .brand-badge {
        display: inline-flex;
        gap: 10px;
        align-items: center;
        padding: 12px 16px;
        color: var(--ink);
      }
      .brand-orb {
        width: 12px;
        height: 12px;
        border-radius: 999px;
        background: linear-gradient(135deg, var(--accent-lilac), var(--accent));
        box-shadow: 0 0 0 6px rgba(143, 115, 255, 0.14);
      }
      .app-name {
        margin: 0;
        font-size: 18px;
        letter-spacing: -0.02em;
      }
      .hero-panel,
      .panel {
        background: linear-gradient(180deg, rgba(255, 255, 255, 0.8), rgba(248, 249, 255, 0.68));
        border: 1px solid var(--line);
        border-radius: var(--radius-xl);
        box-shadow: var(--shadow);
        backdrop-filter: blur(18px);
      }
      .hero-panel {
        padding: 32px 34px;
        position: relative;
        overflow: hidden;
      }
      .hero-panel::after {
        content: '';
        position: absolute;
        width: 360px;
        height: 360px;
        right: -120px;
        top: -160px;
        border-radius: 999px;
        background: radial-gradient(circle, rgba(28, 141, 255, 0.16), rgba(28, 141, 255, 0));
      }
      .eyebrow {
        display: inline-flex;
        align-items: center;
        gap: 10px;
        font-size: 12px;
        letter-spacing: 0.12em;
        text-transform: uppercase;
        color: var(--accent-strong);
        font-weight: 800;
      }
      h1 {
        margin: 8px 0 0;
        font-size: clamp(40px, 6vw, 68px);
        line-height: 0.96;
        letter-spacing: -0.045em;
        max-width: 640px;
      }
      .view {
        display: none;
      }
      .view.active {
        display: grid;
        gap: 18px;
      }
      .panel {
        padding: 26px;
      }
      .composer-shell,
      .stack,
      .contact-modal-form {
        display: grid;
        gap: 16px;
      }
      .composer-top,
      .contacts-head {
        display: flex;
        justify-content: space-between;
        gap: 16px;
        align-items: center;
        flex-wrap: wrap;
      }
      .composer-head h2,
      .contacts-head h2 {
        margin: 0;
        font-size: 28px;
        letter-spacing: -0.03em;
      }
      .field-label,
      label {
        font-size: 12px;
        font-weight: 800;
        text-transform: uppercase;
        letter-spacing: 0.08em;
        color: var(--muted);
      }
      .field-shell {
        border-radius: 24px;
        border: 1px solid var(--line);
        background: rgba(255, 255, 255, 0.78);
        padding: 16px 18px;
        display: grid;
        gap: 10px;
      }
      input[type="text"],
      textarea,
      select {
        width: 100%;
        border: 1px solid transparent;
        background: rgba(255, 255, 255, 0.86);
        color: var(--ink);
        border-radius: 18px;
        padding: 16px 18px;
        font: inherit;
        outline: none;
        box-shadow: inset 0 0 0 1px rgba(44, 53, 94, 0.06);
      }
      textarea {
        min-height: 120px;
        resize: vertical;
        line-height: 1.62;
      }
      input[type="text"]:focus,
      textarea:focus,
      select:focus {
        border-color: rgba(28, 141, 255, 0.28);
        box-shadow:
          inset 0 0 0 1px rgba(28, 141, 255, 0.24),
          0 0 0 5px rgba(28, 141, 255, 0.09);
      }
      button {
        border: 0;
        border-radius: 18px;
        padding: 14px 20px;
        font: inherit;
        font-weight: 800;
        cursor: pointer;
        transition: transform 160ms ease, box-shadow 160ms ease, opacity 160ms ease;
      }
      .primary {
        background: linear-gradient(180deg, rgba(29, 31, 56, 0.98), rgba(20, 23, 44, 0.98));
        color: white;
        box-shadow: 0 16px 34px rgba(23, 26, 47, 0.22);
      }
      .secondary {
        background: rgba(255, 255, 255, 0.88);
        color: var(--ink);
        border: 1px solid var(--line);
        box-shadow: var(--shadow-soft);
      }
      .danger {
        background: rgba(192, 67, 67, 0.1);
        color: var(--danger);
        border: 1px solid rgba(192, 67, 67, 0.12);
        box-shadow: none;
      }
      .ghost {
        background: transparent;
        color: var(--muted);
        border: 1px solid var(--line);
      }
      .icon-button {
        width: 42px;
        height: 42px;
        padding: 0;
        border-radius: 999px;
        display: grid;
        place-items: center;
        font-size: 24px;
        line-height: 1;
      }
      button:hover { transform: translateY(-1px); }
      button:disabled {
        opacity: 0.62;
        cursor: wait;
        transform: none;
      }
      .mode-toggle {
        padding: 6px;
        border-radius: 999px;
        border: 1px solid var(--line);
        background: rgba(255, 255, 255, 0.72);
      }
      .mode-chip {
        border-radius: 999px;
        padding: 10px 14px;
        color: var(--muted);
      }
      .mode-chip.active {
        background: linear-gradient(180deg, rgba(29, 31, 56, 0.98), rgba(20, 23, 44, 0.98));
        color: white;
      }
      .status-box {
        display: grid;
        gap: 6px;
        padding: 14px 18px;
        border-radius: 22px;
        border: 1px solid var(--line);
        background: linear-gradient(180deg, rgba(255, 255, 255, 0.86), rgba(243, 246, 255, 0.72));
      }
      .status-value {
        margin: 0;
        color: var(--muted);
        line-height: 1.45;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .success { color: var(--ok); }
      .error { color: var(--danger); }
      .message-flow {
        display: grid;
        gap: 0;
      }
      .message-step {
        display: grid;
        grid-template-columns: 56px minmax(0, 1fr);
        gap: 16px;
      }
      .message-track {
        display: grid;
        justify-items: center;
        padding-top: 10px;
      }
      .step-dot {
        width: 42px;
        height: 42px;
        border-radius: 999px;
        display: grid;
        place-items: center;
        background: linear-gradient(180deg, rgba(28, 141, 255, 0.12), rgba(143, 115, 255, 0.16));
        border: 1px solid rgba(28, 141, 255, 0.14);
        color: var(--accent-strong);
        font-size: 14px;
        font-weight: 800;
      }
      .track-line {
        width: 2px;
        min-height: 64px;
        background: linear-gradient(180deg, rgba(28, 141, 255, 0.32), rgba(143, 115, 255, 0.08));
        border-radius: 999px;
      }
      .message-card {
        display: grid;
        gap: 14px;
        border-radius: 24px;
        border: 1px solid var(--line);
        background: rgba(255, 255, 255, 0.82);
        padding: 18px;
        box-shadow: var(--shadow-soft);
      }
      .message-head {
        display: flex;
        justify-content: space-between;
        align-items: center;
      }
      .message-index strong {
        color: var(--ink);
        font-size: 16px;
        margin-left: 6px;
        letter-spacing: -0.03em;
        text-transform: none;
      }
      .add-link {
        display: grid;
        grid-template-columns: 56px minmax(0, 1fr);
        gap: 16px;
        align-items: center;
        margin: 12px 0;
      }
      .add-link-label {
        display: flex;
        justify-content: center;
      }
      .composer-actions {
        justify-content: center;
      }
      .button-cluster {
        width: 100%;
        display: flex;
        justify-content: center;
        gap: 12px;
        flex-wrap: wrap;
      }
      .hidden {
        display: none !important;
      }
      .contacts-table {
        display: grid;
        gap: 12px;
      }
      .contacts-table-header,
      .contact-row {
        display: grid;
        grid-template-columns: 44px minmax(150px, 1.1fr) minmax(180px, 1fr) minmax(120px, 0.8fr) minmax(180px, 1.2fr) 140px;
        gap: 12px;
        align-items: center;
      }
      .contacts-table-header {
        padding: 0 8px;
        color: var(--muted);
      }
      .contact-row {
        position: relative;
        padding: 14px;
        border-radius: 22px;
        border: 1px solid var(--line);
        background: rgba(255, 255, 255, 0.82);
        box-shadow: var(--shadow-soft);
      }
      .contact-row.dragging {
        opacity: 0.5;
      }
      .drag-handle {
        font-size: 22px;
        color: var(--muted);
        cursor: grab;
        user-select: none;
        text-align: center;
      }
      .contact-icon-actions {
        position: absolute;
        top: 10px;
        right: 12px;
        display: flex;
        gap: 8px;
        opacity: 0.88;
      }
      .contact-icon-button {
        width: 32px;
        height: 32px;
        padding: 0;
        border-radius: 999px;
        display: grid;
        place-items: center;
        background: rgba(255, 255, 255, 0.88);
        border: 1px solid rgba(44, 53, 94, 0.08);
        color: var(--muted);
        box-shadow: none;
        font-size: 14px;
      }
      .contact-icon-button.edit:hover {
        color: var(--accent-strong);
        background: rgba(28, 141, 255, 0.1);
        border-color: rgba(28, 141, 255, 0.16);
      }
      .contact-icon-button.delete:hover {
        color: var(--danger);
        background: rgba(192, 67, 67, 0.1);
        border-color: rgba(192, 67, 67, 0.16);
      }
      .tag-pill-list {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
      }
      .tag-pill {
        padding: 8px 10px;
        border-radius: 999px;
        background: rgba(28, 141, 255, 0.08);
        border: 1px solid rgba(28, 141, 255, 0.12);
        color: var(--accent-strong);
        font-size: 12px;
        font-weight: 700;
      }
      .empty-state {
        padding: 22px;
        border-radius: 24px;
        border: 1px dashed rgba(44, 53, 94, 0.18);
        color: var(--muted);
        text-align: center;
        background: rgba(255, 255, 255, 0.48);
      }
      .modal-backdrop {
        position: fixed;
        inset: 0;
        display: none;
        align-items: center;
        justify-content: center;
        background: rgba(15, 18, 37, 0.24);
        backdrop-filter: blur(10px);
        z-index: 50;
      }
      .modal-backdrop.open {
        display: flex;
      }
      .modal-card {
        width: min(560px, calc(100% - 28px));
        border-radius: 28px;
        border: 1px solid var(--line);
        background: rgba(255, 255, 255, 0.92);
        box-shadow: var(--shadow);
        padding: 24px;
      }
      .modal-head {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 16px;
        margin-bottom: 16px;
      }
      .modal-head h3 {
        margin: 0;
        font-size: 24px;
        letter-spacing: -0.03em;
      }
      .modal-copy {
        margin: 0 0 18px;
        color: var(--muted);
        line-height: 1.6;
      }
      .checkbox-row {
        display: flex;
        gap: 10px;
        align-items: flex-start;
        color: var(--muted);
        font-size: 14px;
      }
      .checkbox-row input {
        margin-top: 3px;
      }
      .flash-in {
        animation: cardIn 280ms cubic-bezier(0.2, 0.8, 0.2, 1);
      }
      .button-pop {
        animation: buttonPop 220ms ease;
      }
      .button-glow {
        box-shadow:
          0 0 0 0 rgba(28, 141, 255, 0.2),
          0 16px 34px rgba(23, 26, 47, 0.22);
        animation: buttonGlow 520ms ease;
      }
      @keyframes cardIn {
        0% { opacity: 0; transform: translateY(18px) scale(0.985); }
        100% { opacity: 1; transform: translateY(0) scale(1); }
      }
      @keyframes buttonPop {
        0% { transform: scale(1); }
        50% { transform: scale(0.94); }
        100% { transform: scale(1); }
      }
      @keyframes buttonGlow {
        0% {
          box-shadow: 0 0 0 0 rgba(28, 141, 255, 0.18), 0 16px 34px rgba(23, 26, 47, 0.22);
        }
        60% {
          box-shadow: 0 0 0 10px rgba(28, 141, 255, 0), 0 20px 40px rgba(23, 26, 47, 0.24);
        }
        100% {
          box-shadow: 0 0 0 0 rgba(28, 141, 255, 0), 0 16px 34px rgba(23, 26, 47, 0.22);
        }
      }
      @media (max-width: 1100px) {
        .contacts-table-header,
        .contact-row {
          grid-template-columns: 36px minmax(120px, 1fr) minmax(140px, 1fr) minmax(100px, 0.8fr) minmax(120px, 1fr) 120px;
        }
      }
      @media (max-width: 860px) {
        .shell {
          width: min(100% - 18px, 1460px);
          grid-template-columns: 1fr;
        }
        .rail {
          flex-direction: row;
          justify-content: space-between;
          border-radius: 26px;
          padding: 14px;
        }
        .rail-spacer {
          display: none;
        }
        .workspace {
          border-radius: 28px;
          padding: 18px;
        }
        .hero-panel,
        .panel {
          border-radius: 24px;
        }
        .message-step,
        .add-link {
          grid-template-columns: 40px minmax(0, 1fr);
        }
        .contacts-table-header {
          display: none;
        }
        .contact-row {
          grid-template-columns: 36px 1fr;
          gap: 14px;
        }
      }
    </style>
  </head>
  <body>
    <div class="shell">
      <aside class="rail">
        <button class="rail-button primary active" type="button" data-view-button="composer">+</button>
        <div class="rail-button">o</div>
        <button class="rail-button" type="button" data-view-button="contacts">@</button>
        <div class="rail-button">#</div>
        <div class="rail-spacer"></div>
        <div class="rail-button">*</div>
      </aside>

      <main class="workspace">
        <div class="topbar">
          <div class="brand-row">
            <div class="brand-badge">
              <span class="brand-orb"></span>
              <p class="app-name">Messages Flow</p>
            </div>
            <div class="soft-chip">Local app</div>
          </div>
          <div class="topbar-actions">
            <div class="soft-chip">Runs on <code>127.0.0.1:${PORT}</code></div>
            <div class="soft-chip">SQLite <code>${DB_PATH}</code></div>
          </div>
        </div>

        <section class="hero-panel">
          <div class="eyebrow">Texting app</div>
          <h1>Compose, organize, and send.</h1>
        </section>

        <section id="view-composer" class="view active">
          <section class="panel">
            <form id="composer-form" class="composer-shell">
              <div class="composer-top">
                <div class="composer-head">
                  <h2>New text</h2>
                </div>
                <div class="mode-toggle">
                  <button id="mode-single" class="mode-chip active" type="button" data-mode="single">Single</button>
                  <button id="mode-multi" class="mode-chip" type="button" data-mode="multi">Multiple</button>
                </div>
              </div>

              <div id="single-recipient-shell" class="field-shell">
                <label for="recipient-handle">Recipient Number or iMessage Handle</label>
                <input id="recipient-handle" type="text" placeholder="+1 312 555 0123" />
              </div>

              <div id="multi-recipient-shell" class="stack hidden">
                <div class="field-shell">
                  <label for="tag-filter">Contact Tag</label>
                  <select id="tag-filter">
                    <option value="">Select a tag</option>
                  </select>
                </div>
                <div class="field-shell">
                  <label for="recipient-list">Recipients</label>
                  <textarea id="recipient-list" placeholder="Recipients with the selected tag will appear here."></textarea>
                </div>
              </div>

              <div class="status-box">
                <p class="field-label">Live Status</p>
                <p id="status-text" class="status-value">Idle</p>
              </div>

              <div class="stack">
                <p class="field-label">Message Flow</p>
                <div id="message-list" class="message-flow"></div>
              </div>

              <div class="composer-actions">
                <div class="button-cluster">
                  <button id="send-button" class="primary" type="submit">Send Now</button>
                  <button id="reset-button" class="secondary" type="button">Reset</button>
                </div>
              </div>
            </form>
          </section>
        </section>

        <section id="view-contacts" class="view">
          <section class="panel">
            <div class="contacts-head">
              <h2>Contacts</h2>
              <div class="contacts-toolbar">
                <button id="add-contact-button" class="primary" type="button">Add Contact</button>
              </div>
            </div>
            <div class="contacts-table-header">
              <div></div>
              <div class="field-label">Name</div>
              <div class="field-label">Number</div>
              <div class="field-label">Tags</div>
              <div class="field-label">Notes</div>
              <div class="field-label">Actions</div>
            </div>
            <div id="contacts-table" class="contacts-table"></div>
          </section>
        </section>
      </main>
    </div>

    <div id="contact-modal" class="modal-backdrop">
      <div class="modal-card flash-in">
        <div class="modal-head">
          <h3 id="contact-modal-title">Add Contact</h3>
          <button id="close-contact-modal" class="secondary icon-button" type="button">&times;</button>
        </div>
        <form id="contact-form" class="contact-modal-form">
          <input id="contact-id" type="hidden" />
          <div class="field-shell">
            <label for="contact-name">Name</label>
            <input id="contact-name" type="text" placeholder="Jane Doe" />
          </div>
          <div class="field-shell">
            <label for="contact-number">Number</label>
            <input id="contact-number" type="text" placeholder="+1 312 555 0123" />
          </div>
          <div class="field-shell">
            <label for="contact-tags">Tags</label>
            <input id="contact-tags" type="text" placeholder="vip, follow-up, salon" />
          </div>
          <div class="field-shell">
            <label for="contact-notes">Notes</label>
            <textarea id="contact-notes" placeholder="Optional notes"></textarea>
          </div>
          <div class="modal-actions">
            <button id="save-contact-button" class="primary" type="submit">Save Contact</button>
            <button id="cancel-contact-button" class="secondary" type="button">Cancel</button>
          </div>
        </form>
      </div>
    </div>

    <div id="delete-contact-modal" class="modal-backdrop">
      <div class="modal-card flash-in">
        <div class="modal-head">
          <h3>Delete Contact</h3>
          <button id="close-delete-modal" class="secondary icon-button" type="button">&times;</button>
        </div>
        <p id="delete-contact-copy" class="modal-copy">Are you sure you want to delete this contact?</p>
        <label class="checkbox-row">
          <input id="hide-delete-warning" type="checkbox" />
          <span>Don't show this warning again</span>
        </label>
        <div class="modal-actions" style="margin-top:18px;">
          <button id="confirm-delete-button" class="danger" type="button">Delete</button>
          <button id="cancel-delete-button" class="secondary" type="button">Cancel</button>
        </div>
      </div>
    </div>

    <script>
      const DELETE_WARNING_KEY = 'imessage_app_hide_delete_warning';
      const state = {
        view: 'composer',
        mode: 'single',
        contacts: [],
        tags: [],
        activeSendJob: null,
        latestSendResult: null,
        draggingContactId: null,
        pendingDeleteContactId: null,
      };

      const composerForm = document.getElementById('composer-form');
      const recipientHandleInput = document.getElementById('recipient-handle');
      const recipientListInput = document.getElementById('recipient-list');
      const tagFilterSelect = document.getElementById('tag-filter');
      const messageListEl = document.getElementById('message-list');
      const statusTextEl = document.getElementById('status-text');
      const sendButton = document.getElementById('send-button');
      const resetButton = document.getElementById('reset-button');
      const singleRecipientShell = document.getElementById('single-recipient-shell');
      const multiRecipientShell = document.getElementById('multi-recipient-shell');
      const contactsTableEl = document.getElementById('contacts-table');
      const contactModalEl = document.getElementById('contact-modal');
      const contactModalTitleEl = document.getElementById('contact-modal-title');
      const contactForm = document.getElementById('contact-form');
      const contactIdInput = document.getElementById('contact-id');
      const contactNameInput = document.getElementById('contact-name');
      const contactNumberInput = document.getElementById('contact-number');
      const contactTagsInput = document.getElementById('contact-tags');
      const contactNotesInput = document.getElementById('contact-notes');
      const deleteContactModalEl = document.getElementById('delete-contact-modal');
      const deleteContactCopyEl = document.getElementById('delete-contact-copy');
      const hideDeleteWarningInput = document.getElementById('hide-delete-warning');

      function escapeHtml(value) {
        return String(value ?? '')
          .replaceAll('&', '&amp;')
          .replaceAll('<', '&lt;')
          .replaceAll('>', '&gt;')
          .replaceAll('"', '&quot;')
          .replaceAll("'", '&#39;');
      }

      function pulseButton(button, glow) {
        if (!button) return;
        button.classList.remove('button-pop', 'button-glow');
        void button.offsetWidth;
        button.classList.add('button-pop');
        if (glow) {
          button.classList.add('button-glow');
          window.setTimeout(() => button.classList.remove('button-glow'), 560);
        }
      }

      function animateIn(element) {
        if (!element) return;
        element.classList.add('flash-in');
        window.setTimeout(() => element.classList.remove('flash-in'), 320);
      }

      function setStatus(text, tone) {
        statusTextEl.textContent = text;
        statusTextEl.className = 'status-value' + (tone ? ' ' + tone : '');
      }

      function parseRecipients(text) {
        return String(text || '')
          .split(/[\\n,]+/g)
          .map((item) => item.trim())
          .filter(Boolean);
      }

      function setView(view) {
        state.view = view;
        document.querySelectorAll('[data-view-button]').forEach((button) => {
          const active = button.dataset.viewButton === view;
          button.classList.toggle('active', active);
          button.classList.toggle('primary', active);
        });
        document.querySelectorAll('.view').forEach((section) => {
          section.classList.toggle('active', section.id === 'view-' + view);
        });
      }

      function setMode(mode) {
        state.mode = mode;
        document.querySelectorAll('[data-mode]').forEach((button) => {
          button.classList.toggle('active', button.dataset.mode === mode);
        });
        singleRecipientShell.classList.toggle('hidden', mode !== 'single');
        multiRecipientShell.classList.toggle('hidden', mode !== 'multi');
        if (mode === 'multi') {
          fillRecipientsFromSelectedTag();
        }
      }

      function fillRecipientsFromSelectedTag() {
        const tag = tagFilterSelect.value.trim().toLowerCase();
        if (!tag) {
          recipientListInput.value = '';
          return;
        }
        const recipients = state.contacts
          .filter((contact) => (contact.tagList || []).some((item) => item.toLowerCase() === tag))
          .map((contact) => contact.number)
          .filter(Boolean);
        recipientListInput.value = recipients.join('\\n');
      }

      function renumberMessages() {
        messageListEl.querySelectorAll('[data-message-card]').forEach((item, index, list) => {
          const label = item.querySelector('[data-message-index]');
          const dot = item.querySelector('[data-step-dot]');
          const line = item.querySelector('[data-track-line]');
          if (label) {
            label.innerHTML = 'Step <strong>' + (index + 1) + '</strong>';
          }
          if (dot) {
            dot.textContent = index + 1;
          }
          if (line) {
            line.style.visibility = index === list.length - 1 ? 'hidden' : 'visible';
          }
        });
      }

      function addMessageField(value = '', afterStep = null) {
        const wrapper = document.createElement('div');
        wrapper.className = 'message-step';
        wrapper.dataset.messageCard = 'true';
        wrapper.innerHTML =
          '<div class="message-track">' +
            '<div class="step-dot" data-step-dot></div>' +
            '<div class="track-line" data-track-line></div>' +
          '</div>' +
          '<div class="stack">' +
            '<div class="message-card">' +
              '<div class="message-head">' +
                '<div class="field-label message-index" data-message-index></div>' +
                '<button class="secondary icon-button" type="button" data-remove-message>&times;</button>' +
              '</div>' +
              '<textarea data-message-body placeholder="Write the next message in the sequence..."></textarea>' +
            '</div>' +
            '<div class="add-link">' +
              '<div></div>' +
              '<div class="add-link-label"><button class="secondary icon-button" type="button" data-add-next>+</button></div>' +
            '</div>' +
          '</div>';

        const textarea = wrapper.querySelector('[data-message-body]');
        textarea.value = value;

        wrapper.querySelector('[data-remove-message]').addEventListener('click', () => {
          pulseButton(wrapper.querySelector('[data-remove-message]'));
          wrapper.animate(
            [
              { opacity: 1, transform: 'translateY(0) scale(1)' },
              { opacity: 0, transform: 'translateY(-10px) scale(0.98)' },
            ],
            { duration: 180, easing: 'ease' }
          ).onfinish = () => {
            wrapper.remove();
            if (!messageListEl.querySelector('[data-message-card]')) {
              addMessageField('');
            }
            renumberMessages();
          };
        });

        wrapper.querySelector('[data-add-next]').addEventListener('click', () => {
          pulseButton(wrapper.querySelector('[data-add-next]'), true);
          addMessageField('', wrapper);
        });

        if (afterStep && afterStep.parentNode === messageListEl) {
          messageListEl.insertBefore(wrapper, afterStep.nextSibling);
        } else {
          messageListEl.appendChild(wrapper);
        }
        animateIn(wrapper);
        renumberMessages();
      }

      function resetComposer() {
        recipientHandleInput.value = '';
        recipientListInput.value = '';
        tagFilterSelect.value = '';
        messageListEl.innerHTML = '';
        addMessageField('');
        setMode('single');
      }

      function renderTagOptions() {
        const options = ['<option value="">Select a tag</option>']
          .concat(state.tags.map((tag) => '<option value="' + escapeHtml(tag) + '">' + escapeHtml(tag) + '</option>'));
        tagFilterSelect.innerHTML = options.join('');
      }

      function renderContacts() {
        if (!state.contacts.length) {
          contactsTableEl.innerHTML = '<div class="empty-state">No contacts yet. Use Add Contact to start building tag-based recipient groups.</div>';
          return;
        }

        contactsTableEl.innerHTML = state.contacts.map((contact) => {
          const tagHtml = (contact.tagList || []).length
            ? '<div class="tag-pill-list">' + contact.tagList.map((tag) => '<span class="tag-pill">' + escapeHtml(tag) + '</span>').join('') + '</div>'
            : '<span class="soft-chip">No tags</span>';

          return (
            '<div class="contact-row" draggable="true" data-contact-row="' + contact.id + '">' +
              '<div class="contact-icon-actions">' +
                '<button class="contact-icon-button edit" type="button" title="Edit contact" aria-label="Edit contact" data-edit-contact="' + contact.id + '">✎</button>' +
                '<button class="contact-icon-button delete" type="button" title="Delete contact" aria-label="Delete contact" data-delete-contact="' + contact.id + '">×</button>' +
              '</div>' +
              '<div class="drag-handle" data-drag-handle title="Drag to reorder">::</div>' +
              '<div><strong>' + escapeHtml(contact.name) + '</strong></div>' +
              '<div>' + escapeHtml(contact.number) + '</div>' +
              '<div>' + tagHtml + '</div>' +
              '<div>' + escapeHtml(contact.notes || '') + '</div>' +
              '<div class="contact-row-actions"></div>' +
            '</div>'
          );
        }).join('');

        contactsTableEl.querySelectorAll('[data-edit-contact]').forEach((button) => {
          button.addEventListener('click', () => {
            pulseButton(button);
            const contact = state.contacts.find((item) => String(item.id) === button.dataset.editContact);
            if (contact) {
              openContactModal(contact);
            }
          });
        });

        contactsTableEl.querySelectorAll('[data-delete-contact]').forEach((button) => {
          button.addEventListener('click', async () => {
            pulseButton(button);
            const contact = state.contacts.find((item) => String(item.id) === button.dataset.deleteContact);
            if (!contact) {
              return;
            }
            if (shouldHideDeleteWarning()) {
              await deleteContactById(contact.id);
              return;
            }
            openDeleteModal(contact);
          });
        });

        contactsTableEl.querySelectorAll('[data-contact-row]').forEach((row) => {
          row.addEventListener('dragstart', () => {
            state.draggingContactId = Number(row.dataset.contactRow);
            row.classList.add('dragging');
          });
          row.addEventListener('dragend', () => {
            state.draggingContactId = null;
            row.classList.remove('dragging');
          });
          row.addEventListener('dragover', (event) => {
            event.preventDefault();
          });
          row.addEventListener('drop', async (event) => {
            event.preventDefault();
            const targetId = Number(row.dataset.contactRow);
            if (!state.draggingContactId || state.draggingContactId === targetId) {
              return;
            }
            const orderedIds = state.contacts.map((contact) => contact.id);
            const fromIndex = orderedIds.indexOf(state.draggingContactId);
            const toIndex = orderedIds.indexOf(targetId);
            if (fromIndex === -1 || toIndex === -1) {
              return;
            }
            const [moved] = orderedIds.splice(fromIndex, 1);
            orderedIds.splice(toIndex, 0, moved);
            await fetch('/api/contacts/reorder', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ contactIds: orderedIds }),
            });
            await loadState();
          });
        });
      }

      function openContactModal(contact) {
        contactModalTitleEl.textContent = contact ? 'Edit Contact' : 'Add Contact';
        contactIdInput.value = contact?.id || '';
        contactNameInput.value = contact?.name || '';
        contactNumberInput.value = contact?.number || '';
        contactTagsInput.value = contact?.tags || '';
        contactNotesInput.value = contact?.notes || '';
        contactModalEl.classList.add('open');
      }

      function closeContactModal() {
        contactModalEl.classList.remove('open');
        contactForm.reset();
        contactIdInput.value = '';
      }

      function shouldHideDeleteWarning() {
        return window.localStorage.getItem(DELETE_WARNING_KEY) === 'true';
      }

      function closeDeleteModal() {
        deleteContactModalEl.classList.remove('open');
        hideDeleteWarningInput.checked = shouldHideDeleteWarning();
        state.pendingDeleteContactId = null;
      }

      async function deleteContactById(contactId) {
        await fetch('/api/contacts/' + contactId, { method: 'DELETE' });
        await loadState();
      }

      function openDeleteModal(contact) {
        state.pendingDeleteContactId = contact.id;
        deleteContactCopyEl.textContent = 'Delete ' + contact.name + ' from your contacts?';
        hideDeleteWarningInput.checked = shouldHideDeleteWarning();
        deleteContactModalEl.classList.add('open');
      }

      function applyState(payload) {
        state.contacts = Array.isArray(payload.contacts) ? payload.contacts : [];
        state.tags = Array.isArray(payload.tags) ? payload.tags : [];
        state.activeSendJob = payload.activeSendJob || null;
        state.latestSendResult = payload.latestSendResult || null;
        renderTagOptions();
        renderContacts();
        if (state.mode === 'multi') {
          fillRecipientsFromSelectedTag();
        }
        if (state.activeSendJob) {
          setStatus(state.activeSendJob.statusText || 'Sending...', '');
        } else if (state.latestSendResult?.successCount) {
          setStatus(
            'Sent to ' + state.latestSendResult.successCount + ' recipient(s)' +
              (state.latestSendResult.failedCount ? ' with ' + state.latestSendResult.failedCount + ' failure(s).' : '.'),
            state.latestSendResult.failedCount ? 'error' : 'success'
          );
        } else if (state.latestSendResult?.error) {
          setStatus(state.latestSendResult.error, 'error');
        } else {
          setStatus('Idle', '');
        }
      }

      async function loadState() {
        const response = await fetch('/api/state');
        const data = await response.json();
        if (!response.ok) {
          throw new Error(data.error || 'Failed to load app state.');
        }
        applyState(data);
      }

      document.querySelectorAll('[data-view-button]').forEach((button) => {
        button.addEventListener('click', () => {
          pulseButton(button);
          setView(button.dataset.viewButton);
        });
      });

      document.querySelectorAll('[data-mode]').forEach((button) => {
        button.addEventListener('click', () => {
          pulseButton(button);
          setMode(button.dataset.mode);
        });
      });

      tagFilterSelect.addEventListener('change', fillRecipientsFromSelectedTag);

      composerForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        const messages = Array.from(messageListEl.querySelectorAll('[data-message-body]'))
          .map((field) => field.value.trim())
          .filter(Boolean);
        const recipients = state.mode === 'single'
          ? [recipientHandleInput.value.trim()]
          : parseRecipients(recipientListInput.value);

        pulseButton(sendButton, true);
        sendButton.disabled = true;
        setStatus('Sending...', '');

        try {
          const response = await fetch('/api/send-now', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ recipientHandles: recipients, messages }),
          });
          const data = await response.json();
          if (!response.ok) {
            throw new Error(data.error || 'Failed to send.');
          }
          resetComposer();
          applyState({
            ...state,
            latestSendResult: data.result,
            activeSendJob: null,
            contacts: state.contacts,
            tags: state.tags,
          });
          await loadState();
        } catch (error) {
          setStatus(error.message || 'Failed to send.', 'error');
        } finally {
          sendButton.disabled = false;
        }
      });

      resetButton.addEventListener('click', () => {
        pulseButton(resetButton);
        resetComposer();
      });

      document.getElementById('add-contact-button').addEventListener('click', () => {
        pulseButton(document.getElementById('add-contact-button'), true);
        openContactModal(null);
      });

      document.getElementById('close-contact-modal').addEventListener('click', closeContactModal);
      document.getElementById('cancel-contact-button').addEventListener('click', closeContactModal);
      contactModalEl.addEventListener('click', (event) => {
        if (event.target === contactModalEl) {
          closeContactModal();
        }
      });

      contactForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        const contactId = contactIdInput.value.trim();
        const payload = {
          name: contactNameInput.value.trim(),
          number: contactNumberInput.value.trim(),
          tags: contactTagsInput.value.trim(),
          notes: contactNotesInput.value.trim(),
        };

        pulseButton(document.getElementById('save-contact-button'), true);

        const response = await fetch(contactId ? '/api/contacts/' + contactId : '/api/contacts', {
          method: contactId ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await response.json();
        if (!response.ok) {
          window.alert(data.error || 'Failed to save contact.');
          return;
        }
        closeContactModal();
        await loadState();
      });

      document.getElementById('close-delete-modal').addEventListener('click', closeDeleteModal);
      document.getElementById('cancel-delete-button').addEventListener('click', closeDeleteModal);
      deleteContactModalEl.addEventListener('click', (event) => {
        if (event.target === deleteContactModalEl) {
          closeDeleteModal();
        }
      });
      document.getElementById('confirm-delete-button').addEventListener('click', async () => {
        pulseButton(document.getElementById('confirm-delete-button'));
        if (hideDeleteWarningInput.checked) {
          window.localStorage.setItem(DELETE_WARNING_KEY, 'true');
        } else {
          window.localStorage.removeItem(DELETE_WARNING_KEY);
        }
        const contactId = state.pendingDeleteContactId;
        closeDeleteModal();
        if (contactId) {
          await deleteContactById(contactId);
        }
      });

      resetComposer();
      loadState().catch((error) => setStatus(error.message || 'Failed to load app.', 'error'));
      window.setInterval(() => {
        loadState().catch(() => {});
      }, 3000);
    </script>
  </body>
</html>`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(renderHtml());
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/state') {
    sendJson(res, 200, getDashboardPayload());
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/send-now') {
    if (activeSendJob) {
      sendJson(res, 409, { error: 'A send is already in progress.' });
      return;
    }
    try {
      const payload = await readJsonBody(req);
      const result = await sendAdHoc(payload?.recipientHandles, payload?.messages);
      sendJson(res, 200, { ok: true, result });
    } catch (error) {
      sendJson(res, 400, { error: error.message || 'Failed to send message sequence.' });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/contacts') {
    try {
      const payload = await readJsonBody(req);
      const contact = saveContact(payload || {});
      sendJson(res, 201, { ok: true, contact });
    } catch (error) {
      sendJson(res, 400, { error: error.message || 'Failed to create contact.' });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/contacts/reorder') {
    try {
      const payload = await readJsonBody(req);
      const contacts = reorderContacts(payload?.contactIds);
      sendJson(res, 200, { ok: true, contacts });
    } catch (error) {
      sendJson(res, 400, { error: error.message || 'Failed to reorder contacts.' });
    }
    return;
  }

  if (req.method === 'PATCH' && url.pathname.match(/^\/api\/contacts\/\d+$/)) {
    try {
      const contactId = Number(url.pathname.split('/').pop());
      const payload = await readJsonBody(req);
      const contact = updateContact(contactId, payload || {});
      sendJson(res, 200, { ok: true, contact });
    } catch (error) {
      sendJson(res, 400, { error: error.message || 'Failed to update contact.' });
    }
    return;
  }

  if (req.method === 'DELETE' && url.pathname.match(/^\/api\/contacts\/\d+$/)) {
    try {
      const contactId = Number(url.pathname.split('/').pop());
      deleteContact(contactId);
      sendJson(res, 200, { ok: true });
    } catch (error) {
      sendJson(res, 400, { error: error.message || 'Failed to delete contact.' });
    }
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`iMessage app running at http://127.0.0.1:${PORT}`);
  console.log(`Campaign database: ${DB_PATH}`);
  console.log(`Messages transport: ${IMESSAGE_CLI_PATH}`);
});
