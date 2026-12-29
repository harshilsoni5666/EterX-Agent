import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { initializeCodexBridge } from './codex-subscription-runtime';
import { currentToolChat } from './tool-approval-runtime';

type Request = {
  mode: string;
  machineId?: string;
  agentId?: string;
  request?: string;
  workspacePath?: string;
  resultOffset?: number;
};
type RemoteResult = {
  machineId: string;
  agentId?: string;
  name?: string;
  status: string;
  error?: string;
  needsInput?: boolean;
};

async function invoke(input: Request, parent: string, signal?: AbortSignal): Promise<RemoteResult[]> {
  const bridge = initializeCodexBridge();
  if (!bridge) throw new Error('Open the EterX desktop app to delegate to another machine.');
  const timeout = AbortSignal.timeout(input.mode === 'delegate' ? 300000 : 10000);
  return new Promise((resolve, reject) => {
    const request = http.request({
      socketPath: bridge.address, path: '/v1/machine-tasks', method: 'POST',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { 'x-eterx-codex-bridge': bridge.key, 'content-type': 'application/json' },
    }, response => {
      let data = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { data += chunk; });
      response.on('error', reject);
      response.on('end', () => {
        try {
          const result = JSON.parse(data);
          if (!Array.isArray(result.agents)) throw new Error(result.error || 'Machine delegation failed.');
          resolve(result.agents);
        } catch (error) { reject(error); }
      });
    });
    request.on('error', () => reject(new Error('Lost the desktop connection. Check Machine tasks before retrying.')));
    const { mode, machineId, agentId, request: task, workspacePath, resultOffset } = input;
    request.end(JSON.stringify({ mode, machineId, agentId, request: task, workspacePath, resultOffset, parent }));
  });
}

export async function delegateMachine(input: Request, context: any) {
  const parent = currentToolChat();
  const { mode } = input;
  const unavailable = (error: string) => ({ mode, agents: [], success: false, error, message: error });
  if (!parent || context?.isSubAgent || context?.subAgentId || context?.isUserProxy ||
      context?.allowAgentSpawning !== true || context?.disableSubAgents || context?.networkPolicy === 'deny' ||
      context?.allowNetwork === false || context?.agentRuntime === 'agent_builder') {
    return unavailable('Machine delegation requires a local main chat with sub-agents and networking enabled.');
  }
  if (mode === 'delegate' && (!input.machineId || !input.request?.trim())) {
    return unavailable('Choose a machineId from machines and supply the assignment in request.');
  }
  try {
    const signal = context.runAbortSignal || context.abortSignal;
    let agents = await invoke(input, parent, signal);
    if (mode === 'machines') return { mode, agents, message: agents.length
      ? 'Use the exact machineId for an explicitly requested remote task.'
      : 'No machines with agent access. Pair one and enable agent requests in Settings → Machines.' };
    if (mode === 'machine_tasks') return { mode, agents, message: agents.length
      ? 'Delegated remote tasks owned by this chat. Use machine_status or machine_stop with agentId.'
      : 'No remote tasks have been delegated from this chat yet.' };
    // Wait on this exact child. The desktop follower continues through tool,
    // renderer and parent lifetimes, even when the host goes offline.
    if (mode === 'machine_status') {
      const end = Date.now() + 20000;
      while (Date.now() < end && ['running', 'starting', 'stopping'].includes(agents[0]?.status)
          && !agents[0]?.error && !agents[0]?.needsInput) {
        await delay(1000, undefined, { signal });
        agents = await invoke(input, parent, signal);
      }
    }
    const task = agents[0];
    return { mode, agents, success: task?.status !== 'failed', message: task?.needsInput
      ? 'Ask the user to review the pending request in Machine tasks.'
      : task?.error || (task?.status === 'completed' ? 'Read the remote answer before reporting the result.'
        : task?.status === 'stopped' ? 'The remote run stopped.' : 'Follow this agentId with machine_status. Do not resubmit.') };
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : 'Machine delegation unavailable.');
  }
}
