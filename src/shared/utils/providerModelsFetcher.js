// Fetch and cache suggested models for providers that expose a public models API
// Designed to be extensible: add new types in FILTERS below

const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const cache = new Map(); // key: fetcher.url → { data, expiresAt }

const FILTERS = {
  // Free models with context >= 200k tokens
  "openrouter-free": (models) =>
    models
      .filter(
        (m) =>
          m.pricing?.prompt === "0" &&
          m.pricing?.completion === "0" &&
          m.context_length >= 200000
      )
      .map((m) => ({ id: m.id, name: m.name, contextLength: m.context_length }))
      .sort((a, b) => b.contextLength - a.contextLength),
  // Sweep models - returns { models: { "Display Name": "model-id", ... } }
  sweep: (data) => {
    const modelsObj = data?.models;
    if (modelsObj && typeof modelsObj === "object") {
      return Object.entries(modelsObj)
        .map(([name, id]) => ({
          id,
          name
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
    }
    return [];
  },
};

/**
 * Fetch suggested models for a provider using its modelsFetcher config.
 * Results are cached in-memory for CACHE_TTL_MS.
 * @param {{ url: string, type: string, method?: string, body?: object, headers?: object }} fetcher
 * @returns {Promise<Array<{ id: string, name: string, contextLength: number }>>}
 */
export async function fetchSuggestedModels(fetcher) {
  if (!fetcher?.url || !fetcher?.type) return [];

  const cached = cache.get(fetcher.url);
  if (cached && Date.now() < cached.expiresAt) return cached.data;

  try {
    const fetchOptions = {
      method: fetcher.method || "GET",
      headers: { "Content-Type": "application/json", ...(fetcher.headers || {}) },
    };
    if (fetchOptions.method === "POST" && fetcher.body) {
      fetchOptions.body = JSON.stringify(fetcher.body);
    }
    const res = await fetch(fetcher.url, fetchOptions);
    if (!res.ok) {
      // Don't cache failed responses - they might be temporary
      return [];
    }
    const json = await res.json();
    // For sweep (and similar), pass full JSON object to filter
    const filter = FILTERS[fetcher.type];
    const data = filter ? filter(json) : [];
    // Ensure result is array of { id, name }
    const result = Array.isArray(data) ? data : [];
    cache.set(fetcher.url, { data: result, expiresAt: Date.now() + CACHE_TTL_MS });
    return result;
  } catch {
    // Don't cache errors - retry on next call
    return [];
  }
}
