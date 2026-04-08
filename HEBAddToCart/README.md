# HEB Add To Cart

This app attaches to an already running Chrome session, opens [heb.com](https://www.heb.com/), uses the homepage search bar, and attempts to add matching products to your cart.

## Before you run it

1. Start Chrome with remote debugging enabled.
2. Sign in to HEB in that Chrome session.
3. Set your store, delivery, or pickup preferences if HEB asks for them.

Example Chrome launch on macOS:

```bash
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --remote-debugging-port=9222 \
  --user-data-dir="$HOME/chrome-puppeteer-profile"
```

## Run

From the repo root:

```bash
npm run heb:add-to-cart -- --items "banana,whole milk,large eggs"
```

Or from a JSON file:

```bash
npm run heb:add-to-cart -- --items-file ./HEBAddToCart/items.sample.json
```

Dry run mode searches and finds likely matches without clicking add to cart:

```bash
npm run heb:add-to-cart -- --items-file ./HEBAddToCart/items.sample.json --dry-run
```

## Notes

- The script uses HEB's homepage search input first, matching the flow you described.
- HEB may show location prompts, substitutions, age checks, or fulfillment-specific dialogs that require your logged-in session to be ready.
- Product cards and labels can change over time, so the selector logic uses visible text matching and fallbacks instead of one brittle selector.
