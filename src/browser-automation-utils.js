const puppeteer = require('puppeteer-core');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { writeFile } = require('fs/promises');

const DEFAULT_BROWSER_URL = process.env.BROWSER_URL || 'http://127.0.0.1:9222';
const DOWNLOADS_DIR = path.join(process.cwd(), 'downloads');

function ensureDirectory(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function ensureDownloadsDir() {
  ensureDirectory(DOWNLOADS_DIR);
}

function buildUniqueDownloadPath(prefix = 'file', extension = '.dat') {
  ensureDownloadsDir();
  const safePrefix = String(prefix || 'file')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'file';
  const ext = String(extension || '.dat').startsWith('.')
    ? String(extension || '.dat')
    : `.${String(extension || 'dat')}`;
  const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  return path.join(DOWNLOADS_DIR, `${safePrefix}-${uniqueSuffix}${ext}`);
}

function buildDownloadedVideoPath(shareLink) {
  const shareUrl = new URL(shareLink);
  const shareIdentifier =
    shareUrl.pathname
      .split('/')
      .filter(Boolean)
      .pop()
      ?.replace(/[^a-zA-Z0-9_-]/g, '') || 'video';

  return buildUniqueDownloadPath(`download-${shareIdentifier}`, '.mp4');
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

function extractStructuredFields(text) {
  if (!text || typeof text !== 'string') return null;

  const candidate = (text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] || text).trim();

  const firstOrder = candidate.match(
    /"soraPrompt"\s*:\s*"([\s\S]*?)"\s*,\s*"videoDescription"\s*:\s*"([\s\S]*?)"\s*}/
  );
  if (firstOrder) {
    return {
      soraPrompt: firstOrder[1].trim(),
      videoDescription: firstOrder[2].trim(),
    };
  }

  const secondOrder = candidate.match(
    /"videoDescription"\s*:\s*"([\s\S]*?)"\s*,\s*"soraPrompt"\s*:\s*"([\s\S]*?)"\s*}/
  );
  if (secondOrder) {
    return {
      soraPrompt: secondOrder[2].trim(),
      videoDescription: secondOrder[1].trim(),
    };
  }

  return null;
}

function normalizeChatGPTPayload(responseText) {
  const parsed = extractJsonObject(responseText) || extractStructuredFields(responseText) || {};
  return {
    rawText: responseText,
    parsed,
    soraPrompt: (parsed.soraPrompt || parsed.response || parsed.prompt || responseText || '').toString().trim(),
    videoDescription:
      (parsed.videoDescription || parsed.tiktokDescription || parsed.description || '').toString().trim(),
  };
}

async function connectBrowser(browserURL = DEFAULT_BROWSER_URL) {
  return puppeteer.connect({
    browserURL,
    defaultViewport: null,
  });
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

async function uploadLocalFile(page, filePath, selector = 'input[type="file"]') {
  if (!filePath) {
    throw new Error('A file path is required.');
  }

  const resolvedPath = path.resolve(filePath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`File does not exist: ${resolvedPath}`);
  }

  await page.waitForSelector(selector, { timeout: 30000 });
  const inputHandle = await page.$(selector);
  if (!inputHandle) {
    throw new Error(`Could not find file input: ${selector}`);
  }

  await inputHandle.uploadFile(resolvedPath);
  return resolvedPath;
}

async function downloadToFile(url, outputPath = null) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to download file: ${response.status}`);
  }

  const destination = outputPath || buildUniqueDownloadPath('download', '.bin');
  const arrayBuffer = await response.arrayBuffer();
  await writeFile(destination, Buffer.from(arrayBuffer));
  return destination;
}

module.exports = {
  DEFAULT_BROWSER_URL,
  DOWNLOADS_DIR,
  buildDownloadedVideoPath,
  buildUniqueDownloadPath,
  connectBrowser,
  downloadToFile,
  ensureDirectory,
  ensureDownloadsDir,
  extractJsonObject,
  extractStructuredFields,
  normalizeChatGPTPayload,
  runChatGPTPrompt,
  uploadLocalFile,
};
