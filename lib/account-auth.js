const { createHash } = require('node:crypto');

function selectUploadAuth(hoster, account) {
  if (!account || typeof account !== 'object') return {};

  if (account.authType === 'login' && account.username && account.password) {
    return { username: account.username, password: account.password };
  }

  if (hoster === 'doodstream.com' && account.apiKey) {
    return { apiKey: account.apiKey };
  }
  if (account.authType === 'api' && account.apiKey) {
    return { apiKey: account.apiKey };
  }
  if (account.username && account.password) {
    return { username: account.username, password: account.password };
  }
  if (account.apiKey) {
    return { apiKey: account.apiKey };
  }
  return {};
}

function createDoodstreamOtpCoordinator(options = {}) {
  if (typeof options.createUploader !== 'function') throw new TypeError('createUploader is required');
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const challengeTtlMs = Number.isFinite(Number(options.challengeTtlMs)) ? Math.max(1000, Number(options.challengeTtlMs)) : 10 * 60 * 1000;
  const resendCooldownMs = Number.isFinite(Number(options.resendCooldownMs)) ? Math.max(1000, Number(options.resendCooldownMs)) : 60 * 1000;
  const maxEntries = Number.isFinite(Number(options.maxEntries)) ? Math.max(1, Math.floor(Number(options.maxEntries))) : 1000;
  const states = new Map();

  function credentialKey(username, password) {
    return createHash('sha256')
      .update(String(username || '').trim())
      .update('\0')
      .update(String(password || '').trim())
      .digest('hex');
  }

  function storeState(key, state) {
    states.delete(key);
    states.set(key, state);
    while (states.size > maxEntries) states.delete(states.keys().next().value);
  }

  function activeState(key) {
    const state = states.get(key);
    if (!state || state.inFlight) return state || null;
    if (state.expiresAt > now()) return state;
    states.delete(key);
    return null;
  }

  async function check(input = {}) {
    const username = String(input.username || '');
    const password = String(input.password || '');
    const otp = String(input.otp || '').trim();
    const key = credentialKey(username, password);
    let existing = activeState(key);
    if (otp) {
      while (existing?.inFlight && !existing.inFlightHasOtp) {
        const prevInFlight = existing.inFlight;
        await prevInFlight.catch(() => {});
        existing = activeState(key);
        if (existing?.inFlight === prevInFlight) break;
      }
    }
    if (existing?.inFlight) return existing.inFlight;
    if (existing?.ready && input.requestNewChallenge !== true) return existing.result;
    if (otp && !existing?.pending) {
      return {
        status: 'otp_required',
        message: 'OTP-Anfrage ist abgelaufen. Bitte einen neuen Code anfordern.'
      };
    }
    if (!otp && existing?.pending && input.requestNewChallenge !== true) return existing.result;
    if (!otp && existing?.pending && now() - existing.requestedAt < resendCooldownMs) return existing.result;

    const uploader = otp ? existing.uploader : options.createUploader();
    const requestedAt = otp ? existing.requestedAt : now();
    const operationId = Symbol('doodstream-otp-check');
    const state = {
      operationId,
      uploader,
      pending: existing?.pending === true,
      requestedAt,
      expiresAt: existing?.expiresAt || (requestedAt + challengeTtlMs),
      result: existing?.result || null,
      inFlight: null,
      inFlightHasOtp: Boolean(otp)
    };
    storeState(key, state);
    const operation = Promise.resolve().then(async () => {
      try {
        await uploader.login(username, password, otp || undefined);
        const result = { status: 'ok', message: 'Login erfolgreich' };
        if (states.get(key)?.operationId === operationId) {
          storeState(key, {
            operationId,
            uploader,
            ready: true,
            expiresAt: now() + challengeTtlMs,
            result,
            inFlight: null,
            inFlightHasOtp: false
          });
        }
        return result;
      } catch (error) {
        if (error?.otpRequired === true) {
          const result = { status: 'otp_required', message: error.message || 'OTP erforderlich' };
          if (states.get(key)?.operationId === operationId) {
            storeState(key, {
              operationId,
              uploader,
              pending: true,
              requestedAt: otp ? existing.requestedAt : requestedAt,
              expiresAt: now() + challengeTtlMs,
              result,
              inFlight: null,
              inFlightHasOtp: false
            });
          }
          return result;
        }
        if (otp && existing?.pending) {
          const result = {
            status: 'otp_required',
            message: error?.message || 'OTP konnte nicht bestätigt werden'
          };
          if (states.get(key)?.operationId === operationId) {
            storeState(key, {
              ...existing,
              operationId,
              uploader,
              result,
              inFlight: null,
              inFlightHasOtp: false
            });
          }
          return result;
        }
        if (states.get(key)?.operationId === operationId) states.delete(key);
        throw error;
      }
    });
    state.inFlight = operation;
    return operation;
  }

  async function acquire(input) {
    const result = await check(input);
    const session = activeState(credentialKey(input.username, input.password));
    if (result.status !== 'ok' || !session?.ready) {
      const error = new Error(result.message || 'OTP erforderlich');
      error.otpRequired = result.status === 'otp_required';
      throw error;
    }
    return session.uploader.cloneSession();
  }

  function invalidate(username, password) {
    if (username && typeof username === 'object') {
      return states.delete(credentialKey(username.username, username.password));
    }
    return states.delete(credentialKey(username, password));
  }

  return { check, acquire, invalidate };
}

module.exports = { createDoodstreamOtpCoordinator, selectUploadAuth };
