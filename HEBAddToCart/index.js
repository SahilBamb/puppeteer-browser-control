const path = require('path');
const fs = require('fs');
const {
  connectBrowser,
  DEFAULT_BROWSER_URL,
} = require('../src/browser-automation-utils');

const HEB_HOME_URL = 'https://www.heb.com/';
const SEARCH_INPUT_SELECTORS = [
  '#search-input',
  'input[name="q"][type="search"]',
  'form[name="search"] input[name="q"]',
  'input[data-qe-id="searchBar"]',
];
const SEARCH_SUBMIT_SELECTORS = [
  'button[data-qe-id="submitSearch"]',
  'form[name="search"] button[type="submit"]',
];
const ADD_TO_CART_PATTERNS = [
  'add to cart',
  'add',
  'add item',
];
const VIEW_PRODUCT_PATTERNS = [
  'view product',
  'view details',
  'see details',
];

function parseArgs(argv) {
  const options = {
    items: [],
    itemsFile: null,
    browserURL: DEFAULT_BROWSER_URL,
    dryRun: false,
    limit: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === '--items' && argv[index + 1]) {
      options.items.push(
        ...argv[index + 1]
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      );
      index += 1;
      continue;
    }

    if (token === '--items-file' && argv[index + 1]) {
      options.itemsFile = argv[index + 1];
      index += 1;
      continue;
    }

    if (token === '--browser-url' && argv[index + 1]) {
      options.browserURL = argv[index + 1];
      index += 1;
      continue;
    }

    if (token === '--limit' && argv[index + 1]) {
      const parsed = Number(argv[index + 1]);
      if (Number.isFinite(parsed) && parsed > 0) {
        options.limit = parsed;
      }
      index += 1;
      continue;
    }

    if (token === '--dry-run') {
      options.dryRun = true;
      continue;
    }
  }

  return options;
}

function loadItems(options) {
  let items = [...options.items];

  if (options.itemsFile) {
    const resolvedPath = path.resolve(options.itemsFile);
    const raw = fs.readFileSync(resolvedPath, 'utf8');
    const parsed = JSON.parse(raw);

    if (!Array.isArray(parsed)) {
      throw new Error('The items file must contain a JSON array of item names.');
    }

    items.push(
      ...parsed
        .map((item) => String(item || '').trim())
        .filter(Boolean)
    );
  }

  const uniqueItems = Array.from(new Set(items));
  if (options.limit) {
    return uniqueItems.slice(0, options.limit);
  }

  return uniqueItems;
}

async function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForAnySelector(page, selectors, timeout = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    for (const selector of selectors) {
      const handle = await page.$(selector);
      if (handle) {
        return selector;
      }
    }
    await delay(250);
  }

  throw new Error(`Timed out waiting for selectors: ${selectors.join(', ')}`);
}

async function findOrCreatePage(browser) {
  const pages = await browser.pages();
  const existingPage = pages.find((page) => !page.isClosed());
  if (existingPage) return existingPage;
  return browser.newPage();
}

async function dismissOverlays(page) {
  await page.evaluate(() => {
    const isVisible = (element) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const labels = [
      'close',
      'dismiss',
      'not now',
      'no thanks',
      'continue without',
      'skip',
      'got it',
      'accept',
      'allow all',
    ];

    const clickIfMatch = (elements) => {
      for (const element of elements) {
        if (!(element instanceof HTMLElement) || !isVisible(element)) continue;
        const text = `${element.innerText || ''} ${element.getAttribute('aria-label') || ''}`
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase();
        if (labels.some((label) => text === label || text.includes(label))) {
          element.click();
          return true;
        }
      }
      return false;
    };

    clickIfMatch(Array.from(document.querySelectorAll('button')));
  }).catch(() => null);
}

async function gotoHome(page) {
  await page.goto(HEB_HOME_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('body', { timeout: 20000 });
  await dismissOverlays(page);
  await waitForAnySelector(page, SEARCH_INPUT_SELECTORS, 20000);
}

async function submitSearch(page, itemName) {
  const inputSelector = await waitForAnySelector(page, SEARCH_INPUT_SELECTORS, 15000);
  await page.click(inputSelector, { clickCount: 1 });
  await page.keyboard.down('Meta');
  await page.keyboard.press('KeyA');
  await page.keyboard.up('Meta');
  await page.keyboard.press('Backspace');
  await page.type(inputSelector, itemName, { delay: 25 });

  const typedValueOk = await page.waitForFunction((selectors, expected) => {
    const input = selectors.map((selector) => document.querySelector(selector)).find(Boolean);
    if (!(input instanceof HTMLInputElement)) return false;
    return input.value.trim().toLowerCase() === expected.trim().toLowerCase();
  }, { timeout: 10000 }, SEARCH_INPUT_SELECTORS, itemName).then(() => true).catch(() => false);

  if (!typedValueOk) {
    throw new Error(`Could not enter search text for "${itemName}".`);
  }

  const submitSelector = await waitForAnySelector(page, SEARCH_SUBMIT_SELECTORS, 8000).catch(() => null);

  const navigationPromise = page.waitForNavigation({
    waitUntil: 'domcontentloaded',
    timeout: 20000,
  }).catch(() => null);

  if (submitSelector) {
    await page.click(submitSelector);
  } else {
    await page.keyboard.press('Enter');
  }

  await navigationPromise;
  await page.waitForSelector('body', { timeout: 15000 });
  await dismissOverlays(page);
}

async function chooseBestProduct(page, itemName) {
  const bestMatch = await page.evaluate((searchText, addPatterns, viewPatterns) => {
    const isVisible = (element) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const normalize = (value) =>
      String(value || '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();

    const scoreTextMatchLocal = (item, text) => {
      if (!item || !text) return 0;
      if (text === item) return 1000;
      if (text.includes(item)) return 850;
      const tokens = item.split(' ').filter(Boolean);
      return tokens.filter((token) => text.includes(token)).length * 100;
    };

    const item = normalize(searchText);
    const interactive = Array.from(document.querySelectorAll('button, a'));
    const candidates = [];

    for (const control of interactive) {
      if (!(control instanceof HTMLElement) || !isVisible(control)) continue;

      const controlText = normalize(`${control.innerText || ''} ${control.getAttribute('aria-label') || ''}`);
      const isAddButton = addPatterns.some((pattern) => controlText.includes(pattern));
      const isViewButton = viewPatterns.some((pattern) => controlText.includes(pattern));
      if (!isAddButton && !isViewButton) continue;

      const container =
        control.closest('[data-qe-id], [data-testid], [class*="Product"], [class*="product"], article, li, div');
      if (!(container instanceof HTMLElement)) continue;

      const containerText = normalize(container.innerText || '');
      const score = scoreTextMatchLocal(item, containerText);
      if (score <= 0) continue;

      let selector = null;
      if (control.id) {
        selector = `#${CSS.escape(control.id)}`;
      } else if (control.getAttribute('data-qe-id')) {
        selector = `[data-qe-id="${CSS.escape(control.getAttribute('data-qe-id'))}"]`;
      } else if (control.getAttribute('aria-label')) {
        selector = `${control.tagName.toLowerCase()}[aria-label="${CSS.escape(control.getAttribute('aria-label'))}"]`;
      }

      candidates.push({
        selector,
        score: score + (isAddButton ? 25 : 0),
        text: containerText.slice(0, 500),
        action: isAddButton ? 'add' : 'view',
      });
    }

    candidates.sort((left, right) => right.score - left.score);
    return candidates[0] || null;
  }, itemName, ADD_TO_CART_PATTERNS, VIEW_PRODUCT_PATTERNS);

  return bestMatch;
}

async function clickMatchingControl(page, itemName, action) {
  const clicked = await page.evaluate((searchText, addPatterns, viewPatterns, desiredAction) => {
    const isVisible = (element) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const normalize = (value) =>
      String(value || '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();

    const item = normalize(searchText);
    const itemTokens = item.split(' ').filter(Boolean);
    const controls = Array.from(document.querySelectorAll('button, a'));
    let best = null;

    for (const control of controls) {
      if (!(control instanceof HTMLElement) || !isVisible(control)) continue;
      const controlText = normalize(`${control.innerText || ''} ${control.getAttribute('aria-label') || ''}`);
      const isAdd = addPatterns.some((pattern) => controlText.includes(pattern));
      const isView = viewPatterns.some((pattern) => controlText.includes(pattern));

      if (desiredAction === 'add' && !isAdd) continue;
      if (desiredAction === 'view' && !isView) continue;

      const container =
        control.closest('[data-qe-id], [data-testid], [class*="Product"], [class*="product"], article, li, div');
      if (!(container instanceof HTMLElement)) continue;

      const text = normalize(container.innerText || '');
      const tokenMatches = itemTokens.filter((token) => text.includes(token)).length;
      if (tokenMatches === 0) continue;

      const candidate = { control, score: tokenMatches + (isAdd ? 0.25 : 0) };
      if (!best || candidate.score > best.score) {
        best = candidate;
      }
    }

    if (!best) return false;
    best.control.scrollIntoView({ block: 'center', inline: 'center' });
    best.control.click();
    return true;
  }, itemName, ADD_TO_CART_PATTERNS, VIEW_PRODUCT_PATTERNS, action);

  return clicked;
}

async function clickAddToCartOnPage(page) {
  const clicked = await page.evaluate((patterns) => {
    const isVisible = (element) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const buttons = Array.from(document.querySelectorAll('button, a'));
    for (const button of buttons) {
      if (!(button instanceof HTMLElement) || !isVisible(button)) continue;
      const text = `${button.innerText || ''} ${button.getAttribute('aria-label') || ''}`
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
      if (!patterns.some((pattern) => text.includes(pattern))) continue;
      button.scrollIntoView({ block: 'center', inline: 'center' });
      button.click();
      return true;
    }
    return false;
  }, ADD_TO_CART_PATTERNS);

  return clicked;
}

async function detectCartConfirmation(page) {
  return page.waitForFunction(() => {
    const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ').toLowerCase();
    return (
      bodyText.includes('added to cart') ||
      bodyText.includes('item added') ||
      bodyText.includes('view cart') ||
      bodyText.includes('cart subtotal')
    );
  }, { timeout: 8000 }).then(() => true).catch(() => false);
}

async function addItemToCart(page, itemName, dryRun = false) {
  await gotoHome(page);
  await submitSearch(page, itemName);
  await delay(1500);

  const match = await chooseBestProduct(page, itemName);
  if (!match) {
    throw new Error(`No matching product result was found for "${itemName}".`);
  }

  if (dryRun) {
    return {
      item: itemName,
      status: 'dry-run',
      detail: `Matched result with score ${match.score}`,
      pageUrl: page.url(),
    };
  }

  if (match.action === 'add') {
    const clicked = await clickMatchingControl(page, itemName, 'add');
    if (!clicked) {
      throw new Error(`Found a likely match for "${itemName}" but could not click Add to Cart.`);
    }
  } else {
    const opened = await clickMatchingControl(page, itemName, 'view');
    if (!opened) {
      throw new Error(`Found a likely match for "${itemName}" but could not open its product page.`);
    }

    await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => null);
    await page.waitForSelector('body', { timeout: 15000 });
    await dismissOverlays(page);

    const added = await clickAddToCartOnPage(page);
    if (!added) {
      throw new Error(`Opened product details for "${itemName}" but did not find an Add to Cart control.`);
    }
  }

  const confirmed = await detectCartConfirmation(page);

  return {
    item: itemName,
    status: confirmed ? 'added' : 'clicked',
    detail: confirmed
      ? 'Item appears to have been added to the cart.'
      : 'Clicked an add-to-cart control, but the site did not show a clear confirmation.',
    pageUrl: page.url(),
  };
}

async function run() {
  const options = parseArgs(process.argv.slice(2));
  const items = loadItems(options);

  if (items.length === 0) {
    throw new Error(
      'No items were provided. Use --items "milk,eggs" or --items-file ./HEBAddToCart/items.sample.json'
    );
  }

  console.log(`Connecting to Chrome at ${options.browserURL}`);
  const browser = await connectBrowser(options.browserURL);

  try {
    const page = await findOrCreatePage(browser);
    const results = [];

    for (const item of items) {
      console.log(`Searching HEB for: ${item}`);
      try {
        const result = await addItemToCart(page, item, options.dryRun);
        results.push(result);
        console.log(`${result.status.toUpperCase()}: ${item} - ${result.detail}`);
      } catch (error) {
        results.push({
          item,
          status: 'error',
          detail: error.message,
          pageUrl: page.url(),
        });
        console.error(`ERROR: ${item} - ${error.message}`);
      }
      await delay(1200);
    }

    const summary = {
      total: results.length,
      added: results.filter((result) => result.status === 'added').length,
      clicked: results.filter((result) => result.status === 'clicked').length,
      errors: results.filter((result) => result.status === 'error').length,
      dryRun: results.filter((result) => result.status === 'dry-run').length,
      results,
    };

    console.log('\nSummary');
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await browser.disconnect();
  }
}

if (require.main === module) {
  run().catch((error) => {
    console.error(`Failed: ${error.message}`);
    console.error('Make sure Chrome is already running with --remote-debugging-port=9222.');
    process.exit(1);
  });
}

module.exports = {
  addItemToCart,
  loadItems,
  parseArgs,
  run,
};
