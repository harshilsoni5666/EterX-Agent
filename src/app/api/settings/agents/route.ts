import { NextRequest, NextResponse } from 'next/server';
import { rejectCrossOrigin } from '../../agent/_shared';
import '../../../../lib/agent/tools';
import { globalToolRegistry } from '../../../../lib/agent/tools/registry';
import {
  AGENT_BUILDER_BASELINE_TOOL_NAMES, buildAttachedToolReference, readAgentBuilderProfile,
  sanitizeAgentBuilderId, shouldExposeToolToRuntime, upsertAgentBuilderProfile, type AgentBuilderProfile,
} from '../../../../lib/agent/builder-agent';
import { CODING_MODES } from '../../../../lib/code/coding-modes';
import {
  getToolDisplayCopy,
  isBuiltinAgentId,
  type AgentToolSettingsResponse,
} from '../../../../lib/agent/builtin-agent-settings';
import { readStoredRuntimeSettings, updateStoredRuntimeSettings } from '../../../../lib/agent/runtime-settings-store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
const headers = { 'Cache-Control': 'no-store' };

function catalog(): AgentToolSettingsResponse {
  const tools = globalToolRegistry.getAllTools()
    .filter(tool => typeof tool.execute === 'function' && shouldExposeToolToRuntime(tool.name, false))
    .map(tool => {
      const copy = getToolDisplayCopy(tool.name, tool.category);
      return {
        name: tool.name,
        label: copy.label,
        description: copy.description,
        category: tool.category,
      };
    }).sort((a, b) => a.label.localeCompare(b.label));
  return {
    tools,
    settings: readStoredRuntimeSettings().agentTools || {},
    defaults: {
      'coding-lite': [...CODING_MODES[0].tools],
      'coding-heavy': [...CODING_MODES[1].tools],
      general: tools.map(tool => tool.name),
      chat: ['web_search'],
    },
  };
}

// Only optional main tools can be attached here. Builder-owned tools and required
// capabilities stay with the profile, including their custom prompt guidance.
const required = new Set<string>([...AGENT_BUILDER_BASELINE_TOOL_NAMES, 'context_memory']);
function customCatalog(profile: AgentBuilderProfile) {
  const local = new Set(profile.customTools.map(tool => tool.toolName));
  const tools = catalog().tools.filter(tool => !required.has(tool.name) && !local.has(tool.name));
  return { tools, settings: {}, defaults: { custom: profile.directMainTools.map(tool => tool.toolName) } };
}

async function customProfile(id: unknown) {
  if (typeof id !== 'string' || !id || id !== sanitizeAgentBuilderId(id)) return null;
  const profile = await readAgentBuilderProfile(id);
  return profile.status === 'ready' && profile.agentId === id ? profile : null;
}

export async function GET(req: NextRequest) {
  const rejected = rejectCrossOrigin(req);
  if (rejected) return rejected;
  const id = req.nextUrl.searchParams.get('custom');
  if (id !== null) {
    const profile = await customProfile(id);
    return profile ? NextResponse.json(customCatalog(profile), { headers })
      : NextResponse.json({ error: 'Custom agent unavailable.' }, { status: 404, headers });
  }
  return NextResponse.json(catalog(), { headers });
}

export async function PUT(req: NextRequest) {
  const rejected = rejectCrossOrigin(req);
  if (rejected) return rejected;
  try {
    const body = await req.json();
    const agent = body?.agent;
    if (agent === 'custom') {
      const profile = await customProfile(body.customId);
      const tool = body.tool;
      if (!profile || typeof body.enabled !== 'boolean' || !customCatalog(profile).tools.some(entry => entry.name === tool)) {
        return NextResponse.json({ error: 'Unsupported custom agent or tool.' }, { status: 400, headers });
      }
      const saved = await upsertAgentBuilderProfile(profile.agentId, current => {
        if (current.status !== 'ready') throw new Error('Finish editing this agent first.');
        const tools = current.directMainTools;
        if (tools.some(item => item.toolName === tool) === body.enabled) return current;
        return { ...current, directMainTools: body.enabled
          ? [...tools, buildAttachedToolReference(tool)]
          : tools.filter(item => item.toolName !== tool) };
      }, (body.enabled ? 'Attached ' : 'Removed ') + tool + ' from the composer.');
      return NextResponse.json(customCatalog(saved.profile), { headers });
    }
    if (!isBuiltinAgentId(agent)) return NextResponse.json({ error: 'Unknown agent.' }, { status: 400, headers });
    const reset = body.reset === true;
    const tool = body.tool;
    if (!reset && (typeof body.enabled !== 'boolean' || !catalog().tools.some(entry => entry.name === tool)
      || (agent === 'chat' && tool !== 'web_search'))) {
      return NextResponse.json({ error: 'This tool is not supported by the selected agent.' }, { status: 400, headers });
    }
    await updateStoredRuntimeSettings(current => ({
      agentTools: {
        ...current.agentTools,
        [agent]: reset ? {} : { ...current.agentTools?.[agent], [tool]: body.enabled },
      },
    }));
    return NextResponse.json(catalog(), { headers });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Could not save agent tools.' }, { status: 500, headers });
  }
}
