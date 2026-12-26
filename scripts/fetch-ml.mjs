#!/usr/bin/env node
/**
 * scripts/fetch-ml.mjs
 *
 * Consulta a API do Mercado Livre (https://api.mercadolibre.com/sites/MLB/search)
 * e grava as ofertas normalizadas em data/ofertas-ml.json e data/ofertas-ml.js,
 * além do histórico diário de preços em data/historico-ml.json.
 *
 * Requer Node.js 18+ (usa o fetch global). Não precisa instalar dependências.
 *
 * Uso:
 *   node scripts/fetch-ml.mjs
 *   node scripts/fetch-ml.mjs "air fryer" "fone bluetooth"
 *   node scripts/fetch-ml.mjs "notebook" --limit=10 --min-discount=0
 *   node scripts/fetch-ml.mjs --sync-js
 *
 * Sem termos na linha de comando, usa os termos de scripts/config.json
 * (categorias_monitoradas[].termo). Os limites também vêm do config.
 *
 * Cada item gravado tem:
 *   id, title, price, original_price, discount_pct, thumbnail, permalink, affiliate_url,
 *   price_history (lista de { d: 'YYYY-MM-DD', p: preço } com até 180 dias)
 * - thumbnail e permalink sempre em https;
 * - affiliate_url nasce como "" para você preencher depois;
 * - se o arquivo já existir, um affiliate_url já preenchido é preservado
 *   (casado pelo id ou, na falta dele, pelo permalink);
 * - o histórico é mantido em data/historico-ml.json (fonte da verdade, preserva
 *   produtos mesmo quando saem da busca) e embutido em cada oferta como price_history.
 *   É registrado um ponto por dia por produto (o último preço observado no dia).
 *
 * Autenticação (recomendada):
 *   - Rode "node scripts/ml-auth.mjs login --manual" para autorizar pelo OAuth 2.0
 *     do Mercado Livre. O token fica em scripts/ml-auth.local.json (ignorado pelo git).
 *   - O script usa esse token automaticamente, renova com refresh_token quando expira
 *     (precisa de ML_CLIENT_ID/ML_CLIENT_SECRET) e repete a busca uma vez se tomar 401.
 *   - Alternativamente, defina ML_ACCESS_TOKEN (ou MERCADO_LIVRE_ACCESS_TOKEN) para usar
 *     um Bearer avulso; nesse caso não há renovação automática.
 *   - As variáveis também podem ficar em um arquivo .env na raiz do projeto.
 *
 * Estratégia de consulta:
 *   1) Tenta /sites/MLB/search?q=...&limit=... (resultados completos: preço, imagem, link).
 *   2) Se a busca retornar HTTP 403 (bloqueio PolicyAgent, comum em 2026), cai para
 *      /products/search?site_id=MLB&status=active&q=... e complementa cada produto com
 *      /products/{id} (buy_box_winner + pictures). Produtos sem preço disponível são ignorados.
 *
 * Outras variáveis de ambiente opcionais:
 *   ML_API_URL       Sobrescreve a URL do endpoint de busca (padrão: API oficial do MLB).
 *                    O fallback usa o mesmo origin de ML_API_URL (/products/search e /products/{id}).
 *
 * Saídas:
 *   data/ofertas-ml.json    JSON normalizado { updatedAt, offers } (fonte da verdade, com price_history)
 *   data/ofertas-ml.js      window.__VAP_ML_OFFERS__ = { updatedAt, offers } (fallback para file://)
 *   data/historico-ml.json  histórico diário de preços por produto (até 180 dias por produto)
 */

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getAccessToken,
  loadProjectEnv,
  refreshAccessToken,
} from './ml-auth.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, '..');
const CONFIG_PATH = path.join(SCRIPT_DIR, 'config.json');
const OUTPUT_PATH = path.join(ROOT_DIR, 'data', 'ofertas-ml.json');
const OUTPUT_JS_PATH = path.join(ROOT_DIR, 'data', 'ofertas-ml.js');
const HISTORY_PATH = path.join(ROOT_DIR, 'data', 'historico-ml.json');
const HISTORY_MAX_POINTS = 180;
const DEFAULT_API_URL = 'https://api.mercadolibre.com/sites/MLB/search';
const REQUEST_TIMEOUT_MS = 20000;
const MAX_LIMIT_PER_TERM = 50;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toInteger(value, fallback) {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

async function loadJsonFile(filePath, fallback) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function extractOfferList(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') {
    for (const key of ['ofertas', 'offers', 'items', 'results']) {
      if (Array.isArray(parsed[key])) return parsed[key];
    }
  }
  return null;
}

function renderOffersScript(offers, updatedAt) {
  const payload = { updatedAt, offers };
  return [
    '// Arquivo gerado automaticamente por scripts/fetch-ml.mjs — não edite à mão.',
    '// Fonte: data/ofertas-ml.json. Usado como fallback quando o site é aberto via file://,',
    '// cenário em que o navegador bloqueia fetch() de arquivos locais.',
    `window.__VAP_ML_OFFERS__ = ${JSON.stringify(payload, null, 2)};`,
    '',
  ].join('\n');
}

function printHelp() {
  console.log(`Uso:
  node scripts/fetch-ml.mjs [termos...] [opções]
  node scripts/fetch-ml.mjs --sync-js

Sem termos, usa as palavras-chave de scripts/config.json (categorias_monitoradas).

Opções:
  --limit=N          Resultados por termo, de 1 a 50 (padrão: limite_por_palavra do config)
  --min-discount=N   Desconto mínimo em % (padrão: desconto_minimo_percentual do config; 0 salva todos)
  --total=N          Máximo de ofertas no arquivo final (padrão: limite_total_ofertas do config; 0 = sem limite)
  --sync-js          Só regenera data/ofertas-ml.js a partir de data/ofertas-ml.json (não chama a API)
  -h, --help         Mostra esta ajuda

Autenticação (recomendada):
  OAuth 2.0 do Mercado Livre:
    node scripts/ml-auth.mjs login --manual
  O token é salvo em scripts/ml-auth.local.json e renovado sozinho com refresh_token
  quando expira (configure ML_CLIENT_ID e ML_CLIENT_SECRET em .env ou no ambiente).

  Sem token, o script tenta acesso público (normalmente bloqueado com HTTP 403).

Estratégia:
  1) /sites/MLB/search?q=...&limit=...
  2) Se a busca retornar 403, fallback para /products/search + /products/{id}.

Variáveis de ambiente opcionais:
  ML_ACCESS_TOKEN            Bearer avulso (tem prioridade; não renova)
  ML_CLIENT_ID, ML_CLIENT_SECRET, ML_REDIRECT_URI, ML_SCOPE, ML_PKCE, ML_TOKEN_FILE
  ML_API_URL                 URL do endpoint de busca (padrão: ${DEFAULT_API_URL})

Saída:
  data/ofertas-ml.json — JSON { updatedAt, offers: [...] }; cada oferta tem id, title, price,
  original_price, discount_pct, thumbnail (https), permalink, affiliate_url (vazio; links já
  preenchidos são preservados) e price_history (histórico diário: [{ d: 'YYYY-MM-DD', p: preço }]).
  data/ofertas-ml.js   — o mesmo conteúdo em window.__VAP_ML_OFFERS__ para abrir o site via file://.
  data/historico-ml.json — histórico diário de preços por produto (até ${HISTORY_MAX_POINTS} dias por produto).`);
}

function parseArgs(argv, config) {
  const configTerms = Array.isArray(config?.categorias_monitoradas)
    ? config.categorias_monitoradas.map((entry) => String(entry?.termo ?? '').trim()).filter(Boolean)
    : [];

  const options = {
    terms: [],
    limitPerTerm: toInteger(config?.limite_por_palavra, 10),
    minDiscount: toInteger(config?.desconto_minimo_percentual, 0),
    totalLimit: toInteger(config?.limite_total_ofertas, 0),
    syncJs: false,
    help: false,
  };
  const cliTerms = [];

  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') {
      options.help = true;
      continue;
    }
    if (arg === '--sync-js') {
      options.syncJs = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const [flag, ...rest] = arg.slice(2).split('=');
      const value = rest.join('=');
      if (flag === 'limit' || flag === 'limite') {
        options.limitPerTerm = toInteger(value, options.limitPerTerm);
      } else if (flag === 'min-discount' || flag === 'desconto') {
        options.minDiscount = toInteger(value, options.minDiscount);
      } else if (flag === 'total') {
        options.totalLimit = toInteger(value, options.totalLimit);
      } else {
        console.warn(`[AVISO] Opção desconhecida ignorada: ${arg}`);
      }
      continue;
    }
    cliTerms.push(arg);
  }

  options.limitPerTerm = Math.min(MAX_LIMIT_PER_TERM, Math.max(1, options.limitPerTerm));
  options.minDiscount = Math.min(100, Math.max(0, options.minDiscount));
  options.totalLimit = Math.max(0, options.totalLimit);

  const rawTerms = cliTerms.length ? cliTerms : configTerms;
  const seen = new Set();
  for (const raw of rawTerms) {
    const term = String(raw).trim();
    const key = term.toLowerCase();
    if (!term || seen.has(key)) continue;
    seen.add(key);
    options.terms.push(term);
  }

  return options;
}

function toHttpsUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (/^https:\/\//i.test(raw)) return raw;
  if (/^http:\/\//i.test(raw)) return `https://${raw.slice('http://'.length)}`;
  if (raw.startsWith('//')) return `https:${raw}`;
  return '';
}

function roundMoney(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function normalizeOffer(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const id = String(raw.id ?? '').trim();
  const title = String(raw.title ?? '').trim();
  const priceNumber = Number(raw.price);
  const permalink = toHttpsUrl(raw.permalink);

  if (!id || !title || !Number.isFinite(priceNumber) || priceNumber <= 0 || !permalink) {
    return null;
  }

  const price = roundMoney(priceNumber);
  const originalNumber = Number(raw.original_price);
  const originalPrice =
    Number.isFinite(originalNumber) && roundMoney(originalNumber) > price
      ? roundMoney(originalNumber)
      : price;
  const discountPct =
    originalPrice > price
      ? Math.max(0, Math.min(100, Math.round((1 - price / originalPrice) * 100)))
      : 0;

  return {
    id,
    title,
    price,
    original_price: originalPrice,
    discount_pct: discountPct,
    thumbnail: toHttpsUrl(raw.thumbnail),
    permalink,
    affiliate_url: '',
  };
}

async function loadAffiliateLinks() {
  const byId = new Map();
  const byPermalink = new Map();

  let parsed;
  try {
    parsed = JSON.parse(await readFile(OUTPUT_PATH, 'utf8'));
  } catch {
    return { byId, byPermalink };
  }

  const list = extractOfferList(parsed) || [];
  for (const offer of list) {
    if (!offer || typeof offer !== 'object') continue;
    const affiliateUrl = typeof offer.affiliate_url === 'string' ? offer.affiliate_url.trim() : '';
    if (!affiliateUrl) continue;
    if (offer.id) byId.set(String(offer.id), affiliateUrl);
    if (offer.permalink) byPermalink.set(toHttpsUrl(offer.permalink), affiliateUrl);
  }

  return { byId, byPermalink };
}

/** Normaliza uma lista de pontos { d: 'YYYY-MM-DD', p: number } (aceita arrays e aliases). */
function normalizeHistoryPoints(rawPoints) {
  const byDay = new Map();
  if (Array.isArray(rawPoints)) {
    for (const raw of rawPoints) {
      let day = '';
      let price = NaN;
      if (Array.isArray(raw)) {
        day = String(raw[0] ?? '').trim();
        price = Number(raw[1]);
      } else if (raw && typeof raw === 'object') {
        day = String(raw.d ?? raw.date ?? raw.dia ?? '').trim();
        price = Number(raw.p ?? raw.price ?? raw.preco);
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
      if (!Number.isFinite(price) || price <= 0) continue;
      byDay.set(day, roundMoney(price));
    }
  }
  return [...byDay.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([d, p]) => ({ d, p }))
    .slice(-HISTORY_MAX_POINTS);
}

async function loadHistoryFile() {
  const parsed = await loadJsonFile(HISTORY_PATH, null);
  const produtos = {};
  const source =
    parsed && typeof parsed === 'object' && parsed.produtos && typeof parsed.produtos === 'object'
      ? parsed.produtos
      : {};
  for (const [id, entry] of Object.entries(source)) {
    if (!entry || typeof entry !== 'object') continue;
    const history = normalizeHistoryPoints(entry.history ?? entry.historico);
    if (!history.length) continue;
    produtos[String(id)] = {
      title: String(entry.title ?? entry.titulo ?? '').trim(),
      permalink: toHttpsUrl(entry.permalink ?? entry.link ?? ''),
      history,
    };
  }
  return {
    version: 1,
    updatedAt: parsed && typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    produtos,
  };
}

/** Registra o preço do dia para cada oferta; um ponto por dia por produto. */
function recordPriceHistory(historyState, offers, now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  let changed = false;

  for (const offer of offers) {
    const id = String(offer.id);
    let entry = historyState.produtos[id];
    if (!entry) {
      entry = { title: offer.title, permalink: offer.permalink, history: [] };
      historyState.produtos[id] = entry;
      changed = true;
    }
    if (entry.title !== offer.title) {
      entry.title = offer.title;
      changed = true;
    }
    if (entry.permalink !== offer.permalink) {
      entry.permalink = offer.permalink;
      changed = true;
    }

    const price = roundMoney(offer.price);
    const last = entry.history[entry.history.length - 1];
    if (last && last.d === day) {
      if (last.p !== price) {
        last.p = price;
        changed = true;
      }
    } else if (!last || day > last.d) {
      entry.history.push({ d: day, p: price });
      changed = true;
    } else {
      const existing = entry.history.find((point) => point.d === day);
      if (existing) {
        if (existing.p !== price) {
          existing.p = price;
          changed = true;
        }
      } else {
        entry.history.push({ d: day, p: price });
        entry.history.sort((a, b) => a.d.localeCompare(b.d));
        changed = true;
      }
    }

    if (entry.history.length > HISTORY_MAX_POINTS) {
      entry.history = entry.history.slice(-HISTORY_MAX_POINTS);
      changed = true;
    }
  }

  if (changed) historyState.updatedAt = now.toISOString();
  return changed;
}

function mergeHistoryPoints(...lists) {
  const byDay = new Map();
  for (const list of lists) {
    for (const point of normalizeHistoryPoints(list)) byDay.set(point.d, point.p);
  }
  return [...byDay.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([d, p]) => ({ d, p }))
    .slice(-HISTORY_MAX_POINTS);
}

function attachPriceHistory(offers, historyState) {
  return offers.map((offer) => {
    const entry =
      offer && offer.id != null ? historyState.produtos[String(offer.id)] : undefined;
    const fromMaster = entry ? entry.history : [];
    return { ...offer, price_history: mergeHistoryPoints(fromMaster, offer?.price_history) };
  });
}

function buildHeaders(token = '') {
  const headers = {
    Accept: 'application/json',
    'User-Agent': 'ValeAPena-FetchML/1.0 (+https://vale-a-pena.github.io)',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function createAuthContext() {
  const access = await getAccessToken();
  const context = {
    headers: buildHeaders(access.token),
    source: access.source,
    tokenFile: access.tokenFile,
    canRefresh: Boolean(access.canRefresh),
    async refresh() {
      try {
        const next = await refreshAccessToken({ tokenFile: access.tokenFile });
        this.headers = buildHeaders(next.access_token);
        this.canRefresh = Boolean(next.refresh_token);
        if (!next.refresh_token) {
          console.warn(
            '[auth] Aviso: a renovação não retornou novo refresh_token; faça login novamente quando o access token expirar.'
          );
        }
        return next;
      } catch (error) {
        const wrapped = new Error(
          `Falha ao renovar o token automaticamente: ${error?.message || error}. ` +
            'Faça login novamente: node scripts/ml-auth.mjs login --manual'
        );
        wrapped.retryable = false;
        wrapped.isRefreshError = true;
        wrapped.cause = error;
        throw wrapped;
      }
    },
  };
  return context;
}

function createHttpError(status, details) {
  let message = `HTTP ${status}`;
  if (details) message += ` (${details})`;
  if (status === 401 || status === 403) {
    message +=
      '. Autentique-se com "node scripts/ml-auth.mjs login --manual" ou defina ML_ACCESS_TOKEN com um token de acesso válido do Mercado Livre.';
  }
  const error = new Error(message);
  error.status = status;
  error.retryable = status === 429 || status >= 500;
  return error;
}

function resolveApiEndpoints(apiUrl) {
  const search = new URL(apiUrl);
  return {
    searchUrl: search.toString(),
    productsSearchUrl: `${search.origin}/products/search`,
    productDetailBase: `${search.origin}/products/`,
  };
}

/**
 * Faz uma requisição GET autenticada, renovando o token uma vez em caso de 401
 * e repetindo uma vez em erros transitórios (429/5xx/rede).
 */
async function requestJson(url, auth, term) {
  let lastError;
  let retriedAuth = false;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: auth.headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (response.status === 401 && auth.canRefresh && !retriedAuth) {
        retriedAuth = true;
        console.warn(`[ML] Token rejeitado (401) em "${term}"; renovando com refresh_token...`);
        await auth.refresh();
        attempt -= 1; // a renovação não consome a tentativa de rede
        continue;
      }

      if (!response.ok) {
        const body = await response.text().catch(() => '');
        let details = body.slice(0, 160);
        try {
          const parsed = JSON.parse(body);
          details = parsed?.message || parsed?.error || details;
        } catch {
          // Corpo não é JSON; mantém o trecho bruto.
        }
        throw createHttpError(response.status, details);
      }

      return await response.json();
    } catch (error) {
      lastError = error;
      const canRetry = attempt < 2 && error?.retryable !== false;
      if (!canRetry) break;
      await sleep(800 * attempt);
    }
  }

  throw lastError;
}

/** Converte um produto de catálogo (/products/{id}) no formato de item da busca. */
function productToSearchItem(product) {
  if (!product || typeof product !== 'object') return null;
  const id = String(product.id ?? '').trim();
  const title = String(product.name ?? product.title ?? '').trim();
  if (!id || !title) return null;

  const winner = product.buy_box_winner;
  if (!winner || typeof winner !== 'object') return null;

  const price = Number(winner.price);
  if (!Number.isFinite(price) || price <= 0) return null;

  const pictures = Array.isArray(product.pictures) ? product.pictures : [];
  const firstPicture =
    pictures.find((pic) => pic && typeof pic === 'object' && (pic.url || pic.secure_url)) || null;
  const thumbnail = firstPicture
    ? firstPicture.url || firstPicture.secure_url
    : product.thumbnail || product.secure_thumbnail || '';

  const permalink =
    String(product.permalink ?? '').trim() ||
    `https://www.mercadolivre.com.br/p/${encodeURIComponent(id)}`;

  return {
    id,
    title,
    price,
    original_price: winner.original_price,
    thumbnail,
    permalink,
  };
}

/**
 * Fallback usado quando /sites/MLB/search retorna 403 (bloqueio PolicyAgent).
 * Usa /products/search + /products/{id} (buy_box_winner e pictures).
 */
async function fetchProductsFallback(term, limit, endpoints, auth) {
  const url = new URL(endpoints.productsSearchUrl);
  url.searchParams.set('site_id', 'MLB');
  url.searchParams.set('status', 'active');
  url.searchParams.set('q', term);
  url.searchParams.set('limit', String(limit));

  const data = await requestJson(url, auth, term);
  if (!data || !Array.isArray(data.results)) {
    throw new Error('Resposta inesperada de /products/search: campo "results" ausente.');
  }

  const products = data.results.slice(0, limit);
  const items = [];
  let detailFailures = 0;

  for (const summary of products) {
    const productId = String(summary?.id ?? '').trim();
    if (!productId) continue;

    let detail = summary && summary.buy_box_winner ? summary : null;
    if (!detail) {
      try {
        detail = await requestJson(
          `${endpoints.productDetailBase}${encodeURIComponent(productId)}`,
          auth,
          term
        );
      } catch (error) {
        if (error?.isRefreshError) throw error;
        detailFailures += 1;
        console.warn(`[ML] Falha ao consultar /products/${productId}: ${error?.message || error}`);
        continue;
      }
    }

    const item = productToSearchItem(detail);
    if (item) items.push(item);
  }

  if (!items.length) {
    throw new Error(
      'nenhum produto com preço disponível (buy_box_winner ausente ou detalhes inacessíveis)' +
        (detailFailures ? `; ${detailFailures} detalhe(s) falharam` : '')
    );
  }
  return items;
}

async function fetchTerm(term, limit, apiUrl, auth) {
  const endpoints = resolveApiEndpoints(apiUrl);
  const url = new URL(endpoints.searchUrl);
  url.searchParams.set('q', term);
  url.searchParams.set('limit', String(limit));

  try {
    const data = await requestJson(url, auth, term);
    if (!data || !Array.isArray(data.results)) {
      throw new Error('Resposta inesperada da API: campo "results" ausente.');
    }
    return data.results;
  } catch (error) {
    if (error?.status !== 403) throw error;
    console.warn(
      `[ML] Busca em /sites/MLB/search bloqueada (HTTP 403) para "${term}"; ` +
        'tentando fallback em /products/search + /products/{id}...'
    );
    try {
      return await fetchProductsFallback(term, limit, endpoints, auth);
    } catch (fallbackError) {
      const combined = new Error(
        `busca em /sites/MLB/search bloqueada (${error?.message || error}); ` +
          `fallback /products/search falhou: ${fallbackError?.message || fallbackError}`
      );
      combined.status = fallbackError?.status || 403;
      throw combined;
    }
  }
}

async function syncJsFromJson() {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(OUTPUT_PATH, 'utf8'));
  } catch (error) {
    console.error(`[ML] Não foi possível ler ${OUTPUT_PATH}: ${error?.message || error}`);
    process.exitCode = 1;
    return;
  }

  const offers = extractOfferList(parsed);
  if (!offers) {
    console.error(
      '[ML] Formato inesperado em data/ofertas-ml.json (esperado { updatedAt, offers } ou uma lista de ofertas).'
    );
    process.exitCode = 1;
    return;
  }

  let updatedAt = '';
  if (!Array.isArray(parsed) && parsed && typeof parsed === 'object') {
    const fromJson = Date.parse(String(parsed.updatedAt || ''));
    if (Number.isFinite(fromJson)) updatedAt = new Date(fromJson).toISOString();
  }
  if (!updatedAt) {
    try {
      const info = await stat(OUTPUT_PATH);
      if (info.mtime instanceof Date && !Number.isNaN(info.mtime.getTime())) {
        updatedAt = info.mtime.toISOString();
      }
    } catch {
      // usa o horário atual
    }
  }
  if (!updatedAt) updatedAt = new Date().toISOString();

  // Mantém o histórico mestre coerente com o JSON (semeia produtos ausentes usando
  // o price_history da oferta ou, na falta dele, o preço atual na data do JSON).
  const jsonDay = /^\d{4}-\d{2}-\d{2}$/.test(updatedAt.slice(0, 10))
    ? updatedAt.slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  const historyState = await loadHistoryFile();
  let historyChanged = false;
  for (const offer of offers) {
    if (!offer || typeof offer !== 'object' || offer.id == null) continue;
    const id = String(offer.id).trim();
    if (!id) continue;
    let points = normalizeHistoryPoints(offer.price_history);
    if (!points.length) {
      const price = Number(offer.price);
      if (Number.isFinite(price) && price > 0) {
        points = [{ d: jsonDay, p: roundMoney(price) }];
      }
    }
    if (!points.length) continue;
    const title = String(offer.title ?? '').trim();
    const permalink = toHttpsUrl(offer.permalink);
    const entry = historyState.produtos[id];
    if (!entry) {
      historyState.produtos[id] = { title, permalink, history: points };
      historyChanged = true;
    } else {
      const merged = mergeHistoryPoints(entry.history, points);
      if (JSON.stringify(merged) !== JSON.stringify(entry.history)) {
        entry.history = merged;
        historyChanged = true;
      }
      if (title && entry.title !== title) {
        entry.title = title;
        historyChanged = true;
      }
      if (permalink && entry.permalink !== permalink) {
        entry.permalink = permalink;
        historyChanged = true;
      }
    }
  }
  if (historyChanged) {
    historyState.updatedAt = new Date().toISOString();
    await mkdir(path.dirname(HISTORY_PATH), { recursive: true });
    await writeFile(HISTORY_PATH, `${JSON.stringify(historyState, null, 2)}\n`, 'utf8');
  }

  const enrichedOffers = attachPriceHistory(offers, historyState);
  await mkdir(path.dirname(OUTPUT_JS_PATH), { recursive: true });
  await writeFile(OUTPUT_JS_PATH, renderOffersScript(enrichedOffers, updatedAt), 'utf8');
  console.log(
    `[OK] data/ofertas-ml.js gerado a partir de data/ofertas-ml.json (${offers.length} oferta(s)).`
  );
}

async function main() {
  loadProjectEnv();
  const config = await loadJsonFile(CONFIG_PATH, {});
  const options = parseArgs(process.argv.slice(2), config);

  if (options.help) {
    printHelp();
    return;
  }

  if (options.syncJs) {
    await syncJsFromJson();
    return;
  }

  if (!options.terms.length) {
    console.error(
      '[ML] Nenhum termo de busca informado. Passe termos por argumento ou configure "categorias_monitoradas" em scripts/config.json.'
    );
    process.exitCode = 1;
    return;
  }

  const apiUrl = String(process.env.ML_API_URL || DEFAULT_API_URL).trim() || DEFAULT_API_URL;
  try {
    const parsedUrl = new URL(apiUrl);
    if (!/^https?:$/.test(parsedUrl.protocol)) throw new Error('protocolo inválido');
  } catch {
    console.error(`[ML] URL da API inválida: ${apiUrl}`);
    process.exitCode = 1;
    return;
  }

  let auth;
  try {
    auth = await createAuthContext();
  } catch (error) {
    console.error(`[ML] Falha na autenticação: ${error?.message || error}`);
    process.exitCode = 1;
    return;
  }

  if (auth.source === 'env') {
    console.log('[ML] Autenticação: token Bearer das variáveis de ambiente.');
  } else if (auth.source === 'file') {
    console.log(`[ML] Autenticação: token OAuth de ${auth.tokenFile}.`);
  } else if (auth.source === 'refresh') {
    console.log(
      `[ML] Autenticação: access token expirado renovado via refresh_token (${auth.tokenFile}).`
    );
  } else {
    console.log(
      '[ML] Autenticação: sem token (tentando acesso público). Para autenticar: node scripts/ml-auth.mjs login --manual'
    );
  }

  const previousLinks = await loadAffiliateLinks();
  const offersById = new Map();

  let okRequests = 0;
  let failedRequests = 0;
  let totalResults = 0;
  let filteredByDiscount = 0;
  let invalidResults = 0;

  console.log(
    `[ML] Buscando ${options.terms.length} termo(s) em ${apiUrl} ` +
      `(limite de ${options.limitPerTerm} por termo, desconto mínimo de ${options.minDiscount}%)...`
  );

  for (const term of options.terms) {
    try {
      const results = await fetchTerm(term, options.limitPerTerm, apiUrl, auth);
      okRequests += 1;
      totalResults += results.length;

      let kept = 0;
      for (const raw of results) {
        const offer = normalizeOffer(raw);
        if (!offer) {
          invalidResults += 1;
          continue;
        }
        if (offer.discount_pct < options.minDiscount) {
          filteredByDiscount += 1;
          continue;
        }
        if (offersById.has(offer.id)) continue;

        // Mantém links de afiliado já preenchidos manualmente em execuções anteriores.
        offer.affiliate_url =
          previousLinks.byId.get(offer.id) ||
          previousLinks.byPermalink.get(offer.permalink) ||
          '';

        offersById.set(offer.id, offer);
        kept += 1;
      }

      console.log(`[ML] "${term}": ${results.length} resultado(s), ${kept} novo(s) aproveitado(s).`);
    } catch (error) {
      failedRequests += 1;
      console.error(`[ML] Falha ao buscar "${term}": ${error?.message || error}`);
    }
  }

  if (okRequests === 0) {
    console.error(
      '[ML] Nenhuma consulta funcionou. O arquivo data/ofertas-ml.json foi mantido intacto.'
    );
    process.exitCode = 1;
    return;
  }

  let offers = [...offersById.values()];
  if (!offers.length) {
    console.error(
      `[ML] Nenhuma oferta aproveitada (${totalResults} resultado(s), ` +
        `${filteredByDiscount} abaixo do desconto mínimo, ${invalidResults} inválido(s)). ` +
        'O arquivo data/ofertas-ml.json foi mantido intacto.'
    );
    process.exitCode = 1;
    return;
  }

  offers.sort(
    (a, b) => b.discount_pct - a.discount_pct || a.price - b.price || a.id.localeCompare(b.id)
  );
  if (options.totalLimit > 0 && offers.length > options.totalLimit) {
    offers = offers.slice(0, options.totalLimit);
  }

  const now = new Date();
  const updatedAt = now.toISOString();
  const historyState = await loadHistoryFile();
  recordPriceHistory(historyState, offers, now);
  const offersWithHistory = attachPriceHistory(offers, historyState);

  const offersPayload = { updatedAt, offers: offersWithHistory };
  await mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await writeFile(OUTPUT_PATH, `${JSON.stringify(offersPayload, null, 2)}\n`, 'utf8');
  await writeFile(OUTPUT_JS_PATH, renderOffersScript(offersWithHistory, updatedAt), 'utf8');
  await writeFile(HISTORY_PATH, `${JSON.stringify(historyState, null, 2)}\n`, 'utf8');

  const affiliateCount = offersWithHistory.filter((offer) => offer.affiliate_url).length;
  const historyPoints = offersWithHistory.reduce(
    (total, offer) => total + (offer.price_history?.length || 0),
    0
  );
  console.log(
    `[OK] data/ofertas-ml.json, data/ofertas-ml.js e data/historico-ml.json salvos com ${offersWithHistory.length} oferta(s) ` +
      `(${totalResults} resultado(s) recebido(s), ${filteredByDiscount} abaixo do desconto mínimo, ` +
      `${invalidResults} inválido(s), ${affiliateCount} link(s) de afiliado preservado(s), ` +
      `${historyPoints} ponto(s) de histórico).`
  );
  if (failedRequests > 0) {
    console.warn(`[AVISO] ${failedRequests} termo(s) falharam; um resultado parcial foi salvo.`);
  }
}

main().catch((error) => {
  if (error?.name === 'OAuthError') {
    console.error(`[ML] ${error.message}`);
  } else {
    console.error(`[ML] Erro inesperado: ${error?.stack || error}`);
  }
  process.exitCode = 1;
});
