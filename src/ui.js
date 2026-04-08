const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { URL } = require('url');
const {
  connectBrowser,
  runChatGPTPrompt,
  runChatGPTSoraPublish,
  runGoogleLocal,
  DEFAULT_BROWSER_URL,
} = require('./control');
const {
  clearAiQuerySuggestions,
  listAiQuerySuggestions,
  DB_PATH,
  deleteAiQuerySuggestion,
  deleteCampaign,
  deleteAllLeads,
  deleteLead,
  deleteLeadsByQuery,
  ensureDb,
  getCampaignById,
  getLeadCountForQuery,
  getLeadSummary,
  listCampaigns,
  listLeadsByQuery,
  listLeadQueries,
  listLeads,
  listSearchRuns,
  listVideoAssets,
  recordCampaignDelivery,
  recordSearch,
  saveAiQuerySuggestion,
  saveCampaign,
  saveVideoAsset,
  updateLead,
} = require('./leads-db');

const PORT = Number(process.env.UI_PORT || 3000);
const IMESSAGE_CLI_PATH = path.join(process.cwd(), 'imessage_cli.py');
const SORA_WRAPPER_PREFIX = 'Can you write a sora prompt with ';
const SORA_WRAPPER_SUFFIX =
  ' Avoid using subtitles or graphics and make it a point of view authentic video from a user in Tiktok. Keep the script to be under 15 seconds. Return valid JSON with exactly these string fields: "soraPrompt" and "videoDescription". The soraPrompt field must contain only what I should submit into Sora. The videoDescription field must contain the publish-ready TikTok description/caption for the finished video. Escape any internal double quotes inside the JSON string values. Do not respond with this prompt. Do not respond with any prose outside the JSON object.';
const AI_QUERY_GUIDANCE = [
  'You are helping choose a local lead-generation niche for a GoHighLevel-style SaaS offer.',
  'Optimize for high-volume, low-cost, repeat-customer small businesses that get frequent daily inquiries and can benefit from AI call text-back, booking automation, reminders, and review requests.',
  'Prefer niches like dog groomers, barber shops, hair salons, and handymen.',
  'Avoid low-volume high-ticket niches like roofers, remodelers, or businesses that depend heavily on custom quotes unless there is a very strong reason.',
  'The best options are low-friction and ideally no-quote or low-quote services where customers know what they want and can book quickly.',
  'Choose one small-business type and exactly two U.S. cities or sub-city areas with enough business density for local outreach.',
  'Avoid repeating any previous business type and target-area combinations or previous exact lead-search queries that were already used.',
  'Return valid JSON only with exactly these keys:',
  '{"businessType":"string","targetAreas":["area one","area two"],"queries":["business type area one","business type area two"],"reason":"short explanation"}',
  'The queries should be ready to paste directly into a Google local lead search.',
].join(' ');

const PROGRESS_STEPS = [
  { key: 'queue', label: 'Queued', targetMs: 5000 },
  { key: 'chatgpt', label: 'ChatGPT', targetMs: 40000 },
  { key: 'sora', label: 'Sora', targetMs: 220000 },
  { key: 'publish', label: 'Publish', targetMs: 340000 },
  { key: 'finish', label: 'Finish', targetMs: 540000 },
];

let activeJob = null;
let latestResult = null;
let activeLeadJob = null;
let latestLeadResult = null;
let activeAiQueryJob = null;
let latestAiQueryResult = null;
let activeCampaignSendJob = null;
let latestCampaignSendResult = null;

ensureDb();

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function getLeadDashboardPayload() {
  return {
    activeLeadJob,
    activeAiQueryJob,
    latestLeadResult,
    latestAiQueryResult,
    summary: getLeadSummary(),
    searchRuns: listSearchRuns(12),
    leads: listLeads(150),
    aiSuggestions: listAiQuerySuggestions(10),
    dbPath: DB_PATH,
  };
}

function getCampaignDashboardPayload() {
  return {
    activeCampaignSendJob,
    latestCampaignSendResult,
    campaigns: listCampaigns(30),
    queries: listLeadQueries(),
    videoAssets: listVideoAssets(20),
  };
}

function getCampaignPreviewPayload(query) {
  const cleanQuery = String(query || '').trim();
  return {
    query: cleanQuery,
    leadCount: cleanQuery ? getLeadCountForQuery(cleanQuery) : 0,
    leads: cleanQuery ? listLeadsByQuery(cleanQuery, 120) : [],
  };
}

function buildAiLeadQueryPrompt() {
  const previousSuggestions = listAiQuerySuggestions(30).flatMap((item) => [
    `${item.business_type} | ${item.area_one} | ${item.query_one}`,
    `${item.business_type} | ${item.area_two} | ${item.query_two}`,
  ]);
  const previousQueries = listLeadQueries().map((item) => item.query);

  const suggestionText = previousSuggestions.length
    ? previousSuggestions.join(' ; ')
    : 'none yet';
  const queryText = previousQueries.length
    ? previousQueries.join(' ; ')
    : 'none yet';

  return [
    'Task: return one fresh small-business niche and two fresh cities or local areas to target for local lead generation.',
    `Strategy guidance: ${AI_QUERY_GUIDANCE}`,
    `Previous AI suggestions to avoid: ${suggestionText}.`,
    `Previous lead-search queries to avoid: ${queryText}.`,
    'Requirements: do not reuse a business type plus area combination from the avoid lists; return exactly one businessType and exactly two targetAreas; return exactly two ready-to-search queries, one per area; return valid JSON only and no markdown.',
  ].join(' ');
}

function extractJsonObject(text) {
  const raw = String(text || '').trim();
  if (!raw) {
    throw new Error('ChatGPT returned an empty response.');
  }

  const codeFenceMatch = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = codeFenceMatch ? codeFenceMatch[1].trim() : raw;

  try {
    return JSON.parse(candidate);
  } catch (_error) {
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
      throw new Error('ChatGPT did not return valid JSON.');
    }
    return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
  }
}

function normalizeAiSuggestion(payload) {
  const businessType = String(payload?.businessType || '').trim();
  const targetAreas = Array.isArray(payload?.targetAreas)
    ? payload.targetAreas.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
  let queries = Array.isArray(payload?.queries)
    ? payload.queries.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
  const reason = String(payload?.reason || '').trim();

  if (!businessType) {
    throw new Error('AI query suggestion did not include a businessType.');
  }
  if (targetAreas.length !== 2) {
    throw new Error('AI query suggestion must include exactly two targetAreas.');
  }

  if (queries.length < 2) {
    queries = targetAreas.map((area) => `${businessType} ${area}`.replace(/\s+/g, ' ').trim());
  }

  if (queries.length !== 2) {
    throw new Error('AI query suggestion must include exactly two queries.');
  }

  return {
    businessType,
    targetAreas: targetAreas.slice(0, 2),
    queries: queries.slice(0, 2),
    reason,
  };
}

function renderHtml() {
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>CMO Workspace</title>
    <style>
      :root {
        --bg: #f5efe4;
        --panel: rgba(255, 250, 242, 0.92);
        --panel-strong: #fff8ed;
        --ink: #1f2937;
        --muted: #6b7280;
        --line: rgba(71, 85, 105, 0.18);
        --accent: #d95d39;
        --accent-strong: #b44624;
        --accent-soft: #f4b183;
        --ok: #1f8f5f;
        --warn: #b36b00;
        --danger: #b42318;
        --shadow: 0 24px 60px rgba(84, 54, 27, 0.16);
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        font-family: "Avenir Next", "Segoe UI", sans-serif;
        color: var(--ink);
        background:
          radial-gradient(circle at top left, rgba(217, 93, 57, 0.12), transparent 28%),
          radial-gradient(circle at bottom right, rgba(120, 113, 108, 0.14), transparent 30%),
          var(--bg);
      }
      .app {
        width: min(1360px, calc(100% - 32px));
        margin: 22px auto 32px;
        display: grid;
        gap: 18px;
      }
      .hero, .panel {
        background: var(--panel);
        border: 1px solid var(--line);
        border-radius: 28px;
        box-shadow: var(--shadow);
        backdrop-filter: blur(12px);
      }
      .hero {
        padding: 28px;
        display: grid;
        gap: 18px;
      }
      .hero-top {
        display: flex;
        justify-content: space-between;
        gap: 18px;
        align-items: end;
        flex-wrap: wrap;
      }
      .eyebrow {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        font-size: 12px;
        letter-spacing: 0.12em;
        text-transform: uppercase;
        color: var(--accent-strong);
        font-weight: 800;
      }
      h1 {
        margin: 10px 0 8px;
        font-size: clamp(34px, 5vw, 58px);
        line-height: 0.95;
        letter-spacing: -0.04em;
      }
      .sub {
        margin: 0;
        max-width: 760px;
        color: var(--muted);
        line-height: 1.65;
        font-size: 16px;
      }
      .hero-meta {
        display: flex;
        gap: 12px;
        flex-wrap: wrap;
      }
      .meta-chip {
        padding: 12px 14px;
        border-radius: 16px;
        border: 1px solid var(--line);
        background: rgba(255,255,255,0.58);
        font-size: 13px;
        color: var(--muted);
      }
      .meta-chip code {
        color: var(--ink);
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      }
      .tabs {
        display: flex;
        gap: 10px;
        flex-wrap: wrap;
      }
      .tab-button {
        border: 1px solid var(--line);
        background: rgba(255,255,255,0.65);
        color: var(--ink);
        border-radius: 999px;
        padding: 12px 16px;
        font: inherit;
        font-weight: 700;
        cursor: pointer;
      }
      .tab-button.active {
        background: linear-gradient(180deg, var(--accent-soft), var(--accent));
        border-color: transparent;
        color: white;
      }
      .view { display: none; }
      .view.active { display: block; }
      .view-grid {
        display: grid;
        grid-template-columns: minmax(0, 1.2fr) minmax(320px, 0.8fr);
        gap: 18px;
      }
      .leads-layout {
        display: grid;
        gap: 18px;
      }
      .lead-generator-grid {
        display: grid;
        grid-template-columns: minmax(280px, 1.2fr) minmax(0, 1fr) minmax(0, 1fr);
        gap: 16px;
        align-items: start;
      }
      .compact-form {
        display: grid;
        gap: 12px;
      }
      .compact-form .row {
        align-items: end;
      }
      .panel {
        padding: 24px;
      }
      .panel-title {
        margin: 0 0 8px;
        font-size: 24px;
        letter-spacing: -0.02em;
      }
      .panel-sub {
        margin: 0 0 18px;
        color: var(--muted);
        line-height: 1.6;
        font-size: 14px;
      }
      form, .stack { display: grid; gap: 14px; }
      label {
        font-size: 13px;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.06em;
        color: var(--muted);
      }
      textarea, input[type="text"], select {
        width: 100%;
        border: 1px solid var(--line);
        background: #fffdf8;
        color: var(--ink);
        border-radius: 18px;
        padding: 14px 16px;
        font: inherit;
        outline: none;
      }
      textarea { min-height: 180px; resize: vertical; line-height: 1.55; }
      textarea.small { min-height: 84px; }
      textarea:focus, input[type="text"]:focus, select:focus {
        border-color: rgba(217, 93, 57, 0.55);
        box-shadow: 0 0 0 4px rgba(217, 93, 57, 0.12);
      }
      .row {
        display: flex;
        gap: 12px;
        align-items: center;
        flex-wrap: wrap;
      }
      .toggle-row {
        display: flex;
        justify-content: space-between;
        gap: 16px;
        align-items: center;
        padding: 16px;
        border-radius: 20px;
        border: 1px solid var(--line);
        background: rgba(255,255,255,0.55);
      }
      .toggle-row strong {
        display: block;
        margin-bottom: 4px;
      }
      .toggle-row span {
        display: block;
        color: var(--muted);
        font-size: 13px;
        line-height: 1.45;
      }
      .toggle {
        appearance: none;
        width: 58px;
        height: 34px;
        border-radius: 999px;
        position: relative;
        border: 1px solid var(--line);
        background: rgba(148, 163, 184, 0.35);
        cursor: pointer;
      }
      .toggle::after {
        content: '';
        position: absolute;
        top: 3px;
        left: 3px;
        width: 26px;
        height: 26px;
        border-radius: 50%;
        background: white;
        transition: transform 160ms ease;
      }
      .toggle:checked {
        background: linear-gradient(180deg, var(--accent-soft), var(--accent));
        border-color: transparent;
      }
      .toggle:checked::after {
        transform: translateX(24px);
      }
      button {
        border: 0;
        border-radius: 16px;
        padding: 13px 18px;
        font: inherit;
        font-weight: 800;
        cursor: pointer;
      }
      .primary {
        background: linear-gradient(180deg, var(--accent), var(--accent-strong));
        color: white;
        box-shadow: 0 12px 28px rgba(217, 93, 57, 0.28);
      }
      .secondary {
        background: rgba(255,255,255,0.74);
        color: var(--ink);
        border: 1px solid var(--line);
      }
      button:disabled {
        opacity: 0.6;
        cursor: wait;
        box-shadow: none;
      }
      .status-box, .result-box, .summary-grid, .search-list, .lead-list {
        display: grid;
        gap: 12px;
      }
      .search-list {
        max-height: 360px;
        overflow: auto;
        padding-right: 4px;
      }
      .cardlet {
        border-radius: 20px;
        border: 1px solid var(--line);
        background: var(--panel-strong);
        padding: 16px;
      }
      .status-label, .mini-label {
        margin: 0 0 6px;
        font-size: 12px;
        font-weight: 800;
        text-transform: uppercase;
        letter-spacing: 0.08em;
        color: var(--muted);
      }
      .status-value, .mini-value {
        margin: 0;
        line-height: 1.6;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .success { color: var(--ok); }
      .error { color: var(--danger); }
      .progress-shell {
        border: 1px solid var(--line);
        border-radius: 22px;
        background: rgba(255,255,255,0.55);
        padding: 18px;
      }
      .progress-track {
        height: 8px;
        border-radius: 999px;
        overflow: hidden;
        background: rgba(148, 163, 184, 0.25);
        margin-bottom: 16px;
      }
      .progress-fill {
        width: 0%;
        height: 100%;
        background: linear-gradient(90deg, var(--accent-soft), var(--accent));
        border-radius: inherit;
        transition: width 240ms ease;
      }
      .progress-steps {
        display: grid;
        grid-template-columns: repeat(5, 1fr);
        gap: 10px;
      }
      .step {
        padding: 12px 10px;
        border-radius: 16px;
        border: 1px solid var(--line);
        text-align: center;
        color: var(--muted);
        background: rgba(255,255,255,0.35);
      }
      .step.active {
        color: var(--ink);
        background: rgba(244, 177, 131, 0.32);
        border-color: rgba(217, 93, 57, 0.35);
      }
      .step.done {
        color: var(--ok);
        background: rgba(31, 143, 95, 0.08);
      }
      .summary-grid {
        grid-template-columns: repeat(4, minmax(0, 1fr));
      }
      .mini-value {
        font-size: 28px;
        font-weight: 800;
        letter-spacing: -0.03em;
      }
      .search-item {
        border-radius: 20px;
        border: 1px solid var(--line);
        background: #fffdf8;
        padding: 16px;
      }
      .search-item {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        gap: 10px 16px;
        align-items: center;
      }
      .search-title {
        margin: 0;
        font-weight: 800;
        font-size: 16px;
      }
      .search-meta {
        margin: 0;
        color: var(--muted);
        font-size: 13px;
        line-height: 1.55;
      }
      .preview-list {
        display: grid;
        gap: 10px;
        max-height: 340px;
        overflow: auto;
      }
      .preview-item {
        border-radius: 16px;
        border: 1px solid var(--line);
        background: #fffdf8;
        padding: 12px 14px;
      }
      .query-suggestion-grid {
        display: grid;
        gap: 12px;
      }
      .query-suggestion {
        border-radius: 18px;
        border: 1px solid var(--line);
        background: #fffdf8;
        padding: 14px;
        display: grid;
        gap: 10px;
      }
      .query-suggestion-head {
        display: flex;
        justify-content: space-between;
        gap: 12px;
        align-items: start;
      }
      .query-pill-grid {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
      }
      .query-pill {
        border-radius: 999px;
        padding: 10px 14px;
      }
      .tiny-button {
        border-radius: 999px;
        padding: 8px 10px;
        line-height: 1;
      }
      .badge-row {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
      }
      .badge {
        border-radius: 999px;
        padding: 6px 10px;
        font-size: 12px;
        font-weight: 700;
        background: rgba(217, 93, 57, 0.1);
        color: var(--accent-strong);
      }
      .field-label {
        font-size: 11px;
        color: var(--muted);
        text-transform: uppercase;
        letter-spacing: 0.08em;
        font-weight: 800;
      }
      .lead-table-shell {
        overflow-x: auto;
        border-radius: 20px;
        border: 1px solid var(--line);
        background: #fffdf8;
      }
      .lead-table {
        width: 100%;
        min-width: 1320px;
        border-collapse: collapse;
      }
      .lead-table th,
      .lead-table td {
        padding: 14px 12px;
        border-bottom: 1px solid rgba(71, 85, 105, 0.12);
        vertical-align: top;
        text-align: left;
      }
      .lead-table thead th {
        position: sticky;
        top: 0;
        background: #fff8ed;
        z-index: 1;
        font-size: 11px;
        letter-spacing: 0.08em;
        text-transform: uppercase;
        color: var(--muted);
      }
      .lead-cell-title {
        margin: 0 0 6px;
        font-size: 15px;
        font-weight: 800;
        line-height: 1.35;
      }
      .lead-cell-meta,
      .lead-cell-snippet {
        margin: 0;
        color: var(--muted);
        font-size: 13px;
        line-height: 1.5;
      }
      .lead-cell-stack {
        display: grid;
        gap: 8px;
        min-width: 0;
      }
      .lead-cell-stack a {
        word-break: break-word;
      }
      .check {
        display: inline-flex;
        gap: 8px;
        align-items: center;
        font-size: 13px;
        color: var(--ink);
      }
      .check input { width: 16px; height: 16px; }
      a { color: var(--accent-strong); }
      code {
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      }
      @media (max-width: 1120px) {
        .view-grid { grid-template-columns: 1fr; }
        .lead-generator-grid { grid-template-columns: 1fr; }
        .summary-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      }
      @media (max-width: 700px) {
        .app { width: min(100% - 18px, 100%); }
        .hero, .panel { border-radius: 22px; }
        .summary-grid, .progress-steps {
          grid-template-columns: 1fr;
        }
        .search-item { grid-template-columns: 1fr; }
      }
    </style>
  </head>
  <body>
    <main class="app">
      <section class="hero">
        <div class="hero-top">
          <div>
            <div class="eyebrow">CMO Workspace</div>
            <h1>Leads and creative ops in one place.</h1>
            <p class="sub">
              Run the existing Sora publishing workflow, generate Google local leads, and track follow-up actions in a single UI.
            </p>
          </div>
          <div class="hero-meta">
            <div class="meta-chip">Browser: <code>${escapeHtml(DEFAULT_BROWSER_URL)}</code></div>
            <div class="meta-chip">UI: <code>http://127.0.0.1:${PORT}</code></div>
            <div class="meta-chip">DB: <code>${escapeHtml(DB_PATH)}</code></div>
          </div>
        </div>
        <div class="tabs">
          <button class="tab-button active" data-tab="leads" type="button">Leads</button>
          <button class="tab-button" data-tab="campaigns" type="button">Campaigns</button>
          <button class="tab-button" data-tab="pipeline" type="button">Video</button>
        </div>
      </section>

      <section id="view-pipeline" class="view">
        <div class="view-grid">
          <section class="panel">
            <h2 class="panel-title">Video Studio</h2>
            <p class="panel-sub">Keep the controlled Chrome session logged into ChatGPT and Sora, then run the video flow through render, publish, watermark removal, and optional distribution.</p>
            <div class="progress-shell">
              <div class="progress-track"><div id="progress-fill" class="progress-fill"></div></div>
              <div id="progress-steps" class="progress-steps"></div>
            </div>
            <form id="pipeline-form">
              <div>
                <label for="prompt">Prompt</label>
                <textarea id="prompt" name="prompt" placeholder="Describe the outcome you want. The video flow will ask ChatGPT, send the result to Sora, publish it, copy the profile link, remove the watermark, and optionally distribute it." required></textarea>
              </div>
              <div class="toggle-row">
                <div>
                  <strong>Use Sora Prompt Framing</strong>
                  <span>Wrap the prompt with the standard TikTok-style instructions.</span>
                </div>
                <input id="use-wrapper" class="toggle" type="checkbox" checked />
              </div>
              <div class="toggle-row">
                <div>
                  <strong>Upload To Imgur</strong>
                  <span>After watermark removal and download, upload the video to Imgur and save the share URL for later campaign use.</span>
                </div>
                <input id="upload-to-imgur" class="toggle" type="checkbox" />
              </div>
              <div class="row">
                <button id="submit-button" class="primary" type="submit">Run Video Flow</button>
              </div>
            </form>
          </section>

          <aside class="stack">
            <section class="panel status-box">
              <div class="cardlet">
                <p class="status-label">Current Status</p>
                <p id="status" class="status-value">Idle</p>
              </div>
              <div class="cardlet">
                <p class="status-label">Last Run</p>
                <div id="result" class="result-box"></div>
              </div>
            </section>
            <section class="panel">
              <h2 class="panel-title">Video Library</h2>
              <p class="panel-sub">Saved render outputs and share links are stored in SQLite so they can be reused in campaigns later.</p>
              <div id="video-library" class="preview-list"></div>
            </section>
          </aside>
        </div>
      </section>

      <section id="view-leads" class="view active">
        <div class="leads-layout">
          <section class="panel">
            <h2 class="panel-title">Lead Generator</h2>
            <p class="panel-sub">Run the existing Google local lead scraper through the attached Chrome session, then store and manage the results locally.</p>
            <div class="lead-generator-grid">
              <form id="lead-form" class="compact-form">
                <div>
                  <label for="lead-query">Lead Query</label>
                  <input id="lead-query" type="text" placeholder="e.g. dallas detailing, houston speech therapy, chicago med spa" required />
                </div>
                <div class="row">
                  <button id="lead-submit-button" class="primary" type="submit">Run Lead Search</button>
                  <button id="lead-ai-button" class="secondary" type="button">Ask AI For Query</button>
                </div>
              </form>

              <div class="summary-grid" id="lead-summary"></div>

              <div class="cardlet">
                <p class="status-label">Lead Search Status</p>
                <p id="lead-status" class="status-value">Idle</p>
              </div>
            </div>
            <div class="cardlet" style="margin-top: 16px;">
              <div class="row" style="justify-content: space-between; align-items: center; margin-bottom: 8px;">
                <p class="status-label" style="margin: 0;">AI Query Ideas</p>
                <button id="clear-ai-queries-button" class="secondary tiny-button" type="button">Clear All</button>
              </div>
              <div id="ai-query-results" class="query-suggestion-grid"></div>
            </div>
          </section>

          <section class="panel">
            <h2 class="panel-title">Recent Searches</h2>
            <p class="panel-sub">Reuse previous queries and keep the raw export trail visible alongside the SQLite-backed CRM records.</p>
            <div id="search-runs" class="search-list"></div>
          </section>

          <section class="panel">
            <h2 class="panel-title">Lead Tracker</h2>
            <p class="panel-sub">Update outreach and production activity directly in the browser. Lead records live in SQLite, and the raw scrape exports still stay on disk as JSON.</p>
            <div id="lead-list" class="lead-list"></div>
          </section>
        </div>
      </section>

      <section id="view-campaigns" class="view">
        <div class="view-grid">
          <section class="panel">
            <h2 class="panel-title">Campaign Drafts</h2>
            <p class="panel-sub">Create a text campaign as an ordered series of messages, attach it to a lead query, and keep it ready for later sending through <code>imessage_cli.py</code>.</p>
            <form id="campaign-form" class="stack">
              <div>
                <label for="campaign-name">Campaign Name</label>
                <input id="campaign-name" type="text" placeholder="Spring follow-up, med spa intro, dent repair outreach..." required />
              </div>
              <div class="row">
                <div style="min-width: 260px; flex: 1;">
                  <label for="campaign-query">Target Query</label>
                  <select id="campaign-query"></select>
                </div>
                <div class="cardlet" style="min-width: 220px;">
                  <p class="status-label">Target Leads</p>
                  <p id="campaign-target-count" class="mini-value">0</p>
                </div>
              </div>
              <div>
                <label for="campaign-manual-recipients">Manual Numbers</label>
                <textarea id="campaign-manual-recipients" class="small" placeholder="Add one phone number or email per line for recipients outside the saved query set."></textarea>
              </div>
              <div class="stack">
                <div class="row" style="justify-content: space-between;">
                  <label>Campaign Messages</label>
                  <button id="add-campaign-message" class="secondary" type="button">+ Add Message</button>
                </div>
                <div class="cardlet">
                  <p class="status-label">Placeholders</p>
                  <p class="search-meta">{{business_name}}, {{category}}, {{address}}, {{phone}}, {{query}}, {{business_status}}, {{website}}, {{notes}}</p>
                </div>
                <div id="campaign-messages" class="stack"></div>
              </div>
              <div class="row">
                <button id="campaign-submit-button" class="primary" type="submit">Save Campaign</button>
              </div>
            </form>
            <div class="cardlet">
              <p class="status-label">Target Preview</p>
              <div id="campaign-preview" class="preview-list"></div>
            </div>
          </section>

          <aside class="panel">
            <h2 class="panel-title">Saved Campaigns</h2>
            <p class="panel-sub">These drafts are stored in SQLite and can be turned into iMessage or UI-send jobs later.</p>
            <div class="cardlet">
              <p class="status-label">Campaign Status</p>
              <p id="campaign-status" class="status-value">Idle</p>
            </div>
            <div id="campaign-list" class="stack"></div>
            <div class="cardlet" style="margin-top: 16px;">
              <p class="status-label">Saved Videos</p>
              <div id="campaign-video-library" class="preview-list"></div>
            </div>
          </aside>
        </div>
      </section>
    </main>
    <script>
      const steps = ${JSON.stringify(PROGRESS_STEPS)};

      const tabs = Array.from(document.querySelectorAll('.tab-button'));
      const views = {
        pipeline: document.getElementById('view-pipeline'),
        leads: document.getElementById('view-leads'),
        campaigns: document.getElementById('view-campaigns'),
      };

      const form = document.getElementById('pipeline-form');
      const promptInput = document.getElementById('prompt');
      const useWrapperInput = document.getElementById('use-wrapper');
      const uploadToImgurInput = document.getElementById('upload-to-imgur');
      const statusEl = document.getElementById('status');
      const resultEl = document.getElementById('result');
      const submitButton = document.getElementById('submit-button');
      const progressFillEl = document.getElementById('progress-fill');
      const progressStepsEl = document.getElementById('progress-steps');
      const videoLibraryEl = document.getElementById('video-library');

      const leadForm = document.getElementById('lead-form');
      const leadQueryInput = document.getElementById('lead-query');
      const leadSubmitButton = document.getElementById('lead-submit-button');
      const leadAiButton = document.getElementById('lead-ai-button');
      const leadStatusEl = document.getElementById('lead-status');
      const leadSummaryEl = document.getElementById('lead-summary');
      const searchRunsEl = document.getElementById('search-runs');
      const leadListEl = document.getElementById('lead-list');
      const aiQueryResultsEl = document.getElementById('ai-query-results');
      const clearAiQueriesButton = document.getElementById('clear-ai-queries-button');
      const campaignForm = document.getElementById('campaign-form');
      const campaignNameInput = document.getElementById('campaign-name');
      const campaignQuerySelect = document.getElementById('campaign-query');
      const campaignTargetCountEl = document.getElementById('campaign-target-count');
      const campaignManualRecipientsInput = document.getElementById('campaign-manual-recipients');
      const campaignMessagesEl = document.getElementById('campaign-messages');
      const campaignStatusEl = document.getElementById('campaign-status');
      const campaignListEl = document.getElementById('campaign-list');
      const campaignPreviewEl = document.getElementById('campaign-preview');
      const campaignVideoLibraryEl = document.getElementById('campaign-video-library');
      const addCampaignMessageButton = document.getElementById('add-campaign-message');
      const campaignSubmitButton = document.getElementById('campaign-submit-button');
      const leadSaveTimers = new Map();
      const leadDrafts = new Map();
      const editingLeadIds = new Set();
      const LEAD_DRAFT_STORAGE_KEY = 'cmo-lead-drafts-v1';
      let campaignQueryCounts = [];
      let leadSort = { key: 'query', direction: 'desc' };
      let leadQueryFilter = '';

      progressStepsEl.innerHTML = steps.map((step, index) => (
        '<div class="step" data-step="' + step.key + '">' +
          '<div class="field-label">Step ' + (index + 1) + '</div>' +
          '<div>' + step.label + '</div>' +
        '</div>'
      )).join('');

      tabs.forEach((button) => {
        button.addEventListener('click', () => {
          tabs.forEach((tab) => tab.classList.remove('active'));
          Object.values(views).forEach((view) => view.classList.remove('active'));
          button.classList.add('active');
          views[button.dataset.tab].classList.add('active');
        });
      });

      function escapeHtml(value) {
        return String(value ?? '')
          .replaceAll('&', '&amp;')
          .replaceAll('<', '&lt;')
          .replaceAll('>', '&gt;')
          .replaceAll('"', '&quot;')
          .replaceAll("'", '&#39;');
      }

      function setStatus(text, tone) {
        statusEl.textContent = text;
        statusEl.className = 'status-value' + (tone ? ' ' + tone : '');
      }

      function setLeadStatus(text, tone) {
        leadStatusEl.textContent = text;
        leadStatusEl.className = 'status-value' + (tone ? ' ' + tone : '');
      }

      function setCampaignStatus(text, tone) {
        campaignStatusEl.textContent = text;
        campaignStatusEl.className = 'status-value' + (tone ? ' ' + tone : '');
      }

      function persistLeadDrafts() {
        try {
          localStorage.setItem(
            LEAD_DRAFT_STORAGE_KEY,
            JSON.stringify(Object.fromEntries(leadDrafts.entries()))
          );
        } catch (_error) {
          // ignore storage errors
        }
      }

      function loadLeadDrafts() {
        try {
          const raw = localStorage.getItem(LEAD_DRAFT_STORAGE_KEY);
          if (!raw) return;
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed !== 'object') return;
          for (const [key, value] of Object.entries(parsed)) {
            if (value && typeof value === 'object') {
              leadDrafts.set(String(key), value);
            }
          }
        } catch (_error) {
          // ignore storage errors
        }
      }

      function updateLeadDraftFromRow(row, id) {
        leadDrafts.set(String(id), {
          name: row.querySelector('[data-field="name"]').value,
          sponsored: row.querySelector('[data-field="sponsored"]').checked,
          rating: row.querySelector('[data-field="rating"]').value,
          reviews: row.querySelector('[data-field="reviews"]').value,
          category: row.querySelector('[data-field="category"]').value,
          address: row.querySelector('[data-field="address"]').value,
          businessStatus: row.querySelector('[data-field="businessStatus"]').value,
          phone: row.querySelector('[data-field="phone"]').value,
          snippet: row.querySelector('[data-field="snippet"]').value,
          website: row.querySelector('[data-field="website"]').value,
          directions: row.querySelector('[data-field="directions"]').value,
          lastSeenQuery: row.querySelector('[data-field="lastSeenQuery"]').value,
          called: row.querySelector('[data-field="called"]').checked,
          texted: row.querySelector('[data-field="texted"]').checked,
          videoGenerated: row.querySelector('[data-field="videoGenerated"]').checked,
          status: row.querySelector('[data-field="status"]').value,
          notes: row.querySelector('[data-field="notes"]').value,
        });
        persistLeadDrafts();
      }

      function setResult(data, tone) {
        resultEl.innerHTML = '';
        const rows = [];

        if (!data) {
          rows.push({ label: 'Submitted Prompt', value: 'No runs yet.' });
        } else if (!data.ok) {
          rows.push({ label: 'Submitted Prompt', value: data.originalPrompt || 'Unavailable' });
          rows.push({ label: 'Error', value: data.error || 'Unknown error' });
        } else {
          rows.push({ label: 'Submitted Prompt', value: data.originalPrompt || 'Unavailable' });
          rows.push({ label: 'Video Prompt', value: data.effectivePrompt || data.originalPrompt || 'Unavailable' });
          rows.push({ label: 'Sora Prompt', value: data.soraPrompt || 'Unavailable' });
          rows.push({ label: 'Video Description', value: data.videoDescription || 'Unavailable' });
          rows.push({ label: 'Copied URL', value: data.copiedLink || 'Unavailable' });
          rows.push({ label: 'Saved Video', value: data.downloadedVideoPath || 'Unavailable' });
          rows.push({ label: 'Imgur URL', value: data.imgurShareLink || 'Unavailable' });
          rows.push({ label: 'Raw JSON Response', value: JSON.stringify(data.chatgptJson || {}, null, 2) });
        }

        resultEl.className = 'result-box' + (tone ? ' ' + tone : '');
        resultEl.innerHTML = rows.map((row) =>
          '<div class="cardlet">' +
            '<p class="status-label">' + escapeHtml(row.label) + '</p>' +
            '<p class="status-value">' + escapeHtml(row.value) + '</p>' +
          '</div>'
        ).join('');
      }

      function renderVideoLibrary(items) {
        if (!items.length) {
          videoLibraryEl.innerHTML = '<div class="preview-item"><p class="search-meta">No saved videos yet.</p></div>';
          if (campaignVideoLibraryEl) {
            campaignVideoLibraryEl.innerHTML = '<div class="preview-item"><p class="search-meta">No saved videos yet.</p></div>';
          }
          return;
        }

        const html = items.map((item) =>
          '<div class="preview-item">' +
            '<p class="search-title">' + escapeHtml(item.title || 'Untitled video') + '</p>' +
            '<p class="search-meta">' + escapeHtml(item.original_prompt || 'No prompt saved') + '</p>' +
            '<div class="badge-row">' +
              (item.uploaded_to_tiktok ? '<span class="badge">TikTok</span>' : '') +
              (item.uploaded_to_imgur ? '<span class="badge">Imgur</span>' : '') +
            '</div>' +
            '<p class="search-meta">' + escapeHtml(new Date(item.created_at).toLocaleString()) + '</p>' +
            (item.imgur_url ? '<p class="search-meta"><a href="' + escapeHtml(item.imgur_url) + '" target="_blank" rel="noreferrer">Open Imgur link</a></p>' : '') +
            (item.local_video_path ? '<p class="search-meta">Local file: ' + escapeHtml(item.local_video_path) + '</p>' : '') +
          '</div>'
        ).join('');

        videoLibraryEl.innerHTML = html;
        if (campaignVideoLibraryEl) {
          campaignVideoLibraryEl.innerHTML = html;
        }
      }

      function renderProgress(activeJob, latestResult) {
        const stepEls = Array.from(progressStepsEl.querySelectorAll('.step'));
        let fillPercent = 0;
        let activeIndex = -1;

        if (activeJob) {
          const elapsed = Date.now() - activeJob.startedAt;
          const current = steps.findIndex((step) => elapsed < step.targetMs);
          activeIndex = current === -1 ? steps.length - 1 : current;
          fillPercent = Math.min(100, (elapsed / steps[steps.length - 1].targetMs) * 100);
        } else if (latestResult && latestResult.ok) {
          activeIndex = steps.length - 1;
          fillPercent = 100;
        }

        stepEls.forEach((el, index) => {
          el.classList.remove('active', 'done');
          if (activeJob) {
            if (index < activeIndex) el.classList.add('done');
            if (index === activeIndex) el.classList.add('active');
          } else if (latestResult && latestResult.ok) {
            el.classList.add('done');
          }
        });

        progressFillEl.style.width = fillPercent + '%';
      }

      function renderLeadSummary(summary) {
        const cards = [
          { label: 'Total Leads', value: summary.total || 0 },
          { label: 'Called', value: summary.calledCount || 0 },
          { label: 'Texted', value: summary.textedCount || 0 },
          { label: 'Videos Generated', value: summary.videoCount || 0 },
        ];

        leadSummaryEl.innerHTML = cards.map((card) =>
          '<div class="cardlet">' +
            '<p class="mini-label">' + escapeHtml(card.label) + '</p>' +
            '<p class="mini-value">' + escapeHtml(card.value) + '</p>' +
          '</div>'
        ).join('');
      }

      function renderSearchRuns(runs) {
        if (!runs.length) {
          searchRunsEl.innerHTML = '<div class="search-item"><p class="search-meta">No searches yet.</p></div>';
          return;
        }

        searchRunsEl.innerHTML = runs.map((run) =>
          '<div class="search-item">' +
            '<div>' +
              '<p class="search-title">' + escapeHtml(run.query) + '</p>' +
              '<p class="search-meta">Results: ' + escapeHtml(run.result_count) + ' • Pages: ' + escapeHtml(run.pages_visited) + ' • ' + escapeHtml(new Date(run.created_at).toLocaleString()) + '</p>' +
              '<p class="search-meta">Saved JSON: ' + escapeHtml(run.output_path || 'Unavailable') + '</p>' +
            '</div>' +
            '<div><button class="secondary" data-fill-query="' + escapeHtml(run.query) + '" type="button">Reuse Query</button></div>' +
          '</div>'
        ).join('');

        searchRunsEl.querySelectorAll('[data-fill-query]').forEach((button) => {
          button.addEventListener('click', () => {
            leadQueryInput.value = button.dataset.fillQuery || '';
            leadQueryInput.focus();
          });
        });
      }

      function renderAiQueryResults(items) {
        clearAiQueriesButton.disabled = !items.length;

        if (!items.length) {
          aiQueryResultsEl.innerHTML = '<div class="query-suggestion"><p class="search-meta">No AI-generated lead queries yet.</p></div>';
          return;
        }

        aiQueryResultsEl.innerHTML = items.map((item) =>
          '<div class="query-suggestion">' +
            '<div class="query-suggestion-head">' +
              '<div>' +
                '<p class="search-title">' + escapeHtml(item.business_type) + '</p>' +
                '<p class="search-meta">' + escapeHtml(item.area_one) + ' and ' + escapeHtml(item.area_two) + '</p>' +
              '</div>' +
              '<div class="row" style="gap: 8px; align-items: center;">' +
                '<div class="search-meta">' + escapeHtml(new Date(item.created_at).toLocaleString()) + '</div>' +
                '<button class="secondary tiny-button" type="button" data-delete-ai-query="' + item.id + '">X</button>' +
              '</div>' +
            '</div>' +
            (item.reason ? '<p class="search-meta">' + escapeHtml(item.reason) + '</p>' : '') +
            '<div class="query-pill-grid">' +
              '<button class="secondary query-pill" type="button" data-fill-ai-query="' + escapeHtml(item.query_one) + '">' + escapeHtml(item.query_one) + '</button>' +
              '<button class="secondary query-pill" type="button" data-fill-ai-query="' + escapeHtml(item.query_two) + '">' + escapeHtml(item.query_two) + '</button>' +
            '</div>' +
          '</div>'
        ).join('');

        aiQueryResultsEl.querySelectorAll('[data-fill-ai-query]').forEach((button) => {
          button.addEventListener('click', () => {
            leadQueryInput.value = button.dataset.fillAiQuery || '';
            leadQueryInput.focus();
          });
        });

        aiQueryResultsEl.querySelectorAll('[data-delete-ai-query]').forEach((button) => {
          button.addEventListener('click', async () => {
            button.disabled = true;
            setLeadStatus('Removing AI query suggestion…', '');
            try {
              const response = await fetch('/api/leads/ai-queries/' + button.dataset.deleteAiQuery, {
                method: 'DELETE',
              });
              const data = await response.json();
              if (!response.ok) throw new Error(data.error || 'Failed to remove AI query suggestion.');
              setLeadStatus('AI query suggestion removed.', 'success');
              refreshLeads();
            } catch (error) {
              setLeadStatus(error.message, 'error');
              button.disabled = false;
            }
          });
        });
      }

      function addCampaignMessageField(value = '') {
        const count = campaignMessagesEl.querySelectorAll('[data-campaign-message]').length + 1;
        const wrapper = document.createElement('div');
        wrapper.className = 'cardlet';
        wrapper.dataset.campaignMessage = 'true';
        wrapper.innerHTML =
          '<div class="row" style="justify-content: space-between; align-items: center;">' +
            '<p class="status-label" style="margin: 0;">Message ' + count + '</p>' +
            '<button class="secondary" type="button" data-remove-message>Remove</button>' +
          '</div>' +
          '<textarea class="small" data-message-body placeholder="Write the exact text for this step...">' + escapeHtml(value) + '</textarea>';
        campaignMessagesEl.appendChild(wrapper);

        wrapper.querySelector('[data-remove-message]').addEventListener('click', () => {
          wrapper.remove();
          renumberCampaignMessages();
        });
      }

      function renumberCampaignMessages() {
        campaignMessagesEl.querySelectorAll('[data-campaign-message]').forEach((item, index) => {
          const label = item.querySelector('.status-label');
          if (label) label.textContent = 'Message ' + (index + 1);
        });
      }

      function renderCampaignQueries(queries) {
        campaignQueryCounts = queries;
        const currentValue = campaignQuerySelect.value;
        const hasCurrentValue = queries.some((item) => item.query === currentValue);
        const nextValue = hasCurrentValue ? currentValue : (queries[0]?.query || '');
        const options = queries.length
          ? queries.map((item, index) =>
              '<option value="' + escapeHtml(item.query) + '"' + (item.query === nextValue || (!nextValue && index === 0) ? ' selected' : '') + '>' +
              escapeHtml(item.query) + ' (' + escapeHtml(item.lead_count) + ')' +
              '</option>'
            ).join('')
          : '<option value="">No lead queries yet</option>';

        campaignQuerySelect.innerHTML = options;
        updateCampaignTargetCount();
      }

      async function updateCampaignTargetCount() {
        const selected = campaignQuerySelect.value;
        const match = campaignQueryCounts.find((item) => item.query === selected);
        campaignTargetCountEl.textContent = String(match?.lead_count || 0);
        await refreshCampaignPreview();
      }

      function renderCampaignPreview(data) {
        if (!data.leads || !data.leads.length) {
          campaignPreviewEl.innerHTML = '<div class="preview-item"><p class="search-meta">No saved leads match this query yet.</p></div>';
          return;
        }

        campaignPreviewEl.innerHTML = data.leads.map((lead) =>
          '<div class="preview-item">' +
            '<p class="search-title">' + escapeHtml(lead.name || 'Unnamed lead') + '</p>' +
            '<p class="search-meta">' + escapeHtml(lead.phone || 'No phone') + ' • ' + escapeHtml(lead.category || 'No category') + '</p>' +
            '<p class="search-meta">' + escapeHtml(lead.address || lead.business_status || 'No location info') + '</p>' +
          '</div>'
        ).join('');
      }

      async function refreshCampaignPreview() {
        const selected = campaignQuerySelect.value;
        if (!selected) {
          renderCampaignPreview({ leads: [] });
          return;
        }

        const response = await fetch('/api/campaign-preview?query=' + encodeURIComponent(selected));
        const data = await response.json();
        renderCampaignPreview(data);
      }

      function renderCampaigns(campaigns) {
        if (!campaigns.length) {
          campaignListEl.innerHTML = '<div class="cardlet"><p class="search-meta">No campaigns saved yet.</p></div>';
          return;
        }

        campaignListEl.innerHTML = campaigns.map((campaign) =>
          '<div class="cardlet">' +
            '<div class="row" style="justify-content: space-between; align-items: start;">' +
              '<p class="search-title">' + escapeHtml(campaign.name) + '</p>' +
              '<div class="row" style="gap: 8px; align-items: center;">' +
                '<button class="primary" type="button" data-send-campaign="' + campaign.id + '">Send</button>' +
                '<button class="secondary" type="button" data-delete-campaign="' + campaign.id + '">Delete</button>' +
              '</div>' +
            '</div>' +
            '<p class="search-meta">Query: ' + escapeHtml(campaign.target_query) + ' • Leads: ' + escapeHtml(campaign.targetLeadCount) + ' • Manual: ' + escapeHtml(campaign.manualRecipients.length) + ' • Messages: ' + escapeHtml(campaign.messages.length) + ' • Sent: ' + escapeHtml(campaign.sentCount) + '</p>' +
            (campaign.manualRecipients.length
              ? '<div><div class="field-label">Manual Recipients</div><div class="search-meta">' + escapeHtml(campaign.manualRecipients.map((item) => item.recipient_handle).join(', ')) + '</div></div>'
              : '') +
            '<div class="stack">' +
              campaign.messages.map((message) =>
                '<div><div class="field-label">Message ' + escapeHtml(message.position) + '</div><div class="search-meta">' + escapeHtml(message.body) + '</div></div>'
              ).join('') +
            '</div>' +
          '</div>'
        ).join('');

        campaignListEl.querySelectorAll('[data-delete-campaign]').forEach((button) => {
          button.addEventListener('click', async () => {
            if (!window.confirm('Delete this campaign?')) return;
            button.disabled = true;
            setCampaignStatus('Deleting campaign…', '');
            try {
              const response = await fetch('/api/campaigns/' + button.dataset.deleteCampaign, {
                method: 'DELETE',
              });
              const data = await response.json();
              if (!response.ok) throw new Error(data.error || 'Failed to delete campaign.');
              setCampaignStatus('Campaign deleted.', 'success');
              refreshCampaigns();
            } catch (error) {
              setCampaignStatus(error.message, 'error');
              button.disabled = false;
            }
          });
        });

        campaignListEl.querySelectorAll('[data-send-campaign]').forEach((button) => {
          button.addEventListener('click', async () => {
            if (!window.confirm('Send this campaign now?')) return;
            button.disabled = true;
            setCampaignStatus('Sending campaign…', '');
            try {
              const response = await fetch('/api/campaigns/' + button.dataset.sendCampaign + '/send', {
                method: 'POST',
              });
              const data = await response.json();
              if (!response.ok) throw new Error(data.error || 'Failed to send campaign.');
              setCampaignStatus(
                'Campaign sent to ' + data.summary.sentCount + ' recipient(s)' +
                (data.summary.failedCount ? ' with ' + data.summary.failedCount + ' failure(s).' : '.'),
                data.summary.failedCount ? 'error' : 'success'
              );
              refreshCampaigns();
            } catch (error) {
              setCampaignStatus(error.message, 'error');
              button.disabled = false;
            }
          });
        });
      }

      function mergeLeadDrafts(leads) {
        return leads.map((lead) => {
          const draft = leadDrafts.get(String(lead.id));
          return draft ? { ...lead, ...draft } : lead;
        });
      }

      function normalizeSortValue(lead, key) {
        if (key === 'business') return (lead.name || '').toLowerCase();
        if (key === 'query') return (lead.last_seen_query || '').toLowerCase();
        if (key === 'phone') return (lead.phone || '').toLowerCase();
        if (key === 'status') return (lead.status || '').toLowerCase();
        if (key === 'called') return lead.called ? 1 : 0;
        if (key === 'texted') return lead.texted ? 1 : 0;
        if (key === 'video') return lead.videoGenerated ? 1 : 0;
        return '';
      }

      function sortLeads(leads) {
        const sorted = [...leads];
        sorted.sort((a, b) => {
          const aValue = normalizeSortValue(a, leadSort.key);
          const bValue = normalizeSortValue(b, leadSort.key);
          if (aValue < bValue) return leadSort.direction === 'asc' ? -1 : 1;
          if (aValue > bValue) return leadSort.direction === 'asc' ? 1 : -1;
          return b.id - a.id;
        });
        return sorted;
      }

      function renderLeadQueryFilterOptions(leads) {
        const queries = Array.from(new Set(
          leads
            .map((lead) => String(lead.last_seen_query || '').trim())
            .filter(Boolean)
        )).sort((a, b) => a.localeCompare(b));

        return (
          '<option value="">All queries</option>' +
          queries.map((query) =>
            '<option value="' + escapeHtml(query) + '"' + (query === leadQueryFilter ? ' selected' : '') + '>' +
            escapeHtml(query) +
            '</option>'
          ).join('')
        );
      }

      function renderLeads(leads) {
        if (!leads.length) {
          leadListEl.innerHTML = '<div class="cardlet"><p class="search-meta">Run a lead search to populate the tracker.</p></div>';
          return;
        }

        const mergedLeads = mergeLeadDrafts(leads);
        const filteredLeads = leadQueryFilter
          ? mergedLeads.filter((lead) => String(lead.last_seen_query || '') === leadQueryFilter)
          : mergedLeads;
        const sortedLeads = sortLeads(filteredLeads);

        const renderTextInput = (field, value, placeholder = '', widthStyle = '') =>
          '<input type="text" data-field="' + field + '" value="' + escapeHtml(value || '') + '" placeholder="' + escapeHtml(placeholder) + '"' + (widthStyle ? ' style="' + widthStyle + '"' : '') + ' />';
        const renderTextArea = (field, value, placeholder = '') =>
          '<textarea class="small" data-field="' + field + '" placeholder="' + escapeHtml(placeholder) + '">' + escapeHtml(value || '') + '</textarea>';
        const renderStatic = (value, fallback = 'Unavailable') => '<div>' + escapeHtml(value || fallback) + '</div>';

        leadListEl.innerHTML =
          '<div class="row" style="justify-content: space-between; align-items: center;">' +
            '<div class="row" style="gap: 10px; align-items: center; flex-wrap: wrap;">' +
              '<div class="search-meta">Click a table header to sort. Showing ' + escapeHtml(sortedLeads.length) + ' lead(s).</div>' +
              '<label class="field-label" for="lead-query-filter" style="margin: 0;">Filter Query</label>' +
              '<select id="lead-query-filter" style="width: auto; min-width: 220px;">' +
                renderLeadQueryFilterOptions(mergedLeads) +
              '</select>' +
            '</div>' +
            '<div class="row" style="gap: 10px; align-items: center;">' +
              '<div class="search-meta">Sort: ' + escapeHtml(leadSort.key) + ' (' + escapeHtml(leadSort.direction) + ')</div>' +
              (leadQueryFilter
                ? '<button class="secondary tiny-button" type="button" data-delete-query-leads>Delete Filtered Query</button>'
                : '') +
              '<button class="secondary tiny-button" type="button" data-delete-all-leads>Delete All Leads</button>' +
            '</div>' +
          '</div>' +
          '<div class="lead-table-shell">' +
            '<table class="lead-table">' +
              '<thead>' +
                '<tr>' +
                  '<th data-sort-key="business">Business</th>' +
                  '<th data-sort-key="query">Query</th>' +
                  '<th data-sort-key="phone">Contact</th>' +
                  '<th>Links</th>' +
                  '<th>Context</th>' +
                  '<th data-sort-key="called">Called</th>' +
                  '<th data-sort-key="texted">Texted</th>' +
                  '<th data-sort-key="video">Video</th>' +
                  '<th data-sort-key="status">Status</th>' +
                  '<th>Notes</th>' +
                  '<th>Delete</th>' +
                '</tr>' +
              '</thead>' +
              '<tbody>' +
              sortedLeads.map((lead) =>
                (() => {
                  const isEditing = editingLeadIds.has(String(lead.id));
                  return (
                '<tr data-lead-id="' + lead.id + '">' +
                  '<td>' +
                    '<div class="lead-cell-stack">' +
                      (isEditing
                        ? renderTextInput('name', lead.name, 'Business name')
                        : '<p class="lead-cell-title">' + escapeHtml(lead.name || 'Unnamed lead') + '</p>') +
                      (isEditing
                        ? renderTextInput('category', lead.category, 'Category')
                        : '<p class="lead-cell-meta">' + escapeHtml(lead.category || 'No category') + '</p>') +
                      '<div class="badge-row">' +
                        (isEditing
                          ? renderTextInput('rating', lead.rating, 'Rating', 'width: 90px;')
                          : (lead.rating ? '<span class="badge">Rating ' + escapeHtml(lead.rating) + '</span>' : '')) +
                        (isEditing
                          ? renderTextInput('reviews', lead.reviews, 'Reviews', 'width: 110px;')
                          : (lead.reviews ? '<span class="badge">' + escapeHtml(lead.reviews) + '</span>' : '')) +
                        (isEditing
                          ? '<label class="check"><input type="checkbox" data-field="sponsored" ' + (lead.sponsored ? 'checked' : '') + ' />Sponsored</label>'
                          : (lead.sponsored ? '<span class="badge">Sponsored</span>' : '')) +
                      '</div>' +
                    '</div>' +
                  '</td>' +
                  '<td><div class="lead-cell-stack">' +
                    (isEditing
                      ? renderTextInput('lastSeenQuery', lead.last_seen_query, 'Query')
                      : renderStatic(lead.last_seen_query)) +
                  '</div></td>' +
                  '<td>' +
                    '<div class="lead-cell-stack">' +
                      '<div><div class="field-label">Phone</div>' +
                        (isEditing ? renderTextInput('phone', lead.phone, 'Phone') : renderStatic(lead.phone)) +
                      '</div>' +
                      '<div><div class="field-label">Address</div>' +
                        (isEditing ? renderTextArea('address', lead.address, 'Address...') : renderStatic(lead.address)) +
                      '</div>' +
                    '</div>' +
                  '</td>' +
                  '<td>' +
                    '<div class="lead-cell-stack">' +
                      '<div><div class="field-label">Website</div>' +
                        (isEditing
                          ? renderTextArea('website', lead.website, 'Website URL...')
                          : (lead.website ? '<a href="' + escapeHtml(lead.website) + '" target="_blank" rel="noreferrer">Open website</a>' : 'Unavailable')) +
                      '</div>' +
                      '<div><div class="field-label">Directions</div>' +
                        (isEditing
                          ? renderTextArea('directions', lead.directions, 'Directions URL...')
                          : (lead.directions ? '<a href="' + escapeHtml(lead.directions) + '" target="_blank" rel="noreferrer">Open map</a>' : 'Unavailable')) +
                      '</div>' +
                    '</div>' +
                  '</td>' +
                  '<td>' +
                    '<div class="lead-cell-stack">' +
                      '<div><div class="field-label">Business Status</div>' +
                        (isEditing
                          ? renderTextInput('businessStatus', lead.business_status, 'Business status')
                          : renderStatic(lead.business_status)) +
                      '</div>' +
                      '<div><div class="field-label">Snippet</div>' +
                        (isEditing
                          ? renderTextArea('snippet', lead.snippet, 'Snippet...')
                          : '<p class="lead-cell-snippet">' + escapeHtml(lead.snippet || 'No snippet captured.') + '</p>') +
                      '</div>' +
                    '</div>' +
                  '</td>' +
                  '<td>' + (isEditing
                    ? '<label class="check"><input type="checkbox" data-field="called" ' + (lead.called ? 'checked' : '') + ' /></label>'
                    : renderStatic(lead.called ? 'Yes' : 'No', 'No')) + '</td>' +
                  '<td>' + (isEditing
                    ? '<label class="check"><input type="checkbox" data-field="texted" ' + (lead.texted ? 'checked' : '') + ' /></label>'
                    : renderStatic(lead.texted ? 'Yes' : 'No', 'No')) + '</td>' +
                  '<td>' + (isEditing
                    ? '<label class="check"><input type="checkbox" data-field="videoGenerated" ' + (lead.videoGenerated ? 'checked' : '') + ' /></label>'
                    : renderStatic(lead.videoGenerated ? 'Yes' : 'No', 'No')) + '</td>' +
                  '<td>' + (isEditing
                    ? '<select data-field="status">' +
                        ['new', 'researching', 'contacted', 'nurturing', 'won', 'paused']
                          .map((status) => '<option value="' + status + '"' + (lead.status === status ? ' selected' : '') + '>' + status + '</option>')
                          .join('') +
                      '</select>'
                    : renderStatic(lead.status || 'new', 'new')) + '</td>' +
                  '<td>' + (isEditing
                    ? renderTextArea('notes', lead.notes, 'Notes...')
                    : '<div class="lead-cell-snippet">' + escapeHtml(lead.notes || 'No notes yet.') + '</div>') + '</td>' +
                  '<td>' +
                    '<div class="row" style="gap: 8px; align-items: center;">' +
                      (isEditing
                        ? '<button class="primary tiny-button" type="button" data-save-lead="' + lead.id + '">Save</button><button class="secondary tiny-button" type="button" data-cancel-edit="' + lead.id + '">Cancel</button>'
                        : '<button class="secondary tiny-button" type="button" data-edit-lead="' + lead.id + '">Edit</button>') +
                      '<button class="secondary tiny-button" type="button" data-delete-lead="' + lead.id + '">Delete</button>' +
                    '</div>' +
                  '</td>' +
                '</tr>'
                  );
                })()
              ).join('') +
              '</tbody>' +
            '</table>' +
          '</div>';

        leadListEl.querySelectorAll('th[data-sort-key]').forEach((header) => {
          header.style.cursor = 'pointer';
          header.addEventListener('click', () => {
            const key = header.dataset.sortKey;
            if (leadSort.key === key) {
              leadSort.direction = leadSort.direction === 'asc' ? 'desc' : 'asc';
            } else {
              leadSort = { key, direction: key === 'business' || key === 'query' || key === 'phone' || key === 'status' ? 'asc' : 'desc' };
            }
            renderLeads(leads);
          });
        });

        const filterSelect = leadListEl.querySelector('#lead-query-filter');
        if (filterSelect) {
          filterSelect.addEventListener('change', () => {
            leadQueryFilter = filterSelect.value || '';
            renderLeads(leads);
          });
        }

        leadListEl.querySelectorAll('[data-edit-lead]').forEach((button) => {
          button.addEventListener('click', () => {
            editingLeadIds.add(String(button.dataset.editLead));
            renderLeads(leads);
          });
        });

        leadListEl.querySelectorAll('tbody tr').forEach((row) => {
          const id = row.dataset.leadId;
          if (!id) return;
          if (!editingLeadIds.has(String(id))) return;

          row.querySelectorAll('input[type="checkbox"], select').forEach((field) => {
            field.addEventListener('change', () => updateLeadDraftFromRow(row, id));
          });

          row.querySelectorAll('input[type="text"], textarea').forEach((field) => {
            field.addEventListener('input', () => updateLeadDraftFromRow(row, id));
          });
        });

        leadListEl.querySelectorAll('[data-save-lead]').forEach((button) => {
          button.addEventListener('click', async () => {
            const row = button.closest('tr');
            if (!row) return;
            const id = button.dataset.saveLead;
            await saveLeadRow(row, id);
            editingLeadIds.delete(String(id));
            refreshLeads();
          });
        });

        leadListEl.querySelectorAll('[data-cancel-edit]').forEach((button) => {
          button.addEventListener('click', () => {
            const id = String(button.dataset.cancelEdit);
            leadDrafts.delete(id);
            persistLeadDrafts();
            editingLeadIds.delete(id);
            refreshLeads();
          });
        });

        leadListEl.querySelectorAll('[data-delete-lead]').forEach((button) => {
          button.addEventListener('click', async () => {
            if (!window.confirm('Delete this lead?')) return;
            button.disabled = true;
            setLeadStatus('Deleting lead…', '');
            try {
              const response = await fetch('/api/leads/' + button.dataset.deleteLead, {
                method: 'DELETE',
              });
              const data = await response.json();
              if (!response.ok) throw new Error(data.error || 'Failed to delete lead.');
              leadDrafts.delete(String(button.dataset.deleteLead));
              persistLeadDrafts();
              setLeadStatus('Lead deleted.', 'success');
              refreshLeads();
            } catch (error) {
              setLeadStatus(error.message, 'error');
              button.disabled = false;
            }
          });
        });

        const deleteAllButton = leadListEl.querySelector('[data-delete-all-leads]');
        if (deleteAllButton) {
          deleteAllButton.addEventListener('click', async () => {
            if (!window.confirm('Delete all leads? This will clear the lead tracker.')) return;
            deleteAllButton.disabled = true;
            setLeadStatus('Deleting all leads…', '');
            try {
              const response = await fetch('/api/leads', {
                method: 'DELETE',
              });
              const data = await response.json();
              if (!response.ok) throw new Error(data.error || 'Failed to delete all leads.');
              leadDrafts.clear();
              persistLeadDrafts();
              setLeadStatus('All leads deleted.', 'success');
              refreshLeads();
              refreshCampaignQueriesOnly();
            } catch (error) {
              setLeadStatus(error.message, 'error');
              deleteAllButton.disabled = false;
            }
          });
        }

        const deleteQueryButton = leadListEl.querySelector('[data-delete-query-leads]');
        if (deleteQueryButton) {
          deleteQueryButton.addEventListener('click', async () => {
            if (!leadQueryFilter) return;
            if (!window.confirm('Delete all leads for "' + leadQueryFilter + '"?')) return;
            deleteQueryButton.disabled = true;
            setLeadStatus('Deleting leads for query…', '');
            try {
              const response = await fetch('/api/leads?query=' + encodeURIComponent(leadQueryFilter), {
                method: 'DELETE',
              });
              const data = await response.json();
              if (!response.ok) throw new Error(data.error || 'Failed to delete filtered leads.');
              Array.from(leadDrafts.keys()).forEach((key) => {
                const draftLead = mergedLeads.find((lead) => String(lead.id) === key);
                if (draftLead && String(draftLead.last_seen_query || '') === leadQueryFilter) {
                  leadDrafts.delete(key);
                }
              });
              persistLeadDrafts();
              leadQueryFilter = '';
              setLeadStatus('Filtered leads deleted.', 'success');
              refreshLeads();
              refreshCampaignQueriesOnly();
            } catch (error) {
              setLeadStatus(error.message, 'error');
              deleteQueryButton.disabled = false;
            }
          });
        }
      }

      async function saveLeadRow(row, id) {
        const payload = {
          name: row.querySelector('[data-field="name"]').value,
          sponsored: row.querySelector('[data-field="sponsored"]').checked,
          rating: row.querySelector('[data-field="rating"]').value,
          reviews: row.querySelector('[data-field="reviews"]').value,
          category: row.querySelector('[data-field="category"]').value,
          address: row.querySelector('[data-field="address"]').value,
          businessStatus: row.querySelector('[data-field="businessStatus"]').value,
          phone: row.querySelector('[data-field="phone"]').value,
          snippet: row.querySelector('[data-field="snippet"]').value,
          website: row.querySelector('[data-field="website"]').value,
          directions: row.querySelector('[data-field="directions"]').value,
          lastSeenQuery: row.querySelector('[data-field="lastSeenQuery"]').value,
          called: row.querySelector('[data-field="called"]').checked,
          texted: row.querySelector('[data-field="texted"]').checked,
          videoGenerated: row.querySelector('[data-field="videoGenerated"]').checked,
          status: row.querySelector('[data-field="status"]').value,
          notes: row.querySelector('[data-field="notes"]').value,
        };

        row.dataset.saving = 'true';
        setLeadStatus('Saving lead update…', '');

        try {
          const response = await fetch('/api/leads/' + id, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || 'Failed to save lead.');
          leadDrafts.delete(String(id));
          persistLeadDrafts();
          setLeadStatus('Lead updated.', 'success');
          row.dataset.saving = 'false';
          refreshLeads();
        } catch (error) {
          row.dataset.saving = 'false';
          setLeadStatus(error.message, 'error');
        }
      }

      function queueLeadAutosave(row, id, delay) {
        const existing = leadSaveTimers.get(id);
        if (existing) {
          clearTimeout(existing);
        }

        const timer = setTimeout(() => {
          leadSaveTimers.delete(id);
          saveLeadRow(row, id);
        }, delay);

        leadSaveTimers.set(id, timer);
      }

      async function refreshPipelineStatus() {
        const response = await fetch('/api/status');
        const data = await response.json();

        setStatus(data.activeJob ? (data.activeJob.statusText || 'Running video flow…') : 'Idle', '');
        setResult(data.latestResult, data.latestResult ? (data.latestResult.ok ? 'success' : 'error') : '');
        renderProgress(data.activeJob, data.latestResult);
        renderVideoLibrary(data.videoAssets || []);
      }

      async function refreshLeads() {
        const response = await fetch('/api/leads');
        const data = await response.json();

        if (data.activeLeadJob) {
          setLeadStatus(data.activeLeadJob.statusText || 'Running lead search…', '');
        } else if (data.activeAiQueryJob) {
          setLeadStatus(data.activeAiQueryJob.statusText || 'Asking AI for a lead query…', '');
        } else if (data.latestAiQueryResult?.ok && data.latestAiQueryResult?.suggestion?.queries?.[0]) {
          if (!leadQueryInput.value.trim()) {
            leadQueryInput.value = data.latestAiQueryResult.suggestion.queries[0];
          }
          setLeadStatus(
            'AI suggested ' + data.latestAiQueryResult.suggestion.businessType + ' for ' +
            data.latestAiQueryResult.suggestion.targetAreas.join(' and ') + '.',
            'success'
          );
        } else if (data.latestAiQueryResult?.error) {
          setLeadStatus(data.latestAiQueryResult.error, 'error');
        } else if (data.latestLeadResult?.ok) {
          setLeadStatus('Idle. Latest search completed successfully.', 'success');
        } else if (data.latestLeadResult?.error) {
          setLeadStatus(data.latestLeadResult.error, 'error');
        } else {
          setLeadStatus('Idle', '');
        }

        renderLeadSummary(data.summary || {});
        renderSearchRuns(data.searchRuns || []);
        renderLeads(data.leads || []);
        renderAiQueryResults(data.aiSuggestions || []);

        if (!data.activeLeadJob) {
          refreshCampaignQueriesOnly();
        }
      }

      async function refreshCampaigns() {
        const response = await fetch('/api/campaigns');
        const data = await response.json();
        if (data.activeCampaignSendJob) {
          setCampaignStatus(data.activeCampaignSendJob.statusText || 'Sending campaign…', '');
        } else if (data.latestCampaignSendResult?.ok) {
          setCampaignStatus(
            'Latest send: ' + data.latestCampaignSendResult.sentCount + ' sent' +
            (data.latestCampaignSendResult.failedCount ? ', ' + data.latestCampaignSendResult.failedCount + ' failed.' : '.'),
            data.latestCampaignSendResult.failedCount ? 'error' : 'success'
          );
        } else if (data.latestCampaignSendResult?.error) {
          setCampaignStatus(data.latestCampaignSendResult.error, 'error');
        }
        renderCampaignQueries(data.queries || []);
        renderCampaigns(data.campaigns || []);
      }

      async function refreshCampaignQueriesOnly() {
        const response = await fetch('/api/campaigns');
        const data = await response.json();
        renderCampaignQueries(data.queries || []);
      }

      form.addEventListener('submit', async (event) => {
        event.preventDefault();

        const prompt = promptInput.value.trim();
        if (!prompt) return;

        submitButton.disabled = true;
        setStatus('Starting pipeline…', '');
        setResult({ ok: true, originalPrompt: prompt, soraPrompt: 'Working…' }, '');

            try {
              const response = await fetch('/api/run', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  prompt,
                  useWrapper: useWrapperInput.checked,
                  uploadToImgur: uploadToImgurInput.checked,
                }),
              });

          const data = await response.json();
          if (!response.ok) throw new Error(data.error || 'Failed to start pipeline.');

          promptInput.value = '';
          refreshPipelineStatus();
        } catch (error) {
          setStatus('Failed to start', 'error');
          setResult({ ok: false, originalPrompt: prompt, error: error.message }, 'error');
        } finally {
          submitButton.disabled = false;
        }
      });

      leadForm.addEventListener('submit', async (event) => {
        event.preventDefault();

        const query = leadQueryInput.value.trim();
        if (!query) return;

        leadSubmitButton.disabled = true;
        setLeadStatus('Starting lead search…', '');

        try {
          const response = await fetch('/api/leads/run', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query }),
          });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || 'Failed to start lead search.');
          refreshLeads();
          refreshCampaignQueriesOnly();
        } catch (error) {
          setLeadStatus(error.message, 'error');
        } finally {
          leadSubmitButton.disabled = false;
        }
      });

      leadAiButton.addEventListener('click', async () => {
        leadAiButton.disabled = true;
        setLeadStatus('Asking ChatGPT for a fresh lead query…', '');

        try {
          const response = await fetch('/api/leads/ask-ai-query', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || 'Failed to generate AI lead query.');

          if (data.suggestion?.queries?.[0]) {
            leadQueryInput.value = data.suggestion.queries[0];
            leadQueryInput.focus();
          }

          setLeadStatus(
            'AI suggested ' + data.suggestion.businessType + ' for ' + data.suggestion.targetAreas.join(' and ') + '.',
            'success'
          );
          refreshLeads();
        } catch (error) {
          setLeadStatus(error.message, 'error');
        } finally {
          leadAiButton.disabled = false;
        }
      });

      clearAiQueriesButton.addEventListener('click', async () => {
        if (!window.confirm('Clear all stored AI query suggestions?')) return;
        clearAiQueriesButton.disabled = true;
        setLeadStatus('Clearing AI query suggestions…', '');

        try {
          const response = await fetch('/api/leads/ai-queries', {
            method: 'DELETE',
          });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || 'Failed to clear AI query suggestions.');
          setLeadStatus('AI query suggestions cleared.', 'success');
          refreshLeads();
        } catch (error) {
          setLeadStatus(error.message, 'error');
          clearAiQueriesButton.disabled = false;
        }
      });

      addCampaignMessageButton.addEventListener('click', () => {
        addCampaignMessageField('');
        renumberCampaignMessages();
      });

      campaignQuerySelect.addEventListener('change', () => {
        updateCampaignTargetCount();
      });

      campaignForm.addEventListener('submit', async (event) => {
        event.preventDefault();

        const name = campaignNameInput.value.trim();
        const targetQuery = campaignQuerySelect.value;
        const manualRecipients = campaignManualRecipientsInput.value
          .split('\\n')
          .map((value) => value.trim())
          .filter(Boolean);
        const messages = Array.from(campaignMessagesEl.querySelectorAll('[data-message-body]'))
          .map((node) => node.value.trim())
          .filter(Boolean);

        if (!name) return;

        campaignSubmitButton.disabled = true;
        setCampaignStatus('Saving campaign…', '');

        try {
          const response = await fetch('/api/campaigns', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name,
              targetQuery,
              sendMode: 'imessage',
              messages,
              manualRecipients,
            }),
          });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || 'Failed to save campaign.');
          campaignNameInput.value = '';
          campaignManualRecipientsInput.value = '';
          campaignMessagesEl.innerHTML = '';
          addCampaignMessageField('');
          setCampaignStatus('Campaign saved.', 'success');
          refreshCampaigns();
        } catch (error) {
          setCampaignStatus(error.message, 'error');
        } finally {
          campaignSubmitButton.disabled = false;
        }
      });

      loadLeadDrafts();
      addCampaignMessageField('');
      refreshPipelineStatus();
      refreshLeads();
      refreshCampaigns();
      setInterval(refreshPipelineStatus, 3000);
      setInterval(refreshLeads, 4000);
    </script>
  </body>
</html>`;
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString('utf8');
  return body ? JSON.parse(body) : {};
}

async function startJob(prompt, useWrapper, uploadToImgur) {
  const effectivePrompt = useWrapper
    ? `${SORA_WRAPPER_PREFIX}${prompt}${SORA_WRAPPER_SUFFIX}`
    : prompt;

  activeJob = {
    prompt,
    effectivePrompt,
    useWrapper,
    uploadToImgur,
    startedAt: Date.now(),
    statusText: 'Connecting to browser…',
  };
  latestResult = null;

  const statusTimer = setInterval(() => {
    if (!activeJob) return;
    const elapsed = Date.now() - activeJob.startedAt;

    if (elapsed < PROGRESS_STEPS[0].targetMs) {
      activeJob.statusText = 'Connecting to browser…';
    } else if (elapsed < PROGRESS_STEPS[1].targetMs) {
      activeJob.statusText = 'Generating the prompt in ChatGPT…';
    } else if (elapsed < PROGRESS_STEPS[2].targetMs) {
      activeJob.statusText = 'Sending prompt to Sora and waiting for render…';
    } else if (elapsed < PROGRESS_STEPS[3].targetMs) {
      activeJob.statusText = 'Posting generated video and waiting for profile sync…';
    } else {
      if (uploadToImgur) {
        activeJob.statusText = 'Downloading video and uploading to Imgur…';
      } else {
        activeJob.statusText = 'Copying link and downloading video…';
      }
    }
  }, 1000);

  let browser;
  try {
    browser = await connectBrowser();
    activeJob.statusText = 'Running video flow…';
    const result = await runChatGPTSoraPublish(browser, effectivePrompt, { uploadToImgur });
    latestResult = {
      ok: true,
      originalPrompt: prompt,
      effectivePrompt,
      useWrapper,
      uploadToImgur,
      ...result,
      completedAt: Date.now(),
    };
    saveVideoAsset({
      title: result.imgurTitle || result.videoDescription || 'Free Video Sample',
      originalPrompt: prompt,
      effectivePrompt,
      soraPrompt: result.soraPrompt,
      videoDescription: result.videoDescription,
      copiedLink: result.copiedLink,
      downloadedVideoPath: result.downloadedVideoPath,
      downloadedVideoUrl: result.downloadedVideoUrl,
      imgurShareLink: result.imgurShareLink,
      uploadedToTikTok: false,
      uploadedToImgur: uploadToImgur,
    });
  } catch (error) {
    latestResult = {
      ok: false,
      originalPrompt: prompt,
      effectivePrompt,
      useWrapper,
      uploadToImgur,
      error: error.message || 'Unknown error',
      completedAt: Date.now(),
    };
  } finally {
    clearInterval(statusTimer);
    activeJob = null;
    if (browser) {
      await browser.disconnect().catch(() => {});
    }
  }
}

async function startLeadJob(query) {
  activeLeadJob = {
    query,
    startedAt: Date.now(),
    statusText: 'Connecting to browser for local lead search…',
  };
  latestLeadResult = null;

  let browser;
  try {
    browser = await connectBrowser();
    activeLeadJob.statusText = 'Running Google local lead search…';
    const result = await runGoogleLocal(browser, query);
    const searchRunId = recordSearch(result);

    latestLeadResult = {
      ok: true,
      query,
      searchRunId,
      pagesVisited: result.pagesVisited,
      resultCount: result.results.length,
      outputPath: result.outputPath,
      completedAt: Date.now(),
    };
  } catch (error) {
    latestLeadResult = {
      ok: false,
      query,
      error: error.message || 'Unknown error',
      completedAt: Date.now(),
    };
  } finally {
    activeLeadJob = null;
    if (browser) {
      await browser.disconnect().catch(() => {});
    }
  }
}

async function generateAiLeadQuery() {
  activeAiQueryJob = {
    startedAt: Date.now(),
    statusText: 'Connecting to browser for AI lead query suggestions…',
  };
  latestAiQueryResult = null;

  let browser;
  try {
    browser = await connectBrowser();
    activeAiQueryJob.statusText = 'Asking ChatGPT for a new niche and target areas…';
    const page = await browser.newPage();
    await page.bringToFront();

    const promptText = buildAiLeadQueryPrompt();
    const responseText = await runChatGPTPrompt(page, promptText);
    const parsed = extractJsonObject(responseText);
    const suggestion = normalizeAiSuggestion(parsed);
    const saved = saveAiQuerySuggestion({
      ...suggestion,
      promptText,
      responseJson: JSON.stringify(parsed),
    });

    latestAiQueryResult = {
      ok: true,
      suggestion,
      saved,
      completedAt: Date.now(),
    };

    return {
      suggestion,
      saved,
    };
  } catch (error) {
    latestAiQueryResult = {
      ok: false,
      error: error.message || 'Failed to generate AI lead query.',
      completedAt: Date.now(),
    };
    throw error;
  } finally {
    activeAiQueryJob = null;
    if (browser) {
      await browser.disconnect().catch(() => {});
    }
  }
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

function buildCampaignTemplateContext(recipient, campaign) {
  const lead = recipient.lead || null;
  return {
    business_name: String(lead?.name || '').trim(),
    category: String(lead?.category || '').trim(),
    address: String(lead?.address || '').trim(),
    phone: String(lead?.phone || recipient.recipientHandle || '').trim(),
    query: String(lead?.last_seen_query || campaign.target_query || '').trim(),
    business_status: String(lead?.business_status || '').trim(),
    website: String(lead?.website || '').trim(),
    notes: String(lead?.notes || '').trim(),
  };
}

function applyCampaignTemplate(template, context) {
  return String(template || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, key) => {
    const value = context[key];
    return value === undefined || value === null ? '' : String(value);
  }).trim();
}

async function sendCampaign(campaignId) {
  const campaign = getCampaignById(campaignId);
  if (!campaign) {
    throw new Error('Campaign not found.');
  }

  const messages = campaign.messages.map((message) => message.body).filter(Boolean);
  if (!messages.length) {
    throw new Error('Campaign has no messages to send.');
  }

  const recipients = [];
  const seenHandles = new Set();

  for (const lead of campaign.leads || []) {
    const handle = String(lead.phone || '').trim();
    if (!handle || seenHandles.has(handle)) continue;
    seenHandles.add(handle);
    recipients.push({
      leadId: lead.id,
      lead,
      manualRecipient: null,
      recipientHandle: handle,
    });
  }

  for (const manual of campaign.manualRecipients || []) {
    const handle = String(manual.recipient_handle || '').trim();
    if (!handle || seenHandles.has(handle)) continue;
    seenHandles.add(handle);
    recipients.push({
      leadId: null,
      lead: null,
      manualRecipient: handle,
      recipientHandle: handle,
    });
  }

  if (!recipients.length) {
    throw new Error('Campaign has no valid recipients.');
  }

  activeCampaignSendJob = {
    campaignId,
    campaignName: campaign.name,
    statusText: `Sending ${campaign.name} to ${recipients.length} recipient(s)…`,
    startedAt: Date.now(),
  };
  latestCampaignSendResult = null;

  const results = [];

  try {
    for (let index = 0; index < recipients.length; index += 1) {
      const recipient = recipients[index];
      const context = buildCampaignTemplateContext(recipient, campaign);
      const renderedMessages = messages
        .map((message) => applyCampaignTemplate(message, context))
        .filter(Boolean);
      activeCampaignSendJob.statusText =
        `Sending ${campaign.name}: ${index + 1} of ${recipients.length} to ${recipient.recipientHandle}…`;

      if (!renderedMessages.length) {
        recordCampaignDelivery({
          campaignId,
          leadId: recipient.leadId,
          manualRecipient: recipient.manualRecipient,
          recipientHandle: recipient.recipientHandle,
          status: 'failed',
          errorText: 'All rendered campaign messages were empty.',
        });
        results.push({
          recipientHandle: recipient.recipientHandle,
          ok: false,
          error: 'All rendered campaign messages were empty.',
        });
        continue;
      }

      try {
        const cliResult = await runIMessageCli(recipient.recipientHandle, renderedMessages);
        recordCampaignDelivery({
          campaignId,
          leadId: recipient.leadId,
          manualRecipient: recipient.manualRecipient,
          recipientHandle: recipient.recipientHandle,
          status: 'sent',
          errorText: null,
        });
        results.push({
          recipientHandle: recipient.recipientHandle,
          ok: true,
          stdout: cliResult.stdout,
        });
      } catch (error) {
        recordCampaignDelivery({
          campaignId,
          leadId: recipient.leadId,
          manualRecipient: recipient.manualRecipient,
          recipientHandle: recipient.recipientHandle,
          status: 'failed',
          errorText: error.message || 'Unknown send failure',
        });
        results.push({
          recipientHandle: recipient.recipientHandle,
          ok: false,
          error: error.message || 'Unknown send failure',
        });
      }
    }

    const sentCount = results.filter((item) => item.ok).length;
    const failedCount = results.length - sentCount;

    latestCampaignSendResult = {
      ok: true,
      campaignId,
      campaignName: campaign.name,
      sentCount,
      failedCount,
      results,
      completedAt: Date.now(),
    };

    return latestCampaignSendResult;
  } catch (error) {
    latestCampaignSendResult = {
      ok: false,
      campaignId,
      campaignName: campaign.name,
      error: error.message || 'Failed to send campaign.',
      completedAt: Date.now(),
    };
    throw error;
  } finally {
    activeCampaignSendJob = null;
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(renderHtml());
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/status') {
    sendJson(res, 200, { activeJob, latestResult, videoAssets: listVideoAssets(20) });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/leads') {
    sendJson(res, 200, getLeadDashboardPayload());
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/campaigns') {
    sendJson(res, 200, getCampaignDashboardPayload());
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/campaign-preview') {
    sendJson(res, 200, getCampaignPreviewPayload(url.searchParams.get('query') || ''));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/run') {
    if (activeJob) {
      sendJson(res, 409, { error: 'A pipeline run is already in progress.' });
      return;
    }

    try {
      const { prompt, useWrapper, uploadToImgur } = await readJsonBody(req);
      if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
        sendJson(res, 400, { error: 'Prompt is required.' });
        return;
      }

      startJob(prompt.trim(), Boolean(useWrapper), Boolean(uploadToImgur));
      sendJson(res, 202, { ok: true });
    } catch (error) {
      sendJson(res, 400, { error: error.message || 'Invalid request body.' });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/leads/run') {
    if (activeLeadJob || activeAiQueryJob) {
      sendJson(res, 409, { error: 'A lead search is already in progress.' });
      return;
    }

    try {
      const { query } = await readJsonBody(req);
      if (!query || typeof query !== 'string' || !query.trim()) {
        sendJson(res, 400, { error: 'Lead query is required.' });
        return;
      }

      startLeadJob(query.trim());
      sendJson(res, 202, { ok: true });
    } catch (error) {
      sendJson(res, 400, { error: error.message || 'Invalid request body.' });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/leads/ask-ai-query') {
    if (activeLeadJob || activeAiQueryJob) {
      sendJson(res, 409, { error: 'A lead query job is already in progress.' });
      return;
    }

    try {
      const result = await generateAiLeadQuery();
      sendJson(res, 200, {
        ok: true,
        suggestion: result.suggestion,
        saved: result.saved,
      });
    } catch (error) {
      activeAiQueryJob = null;
      sendJson(res, 400, { error: error.message || 'Failed to generate AI lead query.' });
    }
    return;
  }

  if (req.method === 'DELETE' && url.pathname === '/api/leads/ai-queries') {
    try {
      clearAiQuerySuggestions();
      latestAiQueryResult = null;
      sendJson(res, 200, { ok: true });
    } catch (error) {
      sendJson(res, 400, { error: error.message || 'Failed to clear AI query suggestions.' });
    }
    return;
  }

  if (req.method === 'DELETE' && url.pathname.startsWith('/api/leads/ai-queries/')) {
    try {
      const id = Number(url.pathname.split('/').pop());
      if (!Number.isInteger(id) || id <= 0) {
        sendJson(res, 400, { error: 'Invalid AI query suggestion id.' });
        return;
      }

      deleteAiQuerySuggestion(id);
      sendJson(res, 200, { ok: true });
    } catch (error) {
      sendJson(res, 400, { error: error.message || 'Failed to delete AI query suggestion.' });
    }
    return;
  }

  if (req.method === 'PATCH' && url.pathname.startsWith('/api/leads/')) {
    try {
      const id = Number(url.pathname.split('/').pop());
      if (!Number.isInteger(id) || id <= 0) {
        sendJson(res, 400, { error: 'Invalid lead id.' });
        return;
      }

      const payload = await readJsonBody(req);
      const updatedLead = updateLead(id, payload || {});
      sendJson(res, 200, { ok: true, lead: updatedLead });
    } catch (error) {
      sendJson(res, 400, { error: error.message || 'Failed to update lead.' });
    }
    return;
  }

  if (req.method === 'DELETE' && url.pathname === '/api/leads') {
    try {
      const query = String(url.searchParams.get('query') || '').trim();
      if (query) {
        const deletedCount = deleteLeadsByQuery(query);
        sendJson(res, 200, { ok: true, deletedCount, query });
      } else {
        deleteAllLeads();
        sendJson(res, 200, { ok: true });
      }
    } catch (error) {
      sendJson(res, 400, { error: error.message || 'Failed to delete all leads.' });
    }
    return;
  }

  if (req.method === 'DELETE' && url.pathname.startsWith('/api/leads/')) {
    try {
      const id = Number(url.pathname.split('/').pop());
      if (!Number.isInteger(id) || id <= 0) {
        sendJson(res, 400, { error: 'Invalid lead id.' });
        return;
      }

      deleteLead(id);
      sendJson(res, 200, { ok: true });
    } catch (error) {
      sendJson(res, 400, { error: error.message || 'Failed to delete lead.' });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/campaigns') {
    try {
      const payload = await readJsonBody(req);
      const campaign = saveCampaign(payload || {});
      sendJson(res, 201, {
        ok: true,
        campaign,
        targetLeadCount: getLeadCountForQuery(campaign.target_query),
      });
    } catch (error) {
      sendJson(res, 400, { error: error.message || 'Failed to save campaign.' });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname.match(/^\/api\/campaigns\/\d+\/send$/)) {
    if (activeCampaignSendJob) {
      sendJson(res, 409, { error: 'A campaign send is already in progress.' });
      return;
    }

    try {
      const campaignId = Number(url.pathname.split('/')[3]);
      if (!Number.isInteger(campaignId) || campaignId <= 0) {
        sendJson(res, 400, { error: 'Invalid campaign id.' });
        return;
      }

      const result = await sendCampaign(campaignId);
      sendJson(res, 200, {
        ok: true,
        summary: {
          sentCount: result.sentCount,
          failedCount: result.failedCount,
        },
        results: result.results,
      });
    } catch (error) {
      sendJson(res, 400, { error: error.message || 'Failed to send campaign.' });
    }
    return;
  }

  if (req.method === 'DELETE' && url.pathname.startsWith('/api/campaigns/')) {
    try {
      const id = Number(url.pathname.split('/').pop());
      if (!Number.isInteger(id) || id <= 0) {
        sendJson(res, 400, { error: 'Invalid campaign id.' });
        return;
      }

      deleteCampaign(id);
      sendJson(res, 200, { ok: true });
    } catch (error) {
      sendJson(res, 400, { error: error.message || 'Failed to delete campaign.' });
    }
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`UI running at http://127.0.0.1:${PORT}`);
  console.log(`Connecting to Chrome via ${DEFAULT_BROWSER_URL}`);
  console.log(`Leads database: ${DB_PATH}`);
});
