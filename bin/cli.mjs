#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'studio-browser');

const cmd = process.argv[2] || 'install';

function run(command, args, cwd) {
  const res = spawnSync(command, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
  console.log(`Studio Browser CLI

Usage:
  npx studio-browser [command]

Commands:
  install     Build and install Studio Browser into ~/.gemini/config/plugins/studio-browser (default)
  uninstall   Remove Studio Browser from ~/.gemini/config/plugins/studio-browser
  status      Check installation, build artifacts, and plugin link status
  attach      Print instructions to attach Studio Browser to your signed-in Chrome
`);
  process.exit(0);
}

if (cmd === 'status' || cmd === '--status') {
  const installed = fs.existsSync(path.join(PLUGIN_DIR, 'plugin.json'));
  const serverBuilt = fs.existsSync(path.join(ROOT, 'server', 'dist', 'index.js'));
  const uiBuilt = fs.existsSync(path.join(ROOT, 'ui', 'dist', 'index.html'));
  console.log('Studio Browser Status:');
  console.log(`  Plugin path : ${PLUGIN_DIR}`);
  console.log(`  Installed   : ${installed ? 'YES' : 'NO'}`);
  console.log(`  Server dist : ${serverBuilt ? 'BUILT' : 'MISSING'}`);
  console.log(`  UI bundle   : ${uiBuilt ? 'BUILT' : 'MISSING'}`);
  process.exit(0);
}

if (cmd === 'attach' || cmd === '--attach') {
  console.log('Attach-to-My-Browser Mode:');
  if (process.platform === 'win32') {
    console.log('  1. Launch Chrome with remote debugging:');
    console.log('     chrome.exe --remote-debugging-port=9222 --user-data-dir="%TEMP%\\chrome-debug"');
  } else if (process.platform === 'darwin') {
    console.log('  1. Launch Chrome with remote debugging:');
    console.log('     "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --remote-debugging-port=9222 --user-data-dir=/tmp/chrome-debug');
  } else {
    console.log('  1. Launch Chrome with remote debugging:');
    console.log('     google-chrome --remote-debugging-port=9222 --user-data-dir=/tmp/chrome-debug');
  }
  console.log('  2. Set STUDIO_BROWSER_CDP_URL=http://127.0.0.1:9222 in mcp_config.json env.');
  process.exit(0);
}

if (cmd === 'uninstall' || cmd === '--uninstall') {
  if (fs.existsSync(PLUGIN_DIR)) {
    fs.rmSync(PLUGIN_DIR, { recursive: true, force: true });
    console.log(`Removed Studio Browser from ${PLUGIN_DIR}`);
  } else {
    console.log('Studio Browser is not currently installed.');
  }
  process.exit(0);
}

if (cmd === 'install' || cmd === '--install') {
  console.log('1/3 Installing & building Studio Browser server...');
  if (!fs.existsSync(path.join(ROOT, 'server', 'node_modules'))) {
    run('npm', ['install', '--no-audit', '--no-fund'], path.join(ROOT, 'server'));
  }
  run('npm', ['run', 'build'], path.join(ROOT, 'server'));

  console.log('2/3 Installing & building Studio Browser UI...');
  if (!fs.existsSync(path.join(ROOT, 'ui', 'node_modules'))) {
    run('npm', ['install', '--no-audit', '--no-fund'], path.join(ROOT, 'ui'));
  }
  run('npm', ['run', 'build'], path.join(ROOT, 'ui'));

  console.log(`3/3 Copying plugin bundle to ${PLUGIN_DIR}...`);
  if (fs.existsSync(PLUGIN_DIR)) {
    fs.rmSync(PLUGIN_DIR, { recursive: true, force: true });
  }
  fs.mkdirSync(path.join(PLUGIN_DIR, 'server'), { recursive: true });
  fs.mkdirSync(path.join(PLUGIN_DIR, 'ui'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'plugin.json'), path.join(PLUGIN_DIR, 'plugin.json'));
  fs.copyFileSync(path.join(ROOT, 'mcp_config.json'), path.join(PLUGIN_DIR, 'mcp_config.json'));
  fs.cpSync(path.join(ROOT, 'skills'), path.join(PLUGIN_DIR, 'skills'), { recursive: true });
  if (fs.existsSync(path.join(ROOT, 'rules'))) {
    fs.cpSync(path.join(ROOT, 'rules'), path.join(PLUGIN_DIR, 'rules'), { recursive: true });
  }
  fs.copyFileSync(path.join(ROOT, 'server', 'package.json'), path.join(PLUGIN_DIR, 'server', 'package.json'));
  fs.cpSync(path.join(ROOT, 'server', 'dist'), path.join(PLUGIN_DIR, 'server', 'dist'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'server', 'node_modules'), path.join(PLUGIN_DIR, 'server', 'node_modules'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'ui', 'dist'), path.join(PLUGIN_DIR, 'ui', 'dist'), { recursive: true });

  console.log('\nStudio Browser installed successfully!');
  console.log('Open it from Antigravity Studio via the "+" side pane menu or left sidebar.');
  process.exit(0);
}

console.error(`Unknown command: ${cmd}. Run with --help for usage.`);
process.exit(1);
