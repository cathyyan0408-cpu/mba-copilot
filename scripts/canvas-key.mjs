#!/usr/bin/env node
// `npm run canvas:key` — a page on this computer where a student pastes their
// Canvas access token, so it never passes through a coding agent's chat. Saving
// tests the token and the copilot sign-in, then writes `.env.canvas` (ignored by
// Git, and never sent to Vercel). Prints results only, never a value.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { canvasGet, httpsOrigin, signIn } from './canvas-lib.mjs';

const ENV_PATH = fileURLToPath(new URL('../.env', import.meta.url));
const CANVAS_PATH = fileURLToPath(new URL('../.env.canvas', import.meta.url));
const DEFAULT_CANVAS = 'https://courseworks2.columbia.edu';
const IDLE_MS = 15 * 60 * 1000;
const token = randomBytes(18).toString('base64url');

const read = (path) => (existsSync(path) ? parseEnv(readFileSync(path, 'utf8')) : {});
const escape = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Test what was entered and, when both tests pass, save it. */
async function save(form) {
  const saved = read(CANVAS_PATH);
  const canvas = httpsOrigin(form.canvasUrl);
  const site = httpsOrigin(form.siteUrl);
  const canvasToken = form.canvasToken.trim() || saved.CANVAS_TOKEN || '';
  if (!canvas) return { ok: false, message: 'The Canvas address must start with https://' };
  if (!site) return { ok: false, message: 'Your copilot’s address must start with https://' };
  if (!/^[\w~.-]{20,}$/.test(canvasToken)) {
    return { ok: false, message: 'Paste your whole Canvas access token (no spaces).' };
  }
  try {
    await canvasGet({ origin: canvas, token: canvasToken }, '/api/v1/users/self');
  } catch (error) {
    return { ok: false, message: error.status === 401 ? 'Canvas refused the token. Copy it again, or create a new one.' : 'Couldn’t reach Canvas. Check the address and your internet connection.' };
  }
  const password = read(ENV_PATH).AUTH_PASSWORD;
  if (!password) return { ok: false, message: 'No site password is saved yet. Ask your agent to run "npm run keys".' };
  try {
    await signIn(site, password);
  } catch {
    return { ok: false, message: 'Couldn’t sign in to your copilot. Check its address.' };
  }
  writeFileSync(CANVAS_PATH, `CANVAS_URL=${canvas}\nCOPILOT_URL=${site}\nCANVAS_TOKEN=${canvasToken}\n`, { mode: 0o600 });
  return { ok: true, message: 'All set: Canvas accepted your token and your copilot signed in. Close this tab and go back to your agent.' };
}

function page(nonce) {
  const saved = read(CANVAS_PATH);
  const field = (name, label, type, value, hint) => `
    <label for="${name}">${label}</label><p>${hint}</p>
    <input id="${name}" name="${name}" type="${type}" value="${escape(value)}" autocomplete="off" spellcheck="false">`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>MBA Copilot — Canvas</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 36rem; margin: 2rem auto; padding: 0 1rem; }
  label { display: block; font-weight: 600; margin-top: 1.2rem; }
  p { margin: .2rem 0 .5rem; }
  input, button { font: inherit; padding: .6rem; width: 100%; box-sizing: border-box; }
  button { margin-top: 1.5rem; }
</style></head><body>
<h1>Connect Canvas</h1>
<p>This page runs on your computer. Your token is saved here only, and is sent only to Canvas.</p>
<form id="form" novalidate>
${field('canvasToken', 'Canvas access token', 'password', '', saved.CANVAS_TOKEN ? 'Already saved. Leave blank to keep it.' : 'Paste the token Canvas showed you.')}
${field('canvasUrl', 'Canvas address', 'text', saved.CANVAS_URL ?? DEFAULT_CANVAS, 'The start of the address you see in Canvas.')}
${field('siteUrl', 'Your copilot’s address', 'text', saved.COPILOT_URL ?? '', 'The address where you sign in to your copilot.')}
<button type="submit">Save and test</button>
</form>
<p id="status" role="status"></p>
<script nonce="${nonce}">
  const form = document.getElementById('form');
  const status = document.getElementById('status');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    status.textContent = 'Testing…';
    try {
      const response = await fetch(location.pathname + '/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.fromEntries(new FormData(form))),
      });
      const result = await response.json();
      status.textContent = result.message;
      if (result.ok) form.canvasToken.value = '';
    } catch {
      status.textContent = 'This page lost contact with the helper. Ask your agent to open it again.';
    }
  });
</script></body></html>`;
}

let port = 0;
let idle;
const resetIdle = () => {
  clearTimeout(idle);
  idle = setTimeout(() => {
    console.log('The Canvas page closed after 15 minutes without use.');
    process.exit(1);
  }, IDLE_MS);
};

const server = createServer(async (req, res) => {
  const send = (status, body, type = 'text/plain; charset=utf-8', extra = {}) => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...extra });
    res.end(body);
  };
  // Only this computer, only this address: blocks DNS-rebinding pages.
  if (req.headers.host !== `127.0.0.1:${port}`) return send(403, 'Forbidden');
  if (req.method === 'GET' && req.url === `/${token}`) {
    resetIdle();
    const nonce = randomBytes(16).toString('base64');
    return send(200, page(nonce), 'text/html; charset=utf-8', {
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    });
  }
  if (req.method !== 'POST' || req.url !== `/${token}/save`) return send(404, 'Not found');
  resetIdle();
  if (req.headers.origin && req.headers.origin !== `http://127.0.0.1:${port}`) return send(403, 'Forbidden');
  if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return send(415, 'Expected JSON');
  let result;
  try {
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 16 * 1024) return send(413, 'Too large');
    }
    const body = JSON.parse(raw);
    result = await save({
      canvasToken: String(body.canvasToken ?? ''),
      canvasUrl: String(body.canvasUrl ?? ''),
      siteUrl: String(body.siteUrl ?? ''),
    });
  } catch {
    result = { ok: false, message: 'Something went wrong while saving. Try again.' };
  }
  console.log(`${result.ok ? '✓' : '✗'} ${result.message}`);
  send(200, JSON.stringify(result), 'application/json');
  if (result.ok) setTimeout(() => process.exit(0), 300);
  return undefined;
});

server.listen(0, '127.0.0.1', () => {
  port = server.address().port;
  const url = `http://127.0.0.1:${port}/${token}`;
  console.log(`Your Canvas page is ready. If it doesn’t open, go to:\n  ${url}`);
  resetIdle();
  const [command, args, extra] =
    process.platform === 'darwin'
      ? ['open', [url], {}]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '""', url], { windowsVerbatimArguments: true }]
        : ['xdg-open', [url], {}];
  const child = spawn(command, args, { stdio: 'ignore', detached: true, ...extra });
  child.on('error', () => {});
  child.unref();
});
