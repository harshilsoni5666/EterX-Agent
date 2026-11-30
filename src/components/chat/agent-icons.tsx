import React from 'react';
import { Plug } from 'lucide-react';
import { SubAgentGeometricAvatar } from './subagent-geometric-avatar';

/** The unified EterX mark used by task and agent surfaces. */
export const EterxLogo = ({
  size = 32,
  className = '',
  alt = 'EterX',
}: {
  size?: number;
  className?: string;
  alt?: string;
}) => (
  <span
    className={`eterx-theme-logo inline-flex shrink-0 items-center justify-center ${className}`}
    style={{ width: size, height: size }}
    role="img"
    aria-label={alt}
  >
    <img
      src="/logo.png"
      alt=""
      aria-hidden="true"
      draggable={false}
      className="h-full w-full select-none object-contain"
    />
  </span>
);

// Keep connector artwork on the same asset path used by Gateway.  Action
// cards deliberately resolve this from the trace payload instead of keeping a
// second icon registry in the chat UI, so a connector configured in Gateway
// looks identical while it is being configured, called, or verified.
const CONNECTOR_ALIASES: Record<string, string> = {
  airtable: 'airtable', asana: 'asana', bluebubbles: 'bluebubbles',
  clickup: 'clickup', discord: 'discord', dingtalk: 'dingtalk',
  dropbox: 'dropbox', email: 'email', feishu: 'feishu', figma: 'figma',
  github: 'github', gitlab: 'gitlab', gmail: 'gmail',
  googlecalendar: 'google_calendar', google_calendar: 'google_calendar',
  googledrive: 'google_drive', google_drive: 'google_drive',
  homeassistant: 'homeassistant', hubspot: 'hubspot', instagram: 'instagram',
  irc: 'irc', jira: 'jira', linkedin: 'linkedin', line: 'line',
  linear: 'linear', mattermost: 'mattermost', matrix: 'matrix',
  messenger: 'messenger', monday: 'monday', notion: 'notion',
  onedrive: 'onedrive', outlook: 'outlook_mail', outlookmail: 'outlook_mail',
  outlook_calendar: 'outlook_calendar', outlookcalendar: 'outlook_calendar',
  salesforce: 'salesforce', shopify: 'shopify', signal: 'signal',
  slack: 'slack', sms: 'sms', stripe: 'stripe', teams: 'teams',
  telegram: 'telegram', trello: 'trello', twitter: 'twitter',
  whatsapp: 'whatsapp', whatsappcloud: 'whatsapp', youtube: 'youtube', zoom: 'zoom',
};

const CONNECTOR_TOOL_ALIASES: Record<string, string> = {
  airtable: 'airtable', asana: 'asana', discord: 'discord',
  github: 'github', github_controller: 'github', gitlab: 'gitlab', gmail: 'gmail',
  google_calendar: 'google_calendar', google_drive: 'google_drive', hubspot: 'hubspot',
  jira: 'jira', linear: 'linear', matrix: 'matrix', notion: 'notion',
  outlook_mail: 'outlook_mail', outlook_calendar: 'outlook_calendar',
  slack: 'slack', signal: 'signal',
  teams: 'teams', telegram: 'telegram',
  trello: 'trello', whatsapp: 'whatsapp',
  connector_mcp: '', gateway_bridge: '',
};

const connectorToken = (value: unknown) => String(value ?? '')
  .trim()
  .toLowerCase()
  .replace(/^https?:\/\/[^/]+\//, '')
  .replace(/^connector[-_:]/, '')
  .replace(/^channel[-_:]/, '')
  .replace(/[\s-]+/g, '_');

export const resolveConnectorId = (...values: unknown[]): string | null => {
  for (const value of values) {
    const token = connectorToken(value);
    if (!token || token === 'connector_mcp' || token === 'gateway_bridge') continue;

    const direct = CONNECTOR_ALIASES[token] || CONNECTOR_TOOL_ALIASES[token];
    if (direct) return direct;

    // Match explicit provider tokens only. Ordinary command text such as
    // "pipeline" must not turn into the LINE connector.
    const escapedAlias = (alias: string) => alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const [alias, id] of Object.entries(CONNECTOR_ALIASES).sort((left, right) => right[0].length - left[0].length)) {
      if (new RegExp(`(?:^|_)${ escapedAlias(alias) }(?:_|$)`).test(token)) return id;
    }
  }
  return null;
};

export const getConnectorId = (log: any): string | null => {
  const args = log?.toolArgs || log?.args || {};
  return resolveConnectorId(
    log?.connectorId,
    log?.connector_id,
    args?.connectorId,
    args?.connector_id,
    args?.server_id,
    args?.platform,
    args?.channel,
    args?.provider,
    args?.service,
    log?.platform,
    log?.channel,
    log?.tool,
    log?.name,
  );
};

export const isConnectorTrace = (log: any): boolean => {
  const toolName = String(log?.tool || log?.name || '').toLowerCase();
  const explicitConnector = Boolean(
    log?.connectorId || log?.connector_id || log?.toolArgs?.connectorId ||
    log?.toolArgs?.connector_id || log?.toolArgs?.server_id ||
    log?.platform || log?.channel || log?.toolArgs?.platform || log?.toolArgs?.channel,
  );
  const knownConnectorTool = Boolean(
    CONNECTOR_TOOL_ALIASES[toolName] !== undefined ||
    /(?:^|_)(?:controller|connector|gateway)(?:$|_)/.test(toolName),
  );
  return Boolean(
    knownConnectorTool ||
    (String(log?.type || '').toLowerCase() === 'communication' && explicitConnector),
  );
};

export const ConnectorIcon = ({
  connectorId,
  size = 18,
  title,
  showTooltip = true,
  className = '',
}: {
  connectorId?: string | null;
  size?: number;
  title?: string;
  showTooltip?: boolean;
  className?: string;
}) => {
  const id = resolveConnectorId(connectorId);
  if (!id) return <Plug size={size} color="#B9B1A7" strokeWidth={1.8} aria-hidden="true" className={className} />;
  return (
    <img
      src={`/icons/connectors/${id}.svg`}
      alt=""
      aria-hidden={title && showTooltip ? undefined : true}
      title={showTooltip ? title || id.replace(/_/g, ' ') : undefined}
      width={size}
      height={size}
      draggable={false}
      className={`select-none object-contain ${className}`}
    />
  );
};

type SubAgentIdentityStatus = 'spawning' | 'working' | 'completed' | 'error' | 'idle' | string;

// Keep every sub-agent identity on the real public avatar set. Unknown or
// generated names use a deterministic avatar from this same set instead of
// falling back to the old pixel-grid placeholder.
export const SUB_AGENT_ASSET_NAMES = [
  'einstein', 'heisenberg', 'sam', 'dario', 'elon',
  'tesla', 'newton', 'turing', 'ada', 'curie',
  'feynman', 'darwin', 'hawking', 'galileo', 'davinci',
  'aristotle', 'oppenheimer', 'gates', 'jobs', 'pascal',
] as const;

export const getSubAgentAssetName = (name?: string, assetIndex?: number) => {
  const cleanName = String(name || '').trim().toLowerCase();
  if (typeof assetIndex === 'number' && Number.isFinite(assetIndex)) {
    const index = Math.abs(Math.floor(assetIndex)) % SUB_AGENT_ASSET_NAMES.length;
    return SUB_AGENT_ASSET_NAMES[index];
  }
  if ((SUB_AGENT_ASSET_NAMES as readonly string[]).includes(cleanName)) return cleanName;
  return SUB_AGENT_ASSET_NAMES[hashSubAgentName(cleanName || 'subagent') % SUB_AGENT_ASSET_NAMES.length];
};

const hashSubAgentName = (value: string) => {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
};

export { SubAgentGeometricAvatar } from './subagent-geometric-avatar';

export const SubAgentIdentityIcon = ({
  name,
  status,
  size = 32,
  className = '',
  title,
  assetIndex,
}: {
  name?: string;
  status?: SubAgentIdentityStatus;
  size?: number;
  className?: string;
  title?: string;
  assetIndex?: number;
}) => {
  return (
    <SubAgentGeometricAvatar
      name={name}
      status={status}
      size={size}
      className={className}
      title={title}
      assetIndex={assetIndex}
    />
  );
};
