// Swappable search backends with fallback chain.
// Keys are loaded from electron-store settings at call time.

import { store } from '../store';
import { RateLimiter } from '../rate-limiter';
import { usageTracker } from '../usage-tracker';
import { createLogger } from '../logger';
import { isFreshnessSensitive, appendYearIfMissing } from './freshness';

const log = createLogger('search');

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  date?: string;
}

export interface SearchResponse {
  results: SearchResult[];
  source: string;
}

export interface ConsensusResult extends SearchResponse {
  consensus?: string;
  confidence: 'high' | 'medium' | 'low';
  secondaryResults?: SearchResult[];
}

// isFreshnessSensitive and appendYearIfMissing imported from ./freshness

function parseDateToTimestamp(value?: string): number {
  if (!value) return 0;
  const raw = String(value).trim().toLowerCase();
  if (!raw) return 0;

  const now = Date.now();
  const relative = raw.match(/^(\d+)\s+(minute|minutes|hour|hours|day|days|week|weeks|month|months)\s+ago$/);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2];
    const minuteMs = 60_000;
    const hourMs = 60 * minuteMs;
    const dayMs = 24 * hourMs;
    const delta =
      unit.startsWith('minute') ? amount * minuteMs :
      unit.startsWith('hour') ? amount * hourMs :
      unit.startsWith('day') ? amount * dayMs :
      unit.startsWith('week') ? amount * 7 * dayMs :
      amount * 30 * dayMs;
    return now - delta;
  }

  if (raw === 'today') return now;
  if (raw === 'yesterday') return now - 24 * 60 * 60_000;

  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function sortNewestFirst<T extends { date?: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => parseDateToTimestamp(b.date) - parseDateToTimestamp(a.date));
}

function dedupeSearchResults(results: SearchResult[]): SearchResult[] {
  const seen = new Set<string>();
  const deduped: SearchResult[] = [];
  for (const result of results) {
    const key = (result.url || `${result.title}|${result.snippet}`).toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deduped.push(result);
  }
  return deduped;
}

const searchLimiter = RateLimiter.getInstance('search', {
  maxTokens: 3,
  refillRate: 0.5,
  maxQueueDepth: 10,
  maxWaitMs: 30_000,
});

async function rateLimitedSearchFetch(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  await searchLimiter.acquire();
  usageTracker.trackApiCall('search');
  return fetch(input, init);
}

// --- Serper.dev (Primary — real Google results as JSON) ---

async function searchSerper(query: string): Promise<SearchResponse> {
  const apiKey = store.get('serper_api_key') as string;
  if (!apiKey) throw new Error('No Serper API key configured');
  const freshnessSensitive = isFreshnessSensitive(query);

  const response = await rateLimitedSearchFetch('https://google.serper.dev/search', {
    method: 'POST',
    headers: {
      'X-API-KEY': apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      q: query,
      num: freshnessSensitive ? 12 : 8,
      ...(freshnessSensitive ? { tbs: 'qdr:d' } : {}),
    }),
  });

  if (!response.ok) throw new Error(`Serper API error: ${response.status}`);

  const data = await response.json();
  const results: SearchResult[] = [];

  if (data.knowledgeGraph) {
    const kg = data.knowledgeGraph;
    results.push({
      title: kg.title || 'Knowledge Graph',
      url: kg.website || '',
      snippet: kg.description || '',
    });
  }

  if (data.answerBox) {
    results.push({
      title: data.answerBox.title || 'Answer',
      url: data.answerBox.link || '',
      snippet: data.answerBox.answer || data.answerBox.snippet || '',
    });
  }

  if (data.organic) {
    const limit = freshnessSensitive ? 10 : 6;
    for (const item of data.organic.slice(0, limit)) {
      results.push({
        title: item.title || '',
        url: item.link || '',
        snippet: item.snippet || '',
        date: item.date || item.datePublished || undefined,
      });
    }
  }

  if (data.peopleAlsoAsk && data.peopleAlsoAsk.length > 0) {
    const paa = data.peopleAlsoAsk[0];
    results.push({
      title: `Q: ${paa.question}`,
      url: paa.link || '',
      snippet: paa.snippet || '',
    });
  }

  return { results, source: 'serper' };
}

// --- Brave Search API ---

async function searchBrave(query: string): Promise<SearchResponse> {
  const apiKey = store.get('brave_api_key') as string;
  if (!apiKey) throw new Error('No Brave API key configured');
  const freshnessSensitive = isFreshnessSensitive(query);

  const params = new URLSearchParams({
    q: query,
    count: freshnessSensitive ? '12' : '8',
  });
  if (freshnessSensitive) params.set('freshness', 'pd');

  let response = await rateLimitedSearchFetch(
    `https://api.search.brave.com/res/v1/web/search?${params}`,
    {
      headers: {
        'X-Subscription-Token': apiKey,
        Accept: 'application/json',
      },
    }
  );

  // If this account/tier does not accept freshness param, retry without it.
  if (!response.ok && freshnessSensitive && (response.status === 400 || response.status === 422)) {
    const fallbackParams = new URLSearchParams({
      q: query,
      count: '12',
    });
    response = await rateLimitedSearchFetch(
      `https://api.search.brave.com/res/v1/web/search?${fallbackParams}`,
      {
        headers: {
          'X-Subscription-Token': apiKey,
          Accept: 'application/json',
        },
      }
    );
  }

  if (!response.ok) throw new Error(`Brave API error: ${response.status}`);

  const data = await response.json();
  const results: SearchResult[] = [];
  const webResults = Array.isArray(data?.web?.results) ? data.web.results : [];

  const limit = freshnessSensitive ? 10 : 6;
  for (const item of webResults.slice(0, limit)) {
    results.push({
      title: item?.title || '',
      url: item?.url || '',
      snippet: item?.description || '',
      date: item?.page_age || item?.age || undefined,
    });
  }

  return { results, source: 'brave' };
}

// --- SerpAPI (Fallback) ---

async function searchSerpApi(query: string): Promise<SearchResponse> {
  const apiKey = store.get('serpapi_api_key') as string;
  if (!apiKey) throw new Error('No SerpAPI key configured');
  const freshnessSensitive = isFreshnessSensitive(query);

  const params = new URLSearchParams({
    q: query,
    api_key: apiKey,
    engine: 'google',
    num: freshnessSensitive ? '12' : '8',
  });
  if (freshnessSensitive) params.set('tbs', 'qdr:d');

  const response = await rateLimitedSearchFetch(`https://serpapi.com/search.json?${params}`);
  if (!response.ok) throw new Error(`SerpAPI error: ${response.status}`);

  const data = await response.json();
  const results: SearchResult[] = [];

  if (data.answer_box) {
    results.push({
      title: data.answer_box.title || 'Answer',
      url: data.answer_box.link || '',
      snippet: data.answer_box.answer || data.answer_box.snippet || '',
    });
  }

  if (data.organic_results) {
    const limit = freshnessSensitive ? 10 : 6;
    for (const item of data.organic_results.slice(0, limit)) {
      results.push({
        title: item.title || '',
        url: item.link || '',
        snippet: item.snippet || '',
        date: item.date || item.published || item.source?.date || undefined,
      });
    }
  }

  return { results, source: 'serpapi' };
}

// --- Azure Bing ---

async function searchBing(query: string): Promise<SearchResponse> {
  const apiKey = store.get('bing_api_key') as string;
  if (!apiKey) throw new Error('No Bing API key configured');
  const freshnessSensitive = isFreshnessSensitive(query);

  const params = new URLSearchParams({
    q: query,
    count: freshnessSensitive ? '12' : '8',
    responseFilter: 'Webpages',
  });
  if (freshnessSensitive) {
    params.set('freshness', 'Day');
    params.set('sortBy', 'Date');
  }

  const response = await rateLimitedSearchFetch(
    `https://api.bing.microsoft.com/v7.0/search?${params}`,
    { headers: { 'Ocp-Apim-Subscription-Key': apiKey } }
  );

  if (!response.ok) throw new Error(`Bing API error: ${response.status}`);

  const data = await response.json();
  const results: SearchResult[] = [];

  if (data.webPages?.value) {
    const limit = freshnessSensitive ? 10 : 6;
    for (const item of data.webPages.value.slice(0, limit)) {
      results.push({
        title: item.name || '',
        url: item.url || '',
        snippet: item.snippet || '',
        date: item.datePublished || item.dateLastCrawled || undefined,
      });
    }
  }

  return { results, source: 'bing' };
}

// --- Playwright Google scraping (last-resort fallback) ---

let playwrightSearchFn: ((query: string) => Promise<SearchResult[]>) | null = null;

export function setPlaywrightSearchFallback(
  fn: (query: string) => Promise<SearchResult[]>
): void {
  playwrightSearchFn = fn;
}

async function searchPlaywright(query: string): Promise<SearchResponse> {
  if (!playwrightSearchFn) throw new Error('Playwright search fallback not configured');
  const results = await playwrightSearchFn(query);
  return { results, source: 'playwright' };
}

// --- Main search with fallback chain ---

const BACKENDS = [
  { name: 'serper', fn: searchSerper },
  { name: 'brave', fn: searchBrave },
  { name: 'serpapi', fn: searchSerpApi },
  { name: 'bing', fn: searchBing },
  { name: 'playwright', fn: searchPlaywright },
];

function backendConfigured(name: string): boolean {
  switch (name) {
    case 'serper':
      return Boolean(store.get('serper_api_key'));
    case 'serpapi':
      return Boolean(store.get('serpapi_api_key'));
    case 'brave':
      return Boolean(store.get('brave_api_key'));
    case 'bing':
      return Boolean(store.get('bing_api_key'));
    case 'playwright':
      return Boolean(playwrightSearchFn);
    default:
      return false;
  }
}

function orderedConfiguredBackends(preferred: string): typeof BACKENDS {
  const configured = BACKENDS.filter((b) => backendConfigured(b.name));
  if (configured.length === 0) return [];

  // If preferred backend is configured, honor it first.
  if (backendConfigured(preferred)) {
    return [
      ...configured.filter((b) => b.name === preferred),
      ...configured.filter((b) => b.name !== preferred),
    ];
  }

  // No preferred backend configured: prioritize Playwright so search still works
  // without external API keys.
  const playwrightFirst = configured.filter((b) => b.name === 'playwright');
  return [
    ...playwrightFirst,
    ...configured.filter((b) => b.name !== 'playwright'),
  ];
}

export async function search(rawQuery: string): Promise<ConsensusResult> {
  // Append current year to multi-word temporal queries that don't already contain one.
  // This nudges backends to prefer recently-indexed pages.
  const query = appendYearIfMissing(rawQuery);

  const freshnessSensitive = isFreshnessSensitive(query);

  const preferred = (store.get('search_backend') as string) || 'serper';

  // Pick a secondary backend to race against the primary
  const backendPairs: Record<string, string> = {
    serper: 'serpapi',
    brave: 'bing',
    serpapi: 'serper',
    bing: 'serper',
    playwright: 'serper',
  };

  const availableBackends = orderedConfiguredBackends(preferred);
  const primaryBackend = availableBackends[0];
  const secondaryName = backendPairs[preferred] || 'serpapi';
  const secondaryBackend =
    availableBackends.find((b) => b.name === secondaryName) ||
    availableBackends.find((b) => b.name !== primaryBackend?.name);

  if (!primaryBackend) {
    // No configured API/search backends available. Return an empty result set
    // instead of surfacing internal key/configuration errors to the model.
    const result: ConsensusResult = { results: [], source: 'none', confidence: 'low' };
    return result;
  }

  const newsPromise = freshnessSensitive ? searchNews(query) : Promise.resolve([]);

  // Fire both in parallel
  const results = await Promise.allSettled([
    primaryBackend.fn(query),
    secondaryBackend ? secondaryBackend.fn(query) : Promise.reject(new Error('no secondary')),
    newsPromise,
  ]);

  const primary = results[0].status === 'fulfilled' ? results[0].value : null;
  const secondary = results[1].status === 'fulfilled' ? results[1].value : null;
  const news = results[2].status === 'fulfilled' ? results[2].value : [];

  const normalizedNews: SearchResult[] = news.map((n) => ({
    title: n.title || '',
    url: n.url || '',
    snippet: n.snippet || '',
    date: n.date || undefined,
  }));

  if (!primary) {
    const fallback = await searchSequential(query);
    const mergedFallback = freshnessSensitive
      ? sortNewestFirst(dedupeSearchResults([...normalizedNews, ...fallback.results])).slice(0, 12)
      : fallback.results;
    const result: ConsensusResult = { ...fallback, results: mergedFallback, confidence: 'low' };
    return result;
  }

  if (!secondary) {
    const mergedPrimary = freshnessSensitive
      ? sortNewestFirst(dedupeSearchResults([...normalizedNews, ...primary.results])).slice(0, 12)
      : primary.results;
    const result: ConsensusResult = { ...primary, results: mergedPrimary, confidence: 'medium' };
    return result;
  }

  // Both succeeded — check for consensus
  const primaryResults = freshnessSensitive
    ? sortNewestFirst(dedupeSearchResults([...normalizedNews, ...primary.results])).slice(0, 12)
    : primary.results;
  const secondaryResults = freshnessSensitive
    ? sortNewestFirst(dedupeSearchResults([...normalizedNews, ...secondary.results])).slice(0, 12)
    : secondary.results;
  const consensus = findConsensus(primaryResults, secondaryResults);

  const result: ConsensusResult = {
    results: primaryResults,
    secondaryResults: secondaryResults,
    source: `${primary.source}+${secondary.source}`,
    consensus: consensus.answer,
    confidence: consensus.confidence,
  };
  return result;
}

// Sequential fallback (original behavior)
async function searchSequential(query: string): Promise<SearchResponse> {
  const errors: string[] = [];
  const preferred = (store.get('search_backend') as string) || 'serper';
  const orderedBackends = orderedConfiguredBackends(preferred);
  if (orderedBackends.length === 0) {
    return { results: [], source: 'none' };
  }

  for (const backend of orderedBackends) {
    try {
      const response = await backend.fn(query);
      if (response.results.length > 0) return response;
    } catch (err: any) {
      errors.push(`${backend.name}: ${err.message}`);
    }
  }

  log.warn(`Search backends failed for "${query}": ${errors.join('; ')}`);
  return { results: [], source: 'none' };
}

// --- Consensus detection ---

interface ConsensusCheck {
  answer: string | undefined;
  confidence: 'high' | 'medium' | 'low';
}

function findConsensus(
  _primaryResults: SearchResult[],
  _secondaryResults: SearchResult[]
): ConsensusCheck {
  // Consensus disabled — search results should be evaluated by the LLM,
  // not pre-validated by snippet overlap heuristics.
  return { answer: undefined, confidence: 'low' };
}

// ============================================================================
// SPECIALIZED SEARCH ENDPOINTS
// ============================================================================

// --- News Search (Serper /news endpoint) ---

export interface NewsResult {
  title: string;
  url: string;
  snippet: string;
  source: string;
  date: string;
}

export async function searchNews(query: string): Promise<NewsResult[]> {
  const serperKey = store.get('serper_api_key') as string;
  if (!serperKey) return [];

  try {
    return await searchNewsSerper(query, serperKey);
  } catch (err: any) {
    log.warn('Serper news failed:', err?.message);
    return [];
  }
}

async function searchNewsSerper(query: string, apiKey: string): Promise<NewsResult[]> {
  const response = await rateLimitedSearchFetch('https://google.serper.dev/news', {
    method: 'POST',
    headers: {
      'X-API-KEY': apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ q: query, num: 8 }),
  });

  if (!response.ok) throw new Error(`${response.status}`);
  const data = await response.json();
  if (!data.news || data.news.length === 0) return [];

  return data.news.slice(0, 6).map((item: any) => ({
    title: item.title || '',
    url: item.link || '',
    snippet: item.snippet || '',
    source: item.source || '',
    date: item.date || '',
  }));
}

function dedupeNewsResults(results: NewsResult[]): NewsResult[] {
  const seen = new Set<string>();
  const deduped: NewsResult[] = [];
  for (const result of results) {
    const key = (result.url || `${result.title}|${result.source}`).toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deduped.push(result);
  }
  return deduped;
}

// --- Shopping Search (Serper /shopping endpoint) ---

export interface ShoppingResult {
  title: string;
  url: string;
  price: string;
  source: string;
  rating?: string;
  thumbnail?: string;
}

export async function searchShopping(query: string): Promise<ShoppingResult[]> {
  const serperKey = store.get('serper_api_key') as string;
  if (serperKey) {
    try {
      const response = await rateLimitedSearchFetch('https://google.serper.dev/shopping', {
        method: 'POST',
        headers: {
          'X-API-KEY': serperKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ q: query, num: 10 }),
      });

      if (!response.ok) throw new Error(`${response.status}`);
      const data = await response.json();

      if (data.shopping && data.shopping.length > 0) {
        return data.shopping.slice(0, 8).map((item: any) => ({
          title: item.title || '',
          url: item.link || '',
          price: item.price || 'Price not listed',
          source: item.source || '',
          rating: item.rating ? `${item.rating}★ (${item.ratingCount || '?'} reviews)` : undefined,
          thumbnail: item.imageUrl || undefined,
        }));
      }
    } catch (err) {
      log.warn('Serper shopping failed:', err);
    }
  }

  return [];
}

// --- Places Search (Serper /places endpoint) ---

export interface PlaceResult {
  title: string;
  address: string;
  rating?: string;
  hours?: string;
  phone?: string;
  type?: string;
}

export async function searchPlaces(query: string): Promise<PlaceResult[]> {
  const serperKey = store.get('serper_api_key') as string;
  const serpApiKey = store.get('serpapi_api_key') as string;
  const [serperResult, serpApiResult] = await Promise.allSettled([
    serperKey ? searchPlacesSerper(query, serperKey) : Promise.resolve([]),
    serpApiKey ? searchPlacesSerpApi(query, serpApiKey) : Promise.resolve([]),
  ]);

  const serperResults = serperResult.status === 'fulfilled' ? serperResult.value : [];
  const serpApiResults = serpApiResult.status === 'fulfilled' ? serpApiResult.value : [];

  if (serperResult.status === 'rejected') {
    log.warn('Serper places failed:', serperResult.reason);
  }
  if (serpApiResult.status === 'rejected') {
    log.warn('SerpAPI places failed:', serpApiResult.reason);
  }

  if (serperResults.length === 0 && serpApiResults.length === 0) {
    return [];
  }

  return dedupePlaceResults([...serperResults, ...serpApiResults]).slice(0, 5);
}

async function searchPlacesSerper(query: string, apiKey: string): Promise<PlaceResult[]> {
  const response = await rateLimitedSearchFetch('https://google.serper.dev/places', {
    method: 'POST',
    headers: {
      'X-API-KEY': apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ q: query, num: 5 }),
  });

  if (!response.ok) throw new Error(`${response.status}`);
  const data = await response.json();
  if (!data.places || data.places.length === 0) return [];

  return data.places.slice(0, 5).map((item: any) => ({
    title: item.title || '',
    address: item.address || '',
    rating: item.rating ? `${item.rating}★ (${item.ratingCount || '?'} reviews)` : undefined,
    hours: item.hours || item.openingHours || undefined,
    phone: item.phoneNumber || undefined,
    type: item.type || undefined,
  }));
}

async function searchPlacesSerpApi(query: string, apiKey: string): Promise<PlaceResult[]> {
  const params = new URLSearchParams({
    q: query,
    api_key: apiKey,
    engine: 'google_maps',
    type: 'search',
  });

  const response = await rateLimitedSearchFetch(`https://serpapi.com/search.json?${params}`);
  if (!response.ok) throw new Error(`${response.status}`);
  const data = await response.json();
  if (!data.local_results || data.local_results.length === 0) return [];

  return data.local_results.slice(0, 5).map((item: any) => ({
    title: item.title || '',
    address: item.address || '',
    rating: item.rating ? `${item.rating}★ (${item.reviews || '?'} reviews)` : undefined,
    hours: item.hours || undefined,
    phone: item.phone || undefined,
    type: item.type || undefined,
  }));
}

function dedupePlaceResults(results: PlaceResult[]): PlaceResult[] {
  const seen = new Set<string>();
  const deduped: PlaceResult[] = [];
  for (const result of results) {
    const key = `${result.title}|${result.address}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(result);
  }
  return deduped;
}

// --- Image Search (Serper /images endpoint) ---

export interface ImageResult {
  title: string;
  url: string;
  imageUrl: string;
  source: string;
}

export async function searchImages(query: string): Promise<ImageResult[]> {
  const serperKey = store.get('serper_api_key') as string;
  if (serperKey) {
    try {
      const response = await rateLimitedSearchFetch('https://google.serper.dev/images', {
        method: 'POST',
        headers: {
          'X-API-KEY': serperKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ q: query, num: 6 }),
      });

      if (!response.ok) throw new Error(`${response.status}`);
      const data = await response.json();

      if (data.images && data.images.length > 0) {
        return data.images.slice(0, 6).map((item: any) => ({
          title: item.title || '',
          url: item.link || '',
          imageUrl: item.imageUrl || '',
          source: item.source || '',
        }));
      }
    } catch (err) {
      log.warn('Serper images failed:', err);
    }
  }

  return [];
}
