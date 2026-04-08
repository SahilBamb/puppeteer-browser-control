const http = require('http');
const { URL } = require('url');
const { connectBrowser, DEFAULT_BROWSER_URL } = require('./control');
const { resolveThumbnailSet } = require('./youtube-thumbnail');

const PORT = Number(process.env.YOUTUBE_THUMBNAIL_PORT || 3020);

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

async function openUrlInAttachedBrowser(targetUrl) {
  const browser = await connectBrowser();
  try {
    const page = await browser.newPage();
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
    await page.bringToFront();
    return { openedUrl: page.url() };
  } finally {
    await browser.disconnect();
  }
}

function renderHtml() {
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>YouTube Thumbnail Grabber</title>
    <style>
      :root {
        --bg: #f4efe8;
        --card: rgba(255, 251, 245, 0.92);
        --ink: #1f1f1f;
        --muted: #6f6a63;
        --line: rgba(64, 52, 44, 0.12);
        --accent: #d62828;
        --accent-strong: #9d1d1d;
        --accent-soft: #f7c6a5;
        --ok: #0f8b5f;
        --shadow: 0 20px 48px rgba(63, 44, 33, 0.14);
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        font-family: "Avenir Next", "Segoe UI", sans-serif;
        color: var(--ink);
        background:
          radial-gradient(circle at top left, rgba(214, 40, 40, 0.12), transparent 28%),
          radial-gradient(circle at bottom right, rgba(247, 198, 165, 0.34), transparent 30%),
          var(--bg);
      }
      .shell {
        width: min(1180px, calc(100% - 32px));
        margin: 28px auto;
        display: grid;
        gap: 18px;
      }
      .hero, .panel {
        background: var(--card);
        border: 1px solid var(--line);
        border-radius: 28px;
        box-shadow: var(--shadow);
        backdrop-filter: blur(10px);
      }
      .hero {
        padding: 30px;
        display: grid;
        gap: 14px;
      }
      .eyebrow {
        font-size: 12px;
        letter-spacing: 0.12em;
        font-weight: 800;
        text-transform: uppercase;
        color: var(--accent-strong);
      }
      h1 {
        margin: 0;
        font-size: clamp(34px, 6vw, 64px);
        line-height: 0.95;
        letter-spacing: -0.05em;
      }
      .sub {
        margin: 0;
        max-width: 780px;
        line-height: 1.65;
        color: var(--muted);
      }
      .meta {
        display: flex;
        gap: 10px;
        flex-wrap: wrap;
      }
      .chip {
        border-radius: 999px;
        padding: 10px 14px;
        border: 1px solid var(--line);
        background: rgba(255, 255, 255, 0.65);
        font-size: 13px;
      }
      .panel {
        padding: 24px;
      }
      form {
        display: grid;
        gap: 14px;
      }
      label {
        display: grid;
        gap: 8px;
        font-size: 13px;
        font-weight: 800;
        letter-spacing: 0.06em;
        text-transform: uppercase;
        color: var(--muted);
      }
      input[type="text"] {
        width: 100%;
        border: 1px solid var(--line);
        border-radius: 20px;
        padding: 16px 18px;
        font: inherit;
        background: #fffdf9;
      }
      input[type="text"]:focus {
        outline: none;
        border-color: rgba(214, 40, 40, 0.45);
        box-shadow: 0 0 0 4px rgba(214, 40, 40, 0.1);
      }
      .row {
        display: flex;
        gap: 12px;
        flex-wrap: wrap;
        align-items: center;
      }
      button, a.button-link {
        border: 0;
        border-radius: 16px;
        padding: 13px 18px;
        font: inherit;
        font-weight: 800;
        cursor: pointer;
        text-decoration: none;
      }
      .primary {
        color: #fff;
        background: linear-gradient(180deg, var(--accent), var(--accent-strong));
        box-shadow: 0 12px 28px rgba(214, 40, 40, 0.22);
      }
      .secondary {
        color: var(--ink);
        background: rgba(255, 255, 255, 0.72);
        border: 1px solid var(--line);
      }
      .status {
        min-height: 24px;
        margin: 0;
        color: var(--muted);
      }
      .status.error { color: #b42318; }
      .status.success { color: var(--ok); }
      .result-head {
        display: grid;
        gap: 8px;
        margin-bottom: 18px;
      }
      .result-meta {
        display: flex;
        gap: 10px;
        flex-wrap: wrap;
      }
      .result-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(250px, 1fr));
        gap: 16px;
      }
      .thumb-card {
        display: grid;
        gap: 12px;
        border: 1px solid var(--line);
        background: rgba(255, 255, 255, 0.68);
        border-radius: 22px;
        padding: 14px;
      }
      .thumb-card img {
        width: 100%;
        aspect-ratio: 16 / 9;
        object-fit: cover;
        border-radius: 16px;
        background: #efe7dd;
      }
      .thumb-title {
        margin: 0;
        font-size: 18px;
      }
      .thumb-sub {
        margin: 0;
        color: var(--muted);
        font-size: 13px;
      }
      .thumb-actions {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
      }
      code {
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      }
      @media (max-width: 680px) {
        .shell {
          width: min(100%, calc(100% - 18px));
        }
        .hero, .panel {
          border-radius: 22px;
        }
      }
    </style>
  </head>
  <body>
    <main class="shell">
      <section class="hero">
        <div class="eyebrow">Browser Skills + Public YouTube URLs</div>
        <h1>Grab a YouTube thumbnail fast.</h1>
        <p class="sub">
          Paste any YouTube video URL, short link, shorts URL, embed URL, or just the 11-character video ID.
          This app resolves the public thumbnail URLs directly and can also open the chosen image in your attached Chrome session.
        </p>
        <div class="meta">
          <div class="chip">Local app on <code>127.0.0.1:${PORT}</code></div>
          <div class="chip">Attached browser: <code>${DEFAULT_BROWSER_URL}</code></div>
          <div class="chip">No YouTube API key required</div>
        </div>
      </section>

      <section class="panel">
        <form id="resolver-form">
          <label>
            YouTube URL or Video ID
            <input
              id="video-input"
              name="videoInput"
              type="text"
              placeholder="https://www.youtube.com/watch?v=dQw4w9WgXcQ"
              autocomplete="off"
            />
          </label>
          <div class="row">
            <button class="primary" type="submit">Fetch Thumbnails</button>
            <button class="secondary" type="button" id="sample-button">Use Sample URL</button>
          </div>
          <p class="status" id="status">Ready.</p>
        </form>
      </section>

      <section class="panel" id="results-panel" hidden>
        <div class="result-head">
          <div class="eyebrow">Resolved Video</div>
          <div class="result-meta">
            <div class="chip">Video ID: <code id="video-id"></code></div>
            <a class="button-link secondary" id="video-link" href="#" target="_blank" rel="noreferrer">Open Video</a>
            <button class="secondary" type="button" id="open-video-browser">Open Video In Attached Chrome</button>
          </div>
        </div>
        <div class="result-grid" id="result-grid"></div>
      </section>
    </main>

    <script>
      const form = document.getElementById('resolver-form');
      const videoInput = document.getElementById('video-input');
      const statusNode = document.getElementById('status');
      const sampleButton = document.getElementById('sample-button');
      const resultsPanel = document.getElementById('results-panel');
      const videoIdNode = document.getElementById('video-id');
      const videoLink = document.getElementById('video-link');
      const resultGrid = document.getElementById('result-grid');
      const openVideoBrowserButton = document.getElementById('open-video-browser');

      let latestPayload = null;

      function setStatus(message, tone) {
        statusNode.textContent = message;
        statusNode.className = 'status' + (tone ? ' ' + tone : '');
      }

      async function copyText(value) {
        await navigator.clipboard.writeText(value);
      }

      async function postJson(url, payload) {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload || {}),
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw new Error(body.error || 'Request failed.');
        }
        return body;
      }

      function renderResults(payload) {
        latestPayload = payload;
        resultsPanel.hidden = false;
        videoIdNode.textContent = payload.videoId;
        videoLink.href = payload.canonicalVideoUrl;
        resultGrid.innerHTML = '';

        payload.thumbnails.forEach((item, index) => {
          const card = document.createElement('article');
          card.className = 'thumb-card';
          card.innerHTML = \`
            <img src="\${item.url}" alt="\${item.label} thumbnail" loading="\${index === 0 ? 'eager' : 'lazy'}" />
            <div>
              <h3 class="thumb-title">\${item.label}</h3>
              <p class="thumb-sub">\${item.width} x \${item.height}</p>
            </div>
            <div class="thumb-actions">
              <a class="button-link primary" href="\${item.url}" target="_blank" rel="noreferrer">Open</a>
              <a class="button-link secondary" href="\${item.url}" download="youtube-\${payload.videoId}-\${item.key}.jpg">Download</a>
              <button class="secondary copy-url" type="button" data-url="\${item.url}">Copy URL</button>
              <button class="secondary open-browser" type="button" data-url="\${item.url}">Open In Attached Chrome</button>
            </div>
          \`;
          resultGrid.appendChild(card);
        });
      }

      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const input = videoInput.value.trim();
        if (!input) {
          setStatus('Paste a YouTube URL or video ID first.', 'error');
          return;
        }

        setStatus('Resolving thumbnail URLs...');
        try {
          const response = await fetch('/api/resolve?input=' + encodeURIComponent(input));
          const payload = await response.json();
          if (!response.ok) {
            throw new Error(payload.error || 'Could not resolve video.');
          }
          renderResults(payload);
          setStatus('Thumbnail URLs ready.', 'success');
        } catch (error) {
          resultsPanel.hidden = true;
          latestPayload = null;
          setStatus(error.message || 'Could not resolve video.', 'error');
        }
      });

      sampleButton.addEventListener('click', () => {
        videoInput.value = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
        videoInput.focus();
        videoInput.select();
      });

      openVideoBrowserButton.addEventListener('click', async () => {
        if (!latestPayload) return;
        setStatus('Opening video in attached Chrome...');
        try {
          await postJson('/api/open-in-browser', { url: latestPayload.canonicalVideoUrl });
          setStatus('Opened video in attached Chrome.', 'success');
        } catch (error) {
          setStatus(error.message || 'Could not open video in attached Chrome.', 'error');
        }
      });

      resultGrid.addEventListener('click', async (event) => {
        const copyButton = event.target.closest('.copy-url');
        if (copyButton) {
          try {
            await copyText(copyButton.dataset.url || '');
            setStatus('Thumbnail URL copied.', 'success');
          } catch (error) {
            setStatus('Clipboard copy failed in this browser.', 'error');
          }
          return;
        }

        const openBrowserButton = event.target.closest('.open-browser');
        if (openBrowserButton) {
          setStatus('Opening thumbnail in attached Chrome...');
          try {
            await postJson('/api/open-in-browser', { url: openBrowserButton.dataset.url || '' });
            setStatus('Opened thumbnail in attached Chrome.', 'success');
          } catch (error) {
            setStatus(error.message || 'Could not open thumbnail in attached Chrome.', 'error');
          }
        }
      });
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

  if (req.method === 'GET' && url.pathname === '/api/resolve') {
    try {
      const payload = resolveThumbnailSet(url.searchParams.get('input') || '');
      sendJson(res, 200, payload);
    } catch (error) {
      sendJson(res, 400, { error: error.message || 'Could not resolve thumbnail URLs.' });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/open-in-browser') {
    try {
      const { url: targetUrl } = await readJsonBody(req);
      const normalizedUrl = String(targetUrl || '').trim();
      if (!normalizedUrl) {
        sendJson(res, 400, { error: 'A URL is required.' });
        return;
      }

      const parsed = new URL(normalizedUrl);
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        sendJson(res, 400, { error: 'Only http and https URLs are supported.' });
        return;
      }

      const result = await openUrlInAttachedBrowser(parsed.toString());
      sendJson(res, 200, { ok: true, ...result });
    } catch (error) {
      sendJson(res, 400, { error: error.message || 'Could not open URL in attached browser.' });
    }
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`YouTube Thumbnail app running at http://127.0.0.1:${PORT}`);
  console.log(`Attached browser endpoint: ${DEFAULT_BROWSER_URL}`);
});
