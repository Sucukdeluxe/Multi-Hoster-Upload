const crypto = require('crypto');
const util = require('util');

const pbkdf2Async = util.promisify(crypto.pbkdf2);

const MAGIC_V1 = Buffer.from('MHU1');
const MAGIC_V2 = Buffer.from('MHU2');
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;
const ITERATIONS = 100_000;
const DIGEST = 'sha512';
const ALGO = 'aes-256-gcm';

const APP_PASSPHRASE = 'multi-hoster-upload::backup::v1';

function deriveKey(passphrase, salt) {
  return crypto.pbkdf2Sync(passphrase, salt, ITERATIONS, KEY_LEN, DIGEST);
}

function deriveKeyAsync(passphrase, salt) {
  return pbkdf2Async(passphrase, salt, ITERATIONS, KEY_LEN, DIGEST);
}

function encryptWithKey(plaintext, key, salt, iv, passwordProtected) {
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([passwordProtected ? MAGIC_V2 : MAGIC_V1, salt, iv, tag, encrypted]);
}

function encrypt(config, userPassword) {
  if (userPassword !== undefined && (typeof userPassword !== 'string' || !userPassword.trim())) {
    throw new Error('Das Backup-Passwort darf nicht leer sein');
  }
  const plaintext = Buffer.from(JSON.stringify(config), 'utf-8');
  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const passwordProtected = typeof userPassword === 'string';
  let key = null;
  try {
    key = deriveKey(passwordProtected ? userPassword : APP_PASSPHRASE, salt);
    return encryptWithKey(plaintext, key, salt, iv, passwordProtected);
  } finally {
    plaintext.fill(0);
    if (key) key.fill(0);
  }
}

async function encryptAsync(config, userPassword) {
  if (userPassword !== undefined && (typeof userPassword !== 'string' || !userPassword.trim())) {
    throw new Error('Das Backup-Passwort darf nicht leer sein');
  }
  const plaintext = Buffer.from(JSON.stringify(config), 'utf-8');
  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const passwordProtected = typeof userPassword === 'string';
  let key = null;
  try {
    key = await deriveKeyAsync(passwordProtected ? userPassword : APP_PASSPHRASE, salt);
    return encryptWithKey(plaintext, key, salt, iv, passwordProtected);
  } finally {
    plaintext.fill(0);
    if (key) key.fill(0);
  }
}

function parseEnvelope(buffer) {
  if (buffer.length < MAGIC_V1.length + SALT_LEN + IV_LEN + TAG_LEN + 1) {
    throw new Error('Ungültiges Backup-Format');
  }
  const magic = buffer.subarray(0, 4);
  const passwordProtected = magic.equals(MAGIC_V2);
  if (!magic.equals(MAGIC_V1) && !passwordProtected) {
    throw new Error('Keine gültige .mhu Backup-Datei');
  }
  let offset = MAGIC_V1.length;
  const salt = buffer.subarray(offset, offset += SALT_LEN);
  const iv = buffer.subarray(offset, offset += IV_LEN);
  const tag = buffer.subarray(offset, offset += TAG_LEN);
  const ciphertext = buffer.subarray(offset);
  return { passwordProtected, salt, iv, tag, ciphertext };
}

function decipherWithKey(key, iv, tag, ciphertext) {
  let decrypted = null;
  try {
    const decipher = crypto.createDecipheriv(ALGO, key, iv);
    decipher.setAuthTag(tag);
    decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(decrypted.toString('utf-8'));
  } catch {
    return null;
  } finally {
    if (decrypted) decrypted.fill(0);
    key.fill(0);
  }
}

function decrypt(buffer, userPassword) {
  const { passwordProtected, salt, iv, tag, ciphertext } = parseEnvelope(buffer);

  if (!passwordProtected) {
    const fromApp = decipherWithKey(deriveKey(APP_PASSPHRASE, salt), iv, tag, ciphertext);
    if (fromApp) return fromApp;
  }

  if (userPassword) {
    const fromUser = decipherWithKey(deriveKey(userPassword, salt), iv, tag, ciphertext);
    if (fromUser) return fromUser;
    const err = new Error('Falsches Passwort oder beschädigte Datei');
    err.passwordProtected = passwordProtected;
    throw err;
  }

  const err = new Error(passwordProtected
    ? 'Dieses Backup ist passwortgeschützt. Bitte Backup-Passwort eingeben.'
    : 'Dieses Backup wurde mit einem Passwort verschlüsselt');
  err.needsPassword = true;
  err.passwordProtected = passwordProtected;
  throw err;
}

async function decryptAsync(buffer, userPassword) {
  const { passwordProtected, salt, iv, tag, ciphertext } = parseEnvelope(buffer);

  if (!passwordProtected) {
    const fromApp = decipherWithKey(await deriveKeyAsync(APP_PASSPHRASE, salt), iv, tag, ciphertext);
    if (fromApp) return fromApp;
  }

  if (userPassword) {
    const fromUser = decipherWithKey(await deriveKeyAsync(userPassword, salt), iv, tag, ciphertext);
    if (fromUser) return fromUser;
    const err = new Error('Falsches Passwort oder beschädigte Datei');
    err.passwordProtected = passwordProtected;
    throw err;
  }

  const err = new Error(passwordProtected
    ? 'Dieses Backup ist passwortgeschützt. Bitte Backup-Passwort eingeben.'
    : 'Dieses Backup wurde mit einem Passwort verschlüsselt');
  err.needsPassword = true;
  err.passwordProtected = passwordProtected;
  throw err;
}

module.exports = { encrypt, decrypt, encryptAsync, decryptAsync, parseEnvelope };
