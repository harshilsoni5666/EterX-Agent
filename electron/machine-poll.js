'use strict';

const activityTypes = new Set(['exploration', 'tool_call', 'action', 'commentary', 'progress', 'answer']);

// The machine protocol exposes only presentation fields. Build the frame in
// the server when possible so large tool results never cross the local HTTP
// connection. The full mobile and desktop chat transports are independent.
function machinePollFrame(state, after, approvals) {
  const traces = Array.isArray(state.traces) ? state.traces : [];
  const questions = [];
  const activityEntries = [];
  for (let i = traces.length - 1; i >= 0; i--) {
    const trace = traces[i];
    if (trace.type === 'ask_user') {
      const { responseKey, timestamp, question, questions: items, options, mode, context, urgent,
        placeholder, defaultValue, required, questionStatus } = trace;
      questions.push({ responseKey, timestamp, question, questions: items, options, mode, context, urgent,
        placeholder, defaultValue, required, questionStatus });
    } else if (activityEntries.length < 12 && activityTypes.has(trace.type) &&
        typeof trace.text === 'string' && /\S/.test(trace.text)) {
      activityEntries.push({
        type: trace.type, text: trace.text.slice(0, 500),
        timestamp: typeof trace.timestamp === 'number' ? trace.timestamp : Date.now(),
      });
    }
  }
  activityEntries.reverse();
  return {
    status: state.status, phase: state.phase, runId: state.runId,
    after: Number.isSafeInteger(state.maxIndex) ? state.maxIndex : after,
    activity: activityEntries.map(entry => entry.text),
    activityEntries, questions: questions.reverse(), approvals,
    answer: state.finalAnswer, error: state.error,
  };
}

module.exports = { machinePollFrame };
