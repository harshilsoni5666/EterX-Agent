import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AppWindow, Bell, BookOpenText, CalendarClock, Camera, ClipboardCheck, Eye, FilePenLine,
  FileText, Images, Keyboard, MessageSquareMore, Monitor, MousePointerClick,
  PanelsTopLeft, PhoneOff, Plug, ScreenShare, SquareTerminal, Timer, UsersRound, Video,
} from 'lucide-react';
import { ConnectorIcon, getConnectorId, isConnectorTrace } from '../src/components/chat/agent-icons';
import { resolveToolTraceIcon } from '../src/components/chat/tool-trace-icons';
import { extractWebSources, getWebActivity, hasDesignedToolPreview, toolResultFailed, webSourceUrl } from '../src/lib/tool-result-presentation';
import { getActionSummary } from '../src/components/chat/action-summary';
import { getImageGenerationActivity } from '../src/lib/image/image-generation-activity';
import { getVideoGenerationActivity } from '../src/lib/video/video-generation-activity';
import { mediaGenerationKind } from '../src/lib/media-generation-activity';

const source = { title: 'A source article', url: 'https://www.example.com/article?q=test#section', favicon: '/icon.png' };
const results = extractWebSources({
  query: 'https://query-only.example',
  results: [null, source, { ...source, favicon: undefined }, { url: 'https://www.example.com/second' }, { url: 'javascript:alert(1)' }],
  failedProviders: [{ url: 'https://provider-endpoint.example' }],
});
assert.equal(results.length, 2, 'duplicate pages collapse, while separate pages on one site remain available');
assert.deepEqual(results[0], { ...source, hostname: 'example.com', favicon: 'https://www.example.com/icon.png' });
assert.equal(results[1].url, 'https://www.example.com/second');

assert.deepEqual(extractWebSources({ structuredContent: { results: [source] }, content: [{ type: 'text', text: JSON.stringify({ sources: [source] }) }] }), [results[0]]);
assert.equal(extractWebSources(JSON.stringify({ data: { citations: [{ url: source.url, title: source.title, favicon: source.favicon }] } }))[0].url, source.url);
assert.equal(extractWebSources({ groundingMetadata: { groundingChunks: [{ web: { uri: source.url, title: source.title } }] } })[0].url, source.url);
assert.deepEqual(extractWebSources({ links: ['https://example.com/a', 'https://example.com/b'] }).map(item => item.url), ['https://example.com/a', 'https://example.com/b']);
assert.deepEqual(extractWebSources('Article (https://example.com/entry_(topic))\n[Next](https://example.org/news).').map(item => item.url), ['https://example.com/entry_(topic)', 'https://example.org/news']);
assert.deepEqual(extractWebSources({ results: [{ url: 'https://example.com/page', content: 'Incidental link: https://unrelated.example' }] }).map(item => item.url), ['https://example.com/page']);
assert.deepEqual(extractWebSources({ results: [], query: source.url, images: [{ url: source.url }] }), []);
assert.deepEqual(extractWebSources('{ malformed result'), []);
const cyclic: Record<string, unknown> = { sources: [source] }; cyclic.data = cyclic;
assert.equal(extractWebSources(cyclic).length, 1, 'malformed cyclic results cannot lock the transcript');
for (const url of ['javascript:alert(1)', 'file:///private.txt', 'data:text/html,hello', 'https://user:password@example.com', 'https://', 'https://example.com/a b']) assert.equal(webSourceUrl(url), null);

for (const name of ['web_search', 'webSearch', 'functions.web_search', 'mcp__search__web_search', 'search_web', 'browser_search', 'web.run', 'web__run']) {
  assert.equal(getWebActivity({ toolName: name }), 'search', name);
}
for (const action of ['search', 'research', 'crawl', 'map', 'extract'] as const) {
  const activity = action === 'extract' ? 'read' : action;
  assert.equal(getWebActivity({ toolName: 'web_search', toolArgs: { action } }), activity);
  assert.equal(getWebActivity({ toolName: 'web_search' }, { providerAction: action }), activity);
}
assert.equal(getWebActivity({ toolName: 'web_fetch' }), 'read');
assert.equal(getWebActivity({ toolName: 'deep_research' }), 'research');
assert.equal(getWebActivity({ toolName: 'workspace_run_command', text: 'Running command', secondary: 'research web_search' }), null);
assert.equal(getWebActivity({ toolName: 'image_asset_search' }), null);
assert.equal(getWebActivity({ toolName: 'search_codebase', iconCategory: 'search' }), null);
assert.equal(getActionSummary({ toolName: 'web_search', toolArgs: { action: 'research' } }).singular, 'Researched the web');
assert.equal(getActionSummary({ toolName: 'imported_action_results' }).singular, 'Tool sequence results');

for (const [toolName, icon] of Object.entries({
  workspace_edit_file: FilePenLine,
  workspace_workbench: PanelsTopLeft,
  screenshot_capture: Camera,
  desktop_notification: Bell,
  scheduled_tasks: CalendarClock,
  wait_timer: Timer,
  image_asset_search: Images,
  video_generator: Video,
  ask_user: MessageSquareMore,
  get_skill_guidelines: BookOpenText,
  load_skill: BookOpenText,
  skill_loader: BookOpenText,
  spawn_sub_agent: UsersRound,
  select_sub_agent: UsersRound,
  connector_mcp: Plug,
  agent_builder_run_quality_check: ClipboardCheck,
  end_call: PhoneOff,
  screen_share_control: ScreenShare,
  manage_scheduled_tasks: CalendarClock,
  run_terminal_command: SquareTerminal,
})) {
  assert.equal(resolveToolTraceIcon({ toolName, iconCategory: 'computer' }), icon, toolName);
}
assert.equal(resolveToolTraceIcon({ tool: 'functions.browserControl' }), AppWindow);
assert.equal(resolveToolTraceIcon({ tool: 'mcp__eterx__browser_control', toolArgs: { action: 'dblclick' } }), MousePointerClick);
assert.equal(resolveToolTraceIcon({ tool: 'screen_agent', toolArgs: { action: 'see_region' } }), Eye);
assert.equal(resolveToolTraceIcon({ name: 'computer', args: { action: 'type_into' } }), Keyboard);
assert.equal(resolveToolTraceIcon({ name: 'computer' }), Monitor);
assert.equal(resolveToolTraceIcon({ type: 'browser', text: 'Right clicked' }), MousePointerClick);
assert.equal(resolveToolTraceIcon({ text: 'Reading file' }), FileText);
assert.equal(resolveToolTraceIcon({ text: 'Spawning sub-agents' }), UsersRound);
assert.equal(resolveToolTraceIcon({ iconCategory: 'agent' }), UsersRound);
assert.equal(resolveToolTraceIcon({ text: 'Loading skill' }), BookOpenText);
assert.equal(resolveToolTraceIcon({ iconCategory: 'skill' }), BookOpenText);
assert.equal(resolveToolTraceIcon({ toolName: 'workspace_run_command', text: 'Clicked', toolArgs: { command: 'read skill.md' } }), SquareTerminal);
assert.equal(resolveToolTraceIcon({ toolName: 'custom_capability', text: 'Clicked', iconCategory: 'computer' }), undefined);
assert.equal(resolveToolTraceIcon({ toolName: 'custom_capability', icon: 'filetext', iconCategory: 'file_read' }), FileText);
assert.equal(resolveToolTraceIcon({ toolName: 'mcp__unlisted__read' }), undefined);
assert.equal(resolveToolTraceIcon({ toolName: 'constructor' }), undefined);

const githubCall = { toolName: 'mcp__github__search_repositories' };
assert.equal(isConnectorTrace(githubCall), true);
assert.equal(getConnectorId(githubCall), 'github');
assert.equal(isConnectorTrace({ toolName: 'connector_mcp' }), true);
assert.equal(isConnectorTrace({ toolName: 'workspace_run_command', toolArgs: { command: 'echo github' } }), false);
assert.match(renderToStaticMarkup(createElement(ConnectorIcon, { connectorId: 'github' })), /\/icons\/connectors\/github\.svg/);
assert.match(renderToStaticMarkup(createElement(ConnectorIcon, { connectorId: 'bluebubbles' })), /lucide-messages-square/);
assert.equal(renderToStaticMarkup(createElement(ConnectorIcon, { connectorId: 'unknown_service' })), '');

for (const result of ['raw transcript', { secret: { nested: 'raw JSON' } }, { results: [source] }, { success: true, output: 'raw output' }]) {
  assert.equal(hasDesignedToolPreview('unknown_tool', result), false);
  assert.equal(hasDesignedToolPreview('imported_action_results', result), false);
}
assert.equal(hasDesignedToolPreview('get_skill_guidelines', { guidelines: '# Guidance' }), true);
assert.equal(hasDesignedToolPreview('spawn_sub_agent', { agents: [{ name: 'Researcher', status: 'completed' }] }), true);
assert.equal(hasDesignedToolPreview('db_query', { rows: [{ name: 'A', count: 3 }] }), true);
assert.equal(hasDesignedToolPreview('db_query', { rows: [null, 1] }), false);
assert.equal(hasDesignedToolPreview('image_asset_search', { assets: [{ localPath: 'C:/images/one.png' }] }), true);
assert.equal(hasDesignedToolPreview('image_generator', { provider: 'test', internal: { token: 1 } }), false);
assert.equal(hasDesignedToolPreview('get_skill_guidelines', { __eterxContextDigest: true, evidence: 'raw evidence' }), false);
assert.equal(toolResultFailed(JSON.stringify({ success: false })), true);
assert.equal(toolResultFailed({ results: [], failedProviders: [{ error: 'A fallback provider failed' }] }), false);

const imageAction = { type: 'exploration', tool: 'image_generator', status: 'running', toolArgs: { count: 3, width: 1536, height: 1024 } };
const image = { src: '/api/chat/media?chatId=chat-a&id=image-1', localPath: 'C:/images/one.png', name: 'one.png' };
const imageProgress = { type: 'tool_result_preview', result: { providerActionMode: 'generating', requestedCount: 3, images: [image] } };
assert.equal(mediaGenerationKind(imageAction), 'image');
assert.equal(mediaGenerationKind({ tool: 'image_asset_search' }), undefined);
assert.equal(getImageGenerationActivity({ ...imageAction, toolArgs: {} }, [], true).label, 'Creating image');
const liveImage = getImageGenerationActivity(imageAction, [imageProgress], true);
assert.equal(liveImage.label, 'Creating 3 images');
assert.equal(liveImage.aspectRatio, 1.5);
assert.deepEqual(liveImage.images, [{ src: image.src, label: image.name }]);
const complete = { type: 'tool_result_preview', result: { success: true, requestedCount: 3, images: [
  image, { filePath: 'C:/images/two.png' }, { filePath: 'C:/images/three.png' },
] } };
assert.equal(getImageGenerationActivity(imageAction, [complete, imageProgress], true).label, 'Created 3 images');
const failedImage = getImageGenerationActivity(imageAction, [imageProgress, {
  type: 'tool_result_preview', result: { success: false, message: 'Created 1 of 3 images. Image quota reached.' },
}], true);
assert.equal(failedImage.state, 'failed');
assert.equal(failedImage.label, 'Created 1 of 3 images');
assert.equal(failedImage.detail, 'Image quota reached.');
assert.equal(failedImage.images.length, 1);
assert.equal(getImageGenerationActivity(imageAction, [imageProgress], false).state, 'stopped');
assert.equal(getImageGenerationActivity({ type: 'file_edit', tool: 'image_generator', status: 'completed', toolResult: '{"filePath":"C:/images/legacy.png"}' }, [], false).label, 'Created image');
assert.equal(getImageGenerationActivity(imageAction, [{
  type: 'tool_result_preview', result: { success: false, providerActionMode: 'pending', message: 'Provider job is pending.' },
}], true).label, 'Image job pending');

const videoAction = { type: 'exploration', tool: 'video_generator', status: 'running', toolArgs: { width: 720, height: 1280 } };
const videoProgress = { type: 'tool_result_preview', result: { providerActionMode: 'generating', provider: 'runway', phase: 'saving' } };
assert.equal(mediaGenerationKind(videoAction), 'video');
const liveVideo = getVideoGenerationActivity(videoAction, [videoProgress], true);
assert.equal(liveVideo.label, 'Generating video');
assert.equal(liveVideo.aspectRatio, 9 / 16);
assert.equal(liveVideo.providerLabel, 'Runway');
assert.equal(liveVideo.saving, true);
const videoResult = { type: 'tool_result_preview', result: {
  success: true, provider: 'xai', filePath: 'C:/clips/quiet.ogv', displayUrl: '/api/chat/media?chatId=video&id=quiet',
} };
const readyVideo = getVideoGenerationActivity(videoAction, [videoProgress, videoResult], false);
assert.equal(readyVideo.label, 'Created video');
assert.equal(readyVideo.name, 'quiet.ogv');
assert.equal(readyVideo.previewUrl, videoResult.result.displayUrl);
assert.equal(getVideoGenerationActivity(videoAction, [videoProgress], false).label, 'Video generation stopped');
const oldVideo = { type: 'file_preview', mediaType: 'video', artifactKind: 'media', filepath: 'C:/clips/quiet.ogv' };
assert.equal(mediaGenerationKind(oldVideo), 'video');
assert.match(getVideoGenerationActivity(oldVideo, [], false).previewUrl, /^\/api\/preview\?/);
assert.equal(getVideoGenerationActivity(videoAction, [{
  type: 'tool_result_preview', result: { success: false, providerActionMode: 'pending', message: 'Provider job is pending.' },
}], true).label, 'Video job pending');

console.log('Tool result presentation integration tests passed');
