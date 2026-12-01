// Optional authentication: HTTP Basic auth and/or OpenID Connect (authorization code flow with PKCE).
// No roles: whoever is authenticated may do everything.
import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify, constants } from 'crypto';
import express from 'express';

const SESSION_COOKIE = 'hv_session';
const LOGIN_COOKIE = 'hv_oidc';
const SESSION_TTL_S = 12 * 60 * 60; // 12 hours
const LOGIN_TTL_S = 10 * 60; // time allowed for the round trip to the identity provider
const CLOCK_SKEW_S = 60;
const TIMEOUT_MS = 15_000;
const FAILED_LOGIN_DELAY_MS = 1000; // slows down password guessing
// Reachable without login: the login page and what it needs
const PUBLIC_PATHS = new Set(['/login.html', '/style.css']);

// ---------- Configuration ----------

export function authConfig(env) {
  const errors = [];

  let basic = null;
  if (env.AUTH_USER || env.AUTH_PASSWORD) {
    if (!env.AUTH_USER || !env.AUTH_PASSWORD) errors.push('AUTH_USER and AUTH_PASSWORD must be set together');
    else basic = { user: env.AUTH_USER, password: env.AUTH_PASSWORD };
  }

  let oidc = null;
  if (env.OIDC_ISSUER || env.OIDC_CLIENT_ID || env.OIDC_REDIRECT_URL) {
    const missing = ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_REDIRECT_URL'].filter((k) => !env[k]);
    if (missing.length) errors.push(`OIDC needs ${missing.join(', ')}`);
    let redirect;
    try {
      redirect = new URL(env.OIDC_REDIRECT_URL);
      if (!/^https?:$/.test(redirect.protocol)) throw new Error();
    } catch {
      if (env.OIDC_REDIRECT_URL) errors.push('OIDC_REDIRECT_URL must be an http(s) URL');
    }
    if (!missing.length && redirect) {
      oidc = {
        issuer: env.OIDC_ISSUER.replace(/\/+$/, ''),
        clientId: env.OIDC_CLIENT_ID,
        clientSecret: env.OIDC_CLIENT_SECRET || null,
        redirectUrl: redirect.toString(),
        callbackPath: redirect.pathname,
        origin: redirect.origin,
        secure: redirect.protocol === 'https:',
        scopes: env.OIDC_SCOPES || 'openid profile email',
      };
    }
  }

  // Without SESSION_SECRET every restart logs everybody out (they get logged in again silently by the IdP)
  const secret = env.SESSION_SECRET || randomBytes(32).toString('hex');
  return { basic, oidc, secret, errors };
}

// ---------- Small helpers ----------

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (s) => createHash('sha256').update(s).digest();
// Constant-time comparison for strings of any length
const safeEqual = (a, b) => timingSafeEqual(sha256(a), sha256(b));

function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function setCookie(res, name, value, { maxAge, path = '/', secure }) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, `Max-Age=${maxAge}`, 'HttpOnly', 'SameSite=Lax'];
  if (secure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

// Signed (not encrypted) cookie value: payload.signature
function sign(secret, data) {
  const payload = b64url(JSON.stringify(data));
  return `${payload}.${b64url(createHmac('sha256', secret).update(payload).digest())}`;
}

function unsign(secret, value) {
  const [payload, sig] = (value || '').split('.');
  if (!payload || !sig) return null;
  const expected = b64url(createHmac('sha256', secret).update(payload).digest());
  if (!safeEqual(sig, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return data.exp > Date.now() / 1000 ? data : null;
  } catch {
    return null;
  }
}

// Only local paths, no open redirects
const safeReturn = (path) => (typeof path === 'string' && /^\/(?![/\\])/.test(path) ? path : '/');

async function getJson(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const detail = body?.error_description || body?.error || `HTTP ${res.status}`;
    throw new Error(`${new URL(url).host}: ${detail}`);
  }
  if (!body) throw new Error(`${new URL(url).host}: expected JSON`);
  return body;
}

// ---------- Basic auth ----------

function basicUser(basic, req) {
  const header = req.headers.authorization || '';
  if (!basic || !/^Basic /i.test(header)) return null;
  const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString();
  const i = decoded.indexOf(':');
  if (i < 0) return null;
  const user = decoded.slice(0, i);
  const password = decoded.slice(i + 1);
  // Evaluate both, so the timing does not tell whether the user name was right
  const ok = safeEqual(user, basic.user) & safeEqual(password, basic.password);
  return ok ? user : null;
}

// ---------- OIDC ----------

function oidcClient(oidc) {
  let discovery = null; // cached provider metadata
  let jwks = null; // cached signing keys

  async function meta() {
    if (!discovery) {
      const doc = await getJson(`${oidc.issuer}/.well-known/openid-configuration`);
      if (doc.issuer?.replace(/\/+$/, '') !== oidc.issuer) throw new Error(`Issuer mismatch: discovery says "${doc.issuer}"`);
      discovery = doc;
    }
    return discovery;
  }

  async function key(kid, refresh = false) {
    if (!jwks || refresh) jwks = (await getJson((await meta()).jwks_uri)).keys || [];
    const k = jwks.find((k) => (kid ? k.kid === kid : (k.use ?? 'sig') === 'sig'));
    // Unknown key id: the provider may have rotated its keys
    if (!k && !refresh) return key(kid, true);
    if (!k) throw new Error('ID token signed with an unknown key');
    return createPublicKey({ key: k, format: 'jwk' });
  }

  async function verifyIdToken(token, nonce) {
    const [h, p, s] = String(token).split('.');
    if (!h || !p || !s) throw new Error('Malformed ID token');
    const header = JSON.parse(Buffer.from(h, 'base64url').toString());
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString());

    const alg = header.alg || '';
    const hash = { 256: 'sha256', 384: 'sha384', 512: 'sha512' }[alg.slice(2)];
    const publicKey = await key(header.kid);
    const data = Buffer.from(`${h}.${p}`);
    const sig = Buffer.from(s, 'base64url');
    let valid;
    if (/^RS(256|384|512)$/.test(alg)) valid = verify(hash, data, publicKey, sig);
    else if (/^PS(256|384|512)$/.test(alg)) {
      valid = verify(hash, data, { key: publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, sig);
    } else if (/^ES(256|384|512)$/.test(alg)) valid = verify(hash, data, { key: publicKey, dsaEncoding: 'ieee-p1363' }, sig);
    else if (alg === 'EdDSA') valid = verify(null, data, publicKey, sig);
    else throw new Error(`Unsupported ID token algorithm "${alg}"`);
    if (!valid) throw new Error('Invalid ID token signature');

    const now = Date.now() / 1000;
    const aud = [].concat(claims.aud);
    if (claims.iss?.replace(/\/+$/, '') !== oidc.issuer) throw new Error('ID token from wrong issuer');
    if (!aud.includes(oidc.clientId)) throw new Error('ID token for another client');
    if (aud.length > 1 && claims.azp && claims.azp !== oidc.clientId) throw new Error('ID token for another client');
    if (!(claims.exp > now - CLOCK_SKEW_S)) throw new Error('ID token expired');
    if (claims.nonce !== nonce) throw new Error('ID token nonce mismatch');
    return claims;
  }

  async function exchange(code, verifier) {
    const m = await meta();
    const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: oidc.redirectUrl, code_verifier: verifier });
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
    const methods = m.token_endpoint_auth_methods_supported || ['client_secret_basic'];
    if (oidc.clientSecret && methods.includes('client_secret_basic')) {
      const enc = (s) => encodeURIComponent(s).replace(/%20/g, '+');
      headers.Authorization = 'Basic ' + Buffer.from(`${enc(oidc.clientId)}:${enc(oidc.clientSecret)}`).toString('base64');
    } else {
      body.set('client_id', oidc.clientId);
      if (oidc.clientSecret) body.set('client_secret', oidc.clientSecret);
    }
    const tokens = await getJson(m.token_endpoint, { method: 'POST', headers, body });
    if (!tokens.id_token) throw new Error('Token response contains no ID token');
    return tokens.id_token;
  }

  return { meta, exchange, verifyIdToken };
}

// ---------- Express wiring ----------

// Registers the /auth routes and the auth middleware. Call before the static files and the API.
// Browsers sign in on /login.html (password form and/or "Sign in with SSO"); both end in the same session cookie.
// Scripts can send a Basic auth header instead.
export function setupAuth(app, config) {
  const { basic, oidc, secret } = config;
  if (!basic && !oidc) {
    app.get('/api/me', (_req, res) => res.json({ user: null, method: null }));
    app.get('/login.html', (_req, res) => res.redirect('/'));
    return;
  }
  const client = oidc && oidcClient(oidc);
  // With OIDC the redirect URL tells; otherwise trust the request (directly or via a TLS-terminating proxy)
  const secure = (req) => oidc?.secure ?? (req.secure || req.headers['x-forwarded-proto'] === 'https');

  function startSession(req, res, user, method) {
    const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_S;
    setCookie(res, SESSION_COOKIE, sign(secret, { user, method, exp }), { maxAge: SESSION_TTL_S, secure: secure(req) });
  }

  // Tells the login page which ways to sign in exist
  app.get('/auth/options', (_req, res) => res.json({ password: !!basic, oidc: !!oidc }));

  if (basic) {
    app.post('/auth/password', express.urlencoded({ extended: false }), async (req, res) => {
      const returnTo = safeReturn(req.body?.returnTo);
      const user = String(req.body?.user ?? '');
      const password = String(req.body?.password ?? '');
      if (safeEqual(user, basic.user) & safeEqual(password, basic.password)) {
        startSession(req, res, user, 'password');
        return res.redirect(303, returnTo);
      }
      await new Promise((r) => setTimeout(r, FAILED_LOGIN_DELAY_MS));
      res.redirect(303, `/login.html?error=password&returnTo=${encodeURIComponent(returnTo)}`);
    });
  }

  if (oidc) {
    app.get('/auth/login', async (req, res) => {
      try {
        const m = await client.meta();
        const state = b64url(randomBytes(16));
        const nonce = b64url(randomBytes(16));
        const verifier = b64url(randomBytes(32));
        const exp = Math.floor(Date.now() / 1000) + LOGIN_TTL_S;
        setCookie(res, LOGIN_COOKIE, sign(secret, { state, nonce, verifier, returnTo: safeReturn(req.query.returnTo), exp }),
          { maxAge: LOGIN_TTL_S, path: oidc.callbackPath, secure: secure(req) });

        const url = new URL(m.authorization_endpoint);
        url.search = new URLSearchParams({
          response_type: 'code',
          client_id: oidc.clientId,
          redirect_uri: oidc.redirectUrl,
          scope: oidc.scopes,
          state,
          nonce,
          code_challenge: b64url(sha256(verifier)),
          code_challenge_method: 'S256',
        });
        res.redirect(url.toString());
      } catch (err) {
        console.error(`OIDC login failed: ${err.message}`);
        res.redirect(303, `/login.html?error=oidc&returnTo=${encodeURIComponent(safeReturn(req.query.returnTo))}`);
      }
    });

    app.get(oidc.callbackPath, async (req, res) => {
      const login = unsign(secret, cookies(req)[LOGIN_COOKIE]);
      setCookie(res, LOGIN_COOKIE, '', { maxAge: 0, path: oidc.callbackPath, secure: secure(req) });
      try {
        if (req.query.error) throw new Error(String(req.query.error_description || req.query.error));
        if (!login) throw new Error('Login expired, please try again');
        if (typeof req.query.state !== 'string' || !safeEqual(req.query.state, login.state)) throw new Error('Invalid state');
        if (typeof req.query.code !== 'string') throw new Error('No authorization code');

        const claims = await client.verifyIdToken(await client.exchange(req.query.code, login.verifier), login.nonce);
        startSession(req, res, claims.preferred_username || claims.email || claims.name || claims.sub, 'oidc');
        res.redirect(safeReturn(login.returnTo));
      } catch (err) {
        console.error(`OIDC callback failed: ${err.message}`);
        res.redirect(303, `/login.html?error=oidc&returnTo=${encodeURIComponent(safeReturn(login?.returnTo))}`);
      }
    });
  }

  // POST, so other sites cannot log users out with a link
  app.post('/auth/logout', async (req, res) => {
    const session = unsign(secret, cookies(req)[SESSION_COOKIE]);
    setCookie(res, SESSION_COOKIE, '', { maxAge: 0, secure: secure(req) });
    // OIDC: also end the session at the identity provider, otherwise "Sign in with SSO" logs in silently again
    const endSession = session?.method === 'oidc' && (await client.meta().then((m) => m.end_session_endpoint, () => null));
    if (!endSession) return res.redirect(303, '/login.html?loggedOut=1');
    const url = new URL(endSession);
    url.searchParams.set('client_id', oidc.clientId);
    url.searchParams.set('post_logout_redirect_uri', oidc.origin + '/');
    res.redirect(303, url.toString());
  });

  app.use((req, res, next) => {
    const session = unsign(secret, cookies(req)[SESSION_COOKIE]);
    if (session) {
      req.user = { name: session.user, method: session.method };
      // Already signed in: no need for the login page
      if (req.path === '/login.html') return res.redirect(safeReturn(req.query.returnTo));
      return next();
    }
    const user = basicUser(basic, req);
    if (user) {
      req.user = { name: user, method: 'basic' };
      return next();
    }
    if (PUBLIC_PATHS.has(req.path)) return next();

    // Browsers that open a page go to the login page (or straight to the identity provider if that is the only way)
    if (req.method === 'GET' && !req.path.startsWith('/api/')) {
      const returnTo = encodeURIComponent(req.originalUrl);
      return res.redirect(basic ? `/login.html?returnTo=${returnTo}` : `/auth/login?returnTo=${returnTo}`);
    }
    // No WWW-Authenticate challenge: it would pop up the browser's password dialog when a session expires.
    // Scripts send the Basic header right away (curl -u).
    res.status(401).json({ error: 'Authentication required' });
  });

  app.get('/api/me', (req, res) => res.json({ user: req.user.name, method: req.user.method }));
}

export function describeAuth({ basic, oidc }) {
  const parts = [];
  if (basic) parts.push('basic');
  if (oidc) parts.push(`oidc (${oidc.issuer})`);
  return parts.length ? parts.join(' + ') : 'off';
}
