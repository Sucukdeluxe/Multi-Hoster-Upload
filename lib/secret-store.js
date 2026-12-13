const SENTINEL = 'enc:v1:';
const CRED_FIELDS = ['password', 'apiKey'];
const MAX_ENCRYPT_CACHE_ENTRIES = 256;
const MAX_ENCRYPT_CACHE_BYTES = 2 * 1024 * 1024;

class SecretStoreError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'SecretStoreError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

let _safeStorageCache = undefined;
const _encryptCacheByStorage = new WeakMap();

function getEncryptCache(ss) {
  let state = _encryptCacheByStorage.get(ss);
  if (!state) {
    state = { map: new Map(), totalBytes: 0 };
    _encryptCacheByStorage.set(ss, state);
  }
  return state;
}

function cacheEncryptedValue(ss, plaintext, ciphertext) {
  if (!ss || typeof plaintext !== 'string' || typeof ciphertext !== 'string') return;
  const entryBytes = plaintext.length + ciphertext.length;
  if (entryBytes > MAX_ENCRYPT_CACHE_BYTES) return;
  const state = getEncryptCache(ss);
  const existing = state.map.get(plaintext);
  if (existing !== undefined) {
    state.totalBytes -= plaintext.length + existing.length;
    state.map.delete(plaintext);
  }
  while (
    state.map.size >= MAX_ENCRYPT_CACHE_ENTRIES
    || (state.map.size > 0 && state.totalBytes + entryBytes > MAX_ENCRYPT_CACHE_BYTES)
  ) {
    const oldest = state.map.entries().next().value;
    if (!oldest) break;
    state.map.delete(oldest[0]);
    state.totalBytes -= oldest[0].length + oldest[1].length;
  }
  state.map.set(plaintext, ciphertext);
  state.totalBytes += entryBytes;
}

function deleteCachedEncryptedValue(ss, plaintext) {
  if (!ss || typeof plaintext !== 'string') return;
  const state = _encryptCacheByStorage.get(ss);
  if (!state) return;
  const existing = state.map.get(plaintext);
  if (existing !== undefined) {
    state.totalBytes -= plaintext.length + existing.length;
    state.map.delete(plaintext);
  }
}

async function getSafeStorage() {
  if (_safeStorageCache !== undefined) return _safeStorageCache;
  try {
    const { safeStorage } = require('electron');
    if (safeStorage && typeof safeStorage.isAsyncEncryptionAvailable === 'function'
      && await safeStorage.isAsyncEncryptionAvailable()) {
      _safeStorageCache = safeStorage;
      return _safeStorageCache;
    }
  } catch {}
  return null;
}

function unavailableError() {
  return new SecretStoreError('SECRET_STORE_UNAVAILABLE', 'Sicherer Zugangsdaten-Speicher ist nicht verfügbar');
}

function decryptFailedError(cause) {
  return new SecretStoreError('SECRET_STORE_DECRYPT_FAILED', 'Gespeicherte Zugangsdaten konnten nicht entschlüsselt werden', cause);
}

function isEncrypted(value) {
  if (typeof value !== 'string' || !value.startsWith(SENTINEL)) return false;
  const encoded = value.slice(SENTINEL.length);
  if (!encoded || encoded.length % 4 !== 0) return false;
  const decoded = Buffer.from(encoded, 'base64');
  return decoded.length > 0 && decoded.toString('base64') === encoded;
}

async function encryptField(value) {
  if (!value || typeof value !== 'string') return value;
  if (isEncrypted(value)) return value;
  const ss = await getSafeStorage();
  if (!ss) throw unavailableError();
  const state = getEncryptCache(ss);
  const cached = state.map.get(value);
  if (cached !== undefined) {
    state.map.delete(value);
    state.map.set(value, cached);
    return cached;
  }
  try {
    const buf = await ss.encryptStringAsync(value);
    const encoded = SENTINEL + Buffer.from(buf).toString('base64');
    cacheEncryptedValue(ss, value, encoded);
    return encoded;
  } catch (cause) {
    throw new SecretStoreError('SECRET_STORE_ENCRYPT_FAILED', 'Zugangsdaten konnten nicht sicher verschlüsselt werden', cause);
  }
}

async function decryptFieldWithStatus(value) {
  if (!value || typeof value !== 'string') return { value, shouldReEncrypt: false };
  if (!isEncrypted(value)) {
    if (value.startsWith(SENTINEL)) throw decryptFailedError();
    return { value, shouldReEncrypt: false };
  }
  const ss = await getSafeStorage();
  if (!ss) throw unavailableError();
  let decrypted;
  try {
    decrypted = await ss.decryptStringAsync(Buffer.from(value.slice(SENTINEL.length), 'base64'));
  } catch (cause) {
    throw decryptFailedError(cause);
  }
  if (!decrypted || typeof decrypted.result !== 'string') throw decryptFailedError();
  const shouldReEncrypt = decrypted.shouldReEncrypt === true;
  if (shouldReEncrypt) {
    deleteCachedEncryptedValue(ss, decrypted.result);
  } else {
    cacheEncryptedValue(ss, decrypted.result, value);
  }
  return { value: decrypted.result, shouldReEncrypt };
}

async function decryptField(value) {
  return (await decryptFieldWithStatus(value)).value;
}

function credentialSlots(config) {
  const slots = [];
  const globalSettings = config?.globalSettings;
  if (globalSettings?.webhookUrl) slots.push([globalSettings, 'webhookUrl']);
  const cloudLogSync = globalSettings?.cloudLogSync;
  if (cloudLogSync?.apiKey) slots.push([cloudLogSync, 'apiKey']);
  const mega = globalSettings?.mega;
  if (mega?.realDebridApiKey) slots.push([mega, 'realDebridApiKey']);
  if (mega?.customProxiesEnc) slots.push([mega, 'customProxiesEnc']);
  if (mega?.customProxyUrlEnc) slots.push([mega, 'customProxyUrlEnc']);
  if (mega?.smartProxyConfig) slots.push([mega, 'smartProxyConfig']);
  if (mega?.cloudDropBridge?.token) slots.push([mega.cloudDropBridge, 'token']);
  if (!config || !config.hosters || typeof config.hosters !== 'object') return slots;
  for (const accounts of Object.values(config.hosters)) {
    if (!Array.isArray(accounts)) continue;
    for (const acc of accounts) {
      if (!acc || typeof acc !== 'object') continue;
      for (const f of CRED_FIELDS) {
        if (acc[f]) slots.push([acc, f]);
      }
    }
  }
  return slots;
}

async function mapHosterAccounts(config, fn) {
  for (const [owner, field] of credentialSlots(config)) owner[field] = await fn(owner[field]);
  return config;
}

function hasEncryptedCredentials(config) {
  return credentialSlots(config).some(([owner, field]) => typeof owner[field] === 'string' && owner[field].startsWith(SENTINEL));
}

async function encryptCredentials(config) {
  return mapHosterAccounts(config, encryptField);
}

async function decryptCredentials(config) {
  let shouldReEncrypt = false;
  await mapHosterAccounts(config, async value => {
    const decrypted = await decryptFieldWithStatus(value);
    if (decrypted.shouldReEncrypt) shouldReEncrypt = true;
    return decrypted.value;
  });
  return { config, shouldReEncrypt };
}

module.exports = {
  SecretStoreError,
  encryptField,
  decryptField,
  decryptFieldWithStatus,
  encryptCredentials,
  decryptCredentials,
  hasEncryptedCredentials,
  isEncrypted
};
