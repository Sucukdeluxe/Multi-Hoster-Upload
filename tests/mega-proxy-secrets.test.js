'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  sanitizeConfig,
  collectSecretValues,
  redactLogText,
  scrubProxyCredentials,
  buildSupportBundleText,
  CRED_KEYS,
  REDACTED
} = require('../lib/support-bundle');
const { createPortableSettingsSnapshot, prepareImportedSettings } = require('../lib/settings-backup');
const { classifyAccountFailure } = require('../lib/account-rotation');
const UploadManager = require('../lib/upload-manager');

function createMockSafeStorage(options = {}) {
  const shouldReEncrypt = options.shouldReEncrypt === true;
  return {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async value => Buffer.from(`dpapi:${value}`, 'utf8'),
    decryptStringAsync: async buf => {
      const raw = Buffer.from(buf).toString('utf8');
      if (!raw.startsWith('dpapi:')) throw new Error('bad ciphertext');
      return { result: raw.slice('dpapi:'.length), shouldReEncrypt };
    }
  };
}

function withMockedElectron(safeStorage, fn) {
  const originalLoad = Module._load;
  const secretStorePath = require.resolve('../lib/secret-store');
  const configStorePath = require.resolve('../lib/config-store');

  delete require.cache[secretStorePath];
  delete require.cache[configStorePath];
  Module._load = function mockedLoad(request) {
    if (request === 'electron') {
      return { safeStorage };
    }
    return originalLoad.apply(this, arguments);
  };

  const cleanup = () => {
    Module._load = originalLoad;
    delete require.cache[secretStorePath];
    delete require.cache[configStorePath];
  };

  try {
    const secretStore = require('../lib/secret-store');
    const ConfigStore = require('../lib/config-store');
    const result = fn({ secretStore, ConfigStore });
    if (result && typeof result.then === 'function') {
      return result.finally(cleanup);
    }
    cleanup();
    return result;
  } catch (error) {
    cleanup();
    throw error;
  }
}

function createFakeApp(userDataDir) {
  return {
    isPackaged: true,
    getPath: () => userDataDir,
    commandLine: { hasSwitch: () => false }
  };
}

test('ConfigStore normalizes Mega proxy schema defaults, clamping, and legacy compatibility', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-proxy-schema-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  await withMockedElectron(createMockSafeStorage(), async ({ ConfigStore }) => {
    const store = new ConfigStore(createFakeApp(tmpDir));
    await store.init();

    const initial = store.load().globalSettings.mega;
    assert.equal(initial.downloadMode, 'auto');
    assert.equal(initial.smartProxyEnabled, true);
    assert.equal(initial.customProxiesEnc, '');
    assert.equal(initial.customProxyUrlEnc, '');
    assert.equal(initial.proxyUrlRefreshMinutes, 15);
    assert.equal(initial.usePublicProxyFallback, true);
    assert.equal(initial.proxyMaxParallelSlots, 32);
    assert.equal(initial.proxyConcurrency, 32);
    assert.equal(initial.proxyAutoImportMdd, false);

    const legacyDisabled = store._normalizeConfig({
      globalSettings: {
        mega: {
          smartProxyEnabled: false,
          proxyConcurrency: 16
        }
      }
    }).globalSettings.mega;
    assert.equal(legacyDisabled.downloadMode, 'direct-only');
    assert.equal(legacyDisabled.smartProxyEnabled, false);
    assert.equal(legacyDisabled.proxyMaxParallelSlots, 32);
    assert.equal(legacyDisabled.proxyConcurrency, 32);

    const legacyHighConcurrency = store._normalizeConfig({
      globalSettings: {
        mega: {
          smartProxyEnabled: true,
          proxyConcurrency: 28
        }
      }
    }).globalSettings.mega;
    assert.equal(legacyHighConcurrency.downloadMode, 'auto');
    assert.equal(legacyHighConcurrency.smartProxyEnabled, true);
    assert.equal(legacyHighConcurrency.proxyMaxParallelSlots, 28);
    assert.equal(legacyHighConcurrency.proxyConcurrency, 28);

    const legacyTooHighConcurrency = store._normalizeConfig({
      globalSettings: {
        mega: {
          proxyConcurrency: 99,
          proxyUrlRefreshMinutes: 99999,
          usePublicProxyFallback: false,
          proxyAutoImportMdd: true
        }
      }
    }).globalSettings.mega;
    assert.equal(legacyTooHighConcurrency.proxyMaxParallelSlots, 64);
    assert.equal(legacyTooHighConcurrency.proxyConcurrency, 64);
    assert.equal(legacyTooHighConcurrency.proxyUrlRefreshMinutes, 1440);
    assert.equal(legacyTooHighConcurrency.usePublicProxyFallback, false);
    assert.equal(legacyTooHighConcurrency.proxyAutoImportMdd, true);

    const clampedLow = store._normalizeConfig({
      globalSettings: {
        mega: {
          downloadMode: 'invalid-mode',
          proxyMaxParallelSlots: 1,
          proxyUrlRefreshMinutes: 1
        }
      }
    }).globalSettings.mega;
    assert.equal(clampedLow.downloadMode, 'auto');
    assert.equal(clampedLow.smartProxyEnabled, true);
    assert.equal(clampedLow.proxyMaxParallelSlots, 4);
    assert.equal(clampedLow.proxyConcurrency, 4);
    assert.equal(clampedLow.proxyUrlRefreshMinutes, 5);

    await store.saveMegaSettings({
      downloadMode: 'proxy-swarm',
      proxyMaxParallelSlots: 48,
      proxyUrlRefreshMinutes: 30,
      usePublicProxyFallback: false,
      proxyAutoImportMdd: true
    });
    const afterSwarm = store.load().globalSettings.mega;
    assert.equal(afterSwarm.downloadMode, 'proxy-swarm');
    assert.equal(afterSwarm.smartProxyEnabled, true);
    assert.equal(afterSwarm.proxyMaxParallelSlots, 48);
    assert.equal(afterSwarm.proxyConcurrency, 48);
    assert.equal(afterSwarm.proxyUrlRefreshMinutes, 30);
    assert.equal(afterSwarm.usePublicProxyFallback, false);
    assert.equal(afterSwarm.proxyAutoImportMdd, true);

    await store.saveMegaSettings({
      downloadMode: 'hybrid',
      smartProxyEnabled: false,
      proxyMaxParallelSlots: 100,
      proxyUrlRefreshMinutes: 2
    });
    const afterHybrid = store.load().globalSettings.mega;
    assert.equal(afterHybrid.downloadMode, 'hybrid');
    assert.equal(afterHybrid.smartProxyEnabled, true);
    assert.equal(afterHybrid.proxyMaxParallelSlots, 64);
    assert.equal(afterHybrid.proxyConcurrency, 64);
    assert.equal(afterHybrid.proxyUrlRefreshMinutes, 5);

    await store.saveMegaSettings({
      downloadMode: 'direct-only',
      smartProxyEnabled: true,
      proxyMaxParallelSlots: 2,
      proxyUrlRefreshMinutes: 2000
    });
    const afterDirect = store.load().globalSettings.mega;
    assert.equal(afterDirect.downloadMode, 'direct-only');
    assert.equal(afterDirect.smartProxyEnabled, false);
    assert.equal(afterDirect.proxyMaxParallelSlots, 4);
    assert.equal(afterDirect.proxyConcurrency, 4);
    assert.equal(afterDirect.proxyUrlRefreshMinutes, 1440);

    await store.saveMegaSettings({ smartProxyEnabled: true });
    const afterLegacyEnable = store.load().globalSettings.mega;
    assert.equal(afterLegacyEnable.downloadMode, 'auto');
    assert.equal(afterLegacyEnable.smartProxyEnabled, true);

    await store.saveMegaSettings({ smartProxyEnabled: false });
    const afterLegacyDisable = store.load().globalSettings.mega;
    assert.equal(afterLegacyDisable.downloadMode, 'direct-only');
    assert.equal(afterLegacyDisable.smartProxyEnabled, false);
  });
});

test('ConfigStore preserves, replaces, and clears encrypted Mega proxy secrets via renderer saves', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-proxy-save-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const proxyList = 'userA:secretPassA@198.51.100.10:3129\n198.51.100.11:8080:userB:secretPassB';
  const proxyUrl = 'https://proxy.webshare.io/api/v2/proxy/list/download/wsToken999/any/any/direct/-/';

  await withMockedElectron(createMockSafeStorage(), async ({ secretStore, ConfigStore }) => {
    const store = new ConfigStore(createFakeApp(tmpDir));
    await store.init();

    await store.saveMegaSettings({
      downloadMode: 'proxy-swarm',
      customProxiesAction: 'replace',
      customProxiesInput: proxyList,
      customProxyUrlAction: 'replace',
      customProxyUrlInput: proxyUrl
    });

    const rawOnDisk = fs.readFileSync(store.filePath, 'utf8');
    assert.equal(rawOnDisk.includes('secretPassA'), false);
    assert.equal(rawOnDisk.includes('secretPassB'), false);
    assert.equal(rawOnDisk.includes('wsToken999'), false);
    assert.equal(rawOnDisk.includes('customProxiesAction'), false);
    assert.equal(rawOnDisk.includes('customProxiesInput'), false);
    assert.equal(rawOnDisk.includes('customProxyUrlInput'), false);

    const parsedOnDisk = JSON.parse(rawOnDisk);
    assert.equal(secretStore.isEncrypted(parsedOnDisk.globalSettings.mega.customProxiesEnc), true);
    assert.equal(secretStore.isEncrypted(parsedOnDisk.globalSettings.mega.customProxyUrlEnc), true);

    const current = store.load();
    await store.saveRendererGlobalSettings({
      ...current.globalSettings,
      mega: {
        ...current.globalSettings.mega,
        customProxiesEnc: '',
        customProxyUrlEnc: '',
        customProxiesAction: 'keep',
        customProxyUrlAction: 'keep',
        proxyMaxParallelSlots: 40
      }
    });

    const afterKeep = store.load().globalSettings.mega;
    assert.equal(afterKeep.customProxiesEnc, proxyList);
    assert.equal(afterKeep.customProxyUrlEnc, proxyUrl);
    assert.equal(afterKeep.proxyMaxParallelSlots, 40);

    await store.saveMegaSettings({
      clearCustomProxies: true,
      clearCustomProxyUrl: true
    });
    const afterClear = store.load().globalSettings.mega;
    assert.equal(afterClear.customProxiesEnc, '');
    assert.equal(afterClear.customProxyUrlEnc, '');

    await store.saveMegaSettings({
      customProxiesRevealed: true,
      customProxiesInput: 'socks5://u1:p1@198.51.100.20:1080'
    });
    assert.equal(store.load().globalSettings.mega.customProxiesEnc, 'socks5://u1:p1@198.51.100.20:1080');

    await store.saveMegaSettings({
      customProxiesRevealed: true,
      customProxiesInput: ''
    });
    assert.equal(store.load().globalSettings.mega.customProxiesEnc, '');
  });
});

test('Legacy smartProxyConfig migrates once from plaintext to DPAPI-encrypted fields on disk', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-proxy-migrate-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const legacyListUrl = 'https://proxy.webshare.io/api/v2/proxy/list/download/legacyToken777/any/any/direct/-/';
  const legacySmartProxyConfig = [
    '# personal comment',
    `#${legacyListUrl}`,
    'alphaUser:alphaPass@198.51.100.31:3129',
    '198.51.100.32:8080:betaUser:betaPass',
    'socks5://gamma:delta@198.51.100.33:1080'
  ].join('\n');

  const configPath = path.join(tmpDir, 'electron-config.json');
  await fsp.writeFile(configPath, JSON.stringify({
    hosters: {},
    hosterSettings: {},
    globalSettings: {
      mega: {
        smartProxyEnabled: true,
        smartProxyConfig: legacySmartProxyConfig,
        proxyConcurrency: 24
      }
    },
    history: []
  }, null, 2), 'utf8');

  await withMockedElectron(createMockSafeStorage(), async ({ secretStore, ConfigStore }) => {
    const store = new ConfigStore(createFakeApp(tmpDir));
    await store.init();
    await store.drainWrites();

    const loaded = store.load().globalSettings.mega;
    assert.equal(loaded.smartProxyConfig, '');
    assert.equal(loaded.customProxyUrlEnc, legacyListUrl);
    assert.equal(loaded.customProxiesEnc, [
      'alphaUser:alphaPass@198.51.100.31:3129',
      '198.51.100.32:8080:betaUser:betaPass',
      'socks5://gamma:delta@198.51.100.33:1080'
    ].join('\n'));
    assert.equal(loaded.downloadMode, 'auto');
    assert.equal(loaded.proxyMaxParallelSlots, 24);
    assert.equal(loaded.proxyConcurrency, 24);

    const diskRaw = await fsp.readFile(configPath, 'utf8');
    assert.equal(diskRaw.includes('legacyToken777'), false);
    assert.equal(diskRaw.includes('alphaPass'), false);
    assert.equal(diskRaw.includes('betaPass'), false);
    assert.equal(diskRaw.includes('delta'), false);

    const diskParsed = JSON.parse(diskRaw);
    assert.equal(diskParsed.globalSettings.mega.smartProxyConfig, '');
    assert.equal(secretStore.isEncrypted(diskParsed.globalSettings.mega.customProxiesEnc), true);
    assert.equal(secretStore.isEncrypted(diskParsed.globalSettings.mega.customProxyUrlEnc), true);

    const secondStore = new ConfigStore(createFakeApp(tmpDir));
    assert.throws(() => secondStore.load(), err => err && err.code === 'SECRET_STORE_NOT_READY');
    await secondStore.init();
    const reloaded = secondStore.load().globalSettings.mega;
    assert.equal(reloaded.customProxyUrlEnc, legacyListUrl);
    assert.equal(reloaded.customProxiesEnc, loaded.customProxiesEnc);
    assert.equal(reloaded.smartProxyConfig, '');
  });
});

test('Legacy smartProxyConfig migration splits bare proxy-list URLs while keeping HTTP proxy endpoints', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-proxy-bareurl-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const bareListUrl = 'https://api.proxyscrape.com/v2/download_proxies?protocol=http&key=bareSecret42';
  const httpProxyEndpoint = 'http://proxyUser:proxyPass@198.51.100.40:3129';
  const configPath = path.join(tmpDir, 'electron-config.json');

  await fsp.writeFile(configPath, JSON.stringify({
    hosters: {},
    hosterSettings: {},
    globalSettings: {
      mega: {
        smartProxyConfig: `${bareListUrl}\n${httpProxyEndpoint}\n198.51.100.41:8080`
      }
    }
  }, null, 2), 'utf8');

  await withMockedElectron(createMockSafeStorage(), async ({ secretStore, ConfigStore }) => {
    const store = new ConfigStore(createFakeApp(tmpDir));
    await store.init();
    await store.drainWrites();

    const mega = store.load().globalSettings.mega;
    assert.equal(mega.customProxyUrlEnc, bareListUrl);
    assert.equal(mega.customProxiesEnc, `${httpProxyEndpoint}\n198.51.100.41:8080`);
    assert.equal(mega.smartProxyConfig, '');

    const diskRaw = await fsp.readFile(configPath, 'utf8');
    assert.equal(diskRaw.includes('bareSecret42'), false);
    assert.equal(diskRaw.includes('proxyPass'), false);
    const diskParsed = JSON.parse(diskRaw);
    assert.equal(secretStore.isEncrypted(diskParsed.globalSettings.mega.customProxiesEnc), true);
    assert.equal(secretStore.isEncrypted(diskParsed.globalSettings.mega.customProxyUrlEnc), true);

    const untouched = store._normalizeConfig({
      globalSettings: {
        mega: {
          smartProxyConfig: '198.51.100.99:8080',
          customProxiesEnc: '198.51.100.50:3129'
        }
      }
    }).globalSettings.mega;
    assert.equal(untouched.customProxiesEnc, '198.51.100.50:3129');
    assert.equal(untouched.smartProxyConfig, '198.51.100.99:8080');
  });
});

test('secret-store encrypts and decrypts customProxiesEnc (1000 lines) and customProxyUrlEnc with DPAPI', async () => {
  await withMockedElectron(createMockSafeStorage({ shouldReEncrypt: true }), async ({ secretStore }) => {
    const bulkProxies = Array.from({ length: 1000 }, (_, i) => (
      `user${i}:passSecret${i}@198.51.${Math.floor(i / 250)}.${(i % 250) + 1}:3129`
    )).join('\n');
    const privateListUrl = 'https://proxy.webshare.io/api/v2/proxy/list/download/secretKey12345/any/any/direct/-/';

    const cfg = {
      hosters: {},
      globalSettings: {
        mega: {
          customProxiesEnc: bulkProxies,
          customProxyUrlEnc: privateListUrl
        }
      }
    };

    assert.equal(secretStore.hasEncryptedCredentials(cfg), false);
    await secretStore.encryptCredentials(cfg);

    assert.equal(secretStore.isEncrypted(cfg.globalSettings.mega.customProxiesEnc), true);
    assert.equal(secretStore.isEncrypted(cfg.globalSettings.mega.customProxyUrlEnc), true);
    assert.equal(secretStore.hasEncryptedCredentials(cfg), true);
    assert.equal(cfg.globalSettings.mega.customProxiesEnc.includes('passSecret0'), false);
    assert.equal(cfg.globalSettings.mega.customProxyUrlEnc.includes('secretKey12345'), false);

    const encryptedProxiesSnapshot = cfg.globalSettings.mega.customProxiesEnc;
    const encryptedUrlSnapshot = cfg.globalSettings.mega.customProxyUrlEnc;
    await secretStore.encryptCredentials(cfg);
    assert.equal(cfg.globalSettings.mega.customProxiesEnc, encryptedProxiesSnapshot);
    assert.equal(cfg.globalSettings.mega.customProxyUrlEnc, encryptedUrlSnapshot);

    const decrypted = await secretStore.decryptCredentials(cfg);
    assert.equal(decrypted.shouldReEncrypt, true);
    assert.equal(decrypted.config.globalSettings.mega.customProxiesEnc, bulkProxies);
    assert.equal(decrypted.config.globalSettings.mega.customProxyUrlEnc, privateListUrl);
  });
});

test('support-bundle redacts proxy config keys, user:pass@ip:port, ip:port:user:pass, and proxy download URLs', async (t) => {
  assert.equal(CRED_KEYS.has('customProxiesEnc'), true);
  assert.equal(CRED_KEYS.has('customProxyUrlEnc'), true);
  assert.equal(CRED_KEYS.has('smartProxyConfig'), true);

  const customSecretUrl = 'https://private-proxies.example.org/custom-feed/opaqueToken987654';
  const rawConfig = {
    globalSettings: {
      mega: {
        downloadMode: 'proxy-swarm',
        customProxiesEnc: 'userA:secretA@198.51.100.10:3129\n198.51.100.11:8080:userB:secretB',
        customProxyUrlEnc: customSecretUrl,
        smartProxyConfig: 'legacyUser:legacySecret@198.51.100.12:3129'
      }
    }
  };

  const sanitized = sanitizeConfig(rawConfig);
  assert.equal(sanitized.globalSettings.mega.customProxiesEnc, REDACTED);
  assert.equal(sanitized.globalSettings.mega.customProxyUrlEnc, REDACTED);
  assert.equal(sanitized.globalSettings.mega.smartProxyConfig, REDACTED);
  assert.equal(sanitized.globalSettings.mega.downloadMode, 'proxy-swarm');

  const secrets = collectSecretValues(rawConfig);
  assert.equal(secrets.includes(rawConfig.globalSettings.mega.customProxiesEnc), true);
  assert.equal(secrets.includes(customSecretUrl), true);
  assert.equal(secrets.includes(rawConfig.globalSettings.mega.smartProxyConfig), true);

  const webshareUrl = 'https://proxy.webshare.io/api/v2/proxy/list/download/wsSecretToken123/any/any/direct/-/';
  const proxyScrapeUrl = 'https://api.proxyscrape.com/v2/download_proxies?protocol=http&key=psSecret456';
  const proxyScrapeQueryUrl = 'https://api.proxyscrape.com/v2/?request=download_proxies&auth=psQuerySecret789';

  const logSample = [
    'HTTP proxy error http://httpUser:httpSecret1@198.51.100.20:3129 status=407',
    'SOCKS5 proxy error socks5://socksUser:socksSecret2@198.51.100.21:1080 timeout',
    'Bare auth proxy failed: bareUser:bareSecret3@198.51.100.22:3129 retries=2',
    'JSON entry {"proxy":"jsonUser:jsonSecret4@198.51.100.23:3129"}',
    'Colon auth proxy failed: 198.51.100.24:3129:colonUser:colonSecret5 status=509',
    `Refreshing ${webshareUrl} and ${proxyScrapeUrl} and ${proxyScrapeQueryUrl}`,
    `Custom endpoint ${customSecretUrl} failed`,
    'Plain host error 198.51.100.25:8080: ECONNREFUSED contact admin@example.com'
  ].join('\n');

  const redacted = redactLogText(logSample, secrets);

  for (const forbidden of [
    'httpSecret1',
    'socksSecret2',
    'bareSecret3',
    'jsonSecret4',
    'colonUser',
    'colonSecret5',
    'wsSecretToken123',
    'psSecret456',
    'psQuerySecret789',
    'opaqueToken987654'
  ]) {
    assert.equal(redacted.includes(forbidden), false, `Expected redacted output not to contain ${forbidden}`);
  }

  assert.equal(redacted.includes('http://httpUser:<redacted>@198.51.100.20:3129'), true);
  assert.equal(redacted.includes('socks5://socksUser:<redacted>@198.51.100.21:1080'), true);
  assert.equal(redacted.includes('bareUser:<redacted>@198.51.100.22:3129'), true);
  assert.equal(redacted.includes('"proxy":"jsonUser:<redacted>@198.51.100.23:3129"'), true);
  assert.equal(redacted.includes('198.51.100.24:3129:<redacted>'), true);
  assert.equal(redacted.includes('Refreshing <redacted-proxy-url> and <redacted-proxy-url> and <redacted-proxy-url>'), true);
  assert.equal(redacted.includes('Custom endpoint <redacted> failed'), true);
  assert.equal(redacted.includes('Plain host error 198.51.100.25:8080: ECONNREFUSED contact admin@example.com'), true);

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-support-bundle-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const logFile = path.join(tmpDir, 'debug.log');
  await fsp.writeFile(logFile, logSample, 'utf8');

  const bundleText = await buildSupportBundleText({
    header: { appVersion: 'test' },
    sanitizedConfig: sanitized,
    files: [{ path: logFile, label: 'debug.log' }],
    secrets
  });

  for (const forbidden of [
    'secretA',
    'secretB',
    'legacySecret',
    'bareSecret3',
    'colonSecret5',
    'wsSecretToken123',
    'opaqueToken987654'
  ]) {
    assert.equal(bundleText.includes(forbidden), false, `Bundle leaked ${forbidden}`);
  }
});

test('sync load and replaceSettings migrate legacy smartProxyConfig and portable backup preserves proxy fields', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-proxy-sync-migrate-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const listUrl = 'https://proxy.webshare.io/api/v2/proxy/list/download/syncTok888/any/any/direct/-/';
  const proxyLine = 'syncUser:syncPass@198.51.100.60:3129';
  const configPath = path.join(tmpDir, 'electron-config.json');

  await fsp.writeFile(configPath, JSON.stringify({
    hosters: {},
    hosterSettings: {},
    globalSettings: {
      mega: {
        smartProxyConfig: `#${listUrl}\n${proxyLine}`
      }
    }
  }, null, 2), 'utf8');

  await withMockedElectron(createMockSafeStorage(), async ({ secretStore, ConfigStore }) => {
    const store = new ConfigStore(createFakeApp(tmpDir));
    const syncLoaded = store.load();
    assert.equal(syncLoaded.globalSettings.mega.smartProxyConfig, '');
    assert.equal(syncLoaded.globalSettings.mega.customProxyUrlEnc, listUrl);
    assert.equal(syncLoaded.globalSettings.mega.customProxiesEnc, proxyLine);

    await store.drainWrites();
    const diskAfterSync = await fsp.readFile(configPath, 'utf8');
    assert.equal(diskAfterSync.includes('syncTok888'), false);
    assert.equal(diskAfterSync.includes('syncPass'), false);
    const parsedAfterSync = JSON.parse(diskAfterSync);
    assert.equal(secretStore.isEncrypted(parsedAfterSync.globalSettings.mega.customProxiesEnc), true);
    assert.equal(secretStore.isEncrypted(parsedAfterSync.globalSettings.mega.customProxyUrlEnc), true);

    const portable = createPortableSettingsSnapshot(store.load());
    assert.equal(portable.globalSettings.mega.customProxiesEnc, proxyLine);
    assert.equal(portable.globalSettings.mega.customProxyUrlEnc, listUrl);

    const imported = prepareImportedSettings(portable, { pathExists: () => true });
    assert.equal(imported.globalSettings.mega.customProxiesEnc, proxyLine);
    assert.equal(imported.globalSettings.mega.customProxyUrlEnc, listUrl);

    await store.replaceSettings({
      hosters: {},
      hosterSettings: {},
      globalSettings: {
        mega: {
          smartProxyConfig: 'importUser:importPass@198.51.100.61:3129'
        }
      }
    });
    const diskAfterReplace = await fsp.readFile(configPath, 'utf8');
    assert.equal(diskAfterReplace.includes('importPass'), false);
    assert.equal(store.load().globalSettings.mega.customProxiesEnc, 'importUser:importPass@198.51.100.61:3129');
    assert.equal(store.load().globalSettings.mega.smartProxyConfig, '');
  });
});

test('collectSecretValues and redactLogText redact single-line and password leaks from multi-line customProxiesEnc', () => {
  const b64User = Buffer.from('mbUser777', 'utf8').toString('base64');
  const b64Pass = Buffer.from('mbDecodedSecret777', 'utf8').toString('base64');
  const embeddedListUrl = 'https://private-feed.example.org/lists/opaqueListTok555';
  const lines = Array.from({ length: 1000 }, (_, i) => (
    `bulkUser${i}:bulkPassSecret${i}@198.51.${Math.floor(i / 250)}.${(i % 250) + 1}:3129`
  ));
  lines[400] = 'p.webshare.io:80:wsBulkUser:wsBulkSecret400';
  lines[777] = `p.webshare.io:80@${b64User}:${b64Pass}`;
  lines[999] = `#${embeddedListUrl}`;

  const rawConfig = {
    globalSettings: {
      mega: {
        customProxiesEnc: lines.join('\n'),
        customProxyUrlEnc: 'https://custom-endpoint.example.net/feed/directOpaqueToken888',
        smartProxyConfig: 'legacyOne:legacyPassOne@p.webshare.io:80\np.webshare.io:8080:legacyTwo:legacyPassTwo'
      }
    }
  };

  const secrets = collectSecretValues(rawConfig);
  const sampleLog = [
    `Single line leak: ${lines[777]}`,
    'Standalone decoded password leak: auth failed with mbDecodedSecret777',
    'Standalone bulk password leak: rejected bulkPassSecret512 on retry',
    'Hostname 4-part leak: wsBulkSecret400',
    `Embedded #url leak: ${embeddedListUrl}`,
    'Direct URL leak: https://custom-endpoint.example.net/feed/directOpaqueToken888',
    'Legacy multiline password leak: legacyPassTwo and legacyPassOne',
    'Stack trace stays intact: at process.<anonymous> (/app/main.js:1972:40)'
  ].join('\n');

  const redacted = redactLogText(sampleLog, secrets);
  for (const forbidden of [
    b64Pass,
    'mbDecodedSecret777',
    'bulkPassSecret512',
    'wsBulkSecret400',
    'opaqueListTok555',
    'directOpaqueToken888',
    'legacyPassOne',
    'legacyPassTwo'
  ]) {
    assert.equal(redacted.includes(forbidden), false, `Expected redacted output not to contain ${forbidden}`);
  }
  assert.equal(redacted.includes('at process.<anonymous> (/app/main.js:1972:40)'), true);
});

test('scrubProxyCredentials and redactLogText scrub hostname 4-part, bare hostname auth, MegaBasterd auth, and query download_proxies URLs without corrupting stack traces', () => {
  const mbB64 = `${Buffer.from('basterdUser', 'utf8').toString('base64')}:${Buffer.from('basterdPass99', 'utf8').toString('base64')}`;
  const customUrl = 'https://private-proxies.example.org/custom/opaqueSecretUrl123';
  const input = [
    'Colon hostname: p.webshare.io:80:wsColonUser:wsColonPass123 status=509',
    'Bare hostname: bareHostUser:bareHostPass456@p.webshare.io:80 timeout',
    'Dotted username numeric pass: john.doe:12345@p.webshare.io:80 failed',
    `MegaBasterd host: p.webshare.io:80@${mbB64} failed`,
    `MegaBasterd ip: 198.51.100.24:3129@${mbB64} failed`,
    `MegaBasterd socks: *p.webshare.io:1080@${mbB64} failed`,
    'Query without slash: https://api.proxyscrape.com/v2?request=download_proxies&key=noSlashSecret777 failed',
    'Query with slash: https://api.proxyscrape.com/v2/?request=download_proxies&key=withSlashSecret888 failed',
    `Configured custom URL: ${customUrl} failed`,
    'Stack frame: at run (/app/lib/upload-manager.js:312:15)',
    'Timestamp: [2026-12-13T05:26:39.668Z] Plain host error 198.51.100.25:8080: ECONNREFUSED contact admin@example.com'
  ].join('\n');

  const bundleRedacted = redactLogText(input, []);
  const logRedacted = scrubProxyCredentials(input, {
    keepUsername: false,
    authReplacement: '[redacted]',
    proxyUrls: [customUrl]
  });

  for (const output of [bundleRedacted, logRedacted]) {
    for (const forbidden of [
      'wsColonUser',
      'wsColonPass123',
      'bareHostPass456',
      '12345',
      mbB64,
      'noSlashSecret777',
      'withSlashSecret888'
    ]) {
      assert.equal(output.includes(forbidden), false, `Leaked ${forbidden}`);
    }
    assert.equal(output.includes('p.webshare.io:80:<redacted>'), true);
    assert.equal(output.includes('p.webshare.io:80@<redacted>'), true);
    assert.equal(output.includes('198.51.100.24:3129@<redacted>'), true);
    assert.equal(output.includes('*p.webshare.io:1080@<redacted>'), true);
    assert.equal(output.includes('Query without slash: <redacted-proxy-url> failed'), true);
    assert.equal(output.includes('Query with slash: <redacted-proxy-url> failed'), true);
    assert.equal(output.includes('at run (/app/lib/upload-manager.js:312:15)'), true);
    assert.equal(output.includes('[2026-12-13T05:26:39.668Z] Plain host error 198.51.100.25:8080: ECONNREFUSED contact admin@example.com'), true);
  }

  assert.equal(bundleRedacted.includes('bareHostUser:<redacted>@p.webshare.io:80'), true);
  assert.equal(bundleRedacted.includes('john.doe:<redacted>@p.webshare.io:80'), true);
  assert.equal(logRedacted.includes('[redacted]@p.webshare.io:80'), true);
  assert.equal(logRedacted.includes('Configured custom URL: <redacted-proxy-url> failed'), true);
  assert.equal(logRedacted.includes('opaqueSecretUrl123'), false);

  const sanitized = sanitizeConfig({
    rawUrl: `p.webshare.io:80:rawUser:rawPass999 and p.webshare.io:80@${mbB64}`
  });
  assert.equal(sanitized.rawUrl.includes('rawPass999'), false);
  assert.equal(sanitized.rawUrl.includes(mbB64), false);
});

test('UploadManager._emitDebugLog scrubs hostname auth, MegaBasterd auth, query download_proxies URLs, and configured customProxyUrlEnc', () => {
  const configuredUrl = 'https://custom-proxies.example.org/private/feedTokenSecret42';
  const manager = new UploadManager({}, {
    mega: {
      customProxyUrlEnc: configuredUrl
    }
  }, {});
  const emitted = [];
  manager.on('debug-log', (msg) => emitted.push(msg));

  const mbAuth = `${Buffer.from('umUser', 'utf8').toString('base64')}:${Buffer.from('umSecret99', 'utf8').toString('base64')}`;
  manager._emitDebugLog(`Failed proxy fetch https://api.proxyscrape.com/v2?request=download_proxies&key=umQueryKey777 and ${configuredUrl}`);
  manager._emitDebugLog(`Proxy error p.webshare.io:80:umColonUser:umColonPass888 and umBareUser:umBarePass999@p.webshare.io:80 and p.webshare.io:80@${mbAuth}`);

  assert.equal(emitted.length, 2);
  const combined = emitted.join('\n');
  for (const forbidden of [
    'umQueryKey777',
    'feedTokenSecret42',
    'umColonUser',
    'umColonPass888',
    'umBareUser',
    'umBarePass999',
    mbAuth
  ]) {
    assert.equal(combined.includes(forbidden), false, `UploadManager debug-log leaked ${forbidden}`);
  }
  assert.equal(emitted[0], 'Failed proxy fetch <redacted-proxy-url> and <redacted-proxy-url>');
  assert.equal(emitted[1], 'Proxy error p.webshare.io:80:<redacted> and <redacted>@p.webshare.io:80 and p.webshare.io:80@<redacted>');
});

test('classifyAccountFailure returns none for MEGA_PROXY_AUTH_REQUIRED and MEGA_PROXY_RETRIES_EXHAUSTED even without isMegaStageError', () => {
  const authErr = new Error('Mega proxy authentication failed (HTTP 403 Forbidden / 407 Proxy Authentication Required)');
  authErr.code = 'MEGA_PROXY_AUTH_REQUIRED';
  assert.equal(classifyAccountFailure(authErr), 'none');

  const retriesErr = new Error('Proxy retries exhausted after 403 Forbidden');
  retriesErr.code = 'MEGA_PROXY_RETRIES_EXHAUSTED';
  assert.equal(classifyAccountFailure(retriesErr), 'none');

  const hosterAuthErr = new Error('HTTP 403 Forbidden: invalid API key');
  assert.equal(classifyAccountFailure(hosterAuthErr), 'manual');
});
