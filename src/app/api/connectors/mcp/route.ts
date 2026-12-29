import { NextRequest, NextResponse } from 'next/server';
import { listConnectedMcpTools } from '../../../../lib/connectors/runtime';
import {
  ConnectorProfileChangedError,
  listMcpServerRecords,
  getMcpServerRecord,
  redactConnector,
  removeMcpServerRecord,
  saveMcpServerRecord,
  type McpServerRecord,
} from '../../../../lib/connectors/store';
import { rejectCrossOrigin } from '../../agent/_shared';

export const dynamic = 'force-dynamic';

function publicServers() {
  return listMcpServerRecords().map(redactConnector);
}

export async function GET() {
  return NextResponse.json({ servers: publicServers() });
}

export async function POST(request: NextRequest) {
  const originError = rejectCrossOrigin(request);
  if (originError) return originError;
  try {
    const body = await request.json().catch(() => ({}));
    const id = String(body.id || body.name || '').trim().toLowerCase().replace(/[^a-z0-9_.-]+/g, '-');
    const name = String(body.name || id).trim();
    const transport = body.transport === 'stdio' ? 'stdio' : 'streamable-http';
    if (!id || !name) return NextResponse.json({ ok: false, error: 'MCP server name is required.' }, { status: 400 });
    if (transport === 'streamable-http' && !String(body.endpoint || '').trim()) return NextResponse.json({ ok: false, error: 'An MCP HTTP endpoint is required.' }, { status: 400 });
    if (transport === 'stdio' && !String(body.command || '').trim()) return NextResponse.json({ ok: false, error: 'A stdio MCP command is required.' }, { status: 400 });
    const previous = getMcpServerRecord(id);
    const record: McpServerRecord = {
      id,
      name,
      transport,
      endpoint: transport === 'streamable-http' ? String(body.endpoint).trim() : undefined,
      command: transport === 'stdio' ? String(body.command).trim() : undefined,
      args: transport === 'stdio' ? (Array.isArray(body.args) ? body.args.map(String).slice(0, 100) : String(body.args || '').split(/\s+/).filter(Boolean).slice(0, 100)) : undefined,
      headers: body.headers && typeof body.headers === 'object'
        ? Object.fromEntries(Object.entries(body.headers).map(([key, value]) => [String(key), String(value)]))
        : previous?.headers,
      env: body.env && typeof body.env === 'object'
        ? Object.fromEntries(Object.entries(body.env).map(([key, value]) => [String(key), String(value)]))
        : previous?.env,
      enabled: false,
    };
    const saved = saveMcpServerRecord(record);
    if (body.enabled === false || body.verify === false) return NextResponse.json({ ok: true, server: redactConnector(saved), servers: publicServers() });
    let tools: unknown;
    try {
      tools = await listConnectedMcpTools(saved.id, { allowDisabled: true, signal: request.signal });
    } catch (error) {
      request.signal.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      const failed = saveMcpServerRecord({ ...saved, enabled: false, lastCheckedAt: Date.now(), lastError: message }, saved);
      return NextResponse.json({ ok: false, error: message, server: redactConnector(failed) }, { status: 422 });
    }
    request.signal.throwIfAborted();
    const verified = saveMcpServerRecord({ ...saved, enabled: true, connectedAt: Date.now(), lastCheckedAt: Date.now(), lastError: undefined }, saved);
    return NextResponse.json({ ok: true, server: redactConnector(verified), tools, servers: publicServers() });
  } catch (error) {
    if (error instanceof ConnectorProfileChangedError) return NextResponse.json({ ok: false, error: error.message }, { status: 409 });
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  const originError = rejectCrossOrigin(request);
  if (originError) return originError;
  const body = await request.json().catch(() => ({}));
  const id = String(body.id || '').trim().toLowerCase();
  if (!id) return NextResponse.json({ ok: false, error: 'MCP server id is required.' }, { status: 400 });
  return NextResponse.json({ ok: true, removed: removeMcpServerRecord(id), servers: publicServers() });
}
