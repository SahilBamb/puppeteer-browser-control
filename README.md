# Puppeteer Control for Your Open Chrome

This project connects Puppeteer to your **already running Chrome** using the Chrome DevTools remote debugging endpoint.

## 1) Install

```bash
cd /Users/sahil/Desktop/Projects/puppeteer-browser-control
npm install
```

## 2) Start Chrome with remote debugging

Important: if Chrome is already open, fully quit it first (`Cmd+Q`).

### macOS (using a separate automation profile)

```bash
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --remote-debugging-port=9222 \
  --user-data-dir="$HOME/chrome-puppeteer-profile"
```

Use a non-default Chrome profile for remote debugging.

## 3) Run controller

```bash
npm run control
```

Optional custom endpoint:

```bash
BROWSER_URL=http://127.0.0.1:9222 npm run control
```

## Commands

- `tabs` list tabs
- `use <index>` select a tab
- `goto <url>` navigate selected tab
- `x-search-click <search-term> [--limit N]` open an X search page, scroll the feed, and click at most one tweet per unique handle
- `x-search-collect-reply <search-term> [--limit N]` save unique tweets to JSON, then revisit each URL and reply `lol`, skipping creators replied to within 7 days
- `x-search-generate-replies <search-term> [--limit N] [--promo-url URL] [--reply-style default|case-study|builder-advice]` save unique tweets to JSON, ask ChatGPT for replies, skip sensitive or controversial tweets, then post the rest, skipping creators replied to within 7 days
- `x-search-builder-advice <search-term> [--limit N]` save unique tweets to JSON, generate encouraging useful advice for builders with no promotion, then post the rest
- `x-auto-set <customer> <search-term> [--limit N] [--promo-url URL] [--reply-style default|case-study|builder-advice]` save or update an hourly auto-run customer
- `x-auto-remove <customer>` remove an hourly auto-run customer
- `x-auto-list` show hourly auto-run config and saved customers
- `x-auto-settings [--customers N] [--minutes N] [--daily-cap N]` set the auto-run limits
- `x-auto-start [--customers N] [--minutes N]` start the auto-run background loop in the current CLI session
- `x-auto-stop` stop the hourly background loop
- `x-auto-status` show hourly background loop status
- `x-reply-compose-test <text>` open a fixed X tweet URL, click the reply box, and type text with extra waits
- `click <selector>` click element
- `type <selector> <text>` type text
- `eval <javascript>` run JS on page
- `screenshot [path]` save screenshot
- `new <url>` open new tab
- `close` close selected tab
- `exit` quit tool

Example:

```bash
x-search-click start up --limit 20
```

Collect tweets and reply `lol`:

```bash
x-search-collect-reply start up --limit 20
```

Collect tweets and generate ChatGPT replies:

```bash
x-search-generate-replies start up --limit 20 --promo-url https://GetCustomers.now --reply-style case-study
```

Collect tweets and post builder advice with no promotion:

```bash
x-search-builder-advice "building in public" --limit 10
```

Set up hourly auto-run customers:

```bash
x-auto-set customer-a "building in public" --limit 20 --promo-url https://GetCustomers.now --reply-style case-study
x-auto-set customer-b "startup marketing" --limit 20 --promo-url https://GetCustomers.now --reply-style case-study
x-auto-set customer-c "founder mode" --limit 20 --promo-url https://GetCustomers.now --reply-style case-study
x-auto-set customer-d "saas growth" --limit 20 --promo-url https://GetCustomers.now --reply-style case-study
x-auto-set customer-e "bootstrapped startup" --limit 20 --promo-url https://GetCustomers.now --reply-style case-study
x-auto-settings --customers 5 --minutes 10 --daily-cap 200
x-auto-start
```

Isolated composer test:

```bash
x-reply-compose-test "lol"
```

## HEB Add To Cart

There is now a dedicated HEB automation app under [HEBAddToCart/README.md](/Users/sahil/Desktop/Projects/puppeteer-browser-control/HEBAddToCart/README.md).

It attaches to your existing Chrome session, goes to `https://www.heb.com/`, types each item into the homepage search input, and attempts to add the best matching result to your cart:

```bash
npm run heb:add-to-cart -- --items "banana,whole milk,large eggs"
```

## Web UI

You can also run a simple browser UI for the main automation flow:

```bash
npm run ui
```

Then open:

```bash
http://127.0.0.1:3000
```

The UI submits a prompt into the existing `chatgpt-sora-publish` pipeline.

The same UI now includes a `Leads` tab for running Google local lead generation and tracking outreach state in a local SQLite database.

## YouTube Thumbnail App

There is now a dedicated local app for grabbing YouTube thumbnails from any public video URL or video ID:

```bash
npm run youtube-thumbnail
```

Then open:

```bash
http://127.0.0.1:3020
```

In the app you can:

- paste a standard YouTube URL, `youtu.be` short link, Shorts URL, embed URL, or raw video ID
- get public thumbnail URLs immediately without a YouTube API key
- open or download multiple thumbnail sizes like `maxresdefault`, `sddefault`, and `hqdefault`
- use the attached-browser workflow to open the selected thumbnail in the Chrome session connected through remote debugging

## iMessage CLI

There is now a small macOS-only CLI for sending texts through the local Messages app:

```bash
python3 imessage_cli.py doctor
python3 imessage_cli.py send 6097122346 --message "Hello from my Mac" --service imessage
python3 imessage_cli.py send-ui 6097122346 --message "Hello from my Mac"
python3 imessage_cli.py send-ui 6097122346 --messages-json '["First message","Second message","Third message"]'
```

You can also use the npm alias:

```bash
npm run imessage -- send 6097122346 --message "Hello from my Mac" --service imessage
npm run imessage -- send-ui 6097122346 --message "Hello from my Mac"
npm run imessage -- send-ui 6097122346 --messages-json '["First message","Second message"]'
```

For longer messages:

```bash
python3 imessage_cli.py send 6097122346 --message-file ./message.txt --service imessage
```

To send multiple separate texts to the same recipient:

```bash
python3 imessage_cli.py send 6097122346 --messages-json '["One","Two","Three"]' --service imessage
python3 imessage_cli.py send-ui 6097122346 --messages-json '["One","Two","Three"]'
```

Notes:

- This uses AppleScript via `osascript` with the Messages iMessage service, which is safer than `py-imessage`'s database-driven approach.
- `send-ui` uses Messages UI automation and may work for either iMessage or SMS/MMS, depending on what the Messages app decides for that recipient.
- `py-imessage` appears stale and its README still instructs users to disable SIP with `csrutil disable`, so it is not a good default for a new tool.
- On first use, macOS may prompt for Automation permissions so Terminal or your shell can control Messages.
- This path is intentionally iMessage-only and does not try to fall back to SMS.
- UI automation also needs Accessibility permission for your terminal app in macOS Settings.

## iMessage App

There is also now a dedicated local app for the iMessage campaign workflow, separate from the lead-generation UI.

Start it with:

```bash
npm run imessage-app
```

Then open:

```bash
http://127.0.0.1:3010
```

In the app you can:

- type a phone number or iMessage handle
- draft a campaign as multiple ordered messages
- save campaigns locally in `data/imessage-app.sqlite`
- send the whole sequence through the built-in macOS Messages app

Notes:

- Sending uses `imessage_cli.py send-ui`, so the Messages app decides whether the recipient goes out as iMessage or SMS/MMS.
- The first real send may trigger macOS Automation and Accessibility permission prompts.
- This is designed as a lightweight local app, not a packaged `.app` bundle yet.

## Leads Workspace

Start the UI as usual:

```bash
npm run ui
```

Then open:

```bash
http://127.0.0.1:3000
```

In the `Leads` tab you can:

- enter a query like `dallas detailing`
- click `Run Lead Search` to execute the existing Google local scraper
- store the imported leads in SQLite at `data/cmo.sqlite`
- track actions like `called`, `texted`, `video generated`, plus `status` and freeform notes

This replaces ad hoc JSON-only storage for lead management while still preserving the raw JSON export files under `google-local-results/`.

## Notes

- Puppeteer **cannot attach to an already-running Chrome process** unless that process was started with `--remote-debugging-port`.
- If you get connection errors, verify Chrome is listening on port `9222`.
