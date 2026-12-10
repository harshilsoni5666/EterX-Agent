export async function previewJson<T>(url: string, body: Record<string, unknown> | FormData, signal?: AbortSignal): Promise<T> {
  const form = body instanceof FormData;
  const response = await fetch(url, {
    method: 'POST',
    body: form ? body : JSON.stringify(body),
    headers: form ? undefined : { 'Content-Type': 'application/json' },
    signal,
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) throw new Error(result?.error || 'The browser preview request failed.');
  return result as T;
}

export function previewDownloadUrl(previewId: string, id: string): string {
  return '/api/preview/stream/download?' + new URLSearchParams({ previewId, id });
}
