const http = require('http');
const fs = require('fs');
const path = require('path');
const {
  DEFAULT_BROWSER_URL,
  connectBrowser,
  runChatGPTPrompt,
  runSoraPrompt,
  runSoraDraftsFirstVideo,
  runSoraEdit,
  runSoraExtendFromLastScene,
  runSoraEditorPrompt,
  runSoraCreateVideo,
  runSoraSaveEditorProject,
  runSoraPost,
  runSoraProfileFirstVideo,
  runRemoveSoraWatermark,
} = require('./control');

const PORT = Number(process.env.SORA_EDITOR_UI_PORT || 3001);
const DATA_DIR = path.join(process.cwd(), 'data');
const RUNS_PATH = path.join(DATA_DIR, 'sora-editor-runs.json');
const SORA_LONGFORM_DEFAULT_CLIP_COUNT = 3;
const SORA_LONGFORM_CLIP_WAIT_MS = 300000;
const SORA_EDITOR_EXTEND_SETTLE_MS = 2500;
const SORA_EDITOR_PROMPT_READY_TIMEOUT_MS = 20000;
const SORA_WAIT_AFTER_POST_MS = 150000;

function getSoraLongformExtensionOrder(clipCount) {
  const order = [];
  for (let clipNumber = clipCount; clipNumber >= 2; clipNumber -= 1) {
    order.push(clipNumber);
  }
  return order;
}

function ensureDirectory(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(new Error('Invalid JSON body.'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function sendHtml(res, html) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

function loadRunsState() {
  ensureDirectory(DATA_DIR);
  if (!fs.existsSync(RUNS_PATH)) {
    return { runs: [] };
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(RUNS_PATH, 'utf8'));
    if (!parsed || !Array.isArray(parsed.runs)) {
      return { runs: [] };
    }
    return parsed;
  } catch (_error) {
    return { runs: [] };
  }
}

function saveRunsState(state) {
  ensureDirectory(DATA_DIR);
  fs.writeFileSync(RUNS_PATH, JSON.stringify(state, null, 2));
}

function buildLongformPrompt(prompt, clipCount) {
  return [
    `Can you write a series of connected sora prompts with exactly ${clipCount} clips for this idea:`,
    prompt,
    `Each clip must be a separate 10-second Sora prompt that continues the same story naturally from the previous clip.`,
    `Keep all clips in the same physical location or setting unless the user explicitly asks for a location change.`,
    `Make sure each clip wraps up the spoken thought cleanly and does not cut off mid-sentence.`,
    `Leave a short natural pause or beat at the end of each clip after the person finishes speaking so the line can land before the clip ends.`,
    `Make it a point-of-view authentic user-generated TikTok-style video.`,
    `Avoid subtitles, captions, lower thirds, graphics, logos, or on-screen text.`,
    `Keep the tone realistic and natural, not polished brand content.`,
    `If dialogue needs quotes, you must escape every internal double quote correctly for valid JSON.`,
    `Never output raw unescaped dialogue quotes inside a JSON string.`,
    `If you are not sure a quoted line will stay valid JSON, rewrite the dialogue without quote marks.`,
    `Keep the JSON itself strictly valid with normal double-quoted keys and string values.`,
    `Return valid JSON only with exactly this shape: {"clips":["clip 1","clip 2"]}.`,
    `The clips array must contain exactly ${clipCount} strings.`,
    `Each clip string must contain only what should be submitted into Sora.`,
    `Do not include markdown fences or any prose outside the JSON object.`,
  ].join(' ');
}

function extractJsonObject(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;

  const codeFenceMatch = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = codeFenceMatch ? codeFenceMatch[1].trim() : raw;

  try {
    return JSON.parse(candidate);
  } catch (_error) {
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
      return null;
    }
    try {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
    } catch (_innerError) {
      return null;
    }
  }
}

function extractLongFormFields(text) {
  const raw = String(text || '');
  const result = {};
  const clips = extractTolerantClipArray(raw);
  if (clips.length) {
    result.clips = clips;
  }

  return Object.keys(result).length ? result : null;
}

function extractTolerantClipArray(text) {
  if (!text || typeof text !== 'string') return [];

  const clipsKeyMatch = /"clips"\s*:\s*\[/i.exec(text);
  if (!clipsKeyMatch) return [];

  let index = clipsKeyMatch.index + clipsKeyMatch[0].length;
  const clips = [];

  const skipWhitespace = () => {
    while (index < text.length && /\s/.test(text[index])) {
      index += 1;
    }
  };

  while (index < text.length) {
    skipWhitespace();

    if (text[index] === ']') {
      break;
    }

    if (text[index] === ',') {
      index += 1;
      continue;
    }

    if (text[index] !== '"') {
      index += 1;
      continue;
    }

    index += 1;
    let value = '';

    while (index < text.length) {
      const char = text[index];

      if (char === '\\') {
        const nextChar = text[index + 1];
        if (typeof nextChar === 'string') {
          value += nextChar;
          index += 2;
          continue;
        }
      }

      if (char === '"') {
        let lookahead = index + 1;
        while (lookahead < text.length && /\s/.test(text[lookahead])) {
          lookahead += 1;
        }

        if (text[lookahead] === ',' || text[lookahead] === ']') {
          index += 1;
          break;
        }

        value += char;
        index += 1;
        continue;
      }

      value += char;
      index += 1;
    }

    const normalized = value.replace(/\r?\n+/g, ' ').trim();
    if (normalized) {
      clips.push(normalized);
    }
  }

  return clips;
}

function normalizeLongFormPayload(responseText) {
  const parsed = extractJsonObject(responseText) || extractLongFormFields(responseText) || {};
  const clips = Array.isArray(parsed.clips)
    ? parsed.clips.map((item) => String(item || '').trim()).filter(Boolean)
    : [];

  return {
    rawText: String(responseText || '').trim(),
    parsed,
    clips,
  };
}

function createStepDefinitions(clipCount) {
  const steps = [
    { key: 'generate_clips', label: 'Generate clip prompts' },
    { key: 'submit_first_clip', label: 'Submit first clip to Sora' },
      { key: 'wait_first_clip', label: 'Wait for first clip render', targetMs: SORA_LONGFORM_CLIP_WAIT_MS },
    { key: 'open_first_draft', label: 'Open first draft and capture editor URL' },
    { key: 'open_editor', label: 'Open Sora editor' },
  ];

  for (const clipNumber of getSoraLongformExtensionOrder(clipCount)) {
    steps.push(
      { key: `extend_clip_${clipNumber}`, label: `Extend from last scene for clip ${clipNumber}` },
      { key: `prompt_clip_${clipNumber}`, label: `Fill prompt for clip ${clipNumber}` },
      { key: `create_clip_${clipNumber}`, label: `Create clip ${clipNumber}` },
      { key: `wait_clip_${clipNumber}`, label: `Wait for clip ${clipNumber} render`, targetMs: SORA_LONGFORM_CLIP_WAIT_MS }
    );
  }

  steps.push(
    { key: 'save_editor_project', label: 'Save and open editor project' },
    { key: 'reopen_first_draft', label: 'Reopen first draft for posting' },
    { key: 'post_video', label: 'Post final video' },
    { key: 'wait_after_post', label: 'Wait for published video', targetMs: SORA_WAIT_AFTER_POST_MS },
    { key: 'copy_share_link', label: 'Copy published share link' },
    { key: 'remove_watermark_download', label: 'Remove watermark and download video' }
  );

  return steps.map((step, index) => ({
    ...step,
    index,
    status: 'pending',
    startedAt: null,
    finishedAt: null,
    error: null,
  }));
}

function createRun(prompt, clipCount) {
  const now = new Date().toISOString();
  return {
    id: `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`,
    prompt: String(prompt || '').trim(),
    clipCount,
    status: 'idle',
    cancelRequested: false,
    createdAt: now,
    updatedAt: now,
    currentStepKey: null,
    lastError: null,
    steps: createStepDefinitions(clipCount),
    context: {
      chatgptResponse: null,
      chatgptJson: null,
      clips: [],
      draftUrl: null,
      editorUrl: null,
      copiedLink: null,
      downloadedVideoPath: null,
      downloadedVideoUrl: null,
    },
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function getStatePayload() {
  const state = loadRunsState();
  return {
    activeRunId,
    runs: state.runs
      .slice()
      .sort((left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || ''))),
    browserUrl: DEFAULT_BROWSER_URL,
    port: PORT,
    runsPath: RUNS_PATH,
  };
}

function updateRun(runId, updater) {
  const state = loadRunsState();
  const index = state.runs.findIndex((item) => item.id === runId);
  if (index === -1) {
    throw new Error('Run not found.');
  }
  const nextRun = updater(clone(state.runs[index]));
  nextRun.updatedAt = new Date().toISOString();
  state.runs[index] = nextRun;
  saveRunsState(state);
  return nextRun;
}

function getRun(runId) {
  const state = loadRunsState();
  return state.runs.find((item) => item.id === runId) || null;
}

function resetRunFromStep(run, stepIndex) {
  run.lastError = null;
  run.status = 'idle';
  run.cancelRequested = false;
  run.currentStepKey = null;
  run.steps = run.steps.map((step, index) => {
    if (index < stepIndex) {
      return step;
    }
    return {
      ...step,
      status: 'pending',
      startedAt: null,
      finishedAt: null,
      error: null,
    };
  });
  if (stepIndex <= run.steps.findIndex((step) => step.key === 'generate_clips')) {
    run.context.chatgptResponse = null;
    run.context.chatgptJson = null;
    run.context.clips = [];
  }
  if (stepIndex <= run.steps.findIndex((step) => step.key === 'open_first_draft')) {
    run.context.draftUrl = null;
    run.context.editorUrl = null;
  }
  if (stepIndex <= run.steps.findIndex((step) => step.key === 'copy_share_link')) {
    run.context.copiedLink = null;
  }
  if (stepIndex <= run.steps.findIndex((step) => step.key === 'remove_watermark_download')) {
    run.context.downloadedVideoPath = null;
    run.context.downloadedVideoUrl = null;
  }
  return run;
}

function getStepIndex(run, stepKey) {
  return run.steps.findIndex((step) => step.key === stepKey);
}

function findFirstPendingOrFailedStep(run) {
  return run.steps.findIndex((step) => step.status !== 'completed');
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitWithCancellation(runId, ms) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < ms) {
    const run = getRun(runId);
    if (run?.cancelRequested) {
      throw new Error('Run stopped by user.');
    }
    await wait(Math.min(2000, ms - (Date.now() - startedAt)));
  }
}

function editorUrlLocator() {
  const normalizeCandidate = (value) => {
    if (!value || typeof value !== 'string') return null;
    try {
      const url = new URL(value, window.location.origin);
      if (
        url.origin === window.location.origin &&
        /^\/e\/[a-zA-Z0-9_-]+/.test(url.pathname)
      ) {
        return url.href;
      }
    } catch (_error) {
      return null;
    }
    return null;
  };

  const candidates = new Set();
  const pushCandidate = (value) => {
    const normalized = normalizeCandidate(value);
    if (normalized) candidates.add(normalized);
  };

  pushCandidate(window.location.href);

  document
    .querySelectorAll('a[href], [data-href], [data-url], [data-editor-url], [data-path]')
    .forEach((element) => {
      if (element instanceof HTMLAnchorElement) {
        pushCandidate(element.href);
        return;
      }
      if (!(element instanceof HTMLElement)) return;
      pushCandidate(element.getAttribute('data-href'));
      pushCandidate(element.getAttribute('data-url'));
      pushCandidate(element.getAttribute('data-editor-url'));
      pushCandidate(element.getAttribute('data-path'));
    });

  const html = document.documentElement?.outerHTML || '';
  const inlineMatches = html.match(/(?:https:\/\/sora\.chatgpt\.com)?\/e\/[a-zA-Z0-9_-]+/g) || [];
  inlineMatches.forEach((match) => pushCandidate(match));

  return Array.from(candidates)[0] || null;
}

async function findEditorUrlOnPage(page, timeout = 20000) {
  await page.waitForFunction(editorUrlLocator, { timeout }).catch(() => {});
  return page.evaluate(editorUrlLocator);
}

async function ensureEditorPage(browser, run, session) {
  if (session?.editorPage && !session.editorPage.isClosed()) {
    await session.editorPage.bringToFront().catch(() => {});
    return session.editorPage;
  }

  if (!run.context.editorUrl) {
    throw new Error('No editor URL is saved for this run yet.');
  }

  const page = await browser.newPage();
  await page.bringToFront();
  await page.goto(run.context.editorUrl, { waitUntil: 'domcontentloaded' });
  if (session) {
    session.editorPage = page;
  }
  return page;
}

async function executeStep(run, step, browser, session) {
  const context = run.context;

  if (step.key === 'generate_clips') {
    const page = await browser.newPage();
    await page.bringToFront();
    const responseText = await runChatGPTPrompt(page, buildLongformPrompt(run.prompt, run.clipCount));
    const payload = normalizeLongFormPayload(responseText);
    const clips = payload.clips.slice(0, run.clipCount);
    if (!clips.length) {
      throw new Error('ChatGPT did not return any clip prompts.');
    }
    context.chatgptResponse = payload.rawText;
    context.chatgptJson = payload.parsed;
    context.clips = clips;
    return;
  }

  if (step.key === 'submit_first_clip') {
    if (!context.clips[0]) {
      throw new Error('Missing first clip prompt.');
    }
    const page = await browser.newPage();
    await page.bringToFront();
    await runSoraPrompt(page, context.clips[0]);
    return;
  }

  if (step.key === 'wait_first_clip') {
    await waitWithCancellation(run.id, SORA_LONGFORM_CLIP_WAIT_MS);
    return;
  }

  if (step.key === 'open_first_draft') {
    const page = await browser.newPage();
    await page.bringToFront();
    await runSoraDraftsFirstVideo(page);
    await page.waitForFunction(() => {
      return window.location.pathname.startsWith('/d/') || window.location.pathname.startsWith('/e/');
    }, { timeout: 20000 }).catch(() => {});
    context.draftUrl = page.url();
    return;
  }

  if (step.key === 'open_editor') {
    if (context.editorUrl) {
      await ensureEditorPage(browser, run, session);
      return;
    }

    if (!context.draftUrl) {
      throw new Error('Missing draft URL for first editor open.');
    }

    const page = await browser.newPage();
    await page.bringToFront();
    await page.goto(context.draftUrl, { waitUntil: 'domcontentloaded' });
    const editorUrl = await runSoraEdit(page);
    context.editorUrl = editorUrl || (page.url().includes('/e/') ? page.url() : null);
    if (session) {
      session.editorPage = page;
    }
    if (!context.editorUrl) {
      throw new Error('Editor opened, but no editor URL was captured to cache.');
    }
    return;
  }

  const extendMatch = step.key.match(/^extend_clip_(\d+)$/);
  if (extendMatch) {
    const page = await ensureEditorPage(browser, run, session);
    await runSoraExtendFromLastScene(page);
    await waitWithCancellation(run.id, SORA_EDITOR_EXTEND_SETTLE_MS);
    return;
  }

  const promptMatch = step.key.match(/^prompt_clip_(\d+)$/);
  if (promptMatch) {
    const clipNumber = Number(promptMatch[1]);
    const prompt = context.clips[clipNumber - 1];
    if (!prompt) {
      throw new Error(`Missing clip prompt ${clipNumber}.`);
    }
    const page = await ensureEditorPage(browser, run, session);
    await page.waitForFunction(() => {
      const textarea = document.querySelector('textarea[placeholder="Describe your video..."]');
      if (!(textarea instanceof HTMLTextAreaElement)) return false;
      const style = window.getComputedStyle(textarea);
      const rect = textarea.getBoundingClientRect();
      return (
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        rect.width > 0 &&
        rect.height > 0
      );
    }, { timeout: SORA_EDITOR_PROMPT_READY_TIMEOUT_MS });
    await waitWithCancellation(run.id, 1000);
    await runSoraEditorPrompt(page, prompt);
    return;
  }

  const createMatch = step.key.match(/^create_clip_(\d+)$/);
  if (createMatch) {
    const page = await ensureEditorPage(browser, run, session);
    await runSoraCreateVideo(page);
    return;
  }

  const waitMatch = step.key.match(/^wait_clip_(\d+)$/);
  if (waitMatch) {
    await waitWithCancellation(run.id, SORA_LONGFORM_CLIP_WAIT_MS);
    return;
  }

  if (step.key === 'save_editor_project') {
    const page = await ensureEditorPage(browser, run, session);
    await runSoraSaveEditorProject(page);
    return;
  }

  if (step.key === 'reopen_first_draft') {
    const page = await browser.newPage();
    await page.bringToFront();
    await runSoraDraftsFirstVideo(page);
    await page.waitForFunction(() => {
      return window.location.pathname.startsWith('/d/') || window.location.pathname.startsWith('/e/');
    }, { timeout: 20000 }).catch(() => {});
    context.draftUrl = page.url();
    return;
  }

  if (step.key === 'post_video') {
    const page = await browser.newPage();
    await page.bringToFront();
    const postUrl = context.draftUrl || 'https://sora.chatgpt.com/drafts';
    await page.goto(postUrl, { waitUntil: 'domcontentloaded' });
    await runSoraPost(page);
    return;
  }

  if (step.key === 'wait_after_post') {
    await waitWithCancellation(run.id, SORA_WAIT_AFTER_POST_MS);
    return;
  }

  if (step.key === 'copy_share_link') {
    const page = await browser.newPage();
    await page.bringToFront();
    context.copiedLink = await runSoraProfileFirstVideo(page);
    return;
  }

  if (step.key === 'remove_watermark_download') {
    if (!context.copiedLink) {
      throw new Error('Missing copied share link.');
    }
    const page = await browser.newPage();
    await page.bringToFront();
    const result = await runRemoveSoraWatermark(page, context.copiedLink, {
      preferPageDownload: false,
    });
    context.downloadedVideoPath = result.outputPath || null;
    context.downloadedVideoUrl = result.videoUrl || null;
    return;
  }

  throw new Error(`Unknown step: ${step.key}`);
}

let activeRunId = null;

async function runExecution(runId, startStepIndex, options = {}) {
  activeRunId = runId;
  let browser = null;
  const session = {
    editorPage: null,
  };
  const { stopAfterStep = false } = options;

  try {
    browser = await connectBrowser();

    let run = updateRun(runId, (currentRun) => {
      currentRun.status = 'running';
      currentRun.lastError = null;
      return currentRun;
    });

    for (let index = startStepIndex; index < run.steps.length; index += 1) {
      const latestRun = getRun(runId);
      if (latestRun?.cancelRequested) {
        updateRun(runId, (currentRun) => {
          currentRun.status = 'idle';
          currentRun.currentStepKey = currentRun.steps[index]?.key || null;
          currentRun.lastError = 'Run stopped by user.';
          return currentRun;
        });
        return;
      }

      const currentStep = run.steps[index];
      run = updateRun(runId, (currentRun) => {
        currentRun.status = 'running';
        currentRun.cancelRequested = false;
        currentRun.currentStepKey = currentStep.key;
        currentRun.steps[index].status = 'running';
        currentRun.steps[index].startedAt = new Date().toISOString();
        currentRun.steps[index].finishedAt = null;
        currentRun.steps[index].error = null;
        return currentRun;
      });

      try {
        await executeStep(run, run.steps[index], browser, session);
      } catch (error) {
        const wasStopped = error.message === 'Run stopped by user.';
        updateRun(runId, (currentRun) => {
          currentRun.context = run.context;
          currentRun.status = wasStopped ? 'idle' : 'failed';
          currentRun.cancelRequested = false;
          currentRun.lastError = error.message;
          currentRun.steps[index].status = wasStopped ? 'pending' : 'failed';
          currentRun.steps[index].finishedAt = wasStopped ? null : new Date().toISOString();
          currentRun.steps[index].error = wasStopped ? null : error.message;
          return currentRun;
        });
        if (wasStopped) {
          return;
        }
        throw error;
      }

      run = updateRun(runId, (currentRun) => {
        currentRun.context = run.context;
        currentRun.cancelRequested = false;
        currentRun.steps[index].status = 'completed';
        currentRun.steps[index].finishedAt = new Date().toISOString();
        currentRun.steps[index].error = null;
        currentRun.currentStepKey = stopAfterStep
          ? currentRun.steps[index]?.key || null
          : currentRun.steps[index + 1]?.key || null;
        if (index === currentRun.steps.length - 1) {
          currentRun.status = 'completed';
        } else if (stopAfterStep) {
          currentRun.status = 'idle';
        }
        return currentRun;
      });

      if (stopAfterStep) {
        return;
      }
    }
  } finally {
    activeRunId = null;
    if (!stopAfterStep && session.editorPage && !session.editorPage.isClosed()) {
      await session.editorPage.close().catch(() => {});
    }
    if (browser) {
      await browser.disconnect().catch(() => {});
    }
  }
}

function renderHtml() {
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Sora Editor Recovery Studio</title>
    <style>
      :root {
        --bg: #0b1020;
        --panel: rgba(17, 24, 39, 0.92);
        --panel-soft: rgba(30, 41, 59, 0.72);
        --line: rgba(148, 163, 184, 0.16);
        --text: #e5edf7;
        --muted: #9fb0c7;
        --accent: #8b5cf6;
        --accent-2: #22c55e;
        --danger: #ef4444;
        --warn: #f59e0b;
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        font-family: Inter, ui-sans-serif, system-ui, sans-serif;
        background:
          radial-gradient(circle at top left, rgba(139, 92, 246, 0.22), transparent 30%),
          radial-gradient(circle at bottom right, rgba(34, 197, 94, 0.16), transparent 28%),
          var(--bg);
        color: var(--text);
      }
      .app {
        width: min(1300px, calc(100% - 32px));
        margin: 24px auto 40px;
        display: grid;
        gap: 18px;
      }
      .hero, .panel {
        background: var(--panel);
        border: 1px solid var(--line);
        border-radius: 28px;
        box-shadow: 0 18px 48px rgba(0,0,0,0.3);
      }
      .hero { padding: 26px; }
      .panel { padding: 22px; }
      h1, h2, h3, p { margin: 0; }
      h1 { font-size: clamp(34px, 5vw, 54px); letter-spacing: -0.04em; }
      .sub { color: var(--muted); margin-top: 10px; line-height: 1.6; max-width: 900px; }
      .meta { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 16px; }
      .chip {
        border: 1px solid var(--line);
        background: var(--panel-soft);
        color: var(--muted);
        border-radius: 999px;
        padding: 10px 14px;
        font-size: 13px;
      }
      .grid {
        display: grid;
        grid-template-columns: minmax(360px, 420px) minmax(0, 1fr);
        gap: 18px;
      }
      label {
        display: block;
        font-size: 12px;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.08em;
        color: var(--muted);
        margin-bottom: 8px;
      }
      textarea, input {
        width: 100%;
        border: 1px solid var(--line);
        background: rgba(15, 23, 42, 0.9);
        color: var(--text);
        border-radius: 18px;
        padding: 14px 16px;
        font: inherit;
      }
      textarea { min-height: 220px; resize: vertical; line-height: 1.6; }
      .row { display: flex; gap: 12px; flex-wrap: wrap; align-items: center; }
      button {
        border: 0;
        border-radius: 16px;
        padding: 12px 16px;
        font: inherit;
        font-weight: 700;
        cursor: pointer;
      }
      .primary { background: linear-gradient(180deg, #9f67ff, #7c3aed); color: white; }
      .secondary { background: rgba(30, 41, 59, 0.95); color: var(--text); border: 1px solid var(--line); }
      .danger { background: rgba(127, 29, 29, 0.8); color: white; }
      button:disabled { opacity: 0.55; cursor: wait; }
      .stack { display: grid; gap: 14px; }
      .run-card {
        border: 1px solid var(--line);
        background: var(--panel-soft);
        border-radius: 24px;
        padding: 18px;
        display: grid;
        gap: 14px;
      }
      .run-head {
        display: flex;
        justify-content: space-between;
        gap: 12px;
        align-items: start;
      }
      .run-title { font-size: 18px; font-weight: 800; }
      .prompt-box {
        border: 1px solid var(--line);
        border-radius: 18px;
        padding: 16px;
        background: rgba(15, 23, 42, 0.78);
        white-space: pre-wrap;
        word-break: break-word;
        line-height: 1.65;
      }
      .prompt-box.prominent {
        font-size: 16px;
        padding: 20px;
        background: rgba(30, 41, 59, 0.92);
        border-color: rgba(159, 103, 255, 0.32);
        box-shadow: inset 0 0 0 1px rgba(159, 103, 255, 0.12);
      }
      .prompt-section-title {
        font-size: 13px;
        font-weight: 800;
        letter-spacing: 0.08em;
        text-transform: uppercase;
        color: #c4b5fd;
      }
      .history-list {
        display: grid;
        gap: 10px;
      }
      .history-item {
        border: 1px solid var(--line);
        background: rgba(15, 23, 42, 0.72);
        border-radius: 18px;
        padding: 12px;
        cursor: pointer;
      }
      .history-item.active {
        border-color: rgba(159, 103, 255, 0.6);
        background: rgba(91, 33, 182, 0.25);
      }
      .history-title {
        font-weight: 700;
        margin-bottom: 6px;
      }
      .status {
        border-radius: 999px;
        padding: 8px 12px;
        font-size: 12px;
        font-weight: 800;
        text-transform: uppercase;
        letter-spacing: 0.08em;
      }
      .status.idle { background: rgba(148, 163, 184, 0.16); color: #cbd5e1; }
      .status.running { background: rgba(139, 92, 246, 0.2); color: #d8b4fe; }
      .status.failed { background: rgba(239, 68, 68, 0.18); color: #fca5a5; }
      .status.completed { background: rgba(34, 197, 94, 0.18); color: #86efac; }
      .muted { color: var(--muted); font-size: 14px; line-height: 1.55; }
      .error { color: #fca5a5; }
      .steps { display: grid; gap: 10px; }
      .step {
        border: 1px solid var(--line);
        border-radius: 18px;
        padding: 12px;
        background: rgba(15, 23, 42, 0.72);
      }
      .step-head {
        display: flex;
        justify-content: space-between;
        gap: 12px;
        align-items: center;
      }
      .step-name { font-weight: 700; }
      .step-state {
        font-size: 12px;
        text-transform: uppercase;
        letter-spacing: 0.08em;
        color: var(--muted);
      }
      .step-timer {
        font-size: 12px;
        color: var(--muted);
        margin-top: 6px;
      }
      .step.completed .step-state { color: #86efac; }
      .step.failed .step-state { color: #fca5a5; }
      .step.running .step-state { color: #d8b4fe; }
      .tiny { padding: 8px 10px; border-radius: 999px; font-size: 12px; }
      .context-box {
        border: 1px solid var(--line);
        border-radius: 18px;
        padding: 12px;
        background: rgba(15, 23, 42, 0.72);
        white-space: pre-wrap;
        word-break: break-word;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 12px;
        line-height: 1.55;
      }
      .empty {
        border: 1px dashed var(--line);
        border-radius: 24px;
        padding: 26px;
        color: var(--muted);
        text-align: center;
      }
      @media (max-width: 980px) {
        .grid { grid-template-columns: 1fr; }
      }
    </style>
  </head>
  <body>
    <main class="app">
      <section class="hero">
        <h1>Sora Editor Recovery Studio</h1>
        <p class="sub">
          This is a dedicated debugging and resume UI for the long-form Sora editor flow. It persists partial runs, lets us retry from any step, and keeps the existing video UI completely separate.
        </p>
        <div class="meta">
          <div class="chip">Browser: <code>${escapeHtml(DEFAULT_BROWSER_URL)}</code></div>
          <div class="chip">UI: <code>http://127.0.0.1:${PORT}</code></div>
          <div class="chip">State: <code>${escapeHtml(RUNS_PATH)}</code></div>
        </div>
      </section>

      <section class="grid">
        <section class="panel">
          <div class="stack">
            <div>
              <h2>Create recovery run</h2>
              <p class="sub">We’ll store the prompt and every step state before we execute anything, so you can close the app and come back later.</p>
            </div>
            <form id="new-run-form" class="stack">
              <div>
                <label for="prompt">Prompt</label>
                <textarea id="prompt" name="prompt" placeholder="Describe the longer Sora video idea..."></textarea>
              </div>
              <div>
                <label for="clip-count">Clip count</label>
                <input id="clip-count" name="clipCount" type="number" min="1" max="10" value="${SORA_LONGFORM_DEFAULT_CLIP_COUNT}" />
              </div>
              <div class="row">
                <button class="primary" type="submit">Create run</button>
                <button id="refresh-button" class="secondary" type="button">Refresh</button>
              </div>
            </form>
            <div>
              <h2>Previous prompts</h2>
              <p class="sub">Click a previous prompt to copy it back into the form for a rerun or small revision.</p>
            </div>
            <div id="prompt-history-root" class="history-list"></div>
          </div>
        </section>

        <section class="panel">
          <div class="stack">
            <div>
              <h2>Selected run</h2>
              <p class="sub">Work from one primary run at a time, then click older runs in history to load them here.</p>
            </div>
            <div id="current-run-root" class="stack"></div>
            <div>
              <h2>Run history</h2>
              <p class="sub">Older runs stay available here and can be loaded back into the main view.</p>
            </div>
            <div id="history-root" class="history-list"></div>
          </div>
        </section>
      </section>
    </main>

    <script>
      const currentRunRoot = document.getElementById('current-run-root');
      const historyRoot = document.getElementById('history-root');
      const promptHistoryRoot = document.getElementById('prompt-history-root');
      const form = document.getElementById('new-run-form');
      const refreshButton = document.getElementById('refresh-button');
      let selectedRunId = null;

      async function fetchState() {
        const response = await fetch('/api/state');
        return response.json();
      }

      async function postJson(url, body) {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body || {}),
        });
        const payload = await response.json();
        if (!response.ok) {
          throw new Error(payload.error || 'Request failed');
        }
        return payload;
      }

      function escapeHtml(value) {
        return String(value ?? '')
          .replaceAll('&', '&amp;')
          .replaceAll('<', '&lt;')
          .replaceAll('>', '&gt;')
          .replaceAll('"', '&quot;')
          .replaceAll("'", '&#39;');
      }

      function formatDuration(ms) {
        const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        return String(minutes) + ':' + String(seconds).padStart(2, '0');
      }

      function renderSelectedRun(run, activeRunId) {
        const clips = Array.isArray(run.context?.clips) ? run.context.clips : [];
        const clipsPreview = clips.length ? JSON.stringify(clips, null, 2) : 'No clips saved yet.';
        const outputs = {
          editorUrl: run.context?.editorUrl || null,
          draftUrl: run.context?.draftUrl || null,
          copiedLink: run.context?.copiedLink || null,
          downloadedVideoPath: run.context?.downloadedVideoPath || null,
          downloadedVideoUrl: run.context?.downloadedVideoUrl || null,
        };

        return \`
          <article class="run-card">
            <div class="run-head">
              <div>
                <div class="run-title">\${escapeHtml(run.prompt.slice(0, 110) || 'Untitled run')}</div>
                <div class="muted">Run ID: <code>\${escapeHtml(run.id)}</code> · Clips: \${run.clipCount} · Updated: \${escapeHtml(run.updatedAt || '')}</div>
              </div>
              <div class="status \${escapeHtml(run.status)}">\${escapeHtml(run.status)}</div>
            </div>
            \${run.lastError ? \`<div class="muted error">Last error: \${escapeHtml(run.lastError)}</div>\` : ''}
            <div class="prompt-section-title">Submitted prompt</div>
            <div class="prompt-box prominent">\${escapeHtml(run.prompt || '')}</div>
            <div class="row">
              <button class="primary" data-action="resume" data-run-id="\${escapeHtml(run.id)}" \${activeRunId ? 'disabled' : ''}>Resume</button>
              <button class="secondary" data-action="retry-failed" data-run-id="\${escapeHtml(run.id)}" \${activeRunId ? 'disabled' : ''}>Retry failed step</button>
              <button class="secondary" data-action="stop" data-run-id="\${escapeHtml(run.id)}" \${activeRunId !== run.id ? 'disabled' : ''}>Stop</button>
              <button class="danger" data-action="clear" data-run-id="\${escapeHtml(run.id)}" \${activeRunId === run.id ? 'disabled' : ''}>Clear saved run</button>
            </div>
            <div class="steps">
              \${run.steps.map((step) => \`
                <div class="step \${escapeHtml(step.status)}">
                  <div class="step-head">
                    <div>
                      <div class="step-name">\${escapeHtml(step.label)}</div>
                      \${step.error ? \`<div class="muted error">\${escapeHtml(step.error)}</div>\` : ''}
                      \${(() => {
                        const targetMs = Number(step.targetMs || 0);
                        const startedAt = step.startedAt ? new Date(step.startedAt).getTime() : null;
                        if (step.status === 'running' && targetMs > 0 && startedAt) {
                          const elapsedMs = Date.now() - startedAt;
                          const remainingMs = Math.max(0, targetMs - elapsedMs);
                          return \`<div class="step-timer">Countdown: \${escapeHtml(formatDuration(remainingMs))} remaining of \${escapeHtml(formatDuration(targetMs))}</div>\`;
                        }
                        if (step.status === 'completed' && targetMs > 0) {
                          return \`<div class="step-timer">Planned wait: \${escapeHtml(formatDuration(targetMs))}</div>\`;
                        }
                        if (targetMs > 0) {
                          return \`<div class="step-timer">Planned wait: \${escapeHtml(formatDuration(targetMs))}</div>\`;
                        }
                        return '';
                      })()}
                    </div>
                    <div class="row">
                      <div class="step-state">\${escapeHtml(step.status)}</div>
                      <button class="secondary tiny" data-action="start-here" data-run-id="\${escapeHtml(run.id)}" data-step-key="\${escapeHtml(step.key)}" \${activeRunId ? 'disabled' : ''}>Start here</button>
                      <button class="secondary tiny" data-action="run-step" data-run-id="\${escapeHtml(run.id)}" data-step-key="\${escapeHtml(step.key)}" \${activeRunId ? 'disabled' : ''}>Run only this step</button>
                    </div>
                  </div>
                </div>
              \`).join('')}
            </div>
            <div class="muted">Saved clip prompts</div>
            <div class="context-box">\${escapeHtml(clipsPreview)}</div>
            <div class="muted">Saved outputs</div>
            <div class="context-box">\${escapeHtml(JSON.stringify(outputs, null, 2))}</div>
          </article>
        \`;
      }

      function renderRuns(payload) {
        const { runs, activeRunId } = payload;
        if (!runs.length) {
          currentRunRoot.innerHTML = '<div class="empty">No saved runs yet. Create one on the left and we can step through it together.</div>';
          historyRoot.innerHTML = '';
          promptHistoryRoot.innerHTML = '';
          return;
        }
        if (!selectedRunId || !runs.some((run) => run.id === selectedRunId)) {
          selectedRunId = runs[0].id;
        }

        const selectedRun = runs.find((run) => run.id === selectedRunId) || runs[0];
        currentRunRoot.innerHTML = renderSelectedRun(selectedRun, activeRunId);

        historyRoot.innerHTML = runs.map((run) => \`
          <div class="history-item \${run.id === selectedRunId ? 'active' : ''}" data-action="select-run" data-run-id="\${escapeHtml(run.id)}">
            <div class="history-title">\${escapeHtml(run.prompt.slice(0, 90) || 'Untitled run')}</div>
            <div class="muted">Status: \${escapeHtml(run.status)} · Clips: \${run.clipCount}</div>
            <div class="muted">Updated: \${escapeHtml(run.updatedAt || '')}</div>
          </div>
        \`).join('');

        const seenPrompts = new Set();
        promptHistoryRoot.innerHTML = runs
          .filter((run) => {
            const prompt = String(run.prompt || '').trim();
            if (!prompt || seenPrompts.has(prompt)) return false;
            seenPrompts.add(prompt);
            return true;
          })
          .map((run) => \`
            <div class="history-item" data-action="reuse-prompt" data-prompt="\${escapeHtml(run.prompt)}">
              <div class="history-title">\${escapeHtml(run.prompt.slice(0, 100))}</div>
              <div class="prompt-box">\${escapeHtml(run.prompt || '')}</div>
              <div class="muted">Click to load this prompt back into the form.</div>
            </div>
          \`).join('');
      }

      async function refresh() {
        try {
          const payload = await fetchState();
          renderRuns(payload);
        } catch (error) {
          currentRunRoot.innerHTML = \`<div class="empty">Failed to load runs: \${escapeHtml(error.message)}</div>\`;
          historyRoot.innerHTML = '';
          promptHistoryRoot.innerHTML = '';
        }
      }

      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const formData = new FormData(form);
        const prompt = String(formData.get('prompt') || '').trim();
        const clipCount = Number(formData.get('clipCount') || ${SORA_LONGFORM_DEFAULT_CLIP_COUNT});
        if (!prompt) {
          window.alert('Please enter a prompt.');
          return;
        }
        try {
          const payload = await postJson('/api/runs', { prompt, clipCount });
          if (payload?.run?.id) {
            selectedRunId = payload.run.id;
          }
          form.reset();
          document.getElementById('clip-count').value = '${SORA_LONGFORM_DEFAULT_CLIP_COUNT}';
          await refresh();
        } catch (error) {
          window.alert(error.message);
        }
      });

      refreshButton.addEventListener('click', refresh);

      async function handleActionClick(event) {
        const actionNode = event.target.closest('[data-action]');
        if (!actionNode) return;
        const runId = actionNode.getAttribute('data-run-id');
        const action = actionNode.getAttribute('data-action');
        const stepKey = actionNode.getAttribute('data-step-key');

        try {
          if (action === 'select-run') {
            selectedRunId = runId;
            await refresh();
            return;
          } else if (action === 'reuse-prompt') {
            document.getElementById('prompt').value = actionNode.getAttribute('data-prompt') || '';
            return;
          } else if (action === 'resume') {
            await postJson(\`/api/runs/\${runId}/resume\`);
          } else if (action === 'retry-failed') {
            await postJson(\`/api/runs/\${runId}/retry-failed\`);
          } else if (action === 'stop') {
            await postJson(\`/api/runs/\${runId}/stop\`);
          } else if (action === 'start-here') {
            await postJson(\`/api/runs/\${runId}/start-here\`, { stepKey });
          } else if (action === 'run-step') {
            await postJson(\`/api/runs/\${runId}/run-step\`, { stepKey });
          } else if (action === 'clear') {
            const confirmed = window.confirm('Clear this saved run?');
            if (!confirmed) return;
            await postJson(\`/api/runs/\${runId}/clear\`);
          }
          await refresh();
        } catch (error) {
          window.alert(error.message);
        }
      }

      currentRunRoot.addEventListener('click', handleActionClick);
      historyRoot.addEventListener('click', handleActionClick);
      promptHistoryRoot.addEventListener('click', handleActionClick);

      refresh();
      setInterval(refresh, 1000);
    </script>
  </body>
</html>`;
}

async function queueRunExecution(runId, startStepIndex, options = {}) {
  if (activeRunId && activeRunId !== runId) {
    throw new Error('Another run is already in progress.');
  }
  runExecution(runId, startStepIndex, options).catch(() => {});
}

async function handleApi(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === 'GET' && url.pathname === '/api/state') {
    sendJson(res, 200, getStatePayload());
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/runs') {
    const body = await readRequestBody(req);
    const prompt = String(body.prompt || '').trim();
    const clipCount = Math.max(1, Math.min(10, Number(body.clipCount) || SORA_LONGFORM_DEFAULT_CLIP_COUNT));
    if (!prompt) {
      sendJson(res, 400, { error: 'Prompt is required.' });
      return;
    }

    const state = loadRunsState();
    const run = createRun(prompt, clipCount);
    state.runs.push(run);
    saveRunsState(state);
    sendJson(res, 200, { ok: true, run });
    return;
  }

  const resumeMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/resume$/);
  if (req.method === 'POST' && resumeMatch) {
    const runId = resumeMatch[1];
    const run = getRun(runId);
    if (!run) {
      sendJson(res, 404, { error: 'Run not found.' });
      return;
    }
    const startStepIndex = findFirstPendingOrFailedStep(run);
    if (startStepIndex === -1) {
      sendJson(res, 400, { error: 'Run is already complete.' });
      return;
    }
    await queueRunExecution(runId, startStepIndex);
    sendJson(res, 200, { ok: true });
    return;
  }

  const retryFailedMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/retry-failed$/);
  if (req.method === 'POST' && retryFailedMatch) {
    const runId = retryFailedMatch[1];
    const run = getRun(runId);
    if (!run) {
      sendJson(res, 404, { error: 'Run not found.' });
      return;
    }
    const failedIndex = run.steps.findIndex((step) => step.status === 'failed');
    if (failedIndex === -1) {
      sendJson(res, 400, { error: 'Run does not have a failed step.' });
      return;
    }
    updateRun(runId, (currentRun) => resetRunFromStep(currentRun, failedIndex));
    await queueRunExecution(runId, failedIndex);
    sendJson(res, 200, { ok: true });
    return;
  }

  const startHereMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/start-here$/);
  if (req.method === 'POST' && startHereMatch) {
    const runId = startHereMatch[1];
    const body = await readRequestBody(req);
    const stepKey = String(body.stepKey || '').trim();
    const run = getRun(runId);
    if (!run) {
      sendJson(res, 404, { error: 'Run not found.' });
      return;
    }
    const stepIndex = getStepIndex(run, stepKey);
    if (stepIndex === -1) {
      sendJson(res, 400, { error: 'Step not found.' });
      return;
    }
    updateRun(runId, (currentRun) => resetRunFromStep(currentRun, stepIndex));
    await queueRunExecution(runId, stepIndex);
    sendJson(res, 200, { ok: true });
    return;
  }

  const runStepMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/run-step$/);
  if (req.method === 'POST' && runStepMatch) {
    const runId = runStepMatch[1];
    const body = await readRequestBody(req);
    const stepKey = String(body.stepKey || '').trim();
    const run = getRun(runId);
    if (!run) {
      sendJson(res, 404, { error: 'Run not found.' });
      return;
    }
    const stepIndex = getStepIndex(run, stepKey);
    if (stepIndex === -1) {
      sendJson(res, 400, { error: 'Step not found.' });
      return;
    }
    updateRun(runId, (currentRun) => resetRunFromStep(currentRun, stepIndex));
    await queueRunExecution(runId, stepIndex, { stopAfterStep: true });
    sendJson(res, 200, { ok: true });
    return;
  }

  const clearMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/clear$/);
  if (req.method === 'POST' && clearMatch) {
    const runId = clearMatch[1];
    if (activeRunId === runId) {
      sendJson(res, 400, { error: 'Cannot clear a run while it is active.' });
      return;
    }
    const state = loadRunsState();
    state.runs = state.runs.filter((run) => run.id !== runId);
    saveRunsState(state);
    sendJson(res, 200, { ok: true });
    return;
  }

  const stopMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/stop$/);
  if (req.method === 'POST' && stopMatch) {
    const runId = stopMatch[1];
    const run = getRun(runId);
    if (!run) {
      sendJson(res, 404, { error: 'Run not found.' });
      return;
    }
    if (activeRunId !== runId) {
      sendJson(res, 400, { error: 'That run is not currently active.' });
      return;
    }
    updateRun(runId, (currentRun) => {
      currentRun.cancelRequested = true;
      currentRun.lastError = 'Stop requested. Waiting for a safe checkpoint...';
      return currentRun;
    });
    sendJson(res, 200, { ok: true });
    return;
  }

  sendJson(res, 404, { error: 'Not found.' });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === '/') {
      sendHtml(res, renderHtml());
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res);
      return;
    }

    sendJson(res, 404, { error: 'Not found.' });
  } catch (error) {
    sendJson(res, 500, { error: error.message || 'Internal server error.' });
  }
});

server.listen(PORT, () => {
  console.log(`Sora Editor Recovery Studio running at http://127.0.0.1:${PORT}`);
  console.log(`Saved runs path: ${RUNS_PATH}`);
});
