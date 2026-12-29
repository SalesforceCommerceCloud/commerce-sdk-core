/*
 * Copyright (c) 2026, salesforce.com, inc.
 * All rights reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 * For full license text, see the LICENSE file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 */
import _ from "lodash";
import makeFetchHappen from "make-fetch-happen";
import CachePolicy from "http-cache-semantics";
import { Request, Response } from "minipass-fetch";

import { ICacheManager } from "./cacheManager";
import { customCacheHeaders } from "./cacheManagerKeyv";

/**
 * Options accepted by {@link cachingFetch}: everything make-fetch-happen
 * accepts, plus a pluggable {@link ICacheManager} used as the HTTP cache.
 *
 * make-fetch-happen 9+ only supports an on-disk cacache directory
 * (`cachePath`). The SDK's pluggable caches (in-memory LRU, Redis, any Keyv
 * store) are implemented here instead, following RFC 7234 via
 * `http-cache-semantics`, the same library make-fetch-happen uses internally.
 */
export type CachingFetchOptions = Omit<
  makeFetchHappen.FetchOptions,
  "cachePath"
> & {
  cacheManager?: ICacheManager | null;
  integrity?: string;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type FetchResponse = any;

const CACHEABLE_METHODS = ["GET", "HEAD"];

// Validators that http-cache-semantics adds or removes during revalidation.
const VALIDATOR_HEADERS = ["if-none-match", "if-modified-since", "if-range"];

/**
 * Performs the network request. The cache manager is handled by this module,
 * so it must never reach make-fetch-happen (which would treat it as a cacache
 * directory path).
 */
function networkFetch(
  uri: string,
  options: CachingFetchOptions
): Promise<FetchResponse> {
  return makeFetchHappen(
    uri,
    _.omit(options, "cacheManager") as makeFetchHappen.FetchOptions
  );
}

function headersToObject(headers: Iterable<[string, string]>): {
  [header: string]: string;
} {
  const obj: { [header: string]: string } = {};
  for (const [name, value] of headers) {
    obj[name] = value;
  }
  return obj;
}

function plainHeaders(headers: CachingFetchOptions["headers"]): {
  [header: string]: string;
} {
  if (!headers) {
    return {};
  }
  if (
    typeof (headers as Iterable<[string, string]>)[Symbol.iterator] ===
    "function"
  ) {
    return headersToObject(headers as Iterable<[string, string]>);
  }
  return { ...(headers as { [header: string]: string }) };
}

function policyRequest(req: Request): CachePolicy.Request {
  return {
    url: req.url,
    method: req.method,
    headers: headersToObject(req.headers),
  };
}

function makePolicy(req: Request, res: FetchResponse): CachePolicy {
  return new CachePolicy(
    policyRequest(req),
    { status: res.status, headers: headersToObject(res.headers) },
    { shared: false }
  );
}

/**
 * Builds the cache policy for a stored response, using the time it was stored
 * (recorded by the cache manager in X-Local-Cache-Time) as the response time
 * so that its age is computed correctly.
 */
function storedPolicy(req: Request, cachedRes: FetchResponse): CachePolicy {
  const policy = makePolicy(req, cachedRes);
  const storedAt =
    cachedRes.headers.get(customCacheHeaders.localCacheTime) ||
    cachedRes.headers.get("date");
  if (!storedAt) {
    return policy;
  }
  const serialized = policy.toObject();
  serialized.t = new Date(storedAt).getTime();
  return CachePolicy.fromObject(serialized);
}

function mustRevalidate(res: FetchResponse): boolean {
  return /must-revalidate/i.test(res.headers.get("cache-control") || "");
}

/**
 * Sets an RFC 7234 Warning header on a response, replacing any existing
 * warning with the same code.
 */
function setWarning(res: FetchResponse, code: number, message: string): void {
  let host = "-";
  try {
    host = new URL(res.url).host;
  } catch {
    // Custom cache managers may return responses without a URL.
  }
  const value = `${code} ${host} ${JSON.stringify(message)} ${JSON.stringify(
    new Date().toUTCString()
  )}`;
  const existing = (res.headers.get("warning") || "")
    .split(/,\s*(?=\d{3}\s)/)
    .filter((w: string) => w && !w.startsWith(`${code} `));
  res.headers.set("warning", [...existing, value].join(", "));
}

/**
 * Stores a response in the cache and returns a response the caller can read.
 *
 * Per the Web Cache spec `put` consumes the body and resolves to void, while
 * CacheManagerKeyv resolves to a fresh copy of the response. The body is
 * buffered first so both kinds of cache manager are supported.
 */
async function store(
  cacheManager: ICacheManager,
  req: Request,
  res: FetchResponse,
  body?: Buffer
): Promise<FetchResponse> {
  const content: Buffer = body !== undefined ? body : await res.buffer();
  const copy = (): FetchResponse =>
    new Response(content, {
      url: res.url || req.url,
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  const toStore = copy();
  const returned: FetchResponse = await cacheManager.put(req, toStore);
  if (returned && typeof returned.text === "function") {
    return returned;
  }
  // Keep any headers the cache manager added while storing.
  const result = copy();
  for (const [name, value] of toStore.headers) {
    result.headers.set(name, value);
  }
  return result;
}

/**
 * Fetches from the network, then updates the cache: storable 200 responses to
 * GET/HEAD are stored, and any other method invalidates the cached entry for
 * the URL (RFC 7234 section 4.4).
 */
async function remoteFetch(
  req: Request,
  cacheManager: ICacheManager | null | undefined,
  options: CachingFetchOptions
): Promise<FetchResponse> {
  const res = await networkFetch(req.url, options);

  if (!cacheManager) {
    return res;
  }

  if (!CACHEABLE_METHODS.includes(req.method)) {
    await cacheManager.delete(req);
    return res;
  }

  const storable =
    options.cache !== "no-store" &&
    res.status === 200 &&
    makePolicy(req, res).storable();

  if (storable) {
    return store(cacheManager, req, res);
  }
  return res;
}

/**
 * Revalidates a stale cached response with a conditional request.
 */
async function conditionalFetch(
  req: Request,
  cachedRes: FetchResponse,
  cacheManager: ICacheManager,
  options: CachingFetchOptions
): Promise<FetchResponse> {
  const policy = storedPolicy(req, cachedRes);
  // Build from the caller's headers rather than `req.headers`: cache managers
  // may strip headers such as authorization from the request they are given.
  const incoming: CachePolicy.Request = {
    url: req.url,
    method: req.method,
    headers: plainHeaders(options.headers),
  };
  // http-cache-semantics strips hop-by-hop headers (e.g. Connection) as a
  // proxy cache would. This is a client-side cache, so keep the caller's
  // headers and only let the policy manage the validators.
  const revalidationHeaders = _.omit(
    _.mapKeys(incoming.headers, (_v, k) => k.toLowerCase()),
    VALIDATOR_HEADERS
  );
  Object.assign(revalidationHeaders, policy.revalidationHeaders(incoming));
  const revalidationOptions = {
    ...options,
    headers: revalidationHeaders as { [header: string]: string },
  };

  let condRes: FetchResponse;
  try {
    condRes = await networkFetch(req.url, revalidationOptions);
  } catch (err) {
    if (mustRevalidate(cachedRes)) {
      throw err;
    }
    setWarning(cachedRes, 111, "Revalidation failed");
    setWarning(
      cachedRes,
      199,
      `Miscellaneous Warning ${err.code}: ${err.message}`
    );
    return cachedRes;
  }

  if (condRes.status >= 500 && !mustRevalidate(cachedRes)) {
    setWarning(cachedRes, 111, "Revalidation failed");
    return cachedRes;
  }

  if (condRes.status !== 304) {
    if (condRes.status === 200 && makePolicy(req, condRes).storable()) {
      return store(cacheManager, req, condRes);
    }
    return condRes;
  }

  // 304 Not Modified: refresh the stored metadata and serve the cached body
  // with the merged headers.
  const { policy: updated } = policy.revalidatedPolicy(incoming, {
    status: condRes.status,
    headers: headersToObject(condRes.headers),
  });
  const cachedBody: Buffer = await cachedRes.buffer();
  const newRes = await store(
    cacheManager,
    req,
    new Response(cachedBody, {
      url: req.url,
      status: condRes.status,
      statusText: condRes.statusText,
      headers: condRes.headers,
    }),
    cachedBody
  );
  const newHeaders = updated.responseHeaders() as { [h: string]: string };
  for (const key of [...newRes.headers.keys()]) {
    if (!(key in newHeaders)) {
      newRes.headers.delete(key);
    }
  }
  for (const [key, value] of Object.entries(newHeaders)) {
    newRes.headers.set(key, value);
  }
  return newRes;
}

/**
 * An HTTP-caching fetch built on make-fetch-happen that stores responses in a
 * pluggable {@link ICacheManager}. Honors the standard `cache` request modes
 * (default, no-store, reload, no-cache, force-cache, only-if-cached).
 *
 * @param uri The URL to fetch
 * @param options Fetch options, including the optional cacheManager
 * @returns The response, either from the network or from the cache
 */
export async function cachingFetch(
  uri: string,
  options: CachingFetchOptions = {}
): Promise<FetchResponse> {
  const method = (options.method || "GET").toUpperCase();
  const opts: CachingFetchOptions = { ...options, method };
  const { cacheManager } = opts;
  const mode = opts.cache || "default";

  const req = new Request(uri, {
    method,
    headers: plainHeaders(opts.headers),
  });

  const lookupCache =
    !!cacheManager &&
    CACHEABLE_METHODS.includes(method) &&
    mode !== "no-store" &&
    mode !== "reload";

  if (!lookupCache) {
    return remoteFetch(req, cacheManager, opts);
  }

  // CacheManagerKeyv reads `integrity` from the match options, as
  // make-fetch-happen 8 passed its full options object here.
  const cachedRes = await cacheManager.match(req, {
    integrity: opts.integrity,
  } as Parameters<ICacheManager["match"]>[1]);

  if (cachedRes) {
    // RFC 7234 section 4.3.4: drop 1xx warnings from a stored response.
    const warning = cachedRes.headers.get("warning") || "";
    if (/^1\d\d\b/.test(warning)) {
      cachedRes.headers.delete("warning");
    }

    if (mode === "force-cache" || mode === "only-if-cached") {
      setWarning(cachedRes, 112, "Disconnected operation");
      return cachedRes;
    }

    if (
      mode === "default" &&
      storedPolicy(req, cachedRes).satisfiesWithoutRevalidation(
        policyRequest(req)
      )
    ) {
      return cachedRes;
    }

    return conditionalFetch(req, cachedRes, cacheManager, opts);
  }

  if (mode === "only-if-cached") {
    const err = new Error(
      `request to ${uri} failed: cache mode is 'only-if-cached' but no cached response available.`
    ) as Error & { code: string };
    err.code = "ENOTCACHED";
    throw err;
  }

  return remoteFetch(req, cacheManager, opts);
}
