const fs = require('node:fs');
const path = require('node:path');

const RETRYABLE_RENAME_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const COMPACT_LINE_THRESHOLD = 64;

class SourceDeleteJournal {
  constructor(filePath, onEvent, options = {}) {
    this.filePath = filePath;
    this.onEvent = typeof onEvent === 'function' ? onEvent : () => {};
    this.fs = options.fs || fs;
    this.wait = typeof options.wait === 'function' ? options.wait : (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
    this.compactClearThreshold = Number.isInteger(options.compactClearThreshold) && options.compactClearThreshold >= 1
      ? options.compactClearThreshold
      : COMPACT_LINE_THRESHOLD;
    this.active = new Map();
    this.clearsSinceCompact = 0;
    this.pending = Promise.resolve();
  }

  emitEvent(event) {
    try {
      this.onEvent(event);
    } catch {}
  }

  async _appendLocked(entry) {
    await this.fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
    const handle = await this.fs.promises.open(this.filePath, 'a');
    try {
      await handle.writeFile(`\n${JSON.stringify(entry)}\n`, 'utf-8');
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  async _appendAndTrackLocked(entry) {
    await this._appendLocked(entry);
    if (entry && typeof entry === 'object' && typeof entry.token === 'string' && entry.token) {
      if (entry.action === 'plan') {
        this.active.set(entry.token, entry);
      } else if (entry.action === 'clear') {
        this.active.delete(entry.token);
        this.clearsSinceCompact += 1;
        if (this.clearsSinceCompact >= this.compactClearThreshold && this.active.size === 0) {
          try {
            await this._compactLocked(this.active);
          } catch {}
        }
      }
    }
  }

  append(entry) {
    const operation = this.pending.then(() => this._appendAndTrackLocked(entry));
    this.pending = operation.catch(() => {});
    return operation;
  }

  plan(entry) {
    return this.append({ action: 'plan', timestamp: new Date().toISOString(), ...entry });
  }

  clear(token) {
    return this.append({ action: 'clear', timestamp: new Date().toISOString(), token });
  }

  async _compactLocked(activeEntries) {
    await this.fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    const payload = [...activeEntries.values()].map((entry) => `${JSON.stringify(entry)}\n`).join('');
    const handle = await this.fs.promises.open(tmpPath, 'w');
    try {
      await handle.writeFile(payload, 'utf-8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await this.renameWithRetries(tmpPath, this.filePath);
    } catch (error) {
      if (typeof this.fs.promises.unlink === 'function') {
        try { await this.fs.promises.unlink(tmpPath); } catch {}
      }
      throw error;
    }
    this.active = new Map(activeEntries);
    this.clearsSinceCompact = 0;
  }

  compact(activeEntries) {
    const operation = this.pending.then(() => this._compactLocked(activeEntries));
    this.pending = operation.catch(() => {});
    return operation;
  }

  recover() {
    const operation = this.pending.then(() => this._recoverLocked());
    this.pending = operation.catch(() => {});
    return operation;
  }

  async _recoverLocked() {
    let text;
    try {
      text = await this.fs.promises.readFile(this.filePath, 'utf-8');
    } catch (error) {
      if (error && error.code === 'ENOENT') return [];
      throw error;
    }
    const active = new Map();
    const lines = text.split(/\r?\n/);
    let totalNonEmptyLines = 0;
    let corruptLines = 0;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (!line.trim()) continue;
      totalNonEmptyLines += 1;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        corruptLines += 1;
        this.emitEvent({ outcome: 'corrupt-line', lineNumber: index + 1 });
        continue;
      }
      if (!entry || typeof entry !== 'object' || typeof entry.token !== 'string' || !entry.token) {
        corruptLines += 1;
        this.emitEvent({ outcome: 'corrupt-line', lineNumber: index + 1 });
        continue;
      }
      if (entry.action === 'plan') active.set(entry.token, entry);
      else if (entry.action === 'clear') active.delete(entry.token);
      else {
        corruptLines += 1;
        this.emitEvent({ outcome: 'corrupt-line', lineNumber: index + 1 });
      }
    }
    const remainingActive = new Map(active);
    const outcomes = [];
    for (const entry of active.values()) {
      if (typeof entry.file !== 'string' || !entry.file.trim() || typeof entry.stagedFile !== 'string' || !entry.stagedFile.trim()) {
        corruptLines += 1;
        remainingActive.delete(entry.token);
        outcomes.push({ token: entry.token, outcome: 'recovery-failed', file: entry.file, error: 'invalid journal entry paths' });
        continue;
      }
      try {
        const sourceExists = await this.exists(entry.file);
        const stagedExists = await this.exists(entry.stagedFile);
        if (!sourceExists && stagedExists) {
          try {
            await this.renameWithRetries(entry.stagedFile, entry.file);
            outcomes.push({ token: entry.token, outcome: 'restored', file: entry.file });
            remainingActive.delete(entry.token);
            try { await this._appendLocked({ action: 'clear', timestamp: new Date().toISOString(), token: entry.token }); } catch {}
          } catch (error) {
            outcomes.push({ token: entry.token, outcome: 'restore-failed', file: entry.file, error: error.message });
          }
        } else if (!stagedExists) {
          outcomes.push({ token: entry.token, outcome: 'cleared', file: entry.file });
          remainingActive.delete(entry.token);
          try { await this._appendLocked({ action: 'clear', timestamp: new Date().toISOString(), token: entry.token }); } catch {}
        } else {
          outcomes.push({ token: entry.token, outcome: 'conflict', file: entry.file, stagedFile: entry.stagedFile });
        }
      } catch (error) {
        outcomes.push({ token: entry.token, outcome: 'recovery-failed', file: entry.file, error: error.message });
      }
    }
    this.active = new Map(remainingActive);
    if (corruptLines > 0 || totalNonEmptyLines >= COMPACT_LINE_THRESHOLD) {
      try {
        await this._compactLocked(remainingActive);
      } catch {}
    }
    for (const outcome of outcomes) this.emitEvent(outcome);
    return outcomes;
  }

  async exists(target) {
    try {
      await this.fs.promises.lstat(target);
      return true;
    } catch (error) {
      if (error && error.code === 'ENOENT') return false;
      throw error;
    }
  }

  async renameWithRetries(from, to) {
    const delays = [100, 250, 500, 1000];
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.fs.promises.rename(from, to);
        return;
      } catch (error) {
        if (!error || !RETRYABLE_RENAME_CODES.has(error.code) || attempt >= delays.length) throw error;
        await this.wait(delays[attempt]);
      }
    }
  }
}

module.exports = SourceDeleteJournal;
