import { z } from 'zod';
import { ToolDefinition } from '../../schemas';
import { enforceToolCapability } from '../security/tool_policy';
import { executeSearchWithFailover } from '../../../search/search-runtime';
import { SEARCH_PROVIDER_IDS } from '../../../search/search-config';

export const webSearchTool: ToolDefinition = {
  name: 'web_search',
  description: `Search the live web through the active model's native search when enabled and available, then fall back to the provider configured in External service settings.

Use this tool whenever current facts, recent changes, source citations, documentation, market data, or web-grounded verification matter. The runtime checks the selected model's built-in search capability first, then reads the latest External service settings for every call. It applies the configured provider order and automatically fails over across the saved provider and API-key pool when a request fails. A model change therefore changes the native-search decision immediately, and a settings change changes provider, credentials, endpoint, and fallback routing without restarting the agent.

Provider routes have different strengths. Tavily provides provider-native search, extraction, crawling, mapping, and research; Firecrawl provides search and page reading, with a separate self-hosted route for local instances; Exa provides semantic search and content reading; Parallel provides objective search with source excerpts; Brave, SearXNG, DuckDuckGo, and xAI are search-first routes. When a selected route does not provide a native reading, crawl, or map action, the runtime uses its safe agent-level URL reader and returns provider capabilities and action mode in the result. Deep research remains available for every route through multi-angle search plus source reading, while Tavily can use its native research operation.

Actions:
- search: find current web results and concise source content.
- extract: retrieve readable content from a list of URLs.
- crawl: retrieve readable content from a starting URL.
- map: discover links from a starting URL.
- research: run provider-native research when supported, otherwise perform a multi-angle, source-rich search in this same tool.

Use route="auto" for enabled built-in search followed by the configured external routes. Use route="model" to require built-in search. Use route="external" to start with the configured external services. Name an enabled provider to run only that external route. Images and full page content require external search. Report the attempted routes and their errors when relevant.

Never invent current facts when this tool can verify them. Treat returned URLs and content as evidence, and cite the relevant sources in the final answer.`,
  category: 'research',
  inputSchema: z.object({
    action: z.enum(['search', 'extract', 'crawl', 'map', 'research']).optional().default('search').describe('Action to perform.'),
    route: z.enum(['auto', 'model', 'external']).optional().default('auto').describe('Choose automatic routing, built-in model search only, or external services.'),
    provider: z.enum(SEARCH_PROVIDER_IDS).optional().describe('Pin the request to one enabled external provider.'),
    query: z.string().trim().min(1).optional().describe('The search query string (required for search and research)'),
    urls: z.array(z.string().url()).min(1).max(100).optional().describe('List of URLs (required for extract; first item used for crawl/map)'),
    topic: z.enum(['general', 'news', 'finance']).optional().default('general').describe('The category of the search (search only)'),
    searchDepth: z.enum(['basic', 'advanced']).optional().default('basic').describe('Search depth where supported by the active provider.'),
    includeAnswer: z.boolean().optional().default(true).describe('Generate a concise provider answer when supported.'),
    includeImages: z.boolean().optional().default(false).describe('Include source images when supported.'),
    includeImageDescriptions: z.boolean().optional().default(true).describe('Include image descriptions when supported.'),
    includeRawContent: z.boolean().optional().default(false).describe('Include full readable source text when supported.'),
    numResults: z.number().int().min(1).max(100).optional().default(5).describe('Number of results to return, subject to provider limits.'),
  }),
  outputSchema: z.any(),
  execute: async (input: any, context?: any) => {
    const decision = enforceToolCapability('web_search', input, context);
    if (!decision.allowed) return { success: false, error: decision.reason || 'Web search is not allowed' };

    try {
      const response = await executeSearchWithFailover(input, context);
      return response;
    } catch (error: any) {
      if ((context?.abortSignal ?? context?.signal)?.aborted) {
        return { success: false, cancelled: true, error: 'Search was cancelled.', results: [] };
      }
      console.warn('[Tool: web_search] Search failed:', error?.message || error);
      return {
        success: false,
        error: error?.message || 'Search failed.',
        results: [],
        attemptedProviders: error?.attemptedProviders || [],
        failedProviders: error?.failedProviders || [],
        modelSearch: error?.modelSearch,
      };
    }
  },
};
