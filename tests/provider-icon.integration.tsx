import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const moduleLoader = Module as typeof Module & {
  _extensions: Record<string, (module: NodeModule, filename: string) => void>;
};
const cssModuleStub = { cursorLight: 'cursorLight', cursorDark: 'cursorDark' };
moduleLoader._extensions['.css'] = module => {
  module.exports = { __esModule: true, default: cssModuleStub, ...cssModuleStub };
};

function readProjectFile(relativePath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relativePath), 'utf8');
}

async function main() {
  const { ModelProviderIconAsset, ProviderIconAsset } = await import('../src/components/ui/provider-icon');

  // 1. OpenAI and ChatGPT subscription icons share the inline vector SVG and monochrome neutral color.
  for (const provider of ['openai', 'codex'] as const) {
    const html = renderToStaticMarkup(<ProviderIconAsset provider={provider} className="size-4" />);
    assert.match(html, /^<svg\b/, `${provider} should render as an inline vector SVG rather than a bitmap image`);
    assert.ok(html.includes('fill="currentColor"'), `${provider} should inherit fill from currentColor`);
    assert.ok(html.includes('viewBox="0 0 24 24"'), `${provider} should use the square OpenAI vector viewBox`);
    assert.ok(html.includes('var(--provider-icon-neutral'), `${provider} should use the theme neutral icon token`);
    assert.ok(!/10A37F|16,\s*163,\s*127/i.test(html), `${provider} must not fall back to legacy green coloring`);
    assert.ok(!html.includes('codex.png'), `${provider} must not reference the legacy PNG mark`);
  }

  // 2. Composer and chat-feed model icons apply monochrome currentColor styling with the same inline vector SVG.
  for (const provider of ['openai', 'codex'] as const) {
    const html = renderToStaticMarkup(<ModelProviderIconAsset provider={provider} className="size-4" />);
    assert.ok(html.includes('eterx-openai-model-provider-icon'), `${provider} should include the monochrome model icon class`);
    assert.ok(html.includes('<svg'), `${provider} model icon should render as an inline vector SVG`);
    assert.ok(html.includes('currentColor'), `${provider} model icon should render with currentColor`);
  }

  // 3. Explicit color overrides (such as Focus mode) preserve the inline OpenAI SVG with custom ink.
  {
    const html = renderToStaticMarkup(<ProviderIconAsset provider="codex" className="size-[15px]" color="currentColor" />);
    assert.match(html, /^<svg\b/);
    assert.ok(html.includes('color:currentColor'));
  }

  // 4. Root light and dark theme tokens define crisp dark/white neutral icon colors.
  {
    const globalsCss = readProjectFile('src/app/globals.css');
    assert.match(globalsCss, /:root\s*\{[\s\S]*--provider-icon-neutral:\s*#1F1F1D;/);
    assert.match(globalsCss, /:root\[data-theme="dark"\],\s*\.dark\s*\{[\s\S]*--provider-icon-neutral:\s*#FFFFFF;/);
  }

  // 5. Import settings, sidebar origin badges, and subscription sign-in all use the modern OpenAI vector SVG.
  {
    const importSettings = readProjectFile('src/components/layout/import-settings.tsx');
    const sidebar = readProjectFile('src/components/layout/sidebar.tsx');
    const subscriptionSettings = readProjectFile('src/components/layout/subscription-settings.tsx');
    const openaiSvg = readProjectFile('public/icons/providers/openai.svg');

    assert.ok(importSettings.includes('/icons/providers/openai.svg'));
    assert.ok(!importSettings.includes('codex.png'));
    assert.ok(sidebar.includes('/icons/providers/openai.svg'));
    assert.ok(!sidebar.includes('codex.png'));
    assert.ok(subscriptionSettings.includes('<ProviderIconAsset provider="codex"'));
    assert.ok(!subscriptionSettings.includes('codex.png'));
    assert.ok(openaiSvg.includes('<svg') && openaiSvg.includes('<path'));
  }

  console.log('provider-icon integration checks passed');
}

void main();
