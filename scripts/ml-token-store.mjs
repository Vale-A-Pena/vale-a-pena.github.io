#!/usr/bin/env node
/**
 * scripts/ml-token-store.mjs
 *
 * Guarda o token OAuth do Mercado Livre criptografado em scripts/ml-token.enc.json
 * para que o GitHub Actions renove o acesso sem precisar de Personal Access Token (GH_PAT)
 * nem do secret ML_REFRESH_TOKEN.
 *
 * Como funciona:
 *   - O arquivo inteiro do token local (access_token, refresh_token, expiração etc.) é
 *     cifrado com AES-256-GCM.
 *   - A chave é derivada do ML_CLIENT_SECRET com scrypt (salt aleatório por gravação).
 *   - O resultado pode ser commitado com segurança: sem o ML_CLIENT_SECRET (que fica
 *     apenas no GitHub Secrets e no .env local) o conteúdo é inutilizável.
 *   - Se o ML_CLIENT_SECRET for trocado/rotacionado no DevCenter, rode o login local e
 *     `node scripts/ml-token-store.mjs encrypt` novamente.
 *
 * Requer Node.js 18+ (sem dependências externas).
 *
 * Uso:
 *   node scripts/ml-token-store.mjs encrypt [--token-file=...] [--out=...]
 *   node scripts/ml-token-store.mjs decrypt [--in=...] [--out=...]
 *   node scripts/ml-token-store.mjs seed --token=<refresh_token> [--out=...]
 *
 * O `.env` da raiz é carregado automaticamente (ML_CLIENT_SECRET e ML_TOKEN_FILE).
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadProjectEnv, resolveTokenFile, writeTokenFile } from './ml-auth.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ENCRYPTED_FILE = path.join(SCRIPT_DIR, 'ml-token.enc.json');

const FORMAT_VERSION = 1;
const KDF_N = 16384;
const KDF_R = 8;
const KDF_P = 1;
const KEY_LEN = 32;
const SALT_LEN = 16;
const IV_LEN = 12;
const AAD = Buffer.from('vale-a-pena:ml-token:v1', 'utf8');

export class TokenStoreError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TokenStoreError';
  }
}

function requireClientSecret(value) {
  const secret = String(value ?? process.env.ML_CLIENT_SECRET ?? '').trim();
  if (!secret) {
    throw new TokenStoreError(
      'ML_CLIENT_SECRET não definido. Defina a variável de ambiente ou o .env antes de criptografar/descriptografar.'
    );
  }
  return secret;
}

function deriveKey(clientSecret, salt) {
  return scryptSync(String(clientSecret), salt, KEY_LEN, { N: KDF_N, r: KDF_R, p: KDF_P });
}

function normalizeTokenInfo(tokenInfo) {
  if (
    !tokenInfo ||
    typeof tokenInfo !== 'object' ||
    Array.isArray(tokenInfo) ||
    typeof tokenInfo.refresh_token !== 'string' ||
    !tokenInfo.refresh_token.trim()
  ) {
    throw new TokenStoreError('Arquivo de token sem refresh_token. Faça login novamente.');
  }
  return { ...tokenInfo, refresh_token: tokenInfo.refresh_token.trim() };
}

export function isEncryptedEnvelope(value) {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      value.alg === 'aes-256-gcm' &&
      value.kdf === 'scrypt' &&
      typeof value.salt === 'string' &&
      typeof value.iv === 'string' &&
      typeof value.tag === 'string' &&
      typeof value.data === 'string'
  );
}

/**
 * Criptografa o objeto do token (saída de ml-auth/fetch-ml) e devolve o envelope JSON.
 */
export function encryptTokenInfo(tokenInfo, clientSecret, now = new Date()) {
  const secret = requireClientSecret(clientSecret);
  const normalized = normalizeTokenInfo(tokenInfo);
  const salt = randomBytes(SALT_LEN);
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(secret, salt), iv);
  cipher.setAAD(AAD);
  const data = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(normalized), 'utf8')),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return {
    version: FORMAT_VERSION,
    alg: 'aes-256-gcm',
    kdf: 'scrypt',
    kdfParams: { N: KDF_N, r: KDF_R, p: KDF_P },
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: data.toString('base64'),
    updatedAt: now.toISOString(),
  };
}

/**
 * Descriptografa o envelope e devolve o objeto do token. Lança TokenStoreError genérico
 * (sem vazar detalhes) quando a senha/chave não confere ou o arquivo foi alterado.
 */
export function decryptTokenInfo(envelope, clientSecret) {
  const secret = requireClientSecret(clientSecret);
  if (
    !isEncryptedEnvelope(envelope) ||
    envelope.version !== FORMAT_VERSION ||
    !envelope.kdfParams ||
    envelope.kdfParams.N !== KDF_N ||
    envelope.kdfParams.r !== KDF_R ||
    envelope.kdfParams.p !== KDF_P
  ) {
    throw new TokenStoreError('Arquivo de token criptografado inválido ou em formato desconhecido.');
  }

  let plaintext;
  try {
    const iv = Buffer.from(envelope.iv, 'base64');
    const tag = Buffer.from(envelope.tag, 'base64');
    const data = Buffer.from(envelope.data, 'base64');
    const salt = Buffer.from(envelope.salt, 'base64');
    if (iv.length !== IV_LEN || tag.length !== 16 || salt.length !== SALT_LEN || !data.length) {
      throw new Error('formato');
    }
    const decipher = createDecipheriv('aes-256-gcm', deriveKey(secret, salt), iv);
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    throw new TokenStoreError(
      'Não foi possível descriptografar o token do Mercado Livre. Verifique se ML_CLIENT_SECRET é o mesmo usado ao criptografar (ou faça login novamente).'
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    throw new TokenStoreError('Conteúdo descriptografado inválido: não é um JSON de token.');
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    typeof parsed.refresh_token !== 'string' ||
    !parsed.refresh_token.trim()
  ) {
    throw new TokenStoreError('Conteúdo descriptografado inválido: refresh_token ausente.');
  }
  return { ...parsed, refresh_token: parsed.refresh_token.trim() };
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

async function readTokenFileStrict(tokenFile) {
  let raw;
  try {
    raw = await readFile(tokenFile, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new TokenStoreError(
        `Arquivo de token não encontrado: ${tokenFile}. Faça login primeiro (node scripts/ml-auth.mjs login --manual).`
      );
    }
    throw new TokenStoreError(`Não foi possível ler ${tokenFile}: ${error?.message || error}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new TokenStoreError(`Arquivo de token inválido (JSON malformado): ${tokenFile}`);
  }
  return normalizeTokenInfo(parsed);
}

async function writeEncryptedFile(filePath, envelope) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempFile = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tempFile, `${JSON.stringify(envelope, null, 2)}\n`, 'utf8');
    await rename(tempFile, filePath);
  } catch (error) {
    await unlink(tempFile).catch(() => {});
    throw new TokenStoreError(`Não foi possível gravar ${filePath}: ${error?.message || error}`);
  }
}

/**
 * Lê o token local e grava a versão criptografada. Se o token já estiver igual ao que
 * está no arquivo criptografado, não regrava (evita commits desnecessários).
 */
export async function encryptTokenFile({
  tokenFile,
  outFile = DEFAULT_ENCRYPTED_FILE,
  clientSecret = process.env.ML_CLIENT_SECRET,
} = {}) {
  const source = tokenFile || resolveTokenFile();
  const secret = requireClientSecret(clientSecret);
  const tokenInfo = await readTokenFileStrict(source);

  let existing = null;
  try {
    const parsed = JSON.parse(await readFile(outFile, 'utf8'));
    existing = decryptTokenInfo(parsed, secret);
  } catch {
    existing = null;
  }
  if (existing && stableStringify(existing) === stableStringify(tokenInfo)) {
    return { changed: false, outFile, tokenFile: source, tokenInfo };
  }

  const envelope = encryptTokenInfo(tokenInfo, secret);
  await writeEncryptedFile(outFile, envelope);
  return { changed: true, outFile, tokenFile: source, tokenInfo };
}

/**
 * Descriptografa o arquivo versionado para o arquivo de token local (permissão 0600).
 */
export async function decryptTokenFile({
  inFile = DEFAULT_ENCRYPTED_FILE,
  outFile,
  clientSecret = process.env.ML_CLIENT_SECRET,
} = {}) {
  const target = outFile || resolveTokenFile();
  const secret = requireClientSecret(clientSecret);
  let raw;
  try {
    raw = await readFile(inFile, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new TokenStoreError(`Arquivo de token criptografado não encontrado: ${inFile}`);
    }
    throw new TokenStoreError(`Não foi possível ler ${inFile}: ${error?.message || error}`);
  }
  let envelope;
  try {
    envelope = JSON.parse(raw);
  } catch {
    throw new TokenStoreError(`Arquivo de token criptografado inválido (JSON malformado): ${inFile}`);
  }
  const tokenInfo = decryptTokenInfo(envelope, secret);
  await writeTokenFile(target, tokenInfo);
  return { changed: true, inFile, outFile: target, tokenInfo };
}

/**
 * Cria um arquivo de token "expirado" a partir de um refresh_token (bootstrap opcional
 * via secret ML_REFRESH_TOKEN). O fetch-ml renovará o acesso na primeira execução.
 */
export async function seedExpiredTokenFile({ refreshToken, outFile, now = Date.now() } = {}) {
  const token = String(refreshToken || process.env.ML_REFRESH_TOKEN || '').trim();
  if (!token) {
    throw new TokenStoreError('Informe um refresh_token com --token=... ou defina ML_REFRESH_TOKEN.');
  }
  const target = outFile || resolveTokenFile();
  const tokenInfo = {
    access_token: '',
    token_type: 'bearer',
    expires_in: 0,
    scope: '',
    user_id: null,
    refresh_token: token,
    obtained_at: new Date(now - 86400000).toISOString(),
    expires_at: new Date(now - 3600000).toISOString(),
    refresh_obtained_at: new Date(now - 86400000).toISOString(),
  };
  await writeTokenFile(target, tokenInfo);
  return { changed: true, outFile: target, tokenInfo };
}

export function parseCliArgs(argv) {
  const options = { _: [] };
  for (const raw of argv) {
    const arg = String(raw);
    if (arg === '-h') {
      options.help = true;
    } else if (arg === '--help') {
      options.help = true;
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 0) options[arg.slice(2, eq)] = arg.slice(eq + 1);
      else options[arg.slice(2)] = true;
    } else {
      options._.push(arg);
    }
  }
  return options;
}

function printHelp() {
  console.log(`Uso:
  node scripts/ml-token-store.mjs encrypt [--token-file=...] [--out=...]
  node scripts/ml-token-store.mjs decrypt [--in=...] [--out=...]
  node scripts/ml-token-store.mjs seed --token=<refresh_token> [--out=...]

Guarda o token OAuth do Mercado Livre criptografado (AES-256-GCM, chave derivada
do ML_CLIENT_SECRET via scrypt) em scripts/ml-token.enc.json, seguro para commit.

Comandos:
  encrypt  Lê o token local (padrão: scripts/ml-auth.local.json) e grava o arquivo criptografado
  decrypt  Descriptografa scripts/ml-token.enc.json para o token local (permissão 0600)
  seed     Cria um token local "expirado" a partir de um refresh_token (usado no bootstrap)

Variáveis (ambiente ou .env):
  ML_CLIENT_SECRET   obrigatório para encrypt/decrypt
  ML_TOKEN_FILE      caminho do token local (padrão: scripts/ml-auth.local.json)

Observações:
  - Se o token já estiver igual ao arquivo criptografado, o encrypt não regrava nada.
  - Se o ML_CLIENT_SECRET mudar no DevCenter, refaça o login local e rode encrypt de novo.
  - Nunca faça commit de scripts/ml-auth.local.json nem do .env.`);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const current = fileURLToPath(import.meta.url);
  const entry = path.resolve(process.argv[1]);
  return process.platform === 'win32'
    ? current.toLowerCase() === entry.toLowerCase()
    : current === entry;
}

async function cliMain() {
  loadProjectEnv();
  const options = parseCliArgs(process.argv.slice(2));
  const command = options._[0] || '';
  if (options.help || !command) {
    printHelp();
    return;
  }

  const clientSecret = process.env.ML_CLIENT_SECRET;
  if (command === 'encrypt') {
    const result = await encryptTokenFile({
      tokenFile: options['token-file'] || undefined,
      outFile: options.out || DEFAULT_ENCRYPTED_FILE,
      clientSecret,
    });
    if (result.changed) {
      console.log(`[OK] Token criptografado salvo em ${options.out || DEFAULT_ENCRYPTED_FILE}.`);
    } else {
      console.log(
        `[OK] Token criptografado já está atualizado em ${options.out || DEFAULT_ENCRYPTED_FILE} (nada a alterar).`
      );
    }
    return;
  }

  if (command === 'decrypt') {
    const result = await decryptTokenFile({
      inFile: options.in || DEFAULT_ENCRYPTED_FILE,
      outFile: options.out || undefined,
      clientSecret,
    });
    console.log(`[OK] Token do Mercado Livre restaurado em ${result.outFile}.`);
    return;
  }

  if (command === 'seed') {
    const token = typeof options.token === 'string' ? options.token : process.env.ML_REFRESH_TOKEN;
    const result = await seedExpiredTokenFile({ refreshToken: token, outFile: options.out || undefined });
    console.log(`[OK] Token inicial (expirado) criado em ${result.outFile}.`);
    return;
  }

  throw new TokenStoreError(`Comando desconhecido: ${command}. Use --help.`);
}

if (isMainModule()) {
  cliMain().catch((error) => {
    console.error(`[token] ${error?.message || error}`);
    process.exitCode = 1;
  });
}
