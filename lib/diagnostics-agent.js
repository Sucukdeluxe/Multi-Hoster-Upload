function createAgent(collectors) {
  const OPS = {
    get_system_info: (a, ctx) => collectors.getSystemInfo(a, ctx),
    server_health: (a, ctx) => collectors.serverHealth(a, ctx),
    get_config_redacted: (a, ctx) => collectors.getConfigRedacted(a, ctx),
    list_logs: (a, ctx) => collectors.listLogs(a, ctx),
    read_log: (a, ctx) => collectors.readLog(a, ctx),
    tail_log: (a, ctx) => collectors.readLog(a, ctx),
    get_app_events: (a, ctx) => collectors.getAppEvents(a, ctx),
    list_errors: (a, ctx) => collectors.listErrors(a, undefined, ctx),
    get_queue_state: (a, ctx) => collectors.getQueueState(a, ctx),
    get_history: (a, ctx) => collectors.getHistory(a, undefined, ctx),
    get_rotation_state: (a, ctx) => collectors.getRotationState(a, ctx),
    get_health: (a, ctx) => collectors.getHealth(a, ctx)
  };

  async function handle(op, args, context) {
    const fn = (typeof op === 'string' && Object.prototype.hasOwnProperty.call(OPS, op)) ? OPS[op] : null;
    if (typeof fn !== 'function') return { ok: false, error: `unknown or non-readonly op: ${op}` };
    try {
      const data = await fn(args || {}, context);
      if (data && data.ok === false) return data;
      return { ok: true, data };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  return { handle, ops: Object.keys(OPS) };
}

module.exports = { createAgent };
