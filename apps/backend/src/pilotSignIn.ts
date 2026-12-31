import type { Context } from 'hono';

// An iPhone Home Screen app never shows the browser's password prompt, so a page
// load answered with one leaves a blank screen. People sign in here instead, and a
// signed cookie keeps them signed in. Basic authentication still works for scripts.

const COOKIE = 'plantcare_session';
const SESSION_SECONDS = 365 * 24 * 60 * 60;
const encoder = new TextEncoder();

export function sameText(supplied: string, expected: string): boolean {
  const a = encoder.encode(supplied);
  const b = encoder.encode(expected);
  return a.length === b.length && crypto.subtle.timingSafeEqual(a, b);
}

// Signed with the password, so changing the password ends every session.
async function sign(expires: string, password: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const bytes = await crypto.subtle.sign('HMAC', key, encoder.encode('plantcare-session:' + expires));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

const now = () => Math.floor(Date.now() / 1000);

export async function hasSession(req: Request, password: string): Promise<boolean> {
  const match = /(?:^|;\s*)plantcare_session=(\d{1,12})\.([0-9a-f]{64})(?:;|$)/.exec(
    req.headers.get('Cookie') ?? '',
  );
  if (!match || Number(match[1]) <= now()) return false;
  return sameText(match[2], await sign(match[1], password));
}

// iOS fetches Home Screen icons without the session cookie, and shows a letter if refused.
// Rename the icons when the artwork changes, because phones keep old copies.
const PUBLIC_FILES = [
  '/manifest.webmanifest',
  '/icon-sprout-180.png',
  '/icon-sprout-192.png',
  '/icon-sprout-512.png',
  // Copies of the 180 icon. A signed-out Safari can't update its saved page, which
  // still asks for the first name. iOS tries the second when a page's icon fails.
  '/icon-180.png',
  '/apple-touch-icon.png',
];
export function isPublicFile(req: Request): boolean {
  return (
    (req.method === 'GET' || req.method === 'HEAD') &&
    PUBLIC_FILES.includes(new URL(req.url).pathname)
  );
}

/** Only a person opening a page gets the form. The service worker must never cache it. */
export function wantsPage(req: Request): boolean {
  return (
    !new URL(req.url).pathname.startsWith('/api/') &&
    (req.headers.get('Accept') ?? '').includes('text/html')
  );
}

export async function signIn(c: Context, password: string): Promise<Response> {
  // The app sends no referrer, so the browser reports this form's Origin as null.
  const site = c.req.header('Sec-Fetch-Site');
  if (site && site !== 'same-origin' && site !== 'none')
    return c.json({ ok: false, kind: 'error', message: 'forbidden' }, 403);
  const supplied = (await c.req.parseBody()).password;
  if (typeof supplied !== 'string' || !sameText(supplied.trim(), password)) return signInPage(true);
  const expires = String(now() + SESSION_SECONDS);
  // Safari refuses Secure cookies from a local preview.
  const secure = new URL(c.req.url).protocol === 'https:' ? '; Secure' : '';
  c.header(
    'Set-Cookie',
    `${COOKIE}=${expires}.${await sign(expires, password)}; Path=/; Max-Age=${SESSION_SECONDS}; HttpOnly; SameSite=Lax${secure}`,
  );
  return c.redirect('/', 303);
}

export function signInPage(wrong = false): Response {
  return new Response(PAGE.replace('<!--error-->', wrong ? ERROR : ''), {
    status: 401,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

const ERROR = '<p id="error" role="alert">That password didn’t work. Check it and try again.</p>';
// Everything else is inline, because only PUBLIC_FILES load before signing in.
const PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
    <meta name="theme-color" media="(prefers-color-scheme: light)" content="#faf6ee" />
    <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0f1a12" />
    <meta name="apple-mobile-web-app-capable" content="yes" />
    <link rel="manifest" href="/manifest.webmanifest" />
    <link rel="apple-touch-icon" href="/icon-sprout-180.png" />
    <link rel="icon" href="/icon-sprout-192.png" />
    <title>PlantCare</title>
    <style>
      :root { color-scheme: light; --paper: #faf6ee; --ink: #1f3826; --line: #566052; --accent: #1f3826; --contrast: #faf6ee; }
      @media (prefers-color-scheme: dark) {
        :root { color-scheme: dark; --paper: #0f1a12; --ink: #faf6ee; --line: #c0c8bb; --accent: #b8c5a6; --contrast: #0f1a12; }
      }
      * { box-sizing: border-box; }
      html { background: var(--paper); color: var(--ink); font: 400 1rem/1.55 Inter, system-ui, sans-serif; }
      body { margin: 0; padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left); }
      main { width: min(100% - 2.5rem, 24rem); margin: 18vh auto 3rem; }
      h1 { margin: 0 0 0.5rem; font: 600 2rem/1.2 Fraunces, Georgia, serif; }
      p { margin: 0 0 1.5rem; }
      label { display: block; font-weight: 600; }
      input:not([hidden]), button { display: block; width: 100%; min-height: 48px; border-radius: 10px; font: inherit; }
      input { margin: 0.4rem 0 1rem; padding: 0 0.8rem; border: 1px solid var(--line); background: transparent; color: inherit; }
      button { border: 0; background: var(--accent); color: var(--contrast); font-weight: 600; cursor: pointer; }
      input:focus-visible, button:focus-visible { outline: 3px solid #698ab0; outline-offset: 3px; }
      #error { margin: 0 0 1rem; font-weight: 600; }
    </style>
  </head>
  <body>
    <main>
      <h1>PlantCare</h1>
      <p>Sign in to open your garden. You’ll stay signed in on this device.</p>
      <form method="post" action="/signin">
        <input name="username" value="garden" autocomplete="username" hidden />
        <label for="password">Password</label>
        <input id="password" name="password" type="password" autocomplete="current-password" autocapitalize="none" required />
        <!--error-->
        <button>Sign in</button>
      </form>
    </main>
  </body>
</html>
`;
