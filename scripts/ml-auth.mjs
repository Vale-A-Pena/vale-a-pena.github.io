#!/usr/bin/env node
/**
 * scripts/ml-auth.mjs
 *
 * OAuth 2.0 do Mercado Livre — replica o fluxo Server side (Authorization Code)
 * documentado em https://developers.mercadolivre.com.br/pt_br/autenticacao-e-autorizacao
 *
 * - Authorization URL: response_type=code, client_id, redirect_uri, state e scope opcional
 * - PKCE opcional (S256), habilitado com --pkce ou ML_PKCE=1 (somente para apps com PKCE ativo)
 * - Troca do code em POST /oauth/token com application/x-www-form-urlencoded
 * - refresh_token de uso único: cada renovação grava o novo refresh_token recebido
 * - access_token enviado como "Authorization: Bearer <token>" nas chamadas à API
 *
 * Uso:
 *   node scripts/ml-auth.mjs login [--manual] [--no-browser] [--pkce|--no-pkce]
 *   node scripts/ml-auth.mjs refresh
 *   node scripts/ml-auth.mjs status
 *   node scripts/ml-auth.mjs doctor
 *   node scripts/ml-auth.mjs logout
 *
 * Requer Node.js 18+. Sem dependências externas.
 */

import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, '..');
const ENV_PATH = path.join(ROOT_DIR, '.env');

export const DEFAULT_AUTH_URL = 'https://auth.mercadolivre.com.br/authorization';
export const DEFAULT_OAUTH_URL = 'https://api.mercadolibre.com/oauth/token';
export const DEFAULT_REDIRECT_URI = 'http://localhost:8787/callback';
export const DEFAULT_TOKEN_FILE = path.join(SCRIPT_DIR, 'ml-auth.local.json');

const REQUEST_TIMEOUT_MS = 20000;
const EXPIRY_SKEW_MS = 60000;
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const FALLBACK_EXPIRES_IN = 21600; // 6 horas, conforme documentação
const USER_AGENT = 'ValeAPena-MLAuth/1.0 (+https://vale-a-pena.github.io)';

const ERROR_HINTS = {
  invalid_client:
    'client_id e/ou client_secret inválidos. Confira ML_CLIENT_ID e ML_CLIENT_SECRET.',
  invalid_grant:
    'authorization_code ou refresh_token inválido, expirado, já utilizado ou redirect_uri diferente do cadastrado. Se o refresh falhar, faça login novamente.',
  invalid_scope: 'Escopo inválido. Valores permitidos: offline_access, read e write.',
  invalid_request:
    'Requisição inválida: falta parâmetro obrigatório, há valor duplicado ou malformado.',
  unsupported_grant_type: 'grant_type inválido. Use authorization_code ou refresh_token.',
  forbidden:
    'Acesso proibido (403): verifique permissões/escopos, IP bloqueado ou o país da conta.',
  local_rate_limited: 'Muitas requisições (429). Aguarde alguns segundos e tente novamente.',
  unauthorized_client:
    'O aplicativo não tem grant ou permissões (scopes) suficientes para este usuário.',
  unauthorized_application: 'O aplicativo está bloqueado e não pode operar.',
  invalid_operator_user_id:
    'Quem autorizou é operador/colaborador. Use a conta administradora do Mercado Livre.',
  access_denied: 'A autorização foi negada ou cancelada no Mercado Livre.',
};

export class OAuthError extends Error {
  constructor(code, description = '', status = 0) {
    const hint = ERROR_HINTS[code] || '';
    let message;
    if (status || hint) {
      const head = code || `HTTP ${status}`;
      const desc = description && description.toLowerCase() !== String(code).toLowerCase()
        ? `: ${description}`
        : '';
      message = `${head}${desc}${hint ? ` — ${hint}` : ''}`;
    } else {
      message = description || code || 'Erro de autenticação';
    }
    super(message);
    this.name = 'OAuthError';
    this.code = code || 'oauth_error';
    this.description = description || '';
    this.status = status || 0;
    this.retryable = false;
  }
}

function readEnv(name) {
  return String(process.env[name] ?? '').trim();
}

function parseBoolean(value, fallback = false) {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (['1', 'true', 'yes', 'sim', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'nao', 'não', 'off'].includes(normalized)) return false;
  return fallback;
}

/**
 * Carrega pares KEY=VALUE de .env na raiz do projeto sem sobrescrever variáveis já definidas.
 * O .env já é ignorado pelo .gitignore.
 */
export function loadProjectEnv(envPath = ENV_PATH) {
  let content;
  try {
    content = readFileSync(envPath, 'utf8');
  } catch {
    return false;
  }
  if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);

  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    const quote = value[0] === '"' || value[0] === "'" ? value[0] : '';
    if (quote) {
      let end = -1;
      for (let i = 1; i < value.length; i += 1) {
        if (quote === '"' && value[i] === '\\') {
          i += 1;
          continue;
        }
        if (value[i] === quote) {
          end = i;
          break;
        }
      }
      if (end > 0) {
        let inner = value.slice(1, end);
        if (quote === '"') {
          inner = inner
            .replace(/\\n/g, '\n')
            .replace(/\\r/g, '\r')
            .replace(/\\t/g, '\t')
            .replace(/\\"/g, '"')
            .replace(/\\\\/g, '\\');
        }
        value = inner; // ignora comentários/espaços após a aspa de fechamento
      } else {
        value = value.replace(/\s+#.*$/, '').trim();
      }
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }
    if (!(key in process.env)) process.env[key] = value;
  }
  return true;
}

export function normalizeScope(value) {
  return String(value ?? '').trim().split(/\s+/).filter(Boolean).join(' ');
}

export function resolveTokenFile(value = readEnv('ML_TOKEN_FILE')) {
  const raw = String(value ?? '').trim();
  if (!raw) return DEFAULT_TOKEN_FILE;
  return path.isAbsolute(raw) ? raw : path.resolve(ROOT_DIR, raw);
}

export function getAuthConfig() {
  return {
    clientId: readEnv('ML_CLIENT_ID'),
    clientSecret: readEnv('ML_CLIENT_SECRET'),
    redirectUri: readEnv('ML_REDIRECT_URI') || DEFAULT_REDIRECT_URI,
    scope: normalizeScope(readEnv('ML_SCOPE')),
    authUrl: readEnv('ML_AUTH_URL') || DEFAULT_AUTH_URL,
    oauthUrl: readEnv('ML_OAUTH_URL') || DEFAULT_OAUTH_URL,
    tokenFile: resolveTokenFile(),
    pkce: parseBoolean(readEnv('ML_PKCE'), false),
    envAccessToken: readEnv('ML_ACCESS_TOKEN') || readEnv('MERCADO_LIVRE_ACCESS_TOKEN'),
  };
}

export function normalizeTokenPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !payload.access_token) {
    throw new OAuthError('invalid_response', 'Resposta do /oauth/token sem access_token.');
  }
  const now = Date.now();
  const expiresInRaw = Number(payload.expires_in);
  const expiresIn =
    Number.isFinite(expiresInRaw) && expiresInRaw > 0
      ? Math.trunc(expiresInRaw)
      : FALLBACK_EXPIRES_IN;
  const token = {
    access_token: String(payload.access_token),
    token_type: String(payload.token_type || 'bearer'),
    expires_in: expiresIn,
    scope: payload.scope != null ? String(payload.scope) : '',
    user_id: payload.user_id ?? null,
    refresh_token: payload.refresh_token != null ? String(payload.refresh_token) : '',
    obtained_at: new Date(now).toISOString(),
    expires_at: new Date(now + expiresIn * 1000).toISOString(),
  };
  if (token.refresh_token) token.refresh_obtained_at = token.obtained_at;
  return token;
}

export async function readTokenFile(tokenFile) {
  let raw;
  try {
    raw = await readFile(tokenFile, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new OAuthError('', `Não foi possível ler ${tokenFile}: ${error?.message || error}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new OAuthError(
      '',
      `Arquivo de token inválido (JSON malformado): ${tokenFile}. Faça login novamente.`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OAuthError('', `Arquivo de token inválido: ${tokenFile}. Faça login novamente.`);
  }
  return parsed;
}

export async function writeTokenFile(tokenFile, tokenInfo) {
  await mkdir(path.dirname(tokenFile), { recursive: true });
  const tempFile = `${tokenFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tempFile, `${JSON.stringify(tokenInfo, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await chmod(tempFile, 0o600).catch(() => {});
    await rename(tempFile, tokenFile);
    await chmod(tokenFile, 0o600).catch(() => {});
  } catch (error) {
    await unlink(tempFile).catch(() => {});
    throw new OAuthError('', `Não foi possível gravar ${tokenFile}: ${error?.message || error}`);
  }
}

export function tokenExpiresAt(tokenInfo) {
  if (!tokenInfo || typeof tokenInfo !== 'object') return NaN;
  const explicit = Date.parse(String(tokenInfo.expires_at ?? ''));
  if (Number.isFinite(explicit)) return explicit;
  const obtained = Date.parse(String(tokenInfo.obtained_at ?? ''));
  const expiresIn = Number(tokenInfo.expires_in);
  if (Number.isFinite(obtained) && Number.isFinite(expiresIn) && expiresIn > 0) {
    return obtained + expiresIn * 1000;
  }
  return NaN;
}

export function isAccessTokenExpired(tokenInfo, now = Date.now(), skewMs = EXPIRY_SKEW_MS) {
  if (!tokenInfo?.access_token) return true;
  const expiresAt = tokenExpiresAt(tokenInfo);
  if (!Number.isFinite(expiresAt)) return false; // desconhecida: tenta usar; um 401 dispara refresh
  return now + skewMs >= expiresAt;
}

export function createPkcePair() {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge, codeChallengeMethod: 'S256' };
}

export function buildAuthorizationUrl({
  authUrl,
  clientId,
  redirectUri,
  scope = '',
  state,
  codeChallenge = '',
  codeChallengeMethod = 'S256',
}) {
  const url = new URL(authUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('state', state);
  const normalizedScope = normalizeScope(scope);
  if (normalizedScope) url.searchParams.set('scope', normalizedScope);
  if (codeChallenge) {
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', codeChallengeMethod);
  }
  return url.toString();
}

async function postToken(oauthUrl, params) {
  let response;
  try {
    response = await fetch(oauthUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': USER_AGENT,
      },
      body: params.toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new OAuthError(
      'network_error',
      `Falha de rede ao chamar ${oauthUrl}: ${error?.message || error}`
    );
  }

  const text = await response.text().catch(() => '');
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // Resposta não-JSON: usa o texto bruto como descrição.
  }

  if (!response.ok) {
    const statusFallback = {
      400: 'invalid_request',
      401: 'invalid_client',
      403: 'forbidden',
      429: 'local_rate_limited',
    };
    const code = String(body?.error || statusFallback[response.status] || `http_${response.status}`);
    const description = String(
      body?.error_description || body?.message || text.slice(0, 300) || ''
    ).trim();
    throw new OAuthError(code, description, response.status);
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new OAuthError(
      'invalid_response',
      `Resposta inválida de ${oauthUrl} (esperado JSON com access_token).`
    );
  }
  return body;
}

export async function exchangeAuthorizationCode({
  oauthUrl,
  clientId,
  clientSecret,
  code,
  redirectUri,
  codeVerifier = '',
}) {
  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: clientId,
    client_secret: clientSecret,
    code,
    redirect_uri: redirectUri,
  });
  if (codeVerifier) params.set('code_verifier', codeVerifier);
  const payload = await postToken(oauthUrl, params);
  return normalizeTokenPayload(payload);
}

export async function refreshAccessToken(overrides = {}) {
  const config = getAuthConfig();
  const oauthUrl = overrides.oauthUrl || config.oauthUrl;
  const clientId = overrides.clientId || config.clientId;
  const clientSecret = overrides.clientSecret || config.clientSecret;
  const tokenFile = overrides.tokenFile || config.tokenFile;

  const previous = overrides.tokenInfo || (await readTokenFile(tokenFile));
  if (!previous) {
    throw new OAuthError(
      '',
      `Nenhum token encontrado em ${tokenFile}. Faça login: node scripts/ml-auth.mjs login`
    );
  }
  if (!previous.refresh_token) {
    throw new OAuthError(
      '',
      `O token em ${tokenFile} não tem refresh_token. Faça login novamente: node scripts/ml-auth.mjs login`
    );
  }
  if (!clientId || !clientSecret) {
    throw new OAuthError(
      '',
      'Defina ML_CLIENT_ID e ML_CLIENT_SECRET (ambiente ou .env) para renovar o token.'
    );
  }

  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: previous.refresh_token,
  });
  const payload = await postToken(oauthUrl, params);
  const next = normalizeTokenPayload(payload);
  await writeTokenFile(tokenFile, next);
  return next;
}

/**
 * Resolve o token para chamadas à API:
 * 1) ML_ACCESS_TOKEN / MERCADO_LIVRE_ACCESS_TOKEN (se definido, não renova);
 * 2) arquivo de token salvo pelo login; renova sozinho se estiver expirado.
 */
export async function getAccessToken() {
  const config = getAuthConfig();
  if (config.envAccessToken) {
    return {
      token: config.envAccessToken,
      source: 'env',
      canRefresh: false,
      tokenFile: config.tokenFile,
    };
  }

  const info = await readTokenFile(config.tokenFile);
  if (!info) {
    return { token: '', source: 'none', canRefresh: false, tokenFile: config.tokenFile };
  }

  if (info.access_token && !isAccessTokenExpired(info)) {
    return {
      token: info.access_token,
      source: 'file',
      canRefresh: Boolean(info.refresh_token),
      tokenFile: config.tokenFile,
    };
  }

  if (!info.refresh_token) {
    throw new OAuthError(
      '',
      info.access_token
        ? 'O access token salvo expirou e não há refresh_token. Faça login novamente: node scripts/ml-auth.mjs login'
        : 'O arquivo de token não tem access_token nem refresh_token. Faça login: node scripts/ml-auth.mjs login'
    );
  }

  const next = await refreshAccessToken({ tokenFile: config.tokenFile, tokenInfo: info });
  if (!next.refresh_token) {
    console.warn(
      '[auth] Aviso: a renovação não retornou novo refresh_token; faça login novamente quando o access token expirar.'
    );
  }
  return {
    token: next.access_token,
    source: 'refresh',
    canRefresh: Boolean(next.refresh_token),
    tokenFile: config.tokenFile,
  };
}

function parseRedirectUri(redirectUri) {
  let url;
  try {
    url = new URL(redirectUri);
  } catch {
    throw new OAuthError('', `redirect_uri inválido: ${redirectUri}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new OAuthError('', `redirect_uri precisa usar http ou https: ${redirectUri}`);
  }
  if (url.hash) {
    throw new OAuthError('', 'O redirect_uri não pode conter fragmento (#).');
  }
  return url;
}

function stateMatches(received, expected) {
  if (typeof received !== 'string' || !received) return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]
  );
}

function renderPage(title, message, ok) {
  const accent = ok ? '#16a34a' : '#dc2626';
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — Vale a Pena?</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f1115; color: #e5e7eb; font-family: system-ui, sans-serif; }
  main { max-width: 560px; margin: 24px; padding: 28px; border-radius: 16px; background: #181b22; border-top: 4px solid ${accent}; }
  h1 { margin: 0 0 12px; font-size: 1.35rem; color: ${accent}; }
  p { margin: 0; line-height: 1.5; overflow-wrap: anywhere; }
</style>
</head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></main></body>
</html>`;
}

function sendHtml(res, status, html) {
  const body = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    Connection: 'close',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
  });
  res.end(body);
}

function respondAndThen(res, status, html, callback) {
  let called = false;
  const done = () => {
    if (called) return;
    called = true;
    callback();
  };
  res.once('finish', done);
  res.once('close', done);
  sendHtml(res, status, html);
}

function openBrowser(url) {
  try {
    let command;
    let args;
    if (process.platform === 'win32') {
      command = 'rundll32';
      args = ['url.dll,FileProtocolHandler', url];
    } else if (process.platform === 'darwin') {
      command = 'open';
      args = [url];
    } else {
      command = 'xdg-open';
      args = [url];
    }
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Se não der para abrir o navegador, a URL já foi impressa no terminal.
  }
}

async function waitForLocalCallback({ config, authUrl, state, exchange, timeoutMs, noBrowser }) {
  const redirect = parseRedirectUri(config.redirectUri);
  const loopbackHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
  if (redirect.protocol !== 'http:' || !loopbackHosts.has(redirect.hostname.toLowerCase())) {
    throw new OAuthError(
      '',
      `O modo local só funciona com redirect_uri em http://localhost, 127.0.0.1 ou [::1]. ` +
        `Para ${config.redirectUri}, use --manual ou ajuste ML_REDIRECT_URI para o endereço ` +
        'cadastrado no aplicativo.'
    );
  }

  const host = redirect.hostname === '[::1]' ? '::1' : redirect.hostname;
  const port = Number(redirect.port || 80);

  let settled = false;
  let timer = null;
  let resolveResult;
  let rejectResult;
  const resultPromise = new Promise((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  const closeServer = () => {
    if (timer) clearTimeout(timer);
    try {
      server.close();
    } catch {
      // servidor já fechado
    }
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
  };
  const resolveOnce = (value) => {
    if (settled) return;
    settled = true;
    closeServer();
    resolveResult(value);
  };
  const rejectOnce = (error) => {
    if (settled) return;
    settled = true;
    closeServer();
    rejectResult(error);
  };

  let exchanging = false;
  const server = createServer((req, res) => {
    let reqUrl;
    try {
      reqUrl = new URL(req.url || '/', config.redirectUri);
    } catch {
      sendHtml(res, 400, renderPage('Requisição inválida', 'URL inválida.', false));
      return;
    }
    if (reqUrl.pathname !== redirect.pathname) {
      sendHtml(res, 404, renderPage('Não encontrado', 'Rota de callback desconhecida.', false));
      return;
    }
    if (req.method !== 'GET') {
      sendHtml(res, 405, renderPage('Método não permitido', 'Use GET no callback.', false));
      return;
    }

    const params = reqUrl.searchParams;
    const receivedState = params.get('state') || '';
    if (!stateMatches(receivedState, state)) {
      sendHtml(
        res,
        400,
        renderPage(
          'State inválido',
          'O parâmetro state não confere com o desta autorização. Volte ao terminal e inicie o login novamente.',
          false
        )
      );
      return;
    }

    const errorCode = params.get('error');
    if (errorCode) {
      const error = new OAuthError(
        errorCode,
        params.get('error_description') || params.get('error_reason') || ''
      );
      respondAndThen(
        res,
        400,
        renderPage('Autorização não concluída', error.message, false),
        () => rejectOnce(error)
      );
      return;
    }

    const code = params.get('code') || '';
    if (!code) {
      const error = new OAuthError('', 'O callback não trouxe o parâmetro code.');
      respondAndThen(
        res,
        400,
        renderPage('Código ausente', error.message, false),
        () => rejectOnce(error)
      );
      return;
    }

    if (exchanging) {
      sendHtml(
        res,
        409,
        renderPage('Callback já recebido', 'Esta autorização já está sendo processada. Volte ao terminal.', true)
      );
      return;
    }

    exchanging = true;
    exchange(code)
      .then((tokenInfo) => {
        respondAndThen(
          res,
          200,
          renderPage(
            'Autorização concluída',
            'Token salvo com sucesso. Você já pode fechar esta aba e voltar ao terminal.',
            true
          ),
          () => resolveOnce(tokenInfo)
        );
      })
      .catch((error) => {
        exchanging = false;
        respondAndThen(
          res,
          502,
          renderPage('Falha ao trocar o código por token', error?.message || String(error), false),
          () => rejectOnce(error)
        );
      });
  });

  try {
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListening);
        reject(
          new OAuthError(
            '',
            `Não foi possível escutar em ${host}:${port} (${error?.code || error?.message}). ` +
              'Verifique se a porta já está em uso ou use ML_REDIRECT_URI com outra porta.'
          )
        );
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
  } catch (error) {
    resultPromise.catch(() => {});
    throw error;
  }

  server.on('error', (error) => {
    rejectOnce(
      new OAuthError('', `Erro no servidor de callback: ${error?.message || String(error)}`)
    );
  });

  timer = setTimeout(() => {
    rejectOnce(
      new OAuthError(
        '',
        `Tempo esgotado aguardando o callback em ${config.redirectUri}. Execute o login novamente.`
      )
    );
  }, timeoutMs);
  timer.unref?.();

  console.log(`[auth] Aguardando o callback em ${config.redirectUri} ...`);
  if (!noBrowser) openBrowser(authUrl);
  return resultPromise;
}

function parseManualCallback(input, { state, redirectUri }) {
  const raw = String(input ?? '').trim();
  if (!raw) {
    throw new OAuthError('', 'Nenhuma URL de redirecionamento foi informada.');
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new OAuthError(
      '',
      'URL inválida. Cole a URL completa de redirecionamento ' +
        '(ex.: http://localhost:8787/callback?code=...&state=...).'
    );
  }
  const redirect = parseRedirectUri(redirectUri);
  if (parsed.origin !== redirect.origin || parsed.pathname !== redirect.pathname) {
    throw new OAuthError(
      '',
      `A URL colada não corresponde ao redirect_uri configurado (${redirectUri}).`
    );
  }
  const params = parsed.searchParams;
  const receivedState = params.get('state') || '';
  if (!stateMatches(receivedState, state)) {
    throw new OAuthError(
      '',
      'O parâmetro state da URL não confere com o desta autorização. Refaça o login.'
    );
  }
  const errorCode = params.get('error');
  if (errorCode) {
    throw new OAuthError(errorCode, params.get('error_description') || params.get('error_reason') || '');
  }
  const code = params.get('code') || '';
  if (!code) {
    throw new OAuthError('', 'A URL de redirecionamento não contém o parâmetro code.');
  }
  return code;
}

async function readManualCallbackLine() {
  process.stdout.write('[auth] Cole a URL completa de redirecionamento (Ctrl+C para cancelar):\n> ');
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY),
  });
  try {
    for await (const line of rl) {
      const trimmed = String(line ?? '').trim();
      if (trimmed) return trimmed;
    }
  } finally {
    rl.close();
  }
  throw new OAuthError('', 'Nenhuma URL de redirecionamento foi recebida.');
}

export async function loginInteractive(config, { manual = false, noBrowser = false, timeoutMs = LOGIN_TIMEOUT_MS } = {}) {
  if (!config?.clientId || !config?.clientSecret) {
    throw new OAuthError(
      '',
      'Defina ML_CLIENT_ID e ML_CLIENT_SECRET (ambiente ou .env) antes de fazer login.'
    );
  }

  const redirect = parseRedirectUri(config.redirectUri);
  const state = randomBytes(32).toString('base64url');
  const pkce = config.pkce ? createPkcePair() : null;
  const authUrl = buildAuthorizationUrl({
    authUrl: config.authUrl,
    clientId: config.clientId,
    redirectUri: config.redirectUri,
    scope: config.scope,
    state,
    codeChallenge: pkce?.codeChallenge || '',
    codeChallengeMethod: pkce?.codeChallengeMethod || 'S256',
  });

  const exchange = async (code) => {
    const tokenInfo = await exchangeAuthorizationCode({
      oauthUrl: config.oauthUrl,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      code,
      redirectUri: config.redirectUri,
      codeVerifier: pkce?.codeVerifier || '',
    });
    await writeTokenFile(config.tokenFile, tokenInfo);
    return tokenInfo;
  };

  console.log(`[auth] URL de autorização${pkce ? ' (PKCE S256)' : ''}:\n${authUrl}`);

  if (manual) {
    console.log(
      `[auth] Modo manual: abra a URL, autorize e copie a URL final de redirecionamento ` +
        `(${redirect.origin}${redirect.pathname}?code=...&state=...).`
    );
    const line = await readManualCallbackLine();
    const code = parseManualCallback(line, { state, redirectUri: config.redirectUri });
    return exchange(code);
  }

  return waitForLocalCallback({ config, authUrl, state, exchange, timeoutMs, noBrowser });
}

function maskToken(token) {
  const value = String(token || '');
  if (!value) return '(ausente)';
  if (value.length <= 8) return '****';
  return `****${value.slice(-4)}`;
}

function formatDateTime(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '(desconhecida)';
  return date.toLocaleString('pt-BR');
}

function formatRemaining(ms) {
  if (!Number.isFinite(ms)) return 'validade desconhecida';
  if (ms <= 0) return 'expirado';
  const totalMinutes = Math.floor(ms / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts = [];
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  parts.push(`${minutes}min`);
  return parts.join(' ');
}

function printHelp() {
  console.log(`Uso:
  node scripts/ml-auth.mjs login [--manual] [--no-browser] [--pkce|--no-pkce]
                                  [--scope="offline_access read write"]
                                  [--redirect-uri=URL]
  node scripts/ml-auth.mjs refresh
  node scripts/ml-auth.mjs status
  node scripts/ml-auth.mjs doctor
  node scripts/ml-auth.mjs logout

Replica o OAuth 2.0 (Authorization Code, Server side) do Mercado Livre:
  login    Abre a URL de autorização e sobe um servidor local no redirect_uri
           (ou use --manual para colar a URL de callback). Troca o code por tokens.
  refresh  Troca o refresh_token atual por um novo access_token + refresh_token
           (o refresh_token é de uso único; o novo é salvo no lugar do antigo).
  status   Mostra usuário, escopo, validade e presença de refresh_token (sem expor tokens).
  doctor   Diagnostica .env, credenciais, redirect_uri, PKCE e token salvo (sem expor segredos).
  logout   Remove o arquivo de token local (não revoga a autorização no Mercado Livre).

O DevCenter do Mercado Livre exige HTTPS no redirect_uri. O fluxo mais simples é
cadastrar https://vale-a-pena.github.io/callback.html no app, definir o mesmo valor
em ML_REDIRECT_URI e rodar "login --manual": o navegador volta para callback.html,
que mostra a URL completa para você colar no terminal. O servidor local (http em
loopback) continua disponível para apps que aceitem http://localhost.

Variáveis (ambiente ou .env na raiz do projeto):
  ML_CLIENT_ID       APP ID do aplicativo (obrigatório para login/refresh)
  ML_CLIENT_SECRET   Secret Key do aplicativo (obrigatório para login/refresh)
  ML_REDIRECT_URI    Igual ao cadastrado no app (padrão: ${DEFAULT_REDIRECT_URI})
  ML_SCOPE           Escopos separados por espaço (opcional; ex.: offline_access read write)
  ML_PKCE            1/true ativa PKCE S256 (padrão: desligado; use só se o app tiver PKCE)
  ML_TOKEN_FILE      Arquivo de token (padrão: scripts/ml-auth.local.json; ignorado pelo git)
  ML_AUTH_URL        Sobrescreve a URL de autorização (para testes)
  ML_OAUTH_URL       Sobrescreve a URL do token (para testes)

Exemplo de .env (veja também .env.example):
  ML_CLIENT_ID=1234567890123456
  ML_CLIENT_SECRET=seu_secret
  ML_REDIRECT_URI=https://vale-a-pena.github.io/callback.html
  ML_SCOPE=offline_access read write`);
}

function parseAuthArgs(argv) {
  const options = {
    command: '',
    help: false,
    manual: false,
    noBrowser: false,
    pkce: undefined,
    scope: undefined,
    redirectUri: undefined,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      options.help = true;
    } else if (arg === '--manual') {
      options.manual = true;
    } else if (arg === '--no-browser') {
      options.noBrowser = true;
    } else if (arg === '--pkce') {
      options.pkce = true;
    } else if (arg === '--no-pkce') {
      options.pkce = false;
    } else if (arg === '--scope' || arg === '--redirect-uri') {
      const value = argv[i + 1];
      if (value === undefined) throw new OAuthError('', `Falta informar um valor para ${arg}.`);
      i += 1;
      if (arg === '--scope') options.scope = value;
      else options.redirectUri = value;
    } else if (arg.startsWith('--scope=')) {
      options.scope = arg.slice('--scope='.length);
    } else if (arg.startsWith('--redirect-uri=')) {
      options.redirectUri = arg.slice('--redirect-uri='.length);
    } else if (arg.startsWith('-')) {
      throw new OAuthError('', `Opção desconhecida: ${arg}. Use --help.`);
    } else if (!options.command) {
      options.command = arg.toLowerCase();
    } else {
      throw new OAuthError('', `Argumento inesperado: ${arg}. Use --help.`);
    }
  }
  return options;
}

function applyCliOverrides(config, options) {
  if (options.scope !== undefined) config.scope = normalizeScope(options.scope);
  if (options.redirectUri !== undefined) config.redirectUri = String(options.redirectUri).trim();
  if (options.pkce !== undefined) config.pkce = options.pkce;
  return config;
}

async function printStatus(config) {
  console.log(`Arquivo de token: ${config.tokenFile}`);
  const info = await readTokenFile(config.tokenFile);
  if (!info) {
    console.log('Status: sem token salvo. Faça login: node scripts/ml-auth.mjs login');
    return 1;
  }

  const now = Date.now();
  const expiresAt = tokenExpiresAt(info);
  const remaining = expiresAt - now;
  const valid = !isAccessTokenExpired(info, now, 0);

  console.log(`Usuário (user_id): ${info.user_id ?? '(não informado)'}`);
  console.log(`Access token: ${maskToken(info.access_token)} (${info.token_type || 'bearer'})`);
  console.log(`Escopo: ${info.scope || '(não informado)'}`);
  console.log(
    `Access token expira em: ${formatDateTime(info.expires_at)} ` +
      `(${Number.isFinite(expiresAt) ? formatRemaining(remaining) : 'validade desconhecida'})`
  );
  console.log(
    `Refresh token: ${info.refresh_token ? `presente (${maskToken(info.refresh_token)})` : 'ausente'}`
  );

  if (valid) {
    console.log('Status: access token válido.');
    return 0;
  }

  if (!info.refresh_token) {
    console.log('Status: access token expirado/ausente e sem refresh_token. Faça login novamente.');
  } else if (config.clientId && config.clientSecret) {
    console.log(
      'Status: access token expirado. Renove com "node scripts/ml-auth.mjs refresh" ' +
        '(o fetch-ml também renova sozinho).'
    );
  } else {
    console.log(
      'Status: access token expirado e sem ML_CLIENT_ID/ML_CLIENT_SECRET para renovar. ' +
        'Configure as credenciais ou faça login novamente.'
    );
  }
  return 1;
}

async function printDoctor(config) {
  console.log('[auth] Diagnóstico da configuração OAuth do Mercado Livre\n');

  console.log(
    `.env: ${
      existsSync(ENV_PATH)
        ? `encontrado em ${ENV_PATH}`
        : `não encontrado em ${ENV_PATH} (usando apenas variáveis de ambiente)`
    }`
  );

  const hasId = Boolean(config.clientId);
  const hasSecret = Boolean(config.clientSecret);
  console.log(`ML_CLIENT_ID: ${hasId ? `presente (${maskToken(config.clientId)})` : 'AUSENTE'}`);
  console.log(`ML_CLIENT_SECRET: ${hasSecret ? 'presente (oculto)' : 'AUSENTE'}`);

  let redirect = null;
  try {
    redirect = parseRedirectUri(config.redirectUri);
  } catch (error) {
    console.log(`ML_REDIRECT_URI: ${config.redirectUri}`);
    console.log(`  [ERRO] ${error?.message || error}`);
  }
  if (redirect) {
    console.log(`ML_REDIRECT_URI: ${config.redirectUri}`);
    const loopbackHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
    if (redirect.protocol === 'http:' && loopbackHosts.has(redirect.hostname.toLowerCase())) {
      console.log(
        '  Callback local (http em loopback) disponível. Se o app exigir HTTPS no DevCenter, use "login --manual".'
      );
    } else if (redirect.protocol === 'https:') {
      console.log(
        '  HTTPS: o servidor local não atende HTTPS; use "node scripts/ml-auth.mjs login --manual" e cole a URL completa de callback.'
      );
    } else {
      console.log(
        '  [AVISO] O servidor local só atende http em loopback; para este endereço use "login --manual".'
      );
    }
  }

  console.log(`ML_SCOPE: ${config.scope || '(não definido; o app usará o padrão)'}`);
  console.log(`ML_PKCE: ${config.pkce ? 'ativado (S256)' : 'desligado'}`);
  console.log(`Arquivo de token: ${config.tokenFile}`);

  const info = await readTokenFile(config.tokenFile);
  if (!info) {
    console.log('Token salvo: nenhum');
  } else {
    const now = Date.now();
    const valid = Boolean(info.access_token) && !isAccessTokenExpired(info, now, 0);
    console.log(
      `Token salvo: ${valid ? 'access token válido' : 'access token ausente/expirado'} | ` +
        `refresh_token: ${info.refresh_token ? 'presente' : 'ausente'} | ` +
        `user_id: ${info.user_id ?? '(não informado)'}`
    );
  }

  if (config.envAccessToken) {
    console.log('Modo efetivo: ML_ACCESS_TOKEN/MERCADO_LIVRE_ACCESS_TOKEN (Bearer avulso; não renova).');
  } else if (info) {
    console.log('Modo efetivo: token OAuth do arquivo (renova sozinho com refresh_token).');
  } else {
    console.log('Modo efetivo: sem token (a API do Mercado Livre deve responder 401/403).');
  }

  console.log('\nPróximos passos:');
  const hasCreds = hasId && hasSecret;
  const accessValid = Boolean(
    info && info.access_token && !isAccessTokenExpired(info, Date.now(), 0)
  );
  const canRenew = Boolean(info && info.refresh_token && hasCreds);
  const ready = Boolean(config.envAccessToken || accessValid || canRenew);

  if (!hasCreds) {
    if (config.envAccessToken) {
      console.log(
        ' - [AVISO] ML_CLIENT_ID/ML_CLIENT_SECRET ausentes: o Bearer de ML_ACCESS_TOKEN não é renovado sozinho.'
      );
    } else {
      console.log(
        ' - Copie .env.example para .env e preencha ML_CLIENT_ID e ML_CLIENT_SECRET (DevCenter > Suas aplicações).'
      );
    }
  }
  if (!config.envAccessToken && !info) {
    console.log(' - Faça login: node scripts/ml-auth.mjs login --manual');
  } else if (info && !config.envAccessToken) {
    if (!info.refresh_token) {
      console.log(
        ' - [AVISO] Token salvo sem refresh_token: será preciso novo login quando o access token expirar.'
      );
    } else if (!hasCreds) {
      console.log(
        ' - Preencha ML_CLIENT_ID e ML_CLIENT_SECRET para que a renovação automática funcione.'
      );
    }
  }
  console.log(
    ready
      ? ' - Configuração pronta. Teste a coleta: node scripts/fetch-ml.mjs'
      : ' - Depois de configurar, rode: node scripts/fetch-ml.mjs'
  );
  console.log(' - Status detalhado: node scripts/ml-auth.mjs status');
  return ready ? 0 : 1;
}

async function main() {
  loadProjectEnv();
  const options = parseAuthArgs(process.argv.slice(2));

  if (options.help || options.command === 'help') {
    printHelp();
    return;
  }
  if (!options.command) {
    printHelp();
    process.exitCode = 1;
    return;
  }

  const config = applyCliOverrides(getAuthConfig(), options);

  if (options.command === 'login') {
    const tokenInfo = await loginInteractive(config, options);
    console.log(
      `[OK] Autorizado. user_id: ${tokenInfo.user_id ?? '(não informado)'} | ` +
        `escopo: ${tokenInfo.scope || '(não informado)'}`
    );
    console.log(
      `[OK] Token salvo em ${config.tokenFile} (expira em ${formatDateTime(tokenInfo.expires_at)}).`
    );
    if (!tokenInfo.refresh_token) {
      console.warn(
        '[auth] Aviso: a resposta não trouxe refresh_token; será necessário novo login quando o access token expirar.'
      );
    }
    console.log('[auth] Próximo passo: node scripts/fetch-ml.mjs');
    return;
  }

  if (options.command === 'refresh') {
    const next = await refreshAccessToken({ tokenFile: config.tokenFile });
    console.log(
      `[OK] Token renovado para o usuário ${next.user_id ?? '(não informado)'} ` +
        `(escopo: ${next.scope || '(não informado)'}).`
    );
    console.log(
      `[OK] Tokens atualizados em ${config.tokenFile} ` +
        `(access token expira em ${formatDateTime(next.expires_at)}).`
    );
    if (!next.refresh_token) {
      console.warn(
        '[auth] Aviso: a resposta não trouxe novo refresh_token; faça login novamente quando o access token expirar.'
      );
    }
    return;
  }

  if (options.command === 'status') {
    process.exitCode = await printStatus(config);
    return;
  }

  if (options.command === 'doctor') {
    process.exitCode = await printDoctor(config);
    return;
  }

  if (options.command === 'logout') {
    try {
      await unlink(config.tokenFile);
      console.log(`[OK] Token local removido: ${config.tokenFile}`);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        console.log(`[auth] Nenhum token local em ${config.tokenFile}.`);
      } else {
        throw new OAuthError('', `Não foi possível remover ${config.tokenFile}: ${error?.message || error}`);
      }
    }
    console.log(
      '[auth] A autorização no Mercado Livre não é revogada por este comando; ' +
        'para revogar, use "Administrar Permissões" no painel Meus Aplicativos.'
    );
    return;
  }

  throw new OAuthError('', `Comando desconhecido: ${options.command}. Use --help.`);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const current = fileURLToPath(import.meta.url);
  const entry = path.resolve(process.argv[1]);
  return process.platform === 'win32'
    ? current.toLowerCase() === entry.toLowerCase()
    : current === entry;
}

if (isMainModule()) {
  main().catch((error) => {
    if (error instanceof OAuthError) {
      console.error(`[auth] ${error.message}`);
    } else {
      console.error(`[auth] Erro inesperado: ${error?.stack || error}`);
    }
    process.exitCode = 1;
  });
}
