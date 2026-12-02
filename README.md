# Studio Browser

**Your own native, zero-Playwright, live interactive AI browser built directly inside Antigravity Studio.**

Studio Browser embeds a real Chromium engine straight into Antigravity's side pane (`aux_pane`) and full-page sidebar (`global`), giving AI agents and developers a shared, ultra-fast browser with zero 3rd-party automation frameworks (no Playwright, no Puppeteer, no Selenium — 100% native Chrome DevTools Protocol).

## Key Features

### Native Engine & Speed
- **Zero-3rd-Party Native CDP Engine**: Launches Chrome, Chromium, Edge, or Brave directly over raw CDP WebSocket, or attaches to your existing signed-in browser (`STUDIO_BROWSER_CDP_URL=http://127.0.0.1:9222`).
- **Pre-Warmed Startup & Incremental Snapshot Cache**: Sub-second cold starts and cached DOM/AX snapshots.
- **`browser_find` & `browser_batch`**: Targeted semantic element search (saves 80–95% tokens) and multi-step atomic execution in a single round-trip.
- **Automatic Post-Action Diffs & Stale Ref Auto-Recovery**: Every action returns a compact state diff and automatically recovers stale refs after SPA re-renders.
- **Fast Read Path, Lean Mode & `browser_parallel`**: Direct HTTP reading for static pages, asset blocking in Lean Mode, and concurrent multi-URL research.

### Built for Developers
- **🎯 Visual Element Inspector**: Click any element on the live canvas to inspect its CSS selector, dimensions, font, and colors — and send it straight to chat with one click.
- **🛠 Integrated Dev Server Runner (`browser_dev_server`)**: Run `npm run dev` / `vite` / `next dev` inside Studio Browser, stream stdout/stderr alongside browser console & network logs, and auto-detect `localhost` URLs.
- **📱 Responsive Device & Network Emulation (`browser_emulate`)**: Switch between Desktop, Laptop, Tablet, and Mobile presets, dark/light `prefers-color-scheme`, and 3G/Offline throttling.
- **⏺ Teach Mode / Macros (`browser_macros`)**: Record a workflow once in the Studio pane and let the agent replay it deterministically.
- **Native Popup Overlays**: Custom Studio UI overlays for `<select>`, `date`/`time`/`color` pickers, `alert()`/`confirm()`/`prompt()`, and file choosers.
- **Full Unicode, Urdu & IME Support**: Authentic `Input.insertText` and `Input.imeSetComposition` input pipeline.

### Security & Safety Built In
- **DNS-Rebinding-Safe SSRF Guard**: Validates resolved IPs on every `Fetch.requestPaused` hop (blocks `file://`, `169.254.169.254`, private CIDRs; configurable `localhost` for dev servers).
- **Server-Level Hard Blocks**: Agents cannot type into password, credit-card, OTP, or payment-iframe fields — automatically hands control to you in the live Studio pane.
- **Cross-Origin Exfiltration Guard**: Detects and blocks sensitive data read from Origin A being typed into Origin B.
- **Downloads Quarantine & Hash-Chained Audit Log**: Downloads go to an isolated quarantine folder; every action is recorded in append-only `${PLUGIN_DATA}/audit.jsonl`.

## Quick Install

### One-Command CLI (`npx` — Windows / macOS / Linux)
```bash
npx github:UmarGujjar-dev/studio-browser
# or once published to npm:
npx studio-browser
```

Useful CLI subcommands:
- `npx studio-browser status` — check installation & build status
- `npx studio-browser attach` — show Attach-to-My-Browser Chrome setup
- `npx studio-browser uninstall` — remove the plugin

### Manual Scripts (Local Clone)
- **Windows (PowerShell)**: `.\install.ps1`
- **macOS / Linux**: `./install.sh`

Then open **Studio Browser** from Antigravity Studio's side pane **`+`** menu or left sidebar.

## Environment Variables
- `STUDIO_BROWSER_BIN`: Override path to Chrome/Chromium/Edge executable.
- `STUDIO_BROWSER_HEADED=1`: Launch Chromium in visible headed mode.
- `STUDIO_BROWSER_CDP_URL`: Attach to an existing Chrome debug endpoint (e.g. `http://127.0.0.1:9222`).
