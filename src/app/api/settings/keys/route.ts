import { NextRequest, NextResponse } from 'next/server';
import { apiKeyPool } from '../../../../lib/agent/api-key-pool';
import {
  applyRuntimeApiKeys,
  applyRuntimeModelOverrides,
  getRuntimeApiKeyValues,
  getRuntimeApiKeyStatus,
  getRuntimeModelOverrides,
} from '../../../../lib/agent/runtime-api-keys';
import { rejectCrossOrigin } from '../../agent/_shared';
import { applyRuntimeProviderBaseURLs, getRuntimeProviderBaseURLs } from '../../../../lib/agent/provider-runtime';
import { hydrateServerRuntimeSettings, refreshStoredModelOverrides } from '../../../../lib/agent/server-runtime-hydration';
import { getStoredRuntimeSettingsRevision, updateStoredRuntimeSettings } from '../../../../lib/agent/runtime-settings-store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  try {
    const originError = rejectCrossOrigin(req);
    if (originError) return originError;
    hydrateServerRuntimeSettings();

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ ok: false, error: 'A settings object is required.' }, { status: 400 });
    }
    const hasExplicitApiKeys = Boolean(body && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, 'apiKeys'));
    const hasModelOverrides = Boolean(body && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, 'modelOverrides'));
    const hasBaseURLs = Boolean(body && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, 'baseURLs'));
    // Commit first. A failed disk write must not change the live credentials
    // while the UI reports that the user's settings were not saved.
    const persistedPatch: Record<string, unknown> = {};
    if (hasExplicitApiKeys) persistedPatch.apiKeys = body.apiKeys;
    if (hasModelOverrides) persistedPatch.modelOverrides = body.modelOverrides;
    if (hasBaseURLs) persistedPatch.baseURLs = body.baseURLs;
    const shouldPersist = body.persist !== false && Object.keys(persistedPatch).length > 0;
    const onlyModelOverrides = shouldPersist && hasModelOverrides && !hasExplicitApiKeys && !hasBaseURLs;
    const previousRevision = onlyModelOverrides ? getStoredRuntimeSettingsRevision() : '';
    if (shouldPersist) await updateStoredRuntimeSettings(persistedPatch as any);
    const syncedOverridesOnly = onlyModelOverrides && refreshStoredModelOverrides(previousRevision);
    const persistedResult = shouldPersist && !syncedOverridesOnly ? hydrateServerRuntimeSettings(true) : undefined;

    const currentProviderStatus = getRuntimeApiKeyStatus();
    const result = hasExplicitApiKeys && !shouldPersist
      ? applyRuntimeApiKeys(body.apiKeys)
      : persistedResult || {
          acceptedCount: Object.keys(currentProviderStatus)
            .reduce((total, provider) => total + getRuntimeApiKeyValues(provider as keyof typeof currentProviderStatus).length, 0),
          rejectedCount: 0,
          providers: Object.entries(currentProviderStatus).map(([provider, accepted]) => ({
            provider: provider as keyof typeof currentProviderStatus,
            accepted,
            count: getRuntimeApiKeyValues(provider as keyof typeof currentProviderStatus).length,
            ...(accepted ? {} : { reason: 'No key configured in Settings' }),
          })),
        };
    const modelOverrides = hasModelOverrides && !shouldPersist
      ? applyRuntimeModelOverrides(body.modelOverrides)
      : Object.entries(getRuntimeModelOverrides())
        .filter(([, model]) => Boolean(model))
        .map(([provider, model]) => ({ provider: provider as any, accepted: true, model }));
    const baseURLs = hasBaseURLs && !shouldPersist
      ? applyRuntimeProviderBaseURLs(body.baseURLs)
      : getRuntimeProviderBaseURLs();

    const pool = apiKeyPool.getPoolStatus();

    return NextResponse.json({
      ok: true,
      acceptedCount: result.acceptedCount,
      rejectedCount: result.rejectedCount,
      providers: result.providers,
      modelOverrides,
      baseURLs,
      pool: {
        totalKeys: pool.totalKeys,
        availableKeys: pool.availableKeys,
        activeLeases: pool.activeLeases,
        healthySummary: pool.healthySummary,
      },
    });
  } catch (error: any) {
    return NextResponse.json(
      { ok: false, error: error?.message || 'Failed to sync API keys' },
      { status: 500 },
    );
  }
}

export async function GET() {
  try {
    hydrateServerRuntimeSettings();
    const pool = apiKeyPool.getPoolStatus();
    const providerStatus = getRuntimeApiKeyStatus();
    const providers = Object.entries(providerStatus).map(([provider, accepted]) => ({
      provider,
      accepted,
      count: getRuntimeApiKeyValues(provider as keyof typeof providerStatus).length,
      ...(accepted ? {} : { reason: 'No key supplied' }),
    }));
    const acceptedCount = providers.reduce((total, provider) => total + provider.count, 0);

    return NextResponse.json({
      ok: true,
      acceptedCount,
      pool: {
        totalKeys: pool.totalKeys,
        availableKeys: pool.availableKeys,
        activeLeases: pool.activeLeases,
        healthySummary: pool.healthySummary,
      },
      providers,
      modelOverrides: getRuntimeModelOverrides(),
      baseURLs: getRuntimeProviderBaseURLs(),
    });
  } catch (error: any) {
    return NextResponse.json(
      { ok: false, error: error?.message || 'Failed to read API key status' },
      { status: 500 },
    );
  }
}
