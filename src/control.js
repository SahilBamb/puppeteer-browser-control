const puppeteer = require('puppeteer-core');
const readline = require('readline');
const path = require('path');
const fs = require('fs');
const { writeFile } = require('fs/promises');
const crypto = require('crypto');

const DEFAULT_BROWSER_URL = process.env.BROWSER_URL || 'http://127.0.0.1:9222';
const DOWNLOADS_DIR = path.join(process.cwd(), 'downloads');
const GOOGLE_LOCAL_DIR = path.join(process.cwd(), 'google-local-results');
const X_RESULTS_DIR = path.join(process.cwd(), 'x-search-results');
const DATA_DIR = path.join(process.cwd(), 'data');
const X_REPLY_CACHE_PATH = path.join(DATA_DIR, 'x-reply-cache.json');
const X_AUTO_RUN_CONFIG_PATH = path.join(DATA_DIR, 'x-auto-run-config.json');
const X_DAILY_STATS_PATH = path.join(DATA_DIR, 'x-daily-stats.json');
const X_REPLY_TEST_URL = 'https://x.com/levie/status/2034833274506281061';
const X_REPLY_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
const X_AUTO_RUN_INTERVAL_MS = 60 * 60 * 1000;
const X_AUTO_RUN_DEFAULT_MAX_CUSTOMERS = 5;
const X_AUTO_RUN_DEFAULT_INTERVAL_MINUTES = 10;
const X_AUTO_RUN_DEFAULT_DAILY_POST_CAP = 200;
const SORA_LONGFORM_PREFIX = 'Can you write a series of connected sora prompts with ';
const SORA_LONGFORM_DEFAULT_CLIP_COUNT = 3;
const SORA_LONGFORM_CLIP_WAIT_MS = 300000;
const SORA_ENFORCED_SUFFIX = [
  'avoid subtitles captions lower thirds graphics logos or any on-screen text',
  'keep the tone realistic natural and authentic not polished brand content',
  'make it feel like a real user-generated tiktok-style clip',
  'leave a short natural pause or beat at the end after the person finishes speaking so the line can land before the clip ends',
].join('. ');

function getSoraLongformExtensionOrder(clipCount) {
  const order = [];
  for (let clipNumber = clipCount; clipNumber >= 2; clipNumber -= 1) {
    order.push(clipNumber);
  }
  return order;
}

function printHelp() {
  console.log(`\nCommands:
  help                                  Show this help
  tabs                                  List open tabs
  use <index>                           Select tab index from \"tabs\"
  goto <url>                            Navigate current tab
  x-search-click <search-term> [--limit N] Open X search, scroll tweets, click one unique handle each
  x-search-collect-reply <search-term> [--limit N] Save unique tweets to JSON, then reply "lol" skipping creators seen within 7 days
  x-search-generate-replies <search-term> [--limit N] [--promo-url URL] [--reply-style default|case-study|builder-advice] Save tweets to JSON, generate replies with ChatGPT, then post them skipping creators seen within 7 days
  x-search-builder-advice <search-term> [--limit N] Read builder tweets, generate encouraging useful advice, and post it with no promotion
  x-auto-set <customer> <search-term> [--limit N] [--promo-url URL] [--reply-style default|case-study|builder-advice] Save or update an hourly auto-run customer
  x-auto-remove <customer>              Remove an hourly auto-run customer
  x-auto-list                           Show hourly auto-run settings and customers
  x-auto-settings [--customers N] [--minutes N] [--daily-cap N] Update auto-run settings
  x-auto-start [--customers N] [--minutes N]    Start the auto-run loop in this CLI session
  x-auto-stop                           Stop the hourly auto-run loop
  x-auto-status                         Show hourly auto-run loop status
  x-reply-compose-test <text>           Open fixed X tweet, click reply box, and type text with waits
  click <selector>                      Click selector on current tab
  type <selector> <text>                Type text into selector
  sora <prompt>                         Open Sora drafts and submit prompt
  chatgpt <prompt>                      Open ChatGPT and submit prompt
  chatgpt-to-sora <prompt>              Ask ChatGPT, send its response to Sora
  chatgpt-sora-publish <prompt>         Ask ChatGPT, send to Sora, post, copy link, remove watermark
  chatgpt-sora-long <prompt> [--clips N] Ask ChatGPT for multiple 10-second clips, build them in Sora editor, post, and download watermark-free video
  sora-publish-test                     Open first draft, post, copy link, remove watermark
  sora-profile-first                    Open first profile video and copy its link
  sora-drafts-first                     Open Sora drafts and click first video
  sora-post                             Click enabled Post button on current page
  sora-edit                             Click enabled Edit button on current page
  sora-extend-last-scene                Click the direct Sora editor Extend button
  sora-extend-button                    Click only the direct Sora editor Extend button
  sora-editor-prompt <text>             Type into the Sora editor "Describe your video..." textarea
  sora-create-video                     Click the enabled Sora editor "Create video" button
  sora-save-editor-project              Click the enabled Sora editor "Save and open editor project" button
  remove-sora <share-link>              Open remover site, fill link, start removal
  upload-video <file-path>              Upload a local video file on current page
  uploadtoimgur <file-path>             Open Imgur upload and upload a local image/video
  uploadtotiktok <file-path> --desc <text> Open TikTok Studio upload, add caption, and post
  google-local <query>                  Search Google local results and extract listing data
  eval <javascript>                     Run JS in page context
  screenshot [path]                     Save screenshot (default: shot.png)
  new <url>                             Open a new tab and navigate
  close                                 Close current tab
  exit                                  Quit\n`);
}

function parseCommand(input) {
  const trimmed = input.trim();
  if (!trimmed) return { cmd: '', args: [] };

  const tokens = [];
  let current = '';
  let quote = null;

  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index];

    if (quote) {
      if (char === '\\' && index + 1 < trimmed.length) {
        current += trimmed[index + 1];
        index += 1;
        continue;
      }
      if (char === quote) {
        quote = null;
        continue;
      }
      current += char;
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }

    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }

    current += char;
  }

  if (current) {
    tokens.push(current);
  }

  const [cmd, ...rest] = tokens;
  return { cmd: cmd.toLowerCase(), args: rest };
}

async function getPages(browser) {
  const pages = await browser.pages();
  return pages.filter((p) => p.url() !== 'about:blank' || pages.length === 1);
}

async function listTabs(browser, currentPage) {
  const pages = await getPages(browser);
  if (pages.length === 0) {
    console.log('No tabs available.');
    return { pages, currentPage };
  }

  console.log('\nOpen tabs:');
  pages.forEach((p, i) => {
    const marker = p === currentPage ? '*' : ' ';
    const title = p.url() === 'about:blank' ? '(new tab)' : p.url();
    console.log(` ${marker} [${i}] ${title}`);
  });

  if (!currentPage || !pages.includes(currentPage)) {
    currentPage = pages[0];
  }

  return { pages, currentPage };
}

async function ensurePage(browser, currentPage) {
  if (currentPage && !currentPage.isClosed()) return currentPage;
  const pages = await browser.pages();
  return pages[0] || null;
}

function ensureDownloadsDir() {
  if (!fs.existsSync(DOWNLOADS_DIR)) {
    fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
  }
}

function ensureDirectory(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function buildDownloadedVideoPath(shareLink) {
  ensureDownloadsDir();

  const shareUrl = new URL(shareLink);
  const shareIdentifier =
    shareUrl.pathname
      .split('/')
      .filter(Boolean)
      .pop()
      ?.replace(/[^a-zA-Z0-9_-]/g, '') || 'video';
  const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

  return path.join(DOWNLOADS_DIR, `remove-sora-${shareIdentifier}-${uniqueSuffix}.mp4`);
}

function buildGoogleLocalResultsPath(query) {
  ensureDirectory(GOOGLE_LOCAL_DIR);

  const safeQuery = query
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'query';
  const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

  return path.join(GOOGLE_LOCAL_DIR, `google-local-${safeQuery}-${uniqueSuffix}.json`);
}

function buildXResultsPath(searchTerm) {
  ensureDirectory(X_RESULTS_DIR);

  const safeQuery = searchTerm
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'query';
  const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

  return path.join(X_RESULTS_DIR, `x-search-${safeQuery}-${uniqueSuffix}.json`);
}

function loadXReplyCache() {
  ensureDirectory(DATA_DIR);

  if (!fs.existsSync(X_REPLY_CACHE_PATH)) {
    return { handles: {} };
  }

  try {
    const raw = fs.readFileSync(X_REPLY_CACHE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && parsed.handles && typeof parsed.handles === 'object'
      ? parsed
      : { handles: {} };
  } catch (_error) {
    return { handles: {} };
  }
}

async function writeXReplyCache(cache) {
  ensureDirectory(DATA_DIR);
  await writeFile(X_REPLY_CACHE_PATH, `${JSON.stringify(cache, null, 2)}\n`);
}

function loadXAutoRunConfig() {
  ensureDirectory(DATA_DIR);

  if (!fs.existsSync(X_AUTO_RUN_CONFIG_PATH)) {
    return {
      intervalMinutes: X_AUTO_RUN_DEFAULT_INTERVAL_MINUTES,
      dailyPostCap: X_AUTO_RUN_DEFAULT_DAILY_POST_CAP,
      maxCustomersPerRun: X_AUTO_RUN_DEFAULT_MAX_CUSTOMERS,
      customers: [],
    };
  }

  try {
    const raw = fs.readFileSync(X_AUTO_RUN_CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      intervalMinutes:
        Number.isInteger(parsed?.intervalMinutes) && parsed.intervalMinutes > 0
          ? parsed.intervalMinutes
          : X_AUTO_RUN_DEFAULT_INTERVAL_MINUTES,
      dailyPostCap:
        Number.isInteger(parsed?.dailyPostCap) && parsed.dailyPostCap > 0
          ? parsed.dailyPostCap
          : X_AUTO_RUN_DEFAULT_DAILY_POST_CAP,
      maxCustomersPerRun:
        Number.isInteger(parsed?.maxCustomersPerRun) && parsed.maxCustomersPerRun > 0
          ? parsed.maxCustomersPerRun
          : X_AUTO_RUN_DEFAULT_MAX_CUSTOMERS,
      customers: Array.isArray(parsed?.customers) ? parsed.customers : [],
    };
  } catch (_error) {
    return {
      intervalMinutes: X_AUTO_RUN_DEFAULT_INTERVAL_MINUTES,
      dailyPostCap: X_AUTO_RUN_DEFAULT_DAILY_POST_CAP,
      maxCustomersPerRun: X_AUTO_RUN_DEFAULT_MAX_CUSTOMERS,
      customers: [],
    };
  }
}

async function writeXAutoRunConfig(config) {
  ensureDirectory(DATA_DIR);
  await writeFile(X_AUTO_RUN_CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`);
}

function parsePositiveInteger(value, fallback = null) {
  const parsed = Number.parseInt(String(value || ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeCustomerKey(value) {
  return String(value || '')
    .trim()
    .toLowerCase();
}

function upsertXAutoRunCustomer(config, customer) {
  const nextConfig = {
    intervalMinutes:
      Number.isInteger(config?.intervalMinutes) && config.intervalMinutes > 0
        ? config.intervalMinutes
        : X_AUTO_RUN_DEFAULT_INTERVAL_MINUTES,
    dailyPostCap:
      Number.isInteger(config?.dailyPostCap) && config.dailyPostCap > 0
        ? config.dailyPostCap
        : X_AUTO_RUN_DEFAULT_DAILY_POST_CAP,
    maxCustomersPerRun:
      Number.isInteger(config?.maxCustomersPerRun) && config.maxCustomersPerRun > 0
        ? config.maxCustomersPerRun
        : X_AUTO_RUN_DEFAULT_MAX_CUSTOMERS,
    customers: Array.isArray(config?.customers) ? [...config.customers] : [],
  };
  const customerKey = normalizeCustomerKey(customer.name);
  const existingIndex = nextConfig.customers.findIndex(
    (entry) => normalizeCustomerKey(entry?.name) === customerKey
  );
  const normalizedReplyStyle = ['default', 'case-study', 'builder-advice'].includes(customer.replyStyle)
    ? customer.replyStyle
    : 'default';
  const normalizedPromoUrl =
    normalizedReplyStyle === 'builder-advice'
      ? customer.promoUrl
        ? normalizePromoUrlValue(customer.promoUrl)
        : null
      : normalizePromoUrlValue(customer.promoUrl || 'createinfluencer.com');
  const nextCustomer = {
    name: customer.name,
    searchTerm: customer.searchTerm,
    limit: parsePositiveInteger(customer.limit, 25),
    promoUrl: normalizedPromoUrl,
    replyStyle: normalizedReplyStyle,
    active: customer.active !== false,
    updatedAt: new Date().toISOString(),
  };

  if (existingIndex >= 0) {
    nextConfig.customers[existingIndex] = {
      ...nextConfig.customers[existingIndex],
      ...nextCustomer,
    };
  } else {
    nextConfig.customers.push(nextCustomer);
  }

  return nextConfig;
}

function removeXAutoRunCustomer(config, customerName) {
  const customerKey = normalizeCustomerKey(customerName);
  return {
    intervalMinutes:
      Number.isInteger(config?.intervalMinutes) && config.intervalMinutes > 0
        ? config.intervalMinutes
        : X_AUTO_RUN_DEFAULT_INTERVAL_MINUTES,
    dailyPostCap:
      Number.isInteger(config?.dailyPostCap) && config.dailyPostCap > 0
        ? config.dailyPostCap
        : X_AUTO_RUN_DEFAULT_DAILY_POST_CAP,
    maxCustomersPerRun:
      Number.isInteger(config?.maxCustomersPerRun) && config.maxCustomersPerRun > 0
        ? config.maxCustomersPerRun
        : X_AUTO_RUN_DEFAULT_MAX_CUSTOMERS,
    customers: Array.isArray(config?.customers)
      ? config.customers.filter((entry) => normalizeCustomerKey(entry?.name) !== customerKey)
      : [],
  };
}

function getCurrentLocalDateKey() {
  const now = new Date();
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(now);
}

function loadXDailyStats() {
  ensureDirectory(DATA_DIR);

  if (!fs.existsSync(X_DAILY_STATS_PATH)) {
    return { days: {} };
  }

  try {
    const raw = fs.readFileSync(X_DAILY_STATS_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && parsed.days && typeof parsed.days === 'object'
      ? parsed
      : { days: {} };
  } catch (_error) {
    return { days: {} };
  }
}

async function writeXDailyStats(stats) {
  ensureDirectory(DATA_DIR);
  await writeFile(X_DAILY_STATS_PATH, `${JSON.stringify(stats, null, 2)}\n`);
}

function getXDailyPostedCount(stats, dateKey = getCurrentLocalDateKey()) {
  return parsePositiveInteger(stats?.days?.[dateKey]?.postedCount, 0) || 0;
}

function incrementXDailyPostedCount(stats, incrementBy = 1, dateKey = getCurrentLocalDateKey()) {
  const nextStats =
    stats && typeof stats === 'object' && stats.days && typeof stats.days === 'object'
      ? stats
      : { days: {} };
  const currentPostedCount = getXDailyPostedCount(nextStats, dateKey);
  nextStats.days[dateKey] = {
    postedCount: currentPostedCount + Math.max(0, incrementBy),
    updatedAt: new Date().toISOString(),
  };
  return nextStats;
}

function getRecentXReplyHandleSet(cache, now = Date.now()) {
  const recentHandles = new Set();
  const handles = cache?.handles && typeof cache.handles === 'object' ? cache.handles : {};

  for (const [handle, value] of Object.entries(handles)) {
    const lastRepliedAt = typeof value?.lastRepliedAt === 'string' ? Date.parse(value.lastRepliedAt) : NaN;
    if (!Number.isFinite(lastRepliedAt)) continue;
    if (now - lastRepliedAt < X_REPLY_COOLDOWN_MS) {
      recentHandles.add(handle.toLowerCase());
    }
  }

  return recentHandles;
}

function recordXReplyCacheEntry(cache, handle, metadata = {}) {
  if (!handle) return cache;

  const nextCache =
    cache && typeof cache === 'object' && cache.handles && typeof cache.handles === 'object'
      ? cache
      : { handles: {} };

  nextCache.handles[handle.toLowerCase()] = {
    lastRepliedAt: new Date().toISOString(),
    lastTweetUrl: metadata.url || null,
    lastReply: metadata.reply || null,
    searchTerm: metadata.searchTerm || null,
  };

  return nextCache;
}

function extractJsonObject(text) {
  if (!text || typeof text !== 'string') return null;

  const fencedMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fencedMatch ? fencedMatch[1].trim() : text.trim();

  const directStart = candidate.indexOf('{');
  const directEnd = candidate.lastIndexOf('}');
  if (directStart !== -1 && directEnd !== -1 && directEnd > directStart) {
    const maybeJson = candidate.slice(directStart, directEnd + 1);
    try {
      return JSON.parse(maybeJson);
    } catch (_error) {
      // fall through to incremental scan
    }
  }

  for (let start = 0; start < candidate.length; start += 1) {
    if (candidate[start] !== '{') continue;
    for (let end = candidate.length - 1; end > start; end -= 1) {
      if (candidate[end] !== '}') continue;
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch (_error) {
        // continue scanning
      }
    }
  }

  return null;
}

function extractJsonValue(text) {
  if (!text || typeof text !== 'string') return null;

  const fencedMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fencedMatch ? fencedMatch[1].trim() : text.trim();

  const possibleStarts = ['[', '{'];
  for (let start = 0; start < candidate.length; start += 1) {
    if (!possibleStarts.includes(candidate[start])) continue;
    for (let end = candidate.length - 1; end > start; end -= 1) {
      const slice = candidate.slice(start, end + 1).trim();
      if (!slice) continue;
      try {
        return JSON.parse(slice);
      } catch (_error) {
        // continue scanning
      }
    }
  }

  return null;
}

function extractStructuredFields(text) {
  if (!text || typeof text !== 'string') return null;

  const candidate = (text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] || text).trim();

  const soraThenDescription = candidate.match(
    /"soraPrompt"\s*:\s*"([\s\S]*?)"\s*,\s*"videoDescription"\s*:\s*"([\s\S]*?)"\s*}/
  );
  if (soraThenDescription) {
    return {
      soraPrompt: soraThenDescription[1].trim(),
      videoDescription: soraThenDescription[2].trim(),
    };
  }

  const descriptionThenSora = candidate.match(
    /"videoDescription"\s*:\s*"([\s\S]*?)"\s*,\s*"soraPrompt"\s*:\s*"([\s\S]*?)"\s*}/
  );
  if (descriptionThenSora) {
    return {
      soraPrompt: descriptionThenSora[2].trim(),
      videoDescription: descriptionThenSora[1].trim(),
    };
  }

  return null;
}

function normalizeChatGPTPayload(responseText) {
  const parsed = extractJsonObject(responseText) || extractStructuredFields(responseText) || {};
  const soraPrompt =
    (parsed.soraPrompt || parsed.response || parsed.prompt || responseText || '').toString().trim();
  const videoDescription =
    (parsed.videoDescription || parsed.tiktokDescription || parsed.description || '').toString().trim();

  return {
    rawText: responseText,
    parsed,
    soraPrompt,
    videoDescription,
  };
}

function extractLongFormFields(text) {
  if (!text || typeof text !== 'string') return null;

  const candidate = (text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] || text).trim();
  const clips = extractTolerantClipArray(candidate);

  const videoDescriptionMatch = candidate.match(/"videoDescription"\s*:\s*"([\s\S]*?)"\s*[,}]/i);

  return {
    clips,
    videoDescription: videoDescriptionMatch ? videoDescriptionMatch[1].trim() : '',
  };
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

function normalizeLongFormChatGPTPayload(responseText) {
  const parsed = extractJsonObject(responseText) || extractLongFormFields(responseText) || {};
  const rawClips = Array.isArray(parsed.clips)
    ? parsed.clips
    : Array.isArray(parsed.prompts)
      ? parsed.prompts
      : [];
  const clips = rawClips
    .map((clip) => (typeof clip === 'string' ? clip.trim() : ''))
    .filter(Boolean);
  const videoDescription =
    (parsed.videoDescription || parsed.description || parsed.caption || '').toString().trim();

  return {
    rawText: responseText,
    parsed,
    clips,
    videoDescription,
  };
}

function applySoraPromptGuardrails(prompt) {
  const trimmed = String(prompt || '').trim();
  if (!trimmed) return '';
  const normalized = trimmed.replace(/\s+/g, ' ').trim();
  return `${normalized} ${SORA_ENFORCED_SUFFIX}`.replace(/\s+/g, ' ').trim();
}

function buildSoraLongformPrompt(prompt, clipCount) {
  return `${SORA_LONGFORM_PREFIX}${prompt} Return valid JSON with exactly this field: "clips". The "clips" field must be an array of exactly ${clipCount} strings. Each string must be a single Sora-ready prompt for one clip, and every clip must be 10 seconds long. The clips must feel like consecutive scenes from the same story, with later clips continuing naturally from earlier ones. Keep all clips in the same physical location or setting unless the user explicitly asks for a location change. Make sure each clip wraps up the spoken thought cleanly and does not cut off mid-sentence. Keep every clip string to a single line only and do not use paragraph breaks or newline characters. If dialogue needs quotes, you must escape every internal double quote correctly for valid JSON. Never output raw unescaped dialogue quotes inside a JSON string. If you are not sure a quoted line will stay valid JSON, rewrite the dialogue without quote marks. Keep the JSON itself strictly valid with normal double-quoted keys and string values. Respond with JSON only.`;
}

function parseClipCountOption(args) {
  const clipFlagIndex = args.indexOf('--clips');
  if (clipFlagIndex === -1) {
    return {
      clipCount: SORA_LONGFORM_DEFAULT_CLIP_COUNT,
      promptText: args.join(' ').trim(),
    };
  }

  const clipCountValue = Number(args[clipFlagIndex + 1]);
  if (!Number.isInteger(clipCountValue) || clipCountValue <= 0) {
    throw new Error('Usage: chatgpt-sora-long <prompt> [--clips N]');
  }

  const promptArgs = args.filter((_, index) => index !== clipFlagIndex && index !== clipFlagIndex + 1);
  return {
    clipCount: clipCountValue,
    promptText: promptArgs.join(' ').trim(),
  };
}

async function connectBrowser() {
  return puppeteer.connect({
    browserURL: DEFAULT_BROWSER_URL,
    defaultViewport: null,
  });
}

async function runSoraPrompt(page, prompt) {
  if (!prompt) {
    throw new Error('Usage: sora <prompt>');
  }

  const finalPrompt = applySoraPromptGuardrails(prompt);

  await page.goto('https://sora.chatgpt.com/drafts', {
    waitUntil: 'domcontentloaded',
  });

  await page.waitForSelector('body');
  await page.waitForFunction(() => {
    const nodes = document.querySelectorAll(
      'textarea, [contenteditable="true"], [role="textbox"]'
    );
    return nodes.length > 0;
  }, { timeout: 20000 });

  const focused = await page.evaluate(() => {
    const isVisible = (el) => {
      if (!el || !(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const isEditable = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      if (el.matches('textarea')) {
        return !el.disabled && !el.readOnly;
      }
      if (el.getAttribute('contenteditable') === 'true') return true;
      return el.getAttribute('role') === 'textbox';
    };

    const pickFrom = (root) => {
      if (!root) return null;
      const items = Array.from(
        root.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]')
      ).filter((el) => isVisible(el) && isEditable(el));
      return items[0] || null;
    };

    const composerBackdrop = document.querySelector(
      '.popover-blur.popover-ring.bg-token-bg-composer'
    );

    let target = null;
    if (composerBackdrop) {
      const parent = composerBackdrop.parentElement;
      const nearRoot =
        composerBackdrop.closest('form, section, main, [role="form"]') || parent;
      target = pickFrom(nearRoot);
    }

    if (!target) {
      target = pickFrom(document);
    }

    if (!target) return false;

    target.focus();
    if (target instanceof HTMLTextAreaElement) {
      target.select();
    }
    return true;
  });

  if (!focused) throw new Error('Could not find the Sora prompt input.');

  await page.keyboard.type(finalPrompt);
  await page.keyboard.press('Enter');
}

async function runChatGPTPrompt(page, prompt) {
  if (!prompt) {
    throw new Error('Usage: chatgpt <prompt>');
  }

  await page.goto('https://chatgpt.com/', {
    waitUntil: 'domcontentloaded',
  });

  await page.waitForSelector('body');
  await page.waitForFunction(() => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const selectors = [
      'div[data-composer-surface="true"] #prompt-textarea[contenteditable="true"]',
      '#prompt-textarea[contenteditable="true"]',
      'div.ProseMirror[contenteditable="true"]',
      'textarea[name="prompt-textarea"]',
      'textarea[placeholder="Ask anything"]',
      '[data-composer-surface="true"] [contenteditable="true"]',
    ];

    return selectors.some((selector) => {
      const element = document.querySelector(selector);
      return element && isVisible(element);
    });
  }, { timeout: 30000 });

  const composerSelector = await page.evaluate(() => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const selectors = [
      'div[data-composer-surface="true"] #prompt-textarea[contenteditable="true"]',
      '#prompt-textarea[contenteditable="true"]',
      'div.ProseMirror[contenteditable="true"]',
      'textarea[name="prompt-textarea"]',
      'textarea[placeholder="Ask anything"]',
      '[data-composer-surface="true"] [contenteditable="true"]',
    ];

    const editor = selectors
      .map((selector) => document.querySelector(selector))
      .find((element) => element instanceof HTMLElement && isVisible(element));

    if (!(editor instanceof HTMLElement) || !isVisible(editor)) {
      return null;
    }

    if (editor.id) return `#${editor.id}`;
    if (editor.getAttribute('name')) {
      return `[name="${editor.getAttribute('name')}"]`;
    }
    if (editor.classList.contains('ProseMirror')) return '.ProseMirror';
    return '[data-composer-surface="true"] [contenteditable="true"]';
  });

  if (!composerSelector) {
    throw new Error('Could not find the ChatGPT prompt input.');
  }

  await page.waitForSelector(composerSelector, { visible: true, timeout: 10000 });
  await page.click(composerSelector, { clickCount: 1 });

  await page.keyboard.down('Meta');
  await page.keyboard.press('KeyA');
  await page.keyboard.up('Meta');
  await page.keyboard.press('Backspace');
  await page.keyboard.type(prompt, { delay: 20 });

  await page.waitForFunction((expected) => {
    const selectors = [
      'div[data-composer-surface="true"] #prompt-textarea[contenteditable="true"]',
      '#prompt-textarea[contenteditable="true"]',
      'div.ProseMirror[contenteditable="true"]',
      'textarea[name="prompt-textarea"]',
      'textarea[placeholder="Ask anything"]',
      '[data-composer-surface="true"] [contenteditable="true"]',
    ];

    const editor = selectors.map((selector) => document.querySelector(selector)).find(Boolean);
    if (!editor) return false;
    if (editor instanceof HTMLTextAreaElement) {
      return editor.value.trim() === expected.trim();
    }
    return (editor.textContent || '').trim().includes(expected.trim());
  }, { timeout: 10000 }, prompt);

  await page.waitForFunction(() => {
    const button = document.querySelector('#composer-submit-button');
    if (!(button instanceof HTMLButtonElement)) return false;
    const disabled =
      button.disabled ||
      button.getAttribute('aria-disabled') === 'true' ||
      button.getAttribute('data-disabled') === 'true';
    return !disabled;
  }, { timeout: 10000 }).catch(() => null);

  await new Promise((resolve) => setTimeout(resolve, 1000));

  const submitted = await page.evaluate(() => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const exactButton = document.querySelector('#composer-submit-button');
    if (exactButton instanceof HTMLButtonElement && isVisible(exactButton) && !exactButton.disabled) {
      exactButton.scrollIntoView({ block: 'center', inline: 'center' });
      exactButton.click();
      return true;
    }

    const buttons = Array.from(document.querySelectorAll('button'));
    const submitButton = buttons.find((button) => {
      if (!(button instanceof HTMLButtonElement) || !isVisible(button)) return false;
      const disabled =
        button.disabled ||
        button.getAttribute('aria-disabled') === 'true' ||
        button.getAttribute('data-disabled') === 'true';
      if (disabled) return false;

      const label = `${button.getAttribute('aria-label') || ''} ${button.textContent || ''}`
        .trim()
        .toLowerCase();

      return (
        label.includes('send') ||
        label.includes('submit') ||
        button.className.includes('composer-submit-button')
      );
    });

    if (!(submitButton instanceof HTMLElement)) {
      return false;
    }

    submitButton.scrollIntoView({ block: 'center', inline: 'center' });
    submitButton.click();
    return true;
  });

  if (!submitted) {
    await page.evaluate(() => {
      const selectors = [
        'div[data-composer-surface="true"] #prompt-textarea[contenteditable="true"]',
        '#prompt-textarea[contenteditable="true"]',
        'div.ProseMirror[contenteditable="true"]',
        'textarea[name="prompt-textarea"]',
        'textarea[placeholder="Ask anything"]',
        '[data-composer-surface="true"] [contenteditable="true"]',
      ];

      const editor = selectors
        .map((selector) => document.querySelector(selector))
        .find((element) => element instanceof HTMLElement);

      if (!(editor instanceof HTMLElement)) return false;
      editor.focus();
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      selection?.removeAllRanges();
      selection?.addRange(range);
      return true;
    });
    await page.keyboard.press('Enter');
  }

  const getLatestAssistantState = async () =>
    page.evaluate(() => {
      const isVisible = (el) => {
        if (!(el instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const getLatestAssistantTurn = () => {
        const turns = Array.from(document.querySelectorAll('[data-message-author-role="assistant"]'));
        if (turns.length > 0) {
          return turns.at(-1);
        }

        const conversationTurns = Array.from(
          document.querySelectorAll('[data-testid^="conversation-turn-"]')
        );
        for (let index = conversationTurns.length - 1; index >= 0; index -= 1) {
          const turn = conversationTurns[index];
          if (!(turn instanceof HTMLElement)) continue;
          const text = (turn.innerText || turn.textContent || '').trim();
          if (text) return turn;
        }

        return null;
      };

      const latest = getLatestAssistantTurn();
      if (!(latest instanceof HTMLElement)) return null;

      const text = (latest.innerText || latest.textContent || '').trim();
      if (!text) return null;

      const normalized = text.replace(/\s+/g, ' ').trim();
      const isMeaningful =
        normalized.length > 20 &&
        normalized.toLowerCase() !== 'chatgpt said:' &&
        !/^chatgpt said:\s*$/i.test(normalized);

      const copyButton = latest.querySelector(
        'button[data-testid="copy-turn-action-button"], button[aria-label="Copy"]'
      );

      return {
        text,
        normalized,
        isMeaningful,
        hasCopyButton: copyButton instanceof HTMLButtonElement && isVisible(copyButton),
      };
    });

  const deadline = Date.now() + 50000;
  let lastNormalized = '';
  let stableCount = 0;
  let bestState = null;

  while (Date.now() < deadline) {
    const currentState = await getLatestAssistantState();

    if (currentState) {
      bestState = currentState;

      if (currentState.normalized === lastNormalized) {
        stableCount += 1;
      } else {
        lastNormalized = currentState.normalized;
        stableCount = 0;
      }

      if (currentState.isMeaningful && currentState.hasCopyButton && stableCount >= 3) {
        break;
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  const responseText = bestState?.text || null;

  if (!responseText) {
    throw new Error('Could not read the ChatGPT response within 50 seconds.');
  }

  const copied = await page.evaluate(() => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const assistantTurns = Array.from(
      document.querySelectorAll('[data-message-author-role="assistant"], [data-testid^="conversation-turn-"]')
    ).filter((turn) => turn instanceof HTMLElement && isVisible(turn));

    const latestTurn = assistantTurns.at(-1);
    const button =
      latestTurn instanceof HTMLElement
        ? latestTurn.querySelector(
            'button[data-testid="copy-turn-action-button"], button[aria-label="Copy"]'
          )
        : null;

    if (!(button instanceof HTMLElement)) return false;
    button.scrollIntoView({ block: 'center', inline: 'center' });
    button.click();
    return true;
  });

  const copiedResponse = await page.evaluate(async (fallbackText) => {
    try {
      const clipboardText = await navigator.clipboard.readText();
      if (clipboardText && clipboardText.trim()) {
        return clipboardText.trim();
      }
    } catch (_error) {
      // ignore clipboard permission issues and use fallback text
    }

    try {
      await navigator.clipboard.writeText(fallbackText);
    } catch (_error) {
      // ignore clipboard permission issues
    }

    return fallbackText;
  }, responseText);

  return copied && copiedResponse ? copiedResponse : responseText;
}

async function runChatGPTToSora(browser, prompt) {
  if (!prompt) {
    throw new Error('Usage: chatgpt-to-sora <prompt>');
  }

  const chatgptPage = await browser.newPage();
  await chatgptPage.bringToFront();
  const responseText = await runChatGPTPrompt(chatgptPage, prompt);
  const responsePayload = normalizeChatGPTPayload(responseText);

  if (!responsePayload.soraPrompt) {
    throw new Error('ChatGPT returned an empty response.');
  }

  const soraPage = await browser.newPage();
  await soraPage.bringToFront();
  await runSoraPrompt(soraPage, responsePayload.soraPrompt);

  return responsePayload;
}

async function runChatGPTSoraPublish(browser, prompt, options = {}) {
  if (!prompt) {
    throw new Error('Usage: chatgpt-sora-publish <prompt>');
  }

  const {
    uploadToTikTok = false,
    uploadToImgur = false,
  } = options;

  const chatgptResult = await runChatGPTToSora(browser, prompt);

  await new Promise((resolve) => setTimeout(resolve, 180000));

  const draftsPage = await browser.newPage();
  await draftsPage.bringToFront();
  await runSoraDraftsFirstVideo(draftsPage);

  await runSoraPost(draftsPage);

  await new Promise((resolve) => setTimeout(resolve, 90000));
  await new Promise((resolve) => setTimeout(resolve, 30000));

  const profilePage = await browser.newPage();
  await profilePage.bringToFront();
  const copiedLink = await runSoraProfileFirstVideo(profilePage);

  let downloadedVideo = null;
  let imgurUpload = null;

  if (copiedLink) {
    const removeSoraPage = await browser.newPage();
    await removeSoraPage.bringToFront();
    downloadedVideo = await runRemoveSoraWatermark(removeSoraPage, copiedLink, {
      preferPageDownload: false,
    });
  }

  if (uploadToTikTok) {
    if (!downloadedVideo?.outputPath) {
      throw new Error('TikTok upload requested, but no local video file was downloaded.');
    }
    if (!chatgptResult.videoDescription) {
      throw new Error('TikTok upload requested, but ChatGPT did not return a video description.');
    }

    const tiktokPage = await browser.newPage();
    await tiktokPage.bringToFront();
    await runUploadToTikTok(tiktokPage, downloadedVideo.outputPath);
    await runTikTokCaptionAndPost(tiktokPage, chatgptResult.videoDescription);
  }

  if (uploadToImgur) {
    if (!downloadedVideo?.outputPath) {
      throw new Error('Imgur upload requested, but no local video file was downloaded.');
    }

    const imgurPage = await browser.newPage();
    await imgurPage.bringToFront();
    imgurUpload = await runUploadToImgur(
      imgurPage,
      downloadedVideo.outputPath,
      chatgptResult.videoDescription || 'Free Video Sample'
    );
  }

  return {
    chatgptResponse: chatgptResult.rawText,
    chatgptJson: chatgptResult.parsed,
    soraPrompt: chatgptResult.soraPrompt,
    videoDescription: chatgptResult.videoDescription,
    copiedLink,
    downloadedVideoPath: downloadedVideo?.outputPath || null,
    downloadedVideoUrl: downloadedVideo?.videoUrl || null,
    uploadedToTikTok: uploadToTikTok,
    uploadedToImgur: uploadToImgur,
    imgurShareLink: imgurUpload?.shareLink || null,
    imgurTitle: imgurUpload?.title || null,
  };
}

async function runChatGPTSoraLong(browser, prompt, options = {}) {
  if (!prompt) {
    throw new Error('Usage: chatgpt-sora-long <prompt> [--clips N]');
  }

  const { clipCount = SORA_LONGFORM_DEFAULT_CLIP_COUNT } = options;
  const wrappedPrompt = buildSoraLongformPrompt(prompt, clipCount);

  const chatgptPage = await browser.newPage();
  await chatgptPage.bringToFront();
  const responseText = await runChatGPTPrompt(chatgptPage, wrappedPrompt);
  const payload = normalizeLongFormChatGPTPayload(responseText);

  if (!payload.clips.length) {
    throw new Error('ChatGPT did not return any clip prompts.');
  }

  const clips = payload.clips.slice(0, clipCount);
  if (!clips.length) {
    throw new Error('ChatGPT did not return any usable clip prompts.');
  }

  const soraPage = await browser.newPage();
  await soraPage.bringToFront();
  await runSoraPrompt(soraPage, clips[0]);

  await new Promise((resolve) => setTimeout(resolve, SORA_LONGFORM_CLIP_WAIT_MS));

  const draftsPage = await browser.newPage();
  await draftsPage.bringToFront();
  await runSoraDraftsFirstVideo(draftsPage);
  await draftsPage.waitForFunction(() => {
    return (
      window.location.pathname.startsWith('/d/') ||
      window.location.pathname.startsWith('/e/')
    );
  }, { timeout: 20000 });
  await runSoraEdit(draftsPage);

  for (const clipNumber of getSoraLongformExtensionOrder(clips.length)) {
    await runSoraExtendFromLastScene(draftsPage);
    await runSoraEditorPrompt(draftsPage, clips[clipNumber - 1]);
    await runSoraCreateVideo(draftsPage);
    await new Promise((resolve) => setTimeout(resolve, SORA_LONGFORM_CLIP_WAIT_MS));
  }

  await runSoraSaveEditorProject(draftsPage);

  await new Promise((resolve) => setTimeout(resolve, 30000));
  await runSoraDraftsFirstVideo(draftsPage);
  await runSoraPost(draftsPage);

  await new Promise((resolve) => setTimeout(resolve, 90000));
  await new Promise((resolve) => setTimeout(resolve, 30000));

  const profilePage = await browser.newPage();
  await profilePage.bringToFront();
  const copiedLink = await runSoraProfileFirstVideo(profilePage);

  let downloadedVideo = null;
  if (copiedLink) {
    const removeSoraPage = await browser.newPage();
    await removeSoraPage.bringToFront();
    downloadedVideo = await runRemoveSoraWatermark(removeSoraPage, copiedLink, {
      preferPageDownload: false,
    });
  }

  return {
    chatgptResponse: payload.rawText,
    chatgptJson: payload.parsed,
    clips,
    videoDescription: payload.videoDescription,
    clipCount: clips.length,
    copiedLink: copiedLink || null,
    downloadedVideoPath: downloadedVideo?.outputPath || null,
    downloadedVideoUrl: downloadedVideo?.videoUrl || null,
  };
}

async function runSoraPublishTest(browser) {
  const draftsPage = await browser.newPage();
  await draftsPage.bringToFront();
  await runSoraDraftsFirstVideo(draftsPage);

  await runSoraPost(draftsPage);

  await new Promise((resolve) => setTimeout(resolve, 90000));
  await new Promise((resolve) => setTimeout(resolve, 30000));

  const profilePage = await browser.newPage();
  await profilePage.bringToFront();
  const copiedLink = await runSoraProfileFirstVideo(profilePage);

  if (copiedLink) {
    const removeSoraPage = await browser.newPage();
    await removeSoraPage.bringToFront();
    await runRemoveSoraWatermark(removeSoraPage, copiedLink);
  }

  return {
    copiedLink,
  };
}

async function runSoraProfileFirstVideo(page) {
  await page.goto('https://sora.chatgpt.com/profile', {
    waitUntil: 'domcontentloaded',
  });

  await page.waitForSelector('body');
  await page.waitForFunction(() => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const candidateSelectors = [
      'a[href^="/p/"]',
      'a[href*="/p/"]',
      'a[href^="/c/"]',
      'a[href*="/c/"]',
      'video',
    ];

    return candidateSelectors.some((selector) =>
      Array.from(document.querySelectorAll(selector)).some((element) => isVisible(element))
    );
  }, { timeout: 45000 });

  const clicked = await page.evaluate(() => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const candidateSelectors = [
      'a[href^="/p/"]',
      'a[href*="/p/"]',
      'a[href^="/c/"]',
      'a[href*="/c/"]',
      'video',
    ];

    for (const selector of candidateSelectors) {
      const candidate = Array.from(document.querySelectorAll(selector)).find((element) =>
        isVisible(element)
      );

      if (!(candidate instanceof HTMLElement)) {
        continue;
      }

      candidate.scrollIntoView({ block: 'center', inline: 'center' });

      const clickable = candidate.closest('a, button, [role="button"], [tabindex], [data-testid]');
      if (clickable instanceof HTMLElement) {
        clickable.click();
        return true;
      }

      candidate.click();
      return true;
    }

    return false;
  });

  if (!clicked) {
    throw new Error('Could not click the first video on profile.');
  }

  await new Promise((resolve) => setTimeout(resolve, 5000));

  const videoPageUrl = await page
    .waitForFunction(
      () =>
        Array.from(
          document.querySelectorAll(
            'button[data-testid="copy-turn-action-button"], button[aria-label="Copy"], button'
          )
        ).some((button) => {
          if (!(button instanceof HTMLButtonElement)) return false;
          const label =
            `${button.getAttribute('aria-label') || ''} ${button.textContent || ''}`.toLowerCase();
          return label.includes('copy') || label.includes('link') || label.includes('share');
        }) || !window.location.pathname.startsWith('/profile'),
      { timeout: 15000 }
    )
    .then(() => page.url())
    .catch(() => null);

  await page.waitForFunction(() => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const hasCopyIcon = (button) => {
      const paths = Array.from(button.querySelectorAll('svg path'));
      return paths.some((path) => {
        const d = path.getAttribute('d') || '';
        return d.includes('m8 8 4-4') || d.includes('M4 15v.2');
      });
    };

    return Array.from(document.querySelectorAll('button')).some((button) => {
      if (!(button instanceof HTMLButtonElement)) return false;
      if (!isVisible(button)) return false;

      const label =
        `${button.getAttribute('aria-label') || ''} ${button.textContent || ''}`.toLowerCase();

      if (label.includes('copy') || label.includes('link') || label.includes('share')) {
        return true;
      }

      return hasCopyIcon(button);
    });
  }, { timeout: 15000 });

  const copied = await page.evaluate(() => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const hasCopyIcon = (button) => {
      const paths = Array.from(button.querySelectorAll('svg path'));
      return paths.some((path) => {
        const d = path.getAttribute('d') || '';
        return d.includes('m8 8 4-4') || d.includes('M4 15v.2');
      });
    };

    const buttons = Array.from(document.querySelectorAll('button')).filter(
      (button) => button instanceof HTMLButtonElement && isVisible(button)
    );

    const candidate =
      buttons.find((button) => {
        const label =
          `${button.getAttribute('aria-label') || ''} ${button.textContent || ''}`.toLowerCase();
        return label.includes('copy') || label.includes('link') || label.includes('share');
      }) || buttons.find((button) => hasCopyIcon(button));

    if (!candidate || !(candidate instanceof HTMLElement)) return false;
    candidate.click();
    return true;
  });

  if (!copied) {
    throw new Error('Could not click the copy-link button.');
  }

  const copiedLink = await page.evaluate(async (openedVideoUrl) => {
    const parseUrl = (value) => {
      try {
        return new URL(value);
      } catch (_error) {
        return null;
      }
    };

    const isGenericSoraPath = (pathname) =>
      pathname === '/explore' ||
      pathname === '/explore/' ||
      pathname === '/drafts' ||
      pathname === '/drafts/' ||
      pathname === '/' ||
      pathname.startsWith('/profile');

    const looksLikeShareUrl = (value) => {
      if (typeof value !== 'string') return false;
      const normalized = value.trim();
      if (!normalized || normalized.startsWith('blob:')) return false;

      const parsed = parseUrl(normalized);
      if (!parsed || !/^https?:$/i.test(parsed.protocol)) return false;
      if (!parsed.hostname.endsWith('sora.chatgpt.com')) return false;
      if (isGenericSoraPath(parsed.pathname)) return false;
      return true;
    };

    try {
      const fromClipboard = await navigator.clipboard.readText();
      if (looksLikeShareUrl(fromClipboard)) return fromClipboard.trim();
    } catch (_error) {
      // ignore clipboard permission errors and fallback to DOM lookup
    }

    const candidates = openedVideoUrl ? [openedVideoUrl] : [];

    const activeElement = document.activeElement;
    if (
      activeElement &&
      (activeElement instanceof HTMLInputElement ||
        activeElement instanceof HTMLTextAreaElement)
    ) {
      candidates.push(activeElement.value || '');
    }

    document
      .querySelectorAll('input, textarea, a[href], [data-share-url]')
      .forEach((el) => {
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          candidates.push(el.value || '');
        } else if (el instanceof HTMLAnchorElement) {
          candidates.push(el.href || '');
        } else if (el instanceof HTMLElement) {
          candidates.push(el.getAttribute('data-share-url') || '');
        }
      });

    const found =
      candidates.find((value) => looksLikeShareUrl(value || '') && /\/p\//.test(value || '')) ||
      candidates.find((value) => looksLikeShareUrl(value || ''));
    return found ? found.trim() : null;
  }, videoPageUrl);

  return copiedLink;
}

async function runSoraDraftsFirstVideo(page) {
  const navigationPromise = page
    .waitForFunction(() => window.location.pathname.startsWith('/d/'), { timeout: 20000 })
    .catch(() => {});

  await page.goto('https://sora.chatgpt.com/drafts', {
    waitUntil: 'domcontentloaded',
  });

  await page.waitForSelector('body');
  await page.waitForFunction(
    () =>
      !!document.querySelector(
        '[data-index="0"] a[href^="/d/"], [data-index="0"] video, a[href^="/d/"]'
      ),
    { timeout: 20000 }
  );

  const clicked = await page.evaluate(() => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const byIndexAnchor = document.querySelector('[data-index="0"] a[href^="/d/"]');
    if (byIndexAnchor instanceof HTMLElement && isVisible(byIndexAnchor)) {
      byIndexAnchor.scrollIntoView({ block: 'center', inline: 'center' });
      byIndexAnchor.click();
      return true;
    }

    const byIndexVideo = document.querySelector('[data-index="0"] video');
    if (byIndexVideo instanceof HTMLElement && isVisible(byIndexVideo)) {
      const clickable =
        byIndexVideo.closest('a[href^="/d/"], button, [role="button"]') || byIndexVideo;
      if (clickable instanceof HTMLElement) {
        clickable.scrollIntoView({ block: 'center', inline: 'center' });
        clickable.click();
        return true;
      }
    }

    const firstDraftAnchor = Array.from(document.querySelectorAll('a[href^="/d/"]')).find(
      (a) => a instanceof HTMLElement && isVisible(a)
    );
    if (firstDraftAnchor instanceof HTMLElement) {
      firstDraftAnchor.scrollIntoView({ block: 'center', inline: 'center' });
      firstDraftAnchor.click();
      return true;
    }

    return false;
  });

  if (!clicked) {
    throw new Error('Could not click the first draft video.');
  }

  await navigationPromise;
  await page.waitForFunction(() => window.location.pathname.startsWith('/d/'), {
    timeout: 20000,
  });
}

async function runSoraPost(page) {
  await page.waitForSelector('body');
  await page.waitForFunction(() => {
    const buttons = Array.from(document.querySelectorAll('button'));
    return buttons.some((button) => {
      if (!(button instanceof HTMLButtonElement)) return false;
      const label = (button.textContent || '').trim().toLowerCase();
      const disabled =
        button.disabled ||
        button.getAttribute('aria-disabled') === 'true' ||
        button.getAttribute('data-disabled') === 'true';
      return label === 'post' && !disabled;
    });
  }, { timeout: 15000 });

  const clicked = await page.evaluate(() => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const candidate = Array.from(document.querySelectorAll('button')).find((button) => {
      if (!(button instanceof HTMLButtonElement)) return false;
      const label = (button.textContent || '').trim().toLowerCase();
      const disabled =
        button.disabled ||
        button.getAttribute('aria-disabled') === 'true' ||
        button.getAttribute('data-disabled') === 'true';
      return label === 'post' && !disabled && isVisible(button);
    });

    if (!candidate || !(candidate instanceof HTMLElement)) return false;
    candidate.scrollIntoView({ block: 'center', inline: 'center' });
    candidate.click();
    return true;
  });

  if (!clicked) {
    throw new Error('Could not click enabled Post button.');
  }
}

async function runSoraEdit(page) {
  await page.bringToFront();
  await page.setViewport({
    width: 1745,
    height: 843,
  }).catch(() => {});
  await page.waitForSelector('body');
  const isEditorReady = () => {
    return Boolean(
      document.querySelector('button[aria-label="Add clip"][aria-haspopup="menu"]') ||
      document.querySelector('textarea[placeholder="Describe your video..."]') ||
      document.querySelector('button[aria-label="Save and open editor project"]') ||
      Array.from(document.querySelectorAll('button')).some((button) => {
        if (!(button instanceof HTMLButtonElement)) return false;
        const hiddenLabel = (button.querySelector('.sr-only')?.textContent || '').trim().toLowerCase();
        return hiddenLabel === 'create video';
      })
    );
  };
  const findEditorUrl = () => {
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
  };

  const alreadyInEditor = await page.evaluate(() => {
    if (!window.location.pathname.startsWith('/e/')) return false;
    return Boolean(
      document.querySelector('button[aria-label="Add clip"][aria-haspopup="menu"]') ||
      document.querySelector('button[aria-label="Save and open editor project"]')
    );
  });
  if (alreadyInEditor) {
    return;
  }

  await page.waitForFunction(() => {
    return (
      window.location.pathname.startsWith('/d/') ||
      window.location.pathname.startsWith('/e/')
    );
  }, { timeout: 20000 }).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 300));

  await page.waitForFunction(() => {
    const buttons = Array.from(document.querySelectorAll('button'));
    return buttons.some((button) => {
      if (!(button instanceof HTMLButtonElement)) return false;
      const label = (button.textContent || '').trim().toLowerCase();
      const disabled =
        button.disabled ||
        button.getAttribute('aria-disabled') === 'true' ||
        button.getAttribute('data-disabled') === 'true';
      return label === 'edit' && !disabled;
    });
  }, { timeout: 15000 });
  await new Promise((resolve) => setTimeout(resolve, 500));

  const browser = page.browser();
  const gatherEditDebugInfo = async () => {
    const pages = await browser.pages();
    const pageUrls = pages.map((candidatePage) => candidatePage.url());
    const debug = await page.evaluate(() => {
      const isVisible = (el) => {
        if (!(el instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const visibleButtons = Array.from(document.querySelectorAll('button'))
        .filter((button) => button instanceof HTMLButtonElement && isVisible(button))
        .map((button) => ({
          text: (button.textContent || '').trim(),
          ariaLabel: button.getAttribute('aria-label') || '',
          dataState: button.getAttribute('data-state') || '',
          dataDisabled: button.getAttribute('data-disabled') || '',
        }))
        .slice(0, 20);

      return {
        currentUrl: window.location.href,
        hasPostButton: visibleButtons.some((button) => button.text.toLowerCase() === 'post'),
        hasEditButton: visibleButtons.some((button) => button.text.toLowerCase() === 'edit'),
        hasAddClipButton: !!document.querySelector('button[aria-label="Add clip"][aria-haspopup="menu"]'),
        directEditorUrl: findEditorUrl(),
        visibleButtons,
      };
    }, findEditorUrl);

    return {
      ...debug,
      openPages: pageUrls,
    };
  };
  const waitForEditor = async () =>
    page
      .waitForFunction(() => {
        if (window.location.pathname.startsWith('/e/')) return true;
        return Boolean(
          document.querySelector('button[aria-label="Add clip"][aria-haspopup="menu"]') ||
          document.querySelector('button[aria-label="Save and open editor project"]')
        );
      }, { timeout: 20000 })
      .then(() => true)
      .catch(() => false);
  const pagesBefore = await browser.pages();
  let reachedEditor = false;

  try {
    await puppeteer.Locator.race([
      page.locator('::-p-xpath(//button[normalize-space()="Edit" and not(@data-disabled="true")])'),
      page.locator('::-p-aria(Edit)'),
      page.locator('div.fixed > div > div > div > div.absolute div:nth-of-type(1) > button'),
      page.locator(':scope >>> div.fixed > div > div > div > div.absolute div:nth-of-type(1) > button'),
    ])
      .setTimeout(10000)
      .click();
  } catch (_locatorError) {
    // fall through to DOM-based fallback
  }
  reachedEditor = await waitForEditor();

  if (!reachedEditor) {
    const editButtons = await page.$x('//button[normalize-space()="Edit" and not(@data-disabled="true")]');
    for (const handle of editButtons) {
      const usable = await handle.evaluate((el) => {
        if (!(el instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
      if (!usable) continue;
      const box = await handle.boundingBox();
      if (box) {
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        reachedEditor = await waitForEditor();
        break;
      }
    }
  }

  if (!reachedEditor) {
    const editTarget = await page.evaluateHandle(() => {
      const isVisible = (el) => {
        if (!(el instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const candidates = Array.from(document.querySelectorAll('button')).filter((button) => {
        if (!(button instanceof HTMLButtonElement)) return false;
        const text = (button.textContent || '').trim().toLowerCase();
        const disabled =
          button.disabled ||
          button.getAttribute('aria-disabled') === 'true' ||
          button.getAttribute('data-disabled') === 'true';
        return text === 'edit' && !disabled && isVisible(button);
      });

      return candidates[0] || null;
    });

    const targetElement = editTarget.asElement();
    if (targetElement) {
      await targetElement.evaluate((element) => {
        if (element instanceof HTMLElement) {
          element.scrollIntoView({ block: 'center', inline: 'center' });
          element.focus?.();
        }
      });

      try {
        await targetElement.click({ delay: 80 });
      } catch (_error) {
        const box = await targetElement.boundingBox();
        if (box) {
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await page.mouse.down();
          await new Promise((resolve) => setTimeout(resolve, 160));
          await page.mouse.up();
        }
      }

      reachedEditor = await waitForEditor();
    }
    await editTarget.dispose();
  }

  if (reachedEditor) {
    const pagesAfter = await browser.pages();
    if (pagesAfter.length > pagesBefore.length) {
      const newPages = pagesAfter.filter((candidatePage) => !pagesBefore.includes(candidatePage));
      await Promise.all(newPages.map((candidatePage) => candidatePage.close().catch(() => {})));
    }
    const editorUrl = await page.evaluate(findEditorUrl).catch(() => null);
    return editorUrl || (page.url().includes('/e/') ? page.url() : null);
  }

  const debugInfo = await gatherEditDebugInfo();
  throw new Error(`Could not enter the Sora editor from the Edit button. Debug: ${JSON.stringify(debugInfo)}`);
}

async function runSoraExtendFromLastScene(page) {
  await page.waitForSelector('body');

  await page.waitForFunction(() => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    return Array.from(document.querySelectorAll('button')).some((button) => {
      if (!(button instanceof HTMLButtonElement)) return false;
      const text = (button.textContent || '').trim().toLowerCase();
      const disabled =
        button.disabled ||
        button.getAttribute('aria-disabled') === 'true' ||
        button.getAttribute('data-disabled') === 'true';
      return text === 'extend' && !disabled && isVisible(button);
    });
  }, { timeout: 15000 });
  await new Promise((resolve) => setTimeout(resolve, 300));

  const clicked = await page.evaluate(() => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const button = Array.from(document.querySelectorAll('button')).find((candidate) => {
      if (!(candidate instanceof HTMLButtonElement)) return false;
      const text = (candidate.textContent || '').trim().toLowerCase();
      const disabled =
        candidate.disabled ||
        candidate.getAttribute('aria-disabled') === 'true' ||
        candidate.getAttribute('data-disabled') === 'true';
      return text === 'extend' && !disabled && isVisible(candidate);
    });

    if (!(button instanceof HTMLButtonElement)) {
      return false;
    }

    button.scrollIntoView({ block: 'center', inline: 'center' });
    button.click();
    return true;
  });

  if (!clicked) {
    throw new Error('Could not click Extend button.');
  }
}

async function runSoraEditorPrompt(page, prompt) {
  if (!prompt) {
    throw new Error('Usage: sora-editor-prompt <text>');
  }

  const finalPrompt = applySoraPromptGuardrails(prompt);

  const textareaSelector = 'textarea[placeholder="Describe your video..."]';

  await page.waitForSelector('body');
  await page.waitForFunction((selector) => {
    const textarea = document.querySelector(selector);
    if (!(textarea instanceof HTMLTextAreaElement)) return false;
    const style = window.getComputedStyle(textarea);
    const rect = textarea.getBoundingClientRect();
    return (
      style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      rect.width > 0 &&
      rect.height > 0 &&
      !textarea.disabled
    );
  }, { timeout: 15000 }, textareaSelector);

  const textarea = await page.$(textareaSelector);
  if (!textarea) {
    throw new Error('Could not find the Sora editor prompt textarea.');
  }

  await textarea.evaluate((element) => {
    element.scrollIntoView({ block: 'center', inline: 'center' });
  });

  await textarea.click({ clickCount: 3 });
  await page.keyboard.press('Backspace');
  await textarea.type(finalPrompt, { delay: 8 });

  await page.waitForFunction(
    (selector, expected) => {
      const textarea = document.querySelector(selector);
      return textarea instanceof HTMLTextAreaElement && textarea.value.includes(expected);
    },
    { timeout: 10000 },
    textareaSelector,
    finalPrompt
  );
}

async function runSoraCreateVideo(page) {
  await page.waitForSelector('body');
  await page.waitForFunction(() => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    return Array.from(document.querySelectorAll('button')).some((button) => {
      if (!(button instanceof HTMLButtonElement)) return false;
      const hiddenLabel = (button.querySelector('.sr-only')?.textContent || '').trim().toLowerCase();
      const disabled =
        button.disabled ||
        button.getAttribute('aria-disabled') === 'true' ||
        button.getAttribute('data-disabled') === 'true';
      return hiddenLabel === 'create video' && !disabled && isVisible(button);
    });
  }, { timeout: 15000 });

  const buttons = await page.$$('button');
  for (const button of buttons) {
    const isCandidate = await button.evaluate((element) => {
      if (!(element instanceof HTMLButtonElement)) return false;
      const hiddenLabel = (element.querySelector('.sr-only')?.textContent || '').trim().toLowerCase();
      const disabled =
        element.disabled ||
        element.getAttribute('aria-disabled') === 'true' ||
        element.getAttribute('data-disabled') === 'true';
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return (
        hiddenLabel === 'create video' &&
        !disabled &&
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        rect.width > 0 &&
        rect.height > 0
      );
    });

    if (!isCandidate) continue;

    await button.evaluate((element) => {
      element.scrollIntoView({ block: 'center', inline: 'center' });
    });
    await button.click();
    return;
  }

  throw new Error('Could not click Create video button.');
}

async function runSoraSaveEditorProject(page) {
  await page.waitForSelector('body');
  await page.waitForFunction(() => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    return Array.from(document.querySelectorAll('button')).some((button) => {
      if (!(button instanceof HTMLButtonElement)) return false;
      const label = (button.getAttribute('aria-label') || '').trim().toLowerCase();
      const disabled =
        button.disabled ||
        button.getAttribute('aria-disabled') === 'true' ||
        button.getAttribute('data-disabled') === 'true';
      return label === 'save and open editor project' && !disabled && isVisible(button);
    });
  }, { timeout: 20000 });

  const buttons = await page.$$('button');
  for (const button of buttons) {
    const isCandidate = await button.evaluate((element) => {
      if (!(element instanceof HTMLButtonElement)) return false;
      const label = (element.getAttribute('aria-label') || '').trim().toLowerCase();
      const disabled =
        element.disabled ||
        element.getAttribute('aria-disabled') === 'true' ||
        element.getAttribute('data-disabled') === 'true';
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return (
        label === 'save and open editor project' &&
        !disabled &&
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        rect.width > 0 &&
        rect.height > 0
      );
    });

    if (!isCandidate) continue;

    await button.evaluate((element) => {
      element.scrollIntoView({ block: 'center', inline: 'center' });
    });
    await button.click();
    return;
  }

  throw new Error('Could not click Save and open editor project button.');
}

async function runRemoveSoraWatermark(page, shareLink, options = {}) {
  if (!shareLink) {
    throw new Error('Usage: remove-sora <share-link>');
  }

  const { preferPageDownload = true } = options;

  await new Promise((resolve) => setTimeout(resolve, 10000));

  await page.goto('https://www.removesorawatermark.online/', {
    waitUntil: 'domcontentloaded',
  });

  await page.waitForSelector('#share-link', { visible: true, timeout: 20000 });
  const appliedValue = await page.evaluate((value) => {
    const input = document.querySelector('#share-link');
    if (!(input instanceof HTMLInputElement)) return false;

    const nativeSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value'
    )?.set;
    if (typeof nativeSetter !== 'function') return false;

    input.focus();
    nativeSetter.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    nativeSetter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return input.value;
  }, shareLink);

  if (appliedValue !== shareLink) {
    await page.click('#share-link', { clickCount: 3 });
    await page.keyboard.press('Backspace');
    await page.type('#share-link', shareLink);
  }

  await page.waitForFunction(
    (expected) => {
      const input = document.querySelector('#share-link');
      if (!(input instanceof HTMLInputElement)) return false;
      return input.value.trim() === expected.trim();
    },
    { timeout: 10000 },
    shareLink
  );

  const clickByText = async (targetText, timeout = 15000) => {
    await page.waitForFunction(
      (text) => {
        const isVisible = (el) => {
          if (!(el instanceof HTMLElement)) return false;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };
        return Array.from(document.querySelectorAll('button')).some((button) => {
          if (!(button instanceof HTMLButtonElement)) return false;
          if (!isVisible(button)) return false;
          const disabled =
            button.disabled ||
            button.getAttribute('aria-disabled') === 'true' ||
            button.getAttribute('data-disabled') === 'true';
          if (disabled) return false;
          return (button.textContent || '').trim().toLowerCase().includes(text);
        });
      },
      { timeout },
      targetText.toLowerCase()
    );

    return page.evaluate((text) => {
      const isVisible = (el) => {
        if (!(el instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const candidate = Array.from(document.querySelectorAll('button')).find((button) => {
        if (!(button instanceof HTMLButtonElement)) return false;
        if (!isVisible(button)) return false;
        const disabled =
          button.disabled ||
          button.getAttribute('aria-disabled') === 'true' ||
          button.getAttribute('data-disabled') === 'true';
        if (disabled) return false;
        return (button.textContent || '').trim().toLowerCase().includes(text);
      });

      if (!candidate || !(candidate instanceof HTMLElement)) return false;
      candidate.scrollIntoView({ block: 'center', inline: 'center' });
      candidate.click();
      return true;
    }, targetText.toLowerCase());
  };

  const clicked = await clickByText('remove watermark now', 20000);

  const fallbackClicked = await page.evaluate(() => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const button = Array.from(document.querySelectorAll('button')).find((el) => {
      if (!(el instanceof HTMLButtonElement)) return false;
      const text = (el.textContent || '').trim().toLowerCase();
      return isVisible(el) && text.includes('remove watermark now');
    });

    if (!button || !(button instanceof HTMLElement)) return false;
    button.scrollIntoView({ block: 'center', inline: 'center' });
    button.click();
    return true;
  });

  if (!clicked && !fallbackClicked) {
    throw new Error('Could not click Remove Watermark Now button.');
  }

  await page.waitForFunction(() => {
    return Array.from(document.querySelectorAll('h3')).some((heading) => {
      if (!(heading instanceof HTMLElement)) return false;
      const text = (heading.textContent || '').trim();
      return text.includes('Watermark removed!');
    });
  }, { timeout: 180000 });

  const videoUrl = await page.evaluate(() => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const video = Array.from(document.querySelectorAll('video')).find((element) => {
      if (!(element instanceof HTMLVideoElement)) return false;
      if (!isVisible(element)) return false;
      return !!element.currentSrc || !!element.src;
    });

    return video ? (video.currentSrc || video.src || null) : null;
  });

  if (!videoUrl) {
    throw new Error('Watermark removal finished, but no downloadable video URL was found.');
  }

  if (preferPageDownload) {
    const clickedDownload = await page.evaluate(() => {
      const isVisible = (el) => {
        if (!(el instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const button = Array.from(document.querySelectorAll('button')).find((element) => {
        if (!(element instanceof HTMLButtonElement)) return false;
        const text = (element.textContent || '').trim().toLowerCase();
        return isVisible(element) && text === 'download video';
      });

      if (!(button instanceof HTMLElement)) return false;
      button.scrollIntoView({ block: 'center', inline: 'center' });
      button.click();
      return true;
    });

    if (clickedDownload) {
      return {
        videoUrl,
        outputPath: null,
      };
    }
  }

  const outputPath = buildDownloadedVideoPath(shareLink);
  const response = await fetch(videoUrl);
  if (!response.ok) {
    throw new Error(`Failed to download processed video: ${response.status}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  await writeFile(outputPath, Buffer.from(arrayBuffer));

  return {
    videoUrl,
    outputPath,
  };
}

async function runUploadVideo(page, filePath) {
  if (!filePath) {
    throw new Error('Usage: upload-video <file-path>');
  }

  const resolvedPath = path.resolve(filePath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`File does not exist: ${resolvedPath}`);
  }

  await page.waitForFunction(() => {
    const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
    return inputs.some((input) => {
      if (!(input instanceof HTMLInputElement)) return false;
      const accept = (input.getAttribute('accept') || '').toLowerCase();
      return accept.includes('video') || accept === '';
    });
  }, { timeout: 20000 });

  const inputHandle = await page.evaluateHandle(() => {
    const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
    return (
      inputs.find((input) => {
        if (!(input instanceof HTMLInputElement)) return false;
        const accept = (input.getAttribute('accept') || '').toLowerCase();
        return accept.includes('video') || accept === '';
      }) || null
    );
  });

  const element = inputHandle.asElement();
  if (!element) {
    throw new Error('Could not find a video file input on the page.');
  }

  await element.uploadFile(resolvedPath);
}

function buildGoogleLocalSearchUrl(query) {
  const url = new URL('https://www.google.com/search');
  url.searchParams.set('q', query);
  url.searchParams.set('udm', '1');
  url.searchParams.set('hl', 'en');
  return url.toString();
}

function buildXSearchUrl(searchTerm) {
  const trimmed = (searchTerm || '').trim();
  if (!trimmed) {
    throw new Error('Usage: x-search-click <search-term> [--limit N]');
  }

  const url = new URL('https://x.com/search');
  url.searchParams.set('q', trimmed);
  url.searchParams.set('src', 'typed_query');
  url.searchParams.set('f', 'live');
  return url.toString();
}

function parseXSearchClickArgs(args) {
  const parts = [...args];
  let limit = 25;
  let promoUrl = null;
  let replyStyle = 'default';

  const limitIndex = parts.findIndex((part) => part === '--limit');
  if (limitIndex !== -1) {
    const rawLimit = parts[limitIndex + 1];
    const parsedLimit = Number.parseInt(rawLimit, 10);
    if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
      throw new Error('Usage: x-search-click <search-term> [--limit N]');
    }
    limit = parsedLimit;
    parts.splice(limitIndex, 2);
  }

  const promoUrlIndex = parts.findIndex((part) => part === '--promo-url');
  if (promoUrlIndex !== -1) {
    promoUrl = (parts[promoUrlIndex + 1] || '').trim() || null;
    if (!promoUrl) {
      throw new Error('Usage: x-search-click <search-term> [--limit N] [--promo-url URL]');
    }
    parts.splice(promoUrlIndex, 2);
  }

  const replyStyleIndex = parts.findIndex((part) => part === '--reply-style');
  if (replyStyleIndex !== -1) {
    replyStyle = (parts[replyStyleIndex + 1] || '').trim().toLowerCase() || 'default';
    if (!['default', 'case-study', 'builder-advice'].includes(replyStyle)) {
      throw new Error('Usage: x-search-click <search-term> [--limit N] [--promo-url URL] [--reply-style default|case-study|builder-advice]');
    }
    parts.splice(replyStyleIndex, 2);
  }

  const searchTerm = parts.join(' ').trim();
  if (!searchTerm) {
    throw new Error('Usage: x-search-click <search-term> [--limit N] [--promo-url URL] [--reply-style default|case-study|builder-advice]');
  }

  return {
    searchTerm,
    limit,
    promoUrl,
    replyStyle,
  };
}

function parseXAutoSetArgs(args) {
  const parts = [...args];
  let limit = 25;
  let promoUrl = null;
  let replyStyle = 'default';

  const limitIndex = parts.findIndex((part) => part === '--limit');
  if (limitIndex !== -1) {
    const parsedLimit = parsePositiveInteger(parts[limitIndex + 1], null);
    if (!parsedLimit) {
      throw new Error('Usage: x-auto-set <customer> <search-term> [--limit N] [--promo-url URL]');
    }
    limit = parsedLimit;
    parts.splice(limitIndex, 2);
  }

  const promoUrlIndex = parts.findIndex((part) => part === '--promo-url');
  if (promoUrlIndex !== -1) {
    promoUrl = (parts[promoUrlIndex + 1] || '').trim() || null;
    if (!promoUrl) {
      throw new Error('Usage: x-auto-set <customer> <search-term> [--limit N] [--promo-url URL]');
    }
    parts.splice(promoUrlIndex, 2);
  }

  const replyStyleIndex = parts.findIndex((part) => part === '--reply-style');
  if (replyStyleIndex !== -1) {
    replyStyle = (parts[replyStyleIndex + 1] || '').trim().toLowerCase() || 'default';
    if (!['default', 'case-study', 'builder-advice'].includes(replyStyle)) {
      throw new Error('Usage: x-auto-set <customer> <search-term> [--limit N] [--promo-url URL] [--reply-style default|case-study|builder-advice]');
    }
    parts.splice(replyStyleIndex, 2);
  }

  const customerName = (parts[0] || '').trim();
  const searchTerm = parts.slice(1).join(' ').trim();

  if (!customerName || !searchTerm) {
    throw new Error('Usage: x-auto-set <customer> <search-term> [--limit N] [--promo-url URL] [--reply-style default|case-study|builder-advice]');
  }

  return {
    customerName,
    searchTerm,
    limit,
    promoUrl,
    replyStyle,
  };
}

function parseXAutoSettingsArgs(args) {
  const parts = [...args];
  const customersIndex = parts.findIndex((part) => part === '--customers');
  const minutesIndex = parts.findIndex((part) => part === '--minutes');
  const dailyCapIndex = parts.findIndex((part) => part === '--daily-cap');

  return {
    maxCustomersPerRun:
      customersIndex !== -1 ? parsePositiveInteger(parts[customersIndex + 1], null) : null,
    intervalMinutes:
      minutesIndex !== -1 ? parsePositiveInteger(parts[minutesIndex + 1], null) : null,
    dailyPostCap:
      dailyCapIndex !== -1 ? parsePositiveInteger(parts[dailyCapIndex + 1], null) : null,
  };
}

function normalizeXStatusUrl(href) {
  try {
    const url = new URL(href);
    if (!/\/status\/\d+/i.test(url.pathname)) return null;
    url.hash = '';
    return url.toString();
  } catch (_error) {
    return null;
  }
}

function extractXHandleFromStatusUrl(statusUrl) {
  try {
    const url = new URL(statusUrl);
    const match = url.pathname.match(/^\/([^/]+)\/status\/\d+/i);
    return match?.[1]?.toLowerCase() || null;
  } catch (_error) {
    return null;
  }
}

async function runXSearchClickTweets(page, searchTerm, options = {}) {
  const { limit = 25 } = options;
  const searchUrl = buildXSearchUrl(searchTerm);

  await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('body');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="tweet"]'),
    { timeout: 30000 }
  );

  const clickedStatusUrls = [];
  const clickedHandles = [];
  const seenStatusUrls = new Set();
  const seenHandles = new Set();
  let stagnantPasses = 0;
  const maxStagnantPasses = 5;

  while (clickedStatusUrls.length < limit && stagnantPasses < maxStagnantPasses) {
    const tweets = await page.evaluate(() => {
      const isVisible = (el) => {
        if (!(el instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const normalizeStatusUrl = (href) => {
        try {
          const url = new URL(href, window.location.origin);
          if (!/\/status\/\d+/i.test(url.pathname)) return null;
          url.hash = '';
          return url.toString();
        } catch (_error) {
          return null;
        }
      };

      const extractHandleFromStatusUrl = (statusUrl) => {
        try {
          const url = new URL(statusUrl, window.location.origin);
          const match = url.pathname.match(/^\/([^/]+)\/status\/\d+/i);
          return match?.[1]?.toLowerCase() || null;
        } catch (_error) {
          return null;
        }
      };

      const extractHandleFromTweet = (tweet) => {
        const statusAnchor = tweet.querySelector('a[href*="/status/"]');
        if (statusAnchor instanceof HTMLAnchorElement) {
          const fromStatusUrl = extractHandleFromStatusUrl(statusAnchor.href);
          if (fromStatusUrl) return fromStatusUrl;
        }

        const handleAnchor = Array.from(tweet.querySelectorAll('a[role="link"]')).find((anchor) => {
          const text = (anchor.textContent || '').trim();
          return /^@[a-z0-9_]{1,15}$/i.test(text);
        });

        if (handleAnchor instanceof HTMLAnchorElement) {
          return (handleAnchor.textContent || '').trim().replace(/^@/, '').toLowerCase();
        }

        const handleText = (tweet.textContent || '').match(/(^|\s)@([a-z0-9_]{1,15})(?=\s|$)/i);
        return handleText?.[2]?.toLowerCase() || null;
      };

      return Array.from(document.querySelectorAll('[data-testid="tweet"]'))
        .map((tweet, index) => {
          const statusAnchor = tweet.querySelector('a[href*="/status/"]');
          const statusUrl =
            statusAnchor instanceof HTMLAnchorElement
              ? normalizeStatusUrl(statusAnchor.href)
              : null;
          const handle = extractHandleFromTweet(tweet);
          const textNode = tweet.querySelector('[data-testid="tweetText"]');
          const text = (textNode?.textContent || tweet.textContent || '').replace(/\s+/g, ' ').trim();
          return {
            index,
            handle,
            statusUrl,
            text,
            visible: isVisible(tweet),
          };
        })
        .filter((tweet) => tweet.visible && tweet.statusUrl && tweet.handle);
    });

    let clickedThisPass = 0;

    for (const tweet of tweets) {
      if (!tweet.statusUrl || seenStatusUrls.has(tweet.statusUrl)) continue;
      if (!tweet.handle || seenHandles.has(tweet.handle)) continue;
      if (clickedStatusUrls.length >= limit) break;

      seenStatusUrls.add(tweet.statusUrl);
      seenHandles.add(tweet.handle);
      const originUrl = page.url();

      const clicked = await page.evaluate((statusUrl) => {
        const normalizeStatusUrl = (href) => {
          try {
            const url = new URL(href, window.location.origin);
            if (!/\/status\/\d+/i.test(url.pathname)) return null;
            url.hash = '';
            return url.toString();
          } catch (_error) {
            return null;
          }
        };

        const isVisible = (el) => {
          if (!(el instanceof HTMLElement)) return false;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };

        const tweets = Array.from(document.querySelectorAll('[data-testid="tweet"]'));
        const targetTweet = tweets.find((tweet) => {
          const anchor = tweet.querySelector('a[href*="/status/"]');
          if (!(anchor instanceof HTMLAnchorElement)) return false;
          return normalizeStatusUrl(anchor.href) === statusUrl;
        });

        if (!(targetTweet instanceof HTMLElement) || !isVisible(targetTweet)) {
          return false;
        }

        targetTweet.scrollIntoView({ block: 'center', inline: 'center' });

        const clickable =
          targetTweet.querySelector('a[href*="/status/"][role="link"]') ||
          targetTweet.querySelector('time')?.closest('a[href*="/status/"]') ||
          targetTweet;

        if (!(clickable instanceof HTMLElement)) return false;
        clickable.click();
        return true;
      }, tweet.statusUrl);

      if (!clicked) {
        continue;
      }

      clickedStatusUrls.push(tweet.statusUrl);
      clickedHandles.push(tweet.handle);
      clickedThisPass += 1;

      try {
        await page.waitForFunction(
          (previousUrl) => window.location.href !== previousUrl,
          { timeout: 10000 },
          originUrl
        );
      } catch (_error) {
        // X may update the UI without a full navigation; continue either way.
      }

      await new Promise((resolve) => setTimeout(resolve, 1500));

      if (page.url() !== originUrl) {
        try {
          await page.goBack({ waitUntil: 'domcontentloaded' });
        } catch (_error) {
          await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
        }
      } else {
        try {
          await page.keyboard.press('Escape');
        } catch (_error) {
          // ignore
        }
      }

      await page.waitForSelector('body');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="tweet"]'),
        { timeout: 30000 }
      );
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    if (clickedThisPass === 0) {
      stagnantPasses += 1;
    } else {
      stagnantPasses = 0;
    }

    await page.evaluate(() => {
      window.scrollBy({ top: Math.round(window.innerHeight * 0.9), behavior: 'auto' });
    });
    await new Promise((resolve) => setTimeout(resolve, 1800));
  }

  return {
    searchUrl,
    clickedCount: clickedStatusUrls.length,
    clickedHandles,
    clickedStatusUrls,
    limit,
    searchTerm,
  };
}

async function extractCurrentXTweetDetails(page) {
  await page.waitForSelector('body');
  await page.waitForFunction(
    () => /\/status\/\d+/i.test(window.location.pathname) && !!document.querySelector('[data-testid="tweet"]'),
    { timeout: 20000 }
  );

  return page.evaluate(() => {
    const normalizeStatusUrl = (href) => {
      try {
        const url = new URL(href, window.location.origin);
        if (!/\/status\/\d+/i.test(url.pathname)) return null;
        url.hash = '';
        return url.toString();
      } catch (_error) {
        return null;
      }
    };

    const currentUrl = normalizeStatusUrl(window.location.href);
    const currentPath = (() => {
      try {
        return new URL(window.location.href).pathname;
      } catch (_error) {
        return window.location.pathname;
      }
    })();

    const tweets = Array.from(document.querySelectorAll('[data-testid="tweet"]'));
    const matchingTweet =
      tweets.find((tweet) => {
        const anchors = Array.from(tweet.querySelectorAll('a[href*="/status/"]'));
        return anchors.some((anchor) => {
          if (!(anchor instanceof HTMLAnchorElement)) return false;
          const normalized = normalizeStatusUrl(anchor.href);
          if (normalized && currentUrl && normalized === currentUrl) return true;
          try {
            return new URL(anchor.href, window.location.origin).pathname === currentPath;
          } catch (_error) {
            return false;
          }
        });
      }) || tweets[0];

    if (!(matchingTweet instanceof HTMLElement)) {
      return {
        url: currentUrl,
        text: '',
        handle: null,
      };
    }

    const text = (
      matchingTweet.querySelector('[data-testid="tweetText"]')?.textContent ||
      matchingTweet.textContent ||
      ''
    ).replace(/\s+/g, ' ').trim();

    const statusAnchor = matchingTweet.querySelector('a[href*="/status/"]');
    const statusUrl =
      statusAnchor instanceof HTMLAnchorElement
        ? normalizeStatusUrl(statusAnchor.href) || currentUrl
        : currentUrl;

    let handle = null;
    if (statusUrl) {
      try {
        const url = new URL(statusUrl);
        handle = url.pathname.match(/^\/([^/]+)\/status\/\d+/i)?.[1]?.toLowerCase() || null;
      } catch (_error) {
        handle = null;
      }
    }

    if (!handle) {
      const handleAnchor = Array.from(matchingTweet.querySelectorAll('a[role="link"]')).find((anchor) => {
        const anchorText = (anchor.textContent || '').trim();
        return /^@[a-z0-9_]{1,15}$/i.test(anchorText);
      });
      if (handleAnchor instanceof HTMLAnchorElement) {
        handle = (handleAnchor.textContent || '').trim().replace(/^@/, '').toLowerCase();
      }
    }

    return {
      url: statusUrl,
      text,
      handle,
    };
  });
}

async function writeXSearchResultsJson(outputPath, payload) {
  await writeFile(outputPath, `${JSON.stringify(payload, null, 2)}\n`);
}

async function collectXSearchTweets(page, searchTerm, options = {}) {
  const { limit = 25, skipHandles = new Set() } = options;
  const searchUrl = buildXSearchUrl(searchTerm);

  await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('body');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="tweet"]'),
    { timeout: 30000 }
  );

  const collectedTweets = [];
  const seenStatusUrls = new Set();
  const seenHandles = new Set(Array.from(skipHandles, (handle) => handle.toLowerCase()));
  const skippedCachedHandles = new Set();
  let stagnantPasses = 0;
  const maxStagnantPasses = 5;

  while (collectedTweets.length < limit && stagnantPasses < maxStagnantPasses) {
    const tweets = await page.evaluate(() => {
      const isVisible = (el) => {
        if (!(el instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const normalizeStatusUrl = (href) => {
        try {
          const url = new URL(href, window.location.origin);
          if (!/\/status\/\d+/i.test(url.pathname)) return null;
          url.hash = '';
          return url.toString();
        } catch (_error) {
          return null;
        }
      };

      const extractHandleFromStatusUrl = (statusUrl) => {
        try {
          const url = new URL(statusUrl, window.location.origin);
          const match = url.pathname.match(/^\/([^/]+)\/status\/\d+/i);
          return match?.[1]?.toLowerCase() || null;
        } catch (_error) {
          return null;
        }
      };

      return Array.from(document.querySelectorAll('[data-testid="tweet"]'))
        .map((tweet) => {
          const statusAnchor = tweet.querySelector('a[href*="/status/"]');
          const statusUrl =
            statusAnchor instanceof HTMLAnchorElement
              ? normalizeStatusUrl(statusAnchor.href)
              : null;
          return {
            statusUrl,
            handle: statusUrl ? extractHandleFromStatusUrl(statusUrl) : null,
            visible: isVisible(tweet),
          };
        })
        .filter((tweet) => tweet.visible && tweet.statusUrl && tweet.handle);
    });

    let collectedThisPass = 0;

    for (const tweet of tweets) {
      if (!tweet.statusUrl || seenStatusUrls.has(tweet.statusUrl)) continue;
      if (!tweet.handle) continue;
      if (skipHandles.has(tweet.handle.toLowerCase())) {
        skippedCachedHandles.add(tweet.handle.toLowerCase());
        continue;
      }
      if (seenHandles.has(tweet.handle)) continue;
      if (collectedTweets.length >= limit) break;

      seenStatusUrls.add(tweet.statusUrl);
      seenHandles.add(tweet.handle);

      const originUrl = page.url();
      const clicked = await page.evaluate((statusUrl) => {
        const normalizeStatusUrl = (href) => {
          try {
            const url = new URL(href, window.location.origin);
            if (!/\/status\/\d+/i.test(url.pathname)) return null;
            url.hash = '';
            return url.toString();
          } catch (_error) {
            return null;
          }
        };

        const isVisible = (el) => {
          if (!(el instanceof HTMLElement)) return false;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };

        const tweets = Array.from(document.querySelectorAll('[data-testid="tweet"]'));
        const targetTweet = tweets.find((tweet) => {
          const anchor = tweet.querySelector('a[href*="/status/"]');
          if (!(anchor instanceof HTMLAnchorElement)) return false;
          return normalizeStatusUrl(anchor.href) === statusUrl;
        });

        if (!(targetTweet instanceof HTMLElement) || !isVisible(targetTweet)) return false;

        targetTweet.scrollIntoView({ block: 'center', inline: 'center' });
        const clickable =
          targetTweet.querySelector('a[href*="/status/"][role="link"]') ||
          targetTweet.querySelector('time')?.closest('a[href*="/status/"]') ||
          targetTweet;

        if (!(clickable instanceof HTMLElement)) return false;
        clickable.click();
        return true;
      }, tweet.statusUrl);

      if (!clicked) {
        continue;
      }

      try {
        await page.waitForFunction(
          (previousUrl) => window.location.href !== previousUrl,
          { timeout: 10000 },
          originUrl
        );
      } catch (_error) {
        // X may update without a full navigation.
      }

      await new Promise((resolve) => setTimeout(resolve, 1500));
      await page.waitForSelector('body');
      await new Promise((resolve) => setTimeout(resolve, 1500));

      const details = await extractCurrentXTweetDetails(page);
      const normalizedUrl = details.url ? normalizeXStatusUrl(details.url) : tweet.statusUrl;
      const normalizedHandle =
        details.handle?.toLowerCase() || extractXHandleFromStatusUrl(normalizedUrl || tweet.statusUrl);

      collectedTweets.push({
        handle: normalizedHandle,
        text: details.text || '',
        url: normalizedUrl || tweet.statusUrl,
        replyStatus: 'pending',
        replyError: null,
      });
      collectedThisPass += 1;

      if (page.url() !== originUrl) {
        try {
          await page.goBack({ waitUntil: 'domcontentloaded' });
        } catch (_error) {
          await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
        }
      } else {
        try {
          await page.keyboard.press('Escape');
        } catch (_error) {
          // ignore
        }
      }

      await page.waitForSelector('body');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="tweet"]'),
        { timeout: 30000 }
      );
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    if (collectedThisPass === 0) {
      stagnantPasses += 1;
    } else {
      stagnantPasses = 0;
    }

    await page.evaluate(() => {
      window.scrollBy({ top: Math.round(window.innerHeight * 0.9), behavior: 'auto' });
    });
    await new Promise((resolve) => setTimeout(resolve, 1800));
  }

  return {
    searchTerm,
    searchUrl,
    collectedCount: collectedTweets.length,
    skippedCachedHandles: Array.from(skippedCachedHandles),
    tweets: collectedTweets,
  };
}

function buildXChatGPTReplyPrompt(collectedTweets, options = {}) {
  const replyStyle = ['case-study', 'builder-advice'].includes(options.replyStyle)
    ? options.replyStyle
    : 'default';
  const promoMention = buildPromoMentionValue(options.promoUrl);
  const lengthModes = [
    'very short one sentence',
    'short one or two sentences',
    'medium two sentences',
    'slightly longer with a fuller explanation',
  ];
  const responseShapes = [
    'direct opinion',
    'gentle agreement',
    'light pushback',
    'practical suggestion',
    'thought leader paraphrase',
  ];
  const tweetPayload = collectedTweets.map((tweet, index) => ({
    id: index + 1,
    text: tweet.text,
    targetLength: lengthModes[index % lengthModes.length],
    responseShape: responseShapes[index % responseShapes.length],
  }));

  return [
    'return only valid json',
    'write an array with one object per tweet',
    'each object must have exactly these keys: id skip reply promoHelpful',
    'skip must be true or false',
    'promoHelpful must be true or false',
    'if the tweet is controversial sensitive or risky set skip to true and set reply to an empty string',
    'treat politics race religion ethnicity immigration gender sexuality war violence tragedy harassment hate speech and highly divisive public arguments as sensitive topics',
    'also skip if the tweet feels likely to start a fight or invite backlash',
    'reply should sound authentic kind helpful and like a real quick response to the tweet',
    'use simple language',
    'use lowercase letters',
    'do not use double hyphens',
    'do not end the reply with a period',
    'vary the reply length noticeably across tweets',
    'some replies should be very short and punchy while others should be a bit more developed',
    'do not make every reply the same length or same structure',
    'follow the targetLength and responseShape fields for each tweet so the outputs feel varied',
    'make the body insightful not generic and try to anchor it in a recognizable startup or growth idea when it fits',
    'if helpful casually reference what alex hormozi peter thiel paul graham naval ravikant seth godin andrew chen jason fried dhh marc andreessen sam altman brian balfour april dunford sahil bloom codie sanchez or another well known startup or growth person might say',
    'if helpful briefly mention or lightly paraphrase a well known idea from one of their books essays talks or interviews',
    'do not invent fake precise quotes and do not use quotation marks unless you are very sure it is a short famous line',
    'if the tweet is about a startup founder startup company founder growth customer acquisition marketing content brand distribution audience or small business then make the reply feel relevant and useful',
    replyStyle === 'case-study'
      ? 'write the reply like a casual case study response. briefly connect their problem to a previous client or founder we worked with. mention what happened for that client in a grounded way like we got them to some MRR or it did not work out. do not make up absurd numbers and do not sound fake or overconfident.'
      : replyStyle === 'builder-advice'
        ? 'write the reply like encouraging useful advice for a builder. focus on clarity momentum confidence practical next steps and realistic encouragement. do not promote anything.'
      : 'set promoHelpful to true if a distro or promotion product would plausibly help this tweet author',
    replyStyle === 'case-study'
      ? 'if the tweet is unrelated you can still be honest and say it may not be the right fit but keep it conversational and not salesy'
      : replyStyle === 'builder-advice'
        ? 'if the tweet is from a builder or founder be supportive and helpful. if it is unrelated you can still be kind but keep the reply practical and grounded'
      : 'set promoHelpful to false if the product would probably not help or the tweet is unrelated',
    replyStyle === 'case-study'
      ? 'still set promoHelpful to true or false because the app will append the parenthetical promo itself'
      : replyStyle === 'builder-advice'
        ? 'set promoHelpful to false in builder-advice mode because no promo will be appended'
      : 'do not include any promo url or promo text inside the reply because the app will append that itself',
    replyStyle === 'builder-advice'
      ? 'do not include any promo url promo text or product mention inside the reply body'
      : 'do not include any promo url or promo text inside the reply body because the app will append that itself',
    'do not use markdown',
    'do not sound like an ad copywriter',
    'do not repeat the tweet text word for word',
    'do not include urls handles promo text or any keys besides id skip reply and promoHelpful',
    `tweets: ${JSON.stringify(tweetPayload)}`,
  ].join(' ');
}

function normalizeXReplyText(reply) {
  return typeof reply === 'string' ? reply.replace(/\s+/g, ' ').trim() : '';
}

function sanitizeXReplyStyle(reply) {
  const normalized = normalizeXReplyText(reply);
  if (!normalized) return '';

  return normalized
    .replace(/\s*--+\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\.+$/g, '')
    .trim();
}

function normalizePromoUrlValue(promoUrl) {
  const trimmed = String(promoUrl || '').trim();
  if (!trimmed) return 'createinfluencer.com';
  return trimmed.replace(/^https?:\/\//i, '').replace(/\/+$/g, '');
}

function buildPromoMentionValue(promoUrl) {
  return normalizePromoUrlValue(promoUrl)
    .replace(/^www\./i, '')
    .replace(/\./g, 'dot')
    .replace(/\s+/g, '')
    .trim();
}

function stripGeneratedPromoLeakage(reply) {
  const normalized = normalizeXReplyText(reply);
  if (!normalized) return '';

  return sanitizeXReplyStyle(
    normalized
    .replace(/\(\s*btw[^()]*my product[^()]*\)\s*$/i, '')
    .replace(/\(\s*btw[^()]*getcustomers\.now[^()]*\)\s*$/i, '')
    .replace(/if the tweet is relevant then end with[^)]*\)?/gi, '')
    .replace(/if the tweet is not relevant then end with[^)]*\)?/gi, '')
    .replace(/transparent parenthetical promo[^)]*\)?/gi, '')
    .replace(/\bhttps?:\/\/[a-z0-9.-]+\.[a-z]{2,}\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
  );
}

function buildPromoSuffix(promoUrl, promoHelpful) {
  const promoMention = buildPromoMentionValue(promoUrl);
  if (promoHelpful) {
    return `(btw ${promoMention} is my product helps with distro and might help)`;
  }
  return `(btw ${promoMention} is my product but may not help you based on your product)`;
}

function appendPromoSuffix(reply, promoUrl, promoHelpful) {
  const baseReply = stripGeneratedPromoLeakage(reply);
  const promoSuffix = buildPromoSuffix(promoUrl, promoHelpful);
  if (!baseReply) return promoSuffix;
  return sanitizeXReplyStyle(`${baseReply} ${promoSuffix}`);
}

function composeGeneratedReply(reply, options = {}) {
  const cleanedReply = stripGeneratedPromoLeakage(reply);
  if (!cleanedReply) return '';
  if (options.replyStyle === 'builder-advice') {
    return sanitizeXReplyStyle(cleanedReply);
  }
  return sanitizeXReplyStyle(
    appendPromoSuffix(cleanedReply, options.promoUrl, options.promoHelpful === true)
  );
}

function normalizeGeneratedXReplies(rawResponse, sourceTweets) {
  const parsed = extractJsonValue(rawResponse);
  if (!Array.isArray(parsed)) {
    throw new Error('ChatGPT did not return a JSON array.');
  }

  const byId = new Map(sourceTweets.map((tweet, index) => [index + 1, tweet]));

  return parsed
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const id =
        typeof item.id === 'number'
          ? item.id
          : typeof item.id === 'string' && item.id.trim()
            ? Number.parseInt(item.id.trim(), 10)
            : null;
      if (!Number.isInteger(id) || !byId.has(id)) return null;
      const sourceTweet = byId.get(id);
      const skip = item.skip === true;
      const promoHelpful = item.promoHelpful === true;
      return {
        id,
        url: sourceTweet.url,
        handle: sourceTweet.handle,
        text: sourceTweet.text,
        skip,
        promoHelpful,
        reply: skip
          ? ''
          : stripGeneratedPromoLeakage(typeof item.reply === 'string' ? item.reply : ''),
      };
    })
    .filter(Boolean);
}

async function runXSearchGenerateReplies(browser, page, searchTerm, options = {}) {
  const { limit = 25 } = options;
  const replyStyle = ['case-study', 'builder-advice'].includes(options.replyStyle)
    ? options.replyStyle
    : 'default';
  const promoUrl = replyStyle === 'builder-advice' ? null : normalizePromoUrlValue(options.promoUrl);
  const outputPath = buildXResultsPath(searchTerm);
  let replyCache = loadXReplyCache();
  let dailyStats = loadXDailyStats();
  const dailyPostCap = parsePositiveInteger(options.dailyPostCap, X_AUTO_RUN_DEFAULT_DAILY_POST_CAP);
  const dailyDateKey = getCurrentLocalDateKey();
  const skipHandles = getRecentXReplyHandleSet(replyCache);

  const collected = await collectXSearchTweets(page, searchTerm, { limit, skipHandles });
  const result = {
    ...collected,
    outputPath,
    promoUrl,
    replyStyle,
    replyCachePath: X_REPLY_CACHE_PATH,
    dailyStatsPath: X_DAILY_STATS_PATH,
    dailyDateKey,
    dailyPostCap,
    dailyPostedCountBeforeRun: getXDailyPostedCount(dailyStats, dailyDateKey),
    chatgptPrompt: null,
    chatgptRawResponse: null,
    generatedReplies: [],
    postedCount: 0,
    failedPostCount: 0,
    skippedDailyCapCount: 0,
    skippedSensitiveCount: 0,
  };

  result.tweets = result.tweets.map((tweet) => ({
    ...tweet,
    generatedReply: null,
    replyStatus: 'pending_generation',
    replyError: null,
  }));

  await writeXSearchResultsJson(outputPath, result);

  const prompt = buildXChatGPTReplyPrompt(collected.tweets, { promoUrl, replyStyle });
  result.chatgptPrompt = prompt;

  const chatgptPage = await browser.newPage();
  await chatgptPage.bringToFront();
  const rawResponse = await runChatGPTPrompt(chatgptPage, prompt);
  result.chatgptRawResponse = rawResponse;
  result.generatedReplies = normalizeGeneratedXReplies(rawResponse, collected.tweets);
  await chatgptPage.close().catch(() => null);
  await page.bringToFront();

  const generatedByUrl = new Map(
    result.generatedReplies.map((item) => [
      item.url,
      item.skip
        ? ''
        : composeGeneratedReply(item.reply, {
            promoUrl,
            promoHelpful: item.promoHelpful === true,
            replyStyle,
          }),
    ])
  );
  const generatedSkipByUrl = new Map(result.generatedReplies.map((item) => [item.url, item.skip === true]));
  const generatedPromoHelpfulByUrl = new Map(
    result.generatedReplies.map((item) => [item.url, item.promoHelpful === true])
  );
  result.tweets = result.tweets.map((tweet) => ({
    ...tweet,
    generatedReply: generatedByUrl.get(tweet.url) || null,
    promoHelpful: generatedPromoHelpfulByUrl.get(tweet.url) === true,
    skip: generatedSkipByUrl.get(tweet.url) === true,
    replyStatus: generatedByUrl.has(tweet.url)
      ? generatedSkipByUrl.get(tweet.url) === true
        ? 'skipped_sensitive'
        : 'ready_to_post'
      : 'failed_generation',
    replyError: generatedByUrl.has(tweet.url)
      ? generatedSkipByUrl.get(tweet.url) === true
        ? 'Skipped due to sensitive or controversial topic.'
        : null
      : 'Missing generated reply.',
  }));

  await writeXSearchResultsJson(outputPath, result);

  for (const tweet of result.tweets) {
    if (tweet.skip) {
      result.skippedSensitiveCount += 1;
      await writeXSearchResultsJson(outputPath, result);
      continue;
    }

    if (getXDailyPostedCount(dailyStats, dailyDateKey) >= dailyPostCap) {
      tweet.replyStatus = 'skipped_daily_cap';
      tweet.replyError = `Daily post cap of ${dailyPostCap} reached.`;
      result.skippedDailyCapCount += 1;
      await writeXSearchResultsJson(outputPath, result);
      continue;
    }

    if (!tweet.url) {
      tweet.replyStatus = 'failed_post';
      tweet.replyError = 'Missing tweet URL.';
      result.failedPostCount += 1;
      await writeXSearchResultsJson(outputPath, result);
      continue;
    }

    if (!tweet.generatedReply) {
      tweet.replyStatus = 'failed_post';
      tweet.replyError = tweet.replyError || 'Missing generated reply.';
      result.failedPostCount += 1;
      await writeXSearchResultsJson(outputPath, result);
      continue;
    }

    try {
      await page.bringToFront();
      await page.goto(tweet.url, { waitUntil: 'domcontentloaded' });
      await runXReplyOnCurrentTweet(page, tweet.generatedReply);
      tweet.replyStatus = 'posted';
      tweet.replyError = null;
      result.postedCount += 1;
      replyCache = recordXReplyCacheEntry(replyCache, tweet.handle, {
        url: tweet.url,
        reply: tweet.generatedReply,
        searchTerm,
      });
      await writeXReplyCache(replyCache);
      dailyStats = incrementXDailyPostedCount(dailyStats, 1, dailyDateKey);
      await writeXDailyStats(dailyStats);
    } catch (error) {
      tweet.replyStatus = 'failed_post';
      tweet.replyError = error.message;
      result.failedPostCount += 1;
    }

    await writeXSearchResultsJson(outputPath, result);
    await new Promise((resolve) => setTimeout(resolve, 1200));
  }

  result.dailyPostedCountAfterRun = getXDailyPostedCount(dailyStats, dailyDateKey);

  return result;
}

async function runXAutoRunCycle(browser, options = {}) {
  const config = loadXAutoRunConfig();
  const maxCustomersPerRun =
    parsePositiveInteger(options.maxCustomersPerRun, null) ||
    parsePositiveInteger(config.maxCustomersPerRun, X_AUTO_RUN_DEFAULT_MAX_CUSTOMERS);
  const intervalMinutes =
    parsePositiveInteger(options.intervalMinutes, null) ||
    parsePositiveInteger(config.intervalMinutes, X_AUTO_RUN_DEFAULT_INTERVAL_MINUTES);
  const dailyPostCap =
    parsePositiveInteger(options.dailyPostCap, null) ||
    parsePositiveInteger(config.dailyPostCap, X_AUTO_RUN_DEFAULT_DAILY_POST_CAP);
  const activeCustomers = (Array.isArray(config.customers) ? config.customers : [])
    .filter((customer) => customer?.active !== false && customer?.searchTerm)
    .slice(0, maxCustomersPerRun);
  const results = [];

  for (const customer of activeCustomers) {
    const page = await browser.newPage();

    try {
      await page.bringToFront();
      const result = await runXSearchGenerateReplies(browser, page, customer.searchTerm, {
        limit: parsePositiveInteger(customer.limit, 25),
        dailyPostCap,
        promoUrl: customer.promoUrl,
        replyStyle: customer.replyStyle,
      });
      const postedCount = parsePositiveInteger(result.postedCount, 0) || 0;
      const failedPostCount = parsePositiveInteger(result.failedPostCount, 0) || 0;
      const skippedDailyCapCount = parsePositiveInteger(result.skippedDailyCapCount, 0) || 0;
      const skippedSensitiveCount = parsePositiveInteger(result.skippedSensitiveCount, 0) || 0;
      results.push({
        customer: customer.name,
        searchTerm: customer.searchTerm,
        limit: parsePositiveInteger(customer.limit, 25),
        promoUrl: normalizePromoUrlValue(customer.promoUrl || 'createinfluencer.com'),
        replyStyle: customer.replyStyle || 'default',
        status: postedCount > 0 ? 'success' : failedPostCount > 0 ? 'failed_posting' : 'no_posts',
        collectedCount: result.collectedCount,
        generatedReplies: result.generatedReplies.length,
        postedCount,
        failedPostCount,
        skippedDailyCapCount,
        skippedSensitiveCount,
        outputPath: result.outputPath,
      });
    } catch (error) {
      results.push({
        customer: customer.name,
        searchTerm: customer.searchTerm,
        limit: parsePositiveInteger(customer.limit, 25),
        status: 'failed',
        error: error.message,
      });
    } finally {
      if (!page.isClosed()) {
        await page.close().catch(() => null);
      }
    }
  }

  return {
    ranAt: new Date().toISOString(),
    intervalMinutes,
    dailyPostCap,
    maxCustomersPerRun,
    configuredCustomers: Array.isArray(config.customers) ? config.customers.length : 0,
    processedCustomers: activeCustomers.length,
    results,
    configPath: X_AUTO_RUN_CONFIG_PATH,
    replyCachePath: X_REPLY_CACHE_PATH,
  };
}

async function runXSearchCollectReply(page, searchTerm, options = {}) {
  const { limit = 25, replyText = 'lol' } = options;
  const outputPath = buildXResultsPath(searchTerm);
  let replyCache = loadXReplyCache();
  const skipHandles = getRecentXReplyHandleSet(replyCache);

  const collected = await collectXSearchTweets(page, searchTerm, { limit, skipHandles });

  const result = {
    ...collected,
    replyText,
    outputPath,
    replyCachePath: X_REPLY_CACHE_PATH,
    limit,
  };

  await writeXSearchResultsJson(outputPath, result);

  for (const tweet of result.tweets) {
    if (!tweet.url) {
      tweet.replyStatus = 'failed';
      tweet.replyError = 'Missing tweet URL.';
      await writeXSearchResultsJson(outputPath, result);
      continue;
    }

    try {
      await page.goto(tweet.url, { waitUntil: 'domcontentloaded' });
      await runXReplyOnCurrentTweet(page, replyText);
      tweet.replyStatus = 'replied';
      tweet.replyError = null;
      replyCache = recordXReplyCacheEntry(replyCache, tweet.handle, {
        url: tweet.url,
        reply: replyText,
        searchTerm,
      });
      await writeXReplyCache(replyCache);
    } catch (error) {
      tweet.replyStatus = 'failed';
      tweet.replyError = error.message;
    }

    await writeXSearchResultsJson(outputPath, result);
    await new Promise((resolve) => setTimeout(resolve, 1200));
  }

  return result;
}

async function runXReplyOnCurrentTweet(page, replyText) {
  const trimmedReply = (replyText || '').trim();
  if (!trimmedReply) {
    throw new Error('Usage: x-reply <reply-text>');
  }

  await page.waitForSelector('body');
  await page.waitForFunction(
    () =>
      !!document.querySelector('[data-testid="tweetTextarea_0"]') &&
      !!document.querySelector('[data-testid="tweetButtonInline"]'),
    { timeout: 20000 }
  );

  const composerActivated = await page.evaluate(() => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const activationTargets = [
      '[data-testid="tweetTextarea_0_label"]',
      '[data-testid="tweetTextarea_0RichTextInputContainer"]',
      '[data-testid="tweetTextarea_0"]',
      '.public-DraftEditor-content[data-testid="tweetTextarea_0"]',
    ];

    for (const selector of activationTargets) {
      const target = document.querySelector(selector);
      if (!(target instanceof HTMLElement) || !isVisible(target)) continue;
      target.scrollIntoView({ block: 'center', inline: 'center' });
      target.click();
      return true;
    }

    return false;
  });

  if (!composerActivated) {
    throw new Error('Could not activate the inline X reply composer.');
  }

  const composerSelector = '[data-testid="tweetTextarea_0"]';
  await page.waitForSelector(composerSelector, { visible: true, timeout: 10000 });
  await page.waitForFunction(() => {
    const composer = document.querySelector('[data-testid="tweetTextarea_0"]');
    return composer instanceof HTMLElement;
  }, { timeout: 10000 });

  const composerFocused = await page.evaluate(() => {
    const composer = document.querySelector('[data-testid="tweetTextarea_0"]');
    if (!(composer instanceof HTMLElement)) return false;
    composer.focus();

    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(composer);
    range.collapse(false);
    selection?.removeAllRanges();
    selection?.addRange(range);

    return document.activeElement === composer;
  });

  if (!composerFocused) {
    await page.click(composerSelector, { clickCount: 1 });
  }

  await page.keyboard.down('Meta');
  await page.keyboard.press('KeyA');
  await page.keyboard.up('Meta');
  await page.keyboard.press('Backspace');
  await page.keyboard.type(trimmedReply, { delay: 20 });

  let composerText = await page.evaluate(() => {
    const composer = document.querySelector('[data-testid="tweetTextarea_0"]');
    return composer instanceof HTMLElement ? (composer.textContent || '').replace(/\s+/g, ' ').trim() : '';
  });

  const fallbackInserted = !composerText && await page.evaluate((reply) => {
    const composer = document.querySelector('[data-testid="tweetTextarea_0"]');
    if (!(composer instanceof HTMLElement)) return false;
    const currentText = (composer.textContent || '').replace(/\s+/g, ' ').trim();
    if (currentText.includes(reply.trim())) return true;

    composer.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(composer);
    range.collapse(false);
    selection?.removeAllRanges();
    selection?.addRange(range);

    composer.dispatchEvent(
      new InputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        data: reply,
        inputType: 'insertText',
      })
    );

    try {
      document.execCommand('insertText', false, reply);
    } catch (_error) {
      const textNode = document.createTextNode(reply);
      composer.replaceChildren(textNode);
    }

    composer.dispatchEvent(new InputEvent('input', { bubbles: true, data: reply, inputType: 'insertText' }));
    composer.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, trimmedReply);

  if (!composerText && !fallbackInserted) {
    throw new Error('Could not insert reply text into the X composer.');
  }

  if (!composerText) {
    composerText = await page.evaluate(() => {
      const composer = document.querySelector('[data-testid="tweetTextarea_0"]');
      return composer instanceof HTMLElement ? (composer.textContent || '').replace(/\s+/g, ' ').trim() : '';
    });
  }

  await page.waitForFunction(
    (expectedText) => {
      const composer = document.querySelector('[data-testid="tweetTextarea_0"]');
      if (!(composer instanceof HTMLElement)) return false;
      const text = (composer.textContent || '').replace(/\s+/g, ' ').trim();
      return text.includes(expectedText.trim());
    },
    { timeout: 10000 },
    trimmedReply
  );

  await page.waitForFunction(() => {
    const button = document.querySelector('[data-testid="tweetButtonInline"]');
    if (!(button instanceof HTMLButtonElement)) return false;
    const disabled =
      button.disabled ||
      button.getAttribute('aria-disabled') === 'true' ||
      button.getAttribute('data-disabled') === 'true';
    return !disabled;
  }, { timeout: 10000 });

  const submitted = await page.evaluate((expectedReply) => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const button = document.querySelector('[data-testid="tweetButtonInline"]');
    if (!(button instanceof HTMLButtonElement) || !isVisible(button)) return false;

    const disabled =
      button.disabled ||
      button.getAttribute('aria-disabled') === 'true' ||
      button.getAttribute('data-disabled') === 'true';
    if (disabled) return false;

    if (button.dataset.codexSubmitted === 'true') return false;

    const composer = document.querySelector('[data-testid="tweetTextarea_0"]');
    const composerText =
      composer instanceof HTMLElement
        ? (composer.textContent || '').replace(/\s+/g, ' ').trim()
        : '';
    if (!composerText || !composerText.includes(expectedReply.trim())) return false;

    button.scrollIntoView({ block: 'center', inline: 'center' });
    button.dataset.codexSubmitted = 'true';
    button.click();
    return true;
  }, trimmedReply);

  if (!submitted) {
    throw new Error('Could not click the inline X reply button.');
  }

  await new Promise((resolve) => setTimeout(resolve, 1500));

  return {
    replyText: trimmedReply,
    url: page.url(),
  };
}

async function runXReplyComposeTest(page, replyText) {
  const trimmedReply = (replyText || '').trim();
  if (!trimmedReply) {
    throw new Error('Usage: x-reply-compose-test <text>');
  }

  await page.goto(X_REPLY_TEST_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('body');
  await new Promise((resolve) => setTimeout(resolve, 4000));

  await page.evaluate(() => {
    window.scrollTo({ top: 0, behavior: 'auto' });
  });
  await new Promise((resolve) => setTimeout(resolve, 1000));
  await page.evaluate(() => {
    window.scrollBy({ top: Math.round(window.innerHeight * 0.6), behavior: 'auto' });
  });
  await new Promise((resolve) => setTimeout(resolve, 1500));

  await page.waitForFunction(
    () =>
      !!document.querySelector('[data-testid="tweetTextarea_0_label"]') ||
      !!document.querySelector('[data-testid="tweetTextarea_0RichTextInputContainer"]') ||
      !!document.querySelector('[data-testid="tweetTextarea_0"]') ||
      Array.from(document.querySelectorAll('[role="textbox"]')).some((el) =>
        (el.getAttribute('aria-label') || '').toLowerCase().includes('post text')
      ) ||
      document.body.innerText.includes('Post your reply'),
    { timeout: 30000 }
  );
  await new Promise((resolve) => setTimeout(resolve, 1500));

  const clickAttempt = await page.evaluate(() => {
    const isProbablyVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      return true;
    };

    const tryClick = (element, label) => {
      if (!(element instanceof HTMLElement)) return null;
      element.scrollIntoView({ block: 'center', inline: 'center' });

      const clickable =
        element.closest(
          '[data-testid="tweetTextarea_0_label"], [data-testid="tweetTextarea_0RichTextInputContainer"], [role="textbox"], div, section'
        ) || element;

      if (!(clickable instanceof HTMLElement)) return null;

      clickable.click();
      return label;
    };

    const selectors = [
      '[data-testid="tweetTextarea_0_label"]',
      '[data-testid="tweetTextarea_0RichTextInputContainer"]',
      '[data-testid="tweetTextarea_0"]',
      '[role="textbox"][data-testid="tweetTextarea_0"]',
      '[role="textbox"][aria-label="Post text"]',
    ];

    for (const selector of selectors) {
      const element = document.querySelector(selector);
      if (!(element instanceof HTMLElement)) continue;
      if (!isProbablyVisible(element)) continue;
      const clickedLabel = tryClick(element, selector);
      if (clickedLabel) return { clickedSelector: clickedLabel, diagnostics: null };
    }

    const placeholder = Array.from(document.querySelectorAll('*')).find((element) => {
      if (!(element instanceof HTMLElement)) return false;
      return (element.textContent || '').trim() === 'Post your reply';
    });

    if (placeholder instanceof HTMLElement) {
      const clickedLabel = tryClick(placeholder, 'text:Post your reply');
      if (clickedLabel) return { clickedSelector: clickedLabel, diagnostics: null };
    }

    return {
      clickedSelector: null,
      diagnostics: {
        hasLabel: !!document.querySelector('[data-testid="tweetTextarea_0_label"]'),
        hasContainer: !!document.querySelector('[data-testid="tweetTextarea_0RichTextInputContainer"]'),
        hasTextarea: !!document.querySelector('[data-testid="tweetTextarea_0"]'),
        hasPostTextRole: !!document.querySelector('[role="textbox"][aria-label="Post text"]'),
        hasPlaceholderText: document.body.innerText.includes('Post your reply'),
        currentUrl: window.location.href,
      },
    };
  });

  if (!clickAttempt.clickedSelector) {
    throw new Error(
      `Could not click the X reply composer test target. Diagnostics: ${JSON.stringify(clickAttempt.diagnostics)}`
    );
  }

  await new Promise((resolve) => setTimeout(resolve, 2000));

  const focused = await page.evaluate(() => {
    const composer = document.querySelector('[data-testid="tweetTextarea_0"]');
    if (!(composer instanceof HTMLElement)) return false;
    composer.focus();

    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(composer);
    range.collapse(false);
    selection?.removeAllRanges();
    selection?.addRange(range);

    return document.activeElement === composer;
  });

  if (!focused) {
    await page.click('[data-testid="tweetTextarea_0"]', { clickCount: 1 });
  }

  await new Promise((resolve) => setTimeout(resolve, 1500));
  await page.keyboard.type(trimmedReply, { delay: 120 });
  await new Promise((resolve) => setTimeout(resolve, 2000));

  let composerText = await page.evaluate(() => {
    const composer = document.querySelector('[data-testid="tweetTextarea_0"]');
    return composer instanceof HTMLElement ? (composer.textContent || '').replace(/\s+/g, ' ').trim() : '';
  });

  if (!composerText) {
    await page.evaluate((reply) => {
      const composer = document.querySelector('[data-testid="tweetTextarea_0"]');
      if (!(composer instanceof HTMLElement)) return false;

      composer.focus();

      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(composer);
      range.collapse(false);
      selection?.removeAllRanges();
      selection?.addRange(range);

      try {
        document.execCommand('insertText', false, reply);
      } catch (_error) {
        const textNode = document.createTextNode(reply);
        composer.replaceChildren(textNode);
      }

      composer.dispatchEvent(
        new InputEvent('beforeinput', {
          bubbles: true,
          cancelable: true,
          data: reply,
          inputType: 'insertText',
        })
      );
      composer.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          data: reply,
          inputType: 'insertText',
        })
      );
      composer.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }, trimmedReply);

    await new Promise((resolve) => setTimeout(resolve, 1500));

    composerText = await page.evaluate(() => {
      const composer = document.querySelector('[data-testid="tweetTextarea_0"]');
      return composer instanceof HTMLElement ? (composer.textContent || '').replace(/\s+/g, ' ').trim() : '';
    });
  }

  const composerState = await page.evaluate(() => {
    const composer = document.querySelector('[data-testid="tweetTextarea_0"]');
    const button = document.querySelector('[data-testid="tweetButtonInline"]');
    return {
      activeElementTestId:
        document.activeElement instanceof HTMLElement
          ? document.activeElement.getAttribute('data-testid')
          : null,
      composerText:
        composer instanceof HTMLElement
          ? (composer.textContent || '').replace(/\s+/g, ' ').trim()
          : null,
      replyButtonDisabled:
        button instanceof HTMLButtonElement
          ? (
              button.disabled ||
              button.getAttribute('aria-disabled') === 'true' ||
              button.getAttribute('data-disabled') === 'true'
            )
          : null,
    };
  });

  await new Promise((resolve) => setTimeout(resolve, 1500));

  const replyClicked = await page.evaluate((expectedReply) => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const button = document.querySelector('[data-testid="tweetButtonInline"]');
    if (!(button instanceof HTMLButtonElement) || !isVisible(button)) return false;

    const disabled =
      button.disabled ||
      button.getAttribute('aria-disabled') === 'true' ||
      button.getAttribute('data-disabled') === 'true';
    if (disabled) return false;

    if (button.dataset.codexSubmitted === 'true') return false;

    const composer = document.querySelector('[data-testid="tweetTextarea_0"]');
    const composerText =
      composer instanceof HTMLElement
        ? (composer.textContent || '').replace(/\s+/g, ' ').trim()
        : '';
    if (!composerText || !composerText.includes(expectedReply.trim())) return false;

    button.scrollIntoView({ block: 'center', inline: 'center' });
    button.dataset.codexSubmitted = 'true';
    button.click();
    return true;
  }, trimmedReply);

  await new Promise((resolve) => setTimeout(resolve, 2500));

  const postClickState = await page.evaluate(() => {
    const composer = document.querySelector('[data-testid="tweetTextarea_0"]');
    const button = document.querySelector('[data-testid="tweetButtonInline"]');
    return {
      composerTextAfterClick:
        composer instanceof HTMLElement
          ? (composer.textContent || '').replace(/\s+/g, ' ').trim()
          : null,
      replyButtonDisabledAfterClick:
        button instanceof HTMLButtonElement
          ? (
              button.disabled ||
              button.getAttribute('aria-disabled') === 'true' ||
              button.getAttribute('data-disabled') === 'true'
            )
          : null,
    };
  });

  return {
    url: page.url(),
    clickedSelector: clickAttempt.clickedSelector,
    focused,
    typedText: trimmedReply,
    replyClicked,
    ...composerState,
    ...postClickState,
  };
}

async function extractGoogleLocalResultsFromPage(page) {
  return page.evaluate(() => {
    const cleanText = (value) => (value || '').replace(/\s+/g, ' ').trim();
    const absolutize = (href) => {
      if (!href) return null;
      try {
        return new URL(href, window.location.origin).toString();
      } catch (_error) {
        return href;
      }
    };

    const parseRating = (card) => {
      const ratingWrap = card.querySelector('.Y0A0hc');
      if (!(ratingWrap instanceof HTMLElement)) return { rating: null, reviews: null };

      const ratingText =
        cleanText(ratingWrap.querySelector('.yi40Hd')?.textContent) ||
        cleanText(ratingWrap.getAttribute('aria-label')?.match(/Rated ([0-9.]+)/)?.[1]);
      const reviewsText = cleanText(ratingWrap.querySelector('.RDApEe')?.textContent);

      return {
        rating: ratingText || null,
        reviews: reviewsText || null,
      };
    };

    const parseMainLines = (card) => {
      const details = card.querySelector('.rllt__details');
      if (!(details instanceof HTMLElement)) return [];

      return Array.from(details.children)
        .map((node) => cleanText(node.textContent))
        .filter(Boolean);
    };

    const results = Array.from(document.querySelectorAll('div[jscontroller="AtSb"]')).map((card) => {
      const name =
        cleanText(card.querySelector('.OSrXXb')?.textContent) ||
        cleanText(card.querySelector('.dbg0pd')?.textContent);
      const sponsored =
        cleanText(card.querySelector('.gghBu')?.textContent).toLowerCase() === 'sponsored';
      const { rating, reviews } = parseRating(card);
      const lines = parseMainLines(card);
      const websiteLink = Array.from(card.querySelectorAll('a')).find((anchor) =>
        cleanText(anchor.textContent).toLowerCase().includes('website')
      );
      const directionsLink = Array.from(card.querySelectorAll('a')).find((anchor) =>
        cleanText(anchor.textContent).toLowerCase().includes('directions')
      );
      const phoneLine = lines.find((line) => /\(\d{3}\)\s*\d{3}-\d{4}/.test(line)) || '';
      const phoneMatch = phoneLine.match(/\(\d{3}\)\s*\d{3}-\d{4}/);

      return {
        name: name || null,
        sponsored,
        rating,
        reviews,
        category: lines[1]?.split('·').pop()?.trim() || null,
        address:
          lines.find(
            (line) =>
              /\d/.test(line) &&
              !line.includes('(') &&
              !line.includes('years in business')
          ) || null,
        status: lines.find((line) => /open|closed|closes|opens/i.test(line)) || null,
        phone: phoneMatch ? phoneMatch[0] : null,
        snippet:
          cleanText(card.querySelector('.uDyWh')?.textContent) ||
          cleanText(card.querySelector('.pxqAo')?.textContent) ||
          null,
        website: absolutize(websiteLink?.getAttribute('href') || websiteLink?.href || null),
        directions: absolutize(
          directionsLink?.getAttribute('data-url') ||
            directionsLink?.getAttribute('href') ||
            directionsLink?.href ||
            null
        ),
      };
    }).filter((item) => item.name);

    const nextLink = document.querySelector('#pnnext');

    return {
      results,
      nextUrl:
        nextLink instanceof HTMLAnchorElement
          ? absolutize(nextLink.getAttribute('href') || nextLink.href || null)
          : null,
    };
  });
}

async function runGoogleLocalSearch(page, query) {
  if (!query) {
    throw new Error('Usage: google-local <query>');
  }

  const searchUrl = buildGoogleLocalSearchUrl(query);
  const maxPages = 20;
  const allResults = [];
  const seenKeys = new Set();
  const visitedUrls = new Set();

  let nextUrl = searchUrl;
  let pageCount = 0;

  while (nextUrl && pageCount < maxPages && !visitedUrls.has(nextUrl)) {
    visitedUrls.add(nextUrl);
    await page.goto(nextUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('body');

    await page.waitForFunction(() => {
      return document.querySelectorAll('div[jscontroller="AtSb"]').length > 0;
    }, { timeout: 30000 });

    const pageData = await extractGoogleLocalResultsFromPage(page);

    for (const result of pageData.results) {
      const dedupeKey = [
        result.name || '',
        result.phone || '',
        result.address || '',
      ].join('|').toLowerCase();

      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      allResults.push({
        ...result,
        page: pageCount + 1,
      });
    }

    nextUrl = pageData.nextUrl;
    pageCount += 1;
  }

  const payload = {
    query,
    searchUrl,
    pagesVisited: pageCount,
    results: allResults,
  };

  const outputPath = buildGoogleLocalResultsPath(query);
  await writeFile(outputPath, JSON.stringify(payload, null, 2), 'utf8');

  return {
    ...payload,
    outputPath,
  };
}

async function runGoogleLocal(browser, query) {
  const page = await browser.newPage();

  try {
    return await runGoogleLocalSearch(page, query);
  } finally {
    await page.close().catch(() => {});
  }
}

async function runUploadToTikTok(page, filePath) {
  if (!filePath) {
    throw new Error('Usage: uploadtotiktok <file-path>');
  }

  await page.goto('https://www.tiktok.com/tiktokstudio/upload?from=webapp', {
    waitUntil: 'domcontentloaded',
  });

  await page.waitForSelector('body');
  await page.waitForFunction(() => {
    const uploadContainer = document.querySelector('[data-e2e="select_video_container"]');
    const uploadButton = document.querySelector('[data-e2e="select_video_button"]');
    const fileInput = document.querySelector('input[type="file"][accept*="video"]');
    return !!(uploadContainer || uploadButton || fileInput);
  }, { timeout: 30000 });

  await runUploadVideo(page, filePath);
}

async function runUploadToImgur(page, filePath, title = 'Free Video Sample') {
  if (!filePath) {
    throw new Error('Usage: uploadtoimgur <file-path>');
  }

  const resolvedPath = path.resolve(filePath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`File does not exist: ${resolvedPath}`);
  }

  await page.goto('https://imgur.com/upload', {
    waitUntil: 'domcontentloaded',
  });

  await page.waitForSelector('body');
  await page.waitForFunction(() => {
    const pickerLabel = document.querySelector('label.PopUpActions-filePicker[for="file-input"]');
    const fileInput = document.querySelector('input#file-input[type="file"]');
    return !!(pickerLabel || fileInput);
  }, { timeout: 30000 });

  const inputHandle = await page.$('input#file-input[type="file"]');
  if (!inputHandle) {
    throw new Error('Could not find Imgur file input.');
  }

  await inputHandle.uploadFile(resolvedPath);

  await page.waitForFunction(() => {
    const dialog = document.querySelector('.Dialog.CommonUploadDialog.DisableAudioDialog');
    if (!dialog) return false;
    const keepButton = dialog.querySelector('button.DisableAudioDialog-keep');
    return keepButton instanceof HTMLButtonElement;
  }, { timeout: 15000 }).catch(() => null);

  const clickedKeepAudio = await page.evaluate(() => {
    const dialog = document.querySelector('.Dialog.CommonUploadDialog.DisableAudioDialog');
    if (!(dialog instanceof HTMLElement)) return false;
    const keepButton = dialog.querySelector('button.DisableAudioDialog-keep');
    if (!(keepButton instanceof HTMLButtonElement)) return false;
    keepButton.scrollIntoView({ block: 'center', inline: 'center' });
    keepButton.click();
    return true;
  });

  if (!clickedKeepAudio) {
    await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('button'));
      const match = buttons.find((button) => {
        if (!(button instanceof HTMLButtonElement)) return false;
        const text = (button.textContent || '').trim().toLowerCase();
        return text.includes('keep the audio');
      });
      if (match instanceof HTMLButtonElement) {
        match.scrollIntoView({ block: 'center', inline: 'center' });
        match.click();
      }
    });
  }

  await page.waitForFunction(() => {
    const loadingIndicators = Array.from(document.querySelectorAll('[role="progressbar"], progress'));
    const hasProgress = loadingIndicators.length > 0;
    const editorSignals = [
      document.querySelector('[data-testid="title-editor"]'),
      document.querySelector('.UploadPost-editable[contenteditable="true"]'),
      document.querySelector('.PostShare-copyLink--input'),
      document.querySelector('textarea'),
      document.querySelector('[contenteditable="true"]'),
      document.querySelector('button[aria-label*="Post"], button[aria-label*="Share"]'),
    ].some(Boolean);
    return editorSignals || hasProgress;
  }, { timeout: 30000 }).catch(() => null);

  await page.waitForFunction(() => {
    const title = document.querySelector('.UploadPost-editable[contenteditable="true"]');
    return title instanceof HTMLElement;
  }, { timeout: 60000 });

  await page.evaluate(() => {
    const title = document.querySelector('.UploadPost-editable[contenteditable="true"]');
    if (!(title instanceof HTMLElement)) return false;
    title.scrollIntoView({ block: 'center', inline: 'center' });
    title.focus();
    return true;
  });

  await page.keyboard.down('Meta');
  await page.keyboard.press('KeyA');
  await page.keyboard.up('Meta');
  await page.keyboard.press('Backspace');
  const finalTitle = String(title || '').trim() || 'Free Video Sample';
  await page.keyboard.type(finalTitle, { delay: 12 });

  await page.waitForFunction((expectedTitle) => {
    const title = document.querySelector('.UploadPost-editable[contenteditable="true"]');
    const text = (title?.textContent || '').trim();
    return text === expectedTitle;
  }, { timeout: 10000 }, finalTitle).catch(() => null);

  await page.waitForFunction(() => {
    const shareInput = document.querySelector('.PostShare-copyLink--input');
    if (!(shareInput instanceof HTMLInputElement)) return false;
    const value = (shareInput.value || '').trim();
    return value.startsWith('https://imgur.com/');
  }, { timeout: 120000 });

  const shareLink = await page.evaluate(() => {
    const shareInput = document.querySelector('.PostShare-copyLink--input');
    if (!(shareInput instanceof HTMLInputElement)) return null;
    return (shareInput.value || '').trim() || null;
  });

  if (!shareLink) {
    throw new Error('Imgur upload completed, but no share link was found.');
  }

  return {
    title: finalTitle,
    shareLink,
  };
}

async function runTikTokCaptionAndPost(page, description) {
  if (!description) {
    throw new Error('Usage: uploadtotiktok <file-path> --desc <text>');
  }

  await page.waitForFunction(() => {
    const editor = document.querySelector('.caption-editor [contenteditable="true"]');
    const postButton = document.querySelector('[data-e2e="post_video_button"]');
    return !!(editor && postButton);
  }, { timeout: 120000 });

  await page.evaluate(() => {
    const editor = document.querySelector('.caption-editor [contenteditable="true"]');
    if (!(editor instanceof HTMLElement)) return false;
    editor.scrollIntoView({ block: 'center', inline: 'center' });
    editor.click();
    return true;
  });

  await page.evaluate(() => {
    const editor = document.querySelector('.caption-editor [contenteditable="true"]');
    if (!(editor instanceof HTMLElement)) return false;
    editor.innerHTML = '';
    editor.dispatchEvent(new InputEvent('input', {
      bubbles: true,
      inputType: 'deleteContentBackward',
      data: null,
    }));
    return true;
  });

  await page.keyboard.down('Meta');
  await page.keyboard.press('KeyA');
  await page.keyboard.up('Meta');
  await page.keyboard.press('Backspace');
  await page.keyboard.type(description, { delay: 12 });

  await page.waitForFunction((expected) => {
    const editor = document.querySelector('.caption-editor [contenteditable="true"]');
    if (!(editor instanceof HTMLElement)) return false;
    const text = (editor.innerText || editor.textContent || '').trim();
    return text.includes(expected.trim());
  }, { timeout: 10000 }, description);

  await new Promise((resolve) => setTimeout(resolve, 90000));

  await page.waitForFunction(() => {
    const button = document.querySelector('[data-e2e="post_video_button"]');
    if (!(button instanceof HTMLButtonElement)) return false;
    const disabled =
      button.disabled ||
      button.getAttribute('aria-disabled') === 'true' ||
      button.getAttribute('data-disabled') === 'true';
    return !disabled;
  }, { timeout: 30000 });

  await page.evaluate(() => {
    const button = document.querySelector('[data-e2e="post_video_button"]');
    if (!(button instanceof HTMLElement)) return false;
    button.scrollIntoView({ block: 'center', inline: 'center' });
    button.click();
    return true;
  });
}

async function run() {
  console.log(`Connecting to Chrome at ${DEFAULT_BROWSER_URL} ...`);

  const browser = await connectBrowser();

  console.log('Connected. Type "help" for commands.');

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: 'chrome> ',
  });

  let currentPage = await ensurePage(browser, null);
  let commandInProgress = false;
  const autoRunState = {
    timer: null,
    running: false,
    currentRunPromise: null,
    maxCustomersPerRun: null,
    intervalMinutes: null,
    dailyPostCap: null,
    lastStartedAt: null,
    lastRunSummary: null,
  };

  const runAutoRunCycleWithLogging = async () => {
    if (autoRunState.running) {
      console.log('Hourly auto-run is still busy. Skipping this tick.');
      return autoRunState.lastRunSummary;
    }

    autoRunState.running = true;
    autoRunState.currentRunPromise = (async () => {
      const summary = await runXAutoRunCycle(browser, {
        maxCustomersPerRun: autoRunState.maxCustomersPerRun,
        intervalMinutes: autoRunState.intervalMinutes,
        dailyPostCap: autoRunState.dailyPostCap,
      });
      autoRunState.lastRunSummary = summary;
      console.log(`Auto-run finished at ${summary.ranAt}. Processed ${summary.processedCustomers} customer(s).`);
      console.log(JSON.stringify(summary, null, 2));
      return summary;
    })();

    try {
      return await autoRunState.currentRunPromise;
    } finally {
      autoRunState.running = false;
      autoRunState.currentRunPromise = null;
      rl.prompt();
    }
  };

  rl.prompt();

  rl.on('line', async (line) => {
    if (commandInProgress || autoRunState.running) {
      console.log('Another command is still running. Wait for it to finish.');
      rl.prompt();
      return;
    }

    const { cmd, args } = parseCommand(line);
    commandInProgress = true;

    try {
      currentPage = await ensurePage(browser, currentPage);

      switch (cmd) {
        case 'help':
          printHelp();
          break;
        case 'tabs': {
          const result = await listTabs(browser, currentPage);
          currentPage = result.currentPage;
          break;
        }
        case 'use': {
          const index = Number(args[0]);
          const pages = await browser.pages();
          if (!Number.isInteger(index) || index < 0 || index >= pages.length) {
            console.log('Invalid index.');
            break;
          }
          currentPage = pages[index];
          await currentPage.bringToFront();
          console.log(`Using tab [${index}] ${currentPage.url()}`);
          break;
        }
        case 'goto': {
          if (!currentPage) {
            console.log('No current tab. Use "new <url>" or "tabs" first.');
            break;
          }
          const url = args[0];
          if (!url) {
            console.log('Usage: goto <url>');
            break;
          }
          await currentPage.goto(url, { waitUntil: 'domcontentloaded' });
          console.log(`Navigated to ${currentPage.url()}`);
          break;
        }
        case 'x-search-click': {
          const { searchTerm, limit } = parseXSearchClickArgs(args);
          currentPage = currentPage || await browser.newPage();
          await currentPage.bringToFront();
          const result = await runXSearchClickTweets(currentPage, searchTerm, { limit });
          console.log(`X search loaded: ${result.searchUrl}`);
          console.log(`Clicked ${result.clickedCount} tweet(s) from unique handles.`);
          console.log(JSON.stringify(result, null, 2));
          break;
        }
        case 'x-search-collect-reply': {
          const { searchTerm, limit } = parseXSearchClickArgs(args);
          currentPage = currentPage || await browser.newPage();
          await currentPage.bringToFront();
          const result = await runXSearchCollectReply(currentPage, searchTerm, {
            limit,
            replyText: 'lol',
          });
          console.log(`X search loaded: ${result.searchUrl}`);
          console.log(`Saved File: ${result.outputPath}`);
          console.log(`Collected ${result.collectedCount} unique tweet(s).`);
          console.log(JSON.stringify(result, null, 2));
          break;
        }
        case 'x-search-generate-replies': {
          const { searchTerm, limit, promoUrl, replyStyle } = parseXSearchClickArgs(args);
          currentPage = currentPage || await browser.newPage();
          await currentPage.bringToFront();
          const result = await runXSearchGenerateReplies(browser, currentPage, searchTerm, {
            limit,
            promoUrl,
            replyStyle,
          });
          console.log(`X search loaded: ${result.searchUrl}`);
          console.log(`Saved File: ${result.outputPath}`);
          console.log(`Collected ${result.collectedCount} unique tweet(s).`);
          console.log(`Generated ${result.generatedReplies.length} ChatGPT reply item(s).`);
          console.log(JSON.stringify(result, null, 2));
          break;
        }
        case 'x-search-builder-advice': {
          const { searchTerm, limit } = parseXSearchClickArgs(args);
          currentPage = currentPage || await browser.newPage();
          await currentPage.bringToFront();
          const result = await runXSearchGenerateReplies(browser, currentPage, searchTerm, {
            limit,
            replyStyle: 'builder-advice',
          });
          console.log(`X search loaded: ${result.searchUrl}`);
          console.log(`Saved File: ${result.outputPath}`);
          console.log(`Collected ${result.collectedCount} unique tweet(s).`);
          console.log(`Generated ${result.generatedReplies.length} builder advice reply item(s).`);
          console.log(JSON.stringify(result, null, 2));
          break;
        }
        case 'x-auto-set': {
          const { customerName, searchTerm, limit, promoUrl, replyStyle } = parseXAutoSetArgs(args);
          const nextConfig = upsertXAutoRunCustomer(loadXAutoRunConfig(), {
            name: customerName,
            searchTerm,
            limit,
            promoUrl,
            replyStyle,
            active: true,
          });
          await writeXAutoRunConfig(nextConfig);
          console.log(JSON.stringify({
            status: 'saved',
            customer: customerName,
            searchTerm,
            limit,
            promoUrl: replyStyle === 'builder-advice'
              ? promoUrl
                ? normalizePromoUrlValue(promoUrl)
                : null
              : normalizePromoUrlValue(promoUrl || 'createinfluencer.com'),
            replyStyle: replyStyle || 'default',
            configPath: X_AUTO_RUN_CONFIG_PATH,
          }, null, 2));
          break;
        }
        case 'x-auto-remove': {
          const customerName = args.join(' ').trim();
          if (!customerName) {
            console.log('Usage: x-auto-remove <customer>');
            break;
          }
          const nextConfig = removeXAutoRunCustomer(loadXAutoRunConfig(), customerName);
          await writeXAutoRunConfig(nextConfig);
          console.log(JSON.stringify({
            status: 'removed',
            customer: customerName,
            remainingCustomers: nextConfig.customers.length,
            configPath: X_AUTO_RUN_CONFIG_PATH,
          }, null, 2));
          break;
        }
        case 'x-auto-list': {
          const config = loadXAutoRunConfig();
          console.log(JSON.stringify({
            intervalMinutes: config.intervalMinutes,
            dailyPostCap: config.dailyPostCap,
            maxCustomersPerRun: config.maxCustomersPerRun,
            customerCount: config.customers.length,
            customers: config.customers,
            configPath: X_AUTO_RUN_CONFIG_PATH,
            dailyStatsPath: X_DAILY_STATS_PATH,
          }, null, 2));
          break;
        }
        case 'x-auto-settings': {
          const currentConfig = loadXAutoRunConfig();
          const { maxCustomersPerRun, intervalMinutes, dailyPostCap } = parseXAutoSettingsArgs(args);
          if (!maxCustomersPerRun && !intervalMinutes && !dailyPostCap) {
            console.log(JSON.stringify({
              intervalMinutes: currentConfig.intervalMinutes,
              dailyPostCap: currentConfig.dailyPostCap,
              maxCustomersPerRun: currentConfig.maxCustomersPerRun,
              configPath: X_AUTO_RUN_CONFIG_PATH,
              dailyStatsPath: X_DAILY_STATS_PATH,
            }, null, 2));
            break;
          }
          const nextConfig = {
            ...currentConfig,
            intervalMinutes:
              intervalMinutes ||
              parsePositiveInteger(currentConfig.intervalMinutes, X_AUTO_RUN_DEFAULT_INTERVAL_MINUTES),
            dailyPostCap:
              dailyPostCap ||
              parsePositiveInteger(currentConfig.dailyPostCap, X_AUTO_RUN_DEFAULT_DAILY_POST_CAP),
            maxCustomersPerRun:
              maxCustomersPerRun ||
              parsePositiveInteger(currentConfig.maxCustomersPerRun, X_AUTO_RUN_DEFAULT_MAX_CUSTOMERS),
          };
          await writeXAutoRunConfig(nextConfig);
          console.log(JSON.stringify({
            status: 'saved',
            intervalMinutes: nextConfig.intervalMinutes,
            dailyPostCap: nextConfig.dailyPostCap,
            maxCustomersPerRun: nextConfig.maxCustomersPerRun,
            configPath: X_AUTO_RUN_CONFIG_PATH,
            dailyStatsPath: X_DAILY_STATS_PATH,
          }, null, 2));
          break;
        }
        case 'x-auto-start': {
          const config = loadXAutoRunConfig();
          const { maxCustomersPerRun, intervalMinutes, dailyPostCap } = parseXAutoSettingsArgs(args);
          if (autoRunState.timer) {
            console.log('Auto-run is already active.');
            break;
          }
          autoRunState.maxCustomersPerRun =
            maxCustomersPerRun ||
            parsePositiveInteger(config.maxCustomersPerRun, X_AUTO_RUN_DEFAULT_MAX_CUSTOMERS);
          autoRunState.intervalMinutes =
            intervalMinutes ||
            parsePositiveInteger(config.intervalMinutes, X_AUTO_RUN_DEFAULT_INTERVAL_MINUTES);
          autoRunState.dailyPostCap =
            dailyPostCap ||
            parsePositiveInteger(config.dailyPostCap, X_AUTO_RUN_DEFAULT_DAILY_POST_CAP);
          autoRunState.lastStartedAt = new Date().toISOString();
          autoRunState.timer = setInterval(() => {
            runAutoRunCycleWithLogging().catch((error) => {
              console.error('Auto-run failed:', error.message);
            });
          }, autoRunState.intervalMinutes * 60 * 1000);
          console.log(`Auto-run started. Interval: ${autoRunState.intervalMinutes} minutes. Max customers per run: ${autoRunState.maxCustomersPerRun}. Daily cap: ${autoRunState.dailyPostCap}.`);
          await runAutoRunCycleWithLogging();
          break;
        }
        case 'x-auto-stop': {
          if (autoRunState.timer) {
            clearInterval(autoRunState.timer);
            autoRunState.timer = null;
          }
          autoRunState.intervalMinutes = null;
          autoRunState.dailyPostCap = null;
          autoRunState.maxCustomersPerRun = null;
          console.log('Auto-run stopped.');
          break;
        }
        case 'x-auto-status': {
          const config = loadXAutoRunConfig();
          console.log(JSON.stringify({
            active: !!autoRunState.timer,
            intervalMinutes:
              autoRunState.intervalMinutes ||
              parsePositiveInteger(config.intervalMinutes, X_AUTO_RUN_DEFAULT_INTERVAL_MINUTES),
            dailyPostCap:
              autoRunState.dailyPostCap ||
              parsePositiveInteger(config.dailyPostCap, X_AUTO_RUN_DEFAULT_DAILY_POST_CAP),
            maxCustomersPerRun:
              autoRunState.maxCustomersPerRun ||
              parsePositiveInteger(config.maxCustomersPerRun, X_AUTO_RUN_DEFAULT_MAX_CUSTOMERS),
            configuredCustomers: config.customers.length,
            lastStartedAt: autoRunState.lastStartedAt,
            lastRunSummary: autoRunState.lastRunSummary,
            configPath: X_AUTO_RUN_CONFIG_PATH,
            replyCachePath: X_REPLY_CACHE_PATH,
            dailyStatsPath: X_DAILY_STATS_PATH,
          }, null, 2));
          break;
        }
        case 'x-reply-compose-test': {
          const replyText = args.join(' ').trim();
          if (!replyText) {
            console.log('Usage: x-reply-compose-test <text>');
            break;
          }
          currentPage = currentPage || await browser.newPage();
          await currentPage.bringToFront();
          const result = await runXReplyComposeTest(currentPage, replyText);
          console.log(JSON.stringify(result, null, 2));
          break;
        }
        case 'click': {
          if (!currentPage) {
            console.log('No current tab.');
            break;
          }
          const selector = args.join(' ');
          if (!selector) {
            console.log('Usage: click <selector>');
            break;
          }
          await currentPage.click(selector);
          console.log(`Clicked ${selector}`);
          break;
        }
        case 'type': {
          if (!currentPage) {
            console.log('No current tab.');
            break;
          }
          const selector = args[0];
          const text = args.slice(1).join(' ');
          if (!selector || !text) {
            console.log('Usage: type <selector> <text>');
            break;
          }
          await currentPage.click(selector, { clickCount: 3 });
          await currentPage.type(selector, text);
          console.log(`Typed into ${selector}`);
          break;
        }
        case 'sora': {
          if (!currentPage) {
            console.log('No current tab.');
            break;
          }
          const promptText = args.join(' ').trim();
          if (!promptText) {
            console.log('Usage: sora <prompt>');
            break;
          }
          await runSoraPrompt(currentPage, promptText);
          console.log('Sora prompt submitted.');
          break;
        }
        case 'chatgpt': {
          const promptText = args.join(' ').trim();
          if (!promptText) {
            console.log('Usage: chatgpt <prompt>');
            break;
          }
          currentPage = await browser.newPage();
          await currentPage.bringToFront();
          const responseText = await runChatGPTPrompt(currentPage, promptText);
          const responsePayload = normalizeChatGPTPayload(responseText);
          console.log('ChatGPT prompt submitted.');
          if (responsePayload.rawText) {
            console.log(`Raw Response: ${responsePayload.rawText}`);
          }
          if (Object.keys(responsePayload.parsed).length > 0) {
            console.log(`JSON: ${JSON.stringify(responsePayload.parsed)}`);
          }
          if (responsePayload.soraPrompt) {
            console.log(`Sora Prompt: ${responsePayload.soraPrompt}`);
          }
          if (responsePayload.videoDescription) {
            console.log(`Video Description: ${responsePayload.videoDescription}`);
          }
          break;
        }
        case 'chatgpt-to-sora': {
          const promptText = args.join(' ').trim();
          if (!promptText) {
            console.log('Usage: chatgpt-to-sora <prompt>');
            break;
          }
          const responsePayload = await runChatGPTToSora(browser, promptText);
          console.log('ChatGPT response submitted to Sora.');
          if (Object.keys(responsePayload.parsed).length > 0) {
            console.log(`JSON: ${JSON.stringify(responsePayload.parsed)}`);
          }
          console.log(`Sora Prompt: ${responsePayload.soraPrompt}`);
          if (responsePayload.videoDescription) {
            console.log(`Video Description: ${responsePayload.videoDescription}`);
          }
          break;
        }
        case 'chatgpt-sora-publish': {
          const promptText = args.join(' ').trim();
          if (!promptText) {
            console.log('Usage: chatgpt-sora-publish <prompt>');
            break;
          }
          const result = await runChatGPTSoraPublish(browser, promptText);
          console.log(
            'ChatGPT response submitted to Sora, posted, copied profile link, and opened watermark removal.'
          );
          if (result.chatgptJson && Object.keys(result.chatgptJson).length > 0) {
            console.log(`JSON: ${JSON.stringify(result.chatgptJson)}`);
          }
          console.log(`Sora Prompt: ${result.soraPrompt}`);
          if (result.videoDescription) {
            console.log(`Video Description: ${result.videoDescription}`);
          }
          if (result.copiedLink) {
            console.log(`Copied URL: ${result.copiedLink}`);
          } else {
            console.log('Copied URL not readable from clipboard; copy likely succeeded in browser.');
          }
          break;
        }
        case 'chatgpt-sora-long': {
          let promptText;
          let clipCount;
          try {
            const parsed = parseClipCountOption(args);
            promptText = parsed.promptText;
            clipCount = parsed.clipCount;
          } catch (error) {
            console.log(error.message);
            break;
          }
          if (!promptText) {
            console.log('Usage: chatgpt-sora-long <prompt> [--clips N]');
            break;
          }
          const result = await runChatGPTSoraLong(browser, promptText, { clipCount });
          console.log('ChatGPT returned long-form clip prompts, built clips in Sora, posted the final video, and downloaded the watermark-free file.');
          if (result.chatgptJson && Object.keys(result.chatgptJson).length > 0) {
            console.log(`JSON: ${JSON.stringify(result.chatgptJson)}`);
          }
          console.log(`Clip Count: ${result.clipCount}`);
          result.clips.forEach((clip, index) => {
            console.log(`Clip ${index + 1}: ${clip}`);
          });
          if (result.videoDescription) {
            console.log(`Video Description: ${result.videoDescription}`);
          }
          if (result.copiedLink) {
            console.log(`Copied URL: ${result.copiedLink}`);
          }
          if (result.downloadedVideoPath) {
            console.log(`Downloaded Video Path: ${result.downloadedVideoPath}`);
          }
          if (result.downloadedVideoUrl) {
            console.log(`Downloaded Video URL: ${result.downloadedVideoUrl}`);
          }
          break;
        }
        case 'sora-publish-test': {
          const result = await runSoraPublishTest(browser);
          console.log('Sora draft posted, profile link copied, and watermark removal opened.');
          if (result.copiedLink) {
            console.log(`Copied URL: ${result.copiedLink}`);
          } else {
            console.log('Copied URL not readable from clipboard; copy likely succeeded in browser.');
          }
          break;
        }
        case 'sora-profile-first': {
          if (!currentPage) {
            console.log('No current tab.');
            break;
          }
          const copiedLink = await runSoraProfileFirstVideo(currentPage);
          console.log('Opened first Sora profile video and clicked copy link.');
          if (copiedLink) {
            console.log(`Copied URL: ${copiedLink}`);
          } else {
            console.log('Copied URL not readable from clipboard; copy likely succeeded in browser.');
          }
          break;
        }
        case 'sora-drafts-first': {
          if (!currentPage) {
            console.log('No current tab.');
            break;
          }
          await runSoraDraftsFirstVideo(currentPage);
          console.log('Opened first Sora draft video.');
          break;
        }
        case 'sora-post': {
          if (!currentPage) {
            console.log('No current tab.');
            break;
          }
          await runSoraPost(currentPage);
          console.log('Clicked Post.');
          break;
        }
        case 'sora-edit': {
          if (!currentPage) {
            console.log('No current tab.');
            break;
          }
          await runSoraEdit(currentPage);
          console.log('Clicked Edit.');
          break;
        }
        case 'sora-extend-last-scene': {
          if (!currentPage) {
            console.log('No current tab.');
            break;
          }
          await runSoraExtendFromLastScene(currentPage);
          console.log('Clicked Extend.');
          break;
        }
        case 'sora-extend-button': {
          if (!currentPage) {
            console.log('No current tab.');
            break;
          }
          await runSoraExtendFromLastScene(currentPage);
          console.log('Clicked Extend.');
          break;
        }
        case 'sora-editor-prompt': {
          if (!currentPage) {
            console.log('No current tab.');
            break;
          }
          const promptText = args.join(' ').trim();
          if (!promptText) {
            console.log('Usage: sora-editor-prompt <text>');
            break;
          }
          await runSoraEditorPrompt(currentPage, promptText);
          console.log('Typed into Sora editor prompt.');
          break;
        }
        case 'sora-create-video': {
          if (!currentPage) {
            console.log('No current tab.');
            break;
          }
          await runSoraCreateVideo(currentPage);
          console.log('Clicked Create video.');
          break;
        }
        case 'sora-save-editor-project': {
          if (!currentPage) {
            console.log('No current tab.');
            break;
          }
          await runSoraSaveEditorProject(currentPage);
          console.log('Clicked Save and open editor project.');
          break;
        }
        case 'remove-sora': {
          if (!currentPage) {
            console.log('No current tab.');
            break;
          }
          const shareLink = args.join(' ').trim();
          if (!shareLink) {
            console.log('Usage: remove-sora <share-link>');
            break;
          }
          const result = await runRemoveSoraWatermark(currentPage, shareLink);
          console.log('Watermark removed.');
          console.log(`Download URL: ${result.videoUrl}`);
          if (result.outputPath) {
            console.log(`Saved File: ${result.outputPath}`);
          } else {
            console.log('Download triggered from the page button.');
          }
          break;
        }
        case 'upload-video': {
          if (!currentPage) {
            console.log('No current tab.');
            break;
          }
          const filePath = args.join(' ').trim();
          if (!filePath) {
            console.log('Usage: upload-video <file-path>');
            break;
          }
          await runUploadVideo(currentPage, filePath);
          console.log(`Uploaded video: ${path.resolve(filePath)}`);
          break;
        }
        case 'uploadtotiktok':
        case 'upload-to-tiktok': {
          currentPage = await browser.newPage();
          await currentPage.bringToFront();
          const input = args.join(' ').trim();
          const [filePath, description] = input.split(' --desc ');
          if (!filePath || !description) {
            console.log('Usage: uploadtotiktok <file-path> --desc <text>');
            break;
          }
          await runUploadToTikTok(currentPage, filePath.trim());
          await runTikTokCaptionAndPost(currentPage, description.trim());
          console.log(`TikTok upload started with: ${path.resolve(filePath.trim())}`);
          console.log(`TikTok caption submitted: ${description.trim()}`);
          break;
        }
        case 'uploadtoimgur':
        case 'upload-to-imgur': {
          currentPage = await browser.newPage();
          await currentPage.bringToFront();
          const filePath = args.join(' ').trim();
          if (!filePath) {
            console.log('Usage: uploadtoimgur <file-path>');
            break;
          }
          const result = await runUploadToImgur(currentPage, filePath);
          console.log(`Imgur upload started with: ${path.resolve(filePath)}`);
          console.log(`Title: ${result.title}`);
          console.log(`Share Link: ${result.shareLink}`);
          break;
        }
        case 'google-local': {
          const query = args.join(' ').trim();
          if (!query) {
            console.log('Usage: google-local <query>');
            break;
          }
          currentPage = currentPage || await browser.newPage();
          await currentPage.bringToFront();
          const result = await runGoogleLocalSearch(currentPage, query);
          console.log(`Google local search loaded: ${result.searchUrl}`);
          console.log(`Saved File: ${result.outputPath}`);
          console.log(JSON.stringify(result, null, 2));
          break;
        }
        case 'eval': {
          if (!currentPage) {
            console.log('No current tab.');
            break;
          }
          const expression = args.join(' ');
          if (!expression) {
            console.log('Usage: eval <javascript>');
            break;
          }
          const value = await currentPage.evaluate((expr) => {
            // Evaluate user-provided expression on the page.
            // eslint-disable-next-line no-eval
            return eval(expr);
          }, expression);
          console.log('Result:', value);
          break;
        }
        case 'screenshot': {
          if (!currentPage) {
            console.log('No current tab.');
            break;
          }
          const path = args[0] || 'shot.png';
          await currentPage.screenshot({ path, fullPage: true });
          console.log(`Saved ${path}`);
          break;
        }
        case 'new': {
          const url = args[0] || 'about:blank';
          currentPage = await browser.newPage();
          await currentPage.goto(url, { waitUntil: 'domcontentloaded' });
          await currentPage.bringToFront();
          console.log(`Opened ${currentPage.url()}`);
          break;
        }
        case 'close': {
          if (!currentPage) {
            console.log('No current tab.');
            break;
          }
          await currentPage.close();
          currentPage = await ensurePage(browser, null);
          console.log('Closed tab.');
          break;
        }
        case 'exit':
          rl.close();
          return;
        case '':
          break;
        default:
          console.log(`Unknown command: ${cmd}. Try \"help\".`);
      }
    } catch (error) {
      console.error('Command failed:', error.message);
    } finally {
      commandInProgress = false;
    }

    rl.prompt();
  });

  rl.on('close', async () => {
    if (autoRunState.timer) {
      clearInterval(autoRunState.timer);
      autoRunState.timer = null;
    }
    await browser.disconnect();
    console.log('Disconnected.');
    process.exit(0);
  });
}

module.exports = {
  DEFAULT_BROWSER_URL,
  connectBrowser,
  runChatGPTPrompt,
  runSoraPrompt,
  runChatGPTToSora,
  runChatGPTSoraPublish,
  runChatGPTSoraLong,
  runSoraDraftsFirstVideo,
  runSoraPost,
  runSoraEdit,
  runSoraExtendFromLastScene,
  runSoraEditorPrompt,
  runSoraCreateVideo,
  runSoraSaveEditorProject,
  runSoraProfileFirstVideo,
  runRemoveSoraWatermark,
  runSoraPublishTest,
  runUploadToImgur,
  runGoogleLocal,
  runXAutoRunCycle,
  runXSearchGenerateReplies,
  runXReplyComposeTest,
  runXSearchCollectReply,
  runXReplyOnCurrentTweet,
  runXSearchClickTweets,
};

if (require.main === module) {
  run().catch((error) => {
    console.error('Failed to connect:', error.message);
    console.error('Make sure Chrome is running with --remote-debugging-port=9222');
    process.exit(1);
  });
}
