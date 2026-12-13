(function (root) {
  'use strict';

  function createInitialSpeedHistoryState() {
    return { display: 0, history: [0, 0] };
  }

  function updateSpeedHistory(state, target, maxSamples = 160) {
    const targetState = state && typeof state === 'object' ? state : createInitialSpeedHistoryState();
    const nextTarget = Number.isFinite(Number(target)) ? Math.max(0, Number(target)) : 0;
    const previous = Number.isFinite(Number(targetState.display)) ? Math.max(0, Number(targetState.display)) : 0;
    const alpha = nextTarget >= previous ? 0.45 : 0.12;
    const display = previous + (nextTarget - previous) * alpha;
    targetState.display = display < 1 ? 0 : display;
    if (!Array.isArray(targetState.history)) targetState.history = [];
    targetState.history.push(targetState.display);
    const limit = Math.max(1, Math.floor(Number(maxSamples) || 160));
    if (targetState.history.length > limit) targetState.history.splice(0, targetState.history.length - limit);
    return targetState;
  }

  const api = { updateSpeedHistory, createInitialSpeedHistoryState };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else if (root) root.SpeedHistory = api;
})(typeof window !== 'undefined' ? window : this);
