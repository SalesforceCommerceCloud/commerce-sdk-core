/*
 * Copyright (c) 2026, salesforce.com, inc.
 * All rights reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 * For full license text, see the LICENSE file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 */
import chai from "chai";
import chaiAsPromised from "chai-as-promised";
import nock from "nock";
import QuickLRU from "quick-lru";

import { CacheManagerKeyv } from "../src/base/cacheManagerKeyv";
import { ICacheManager } from "../src/base/cacheManager";
import { cachingFetch } from "../src/base/httpCache";

chai.use(chaiAsPromised);
const expect = chai.expect;

const BASE = "https://http-cache.test";

const newCache = (): CacheManagerKeyv<unknown> =>
  new CacheManagerKeyv({ keyvStore: new QuickLRU({ maxSize: 100 }) });

describe("cachingFetch", () => {
  afterEach(nock.cleanAll);

  it("serves fresh responses from the cache manager", async () => {
    const cacheManager = newCache();
    nock(BASE)
      .get("/fresh")
      .once()
      .reply(200, { n: 1 }, { "Cache-Control": "max-age=600" });

    const first = await cachingFetch(`${BASE}/fresh`, { cacheManager });
    expect(await first.json()).to.deep.equal({ n: 1 });

    const second = await cachingFetch(`${BASE}/fresh`, { cacheManager });
    expect(await second.json()).to.deep.equal({ n: 1 });
    expect(second.headers.get("x-local-cache-key")).to.contain("fresh");
    expect(nock.isDone()).to.be.true;
  });

  it("never passes the cache manager to make-fetch-happen", async () => {
    // make-fetch-happen 9+ treats cacheManager as a cacache directory path
    // and fails with a TypeError if it is an object.
    nock(BASE).get("/plain").reply(200, { ok: true });
    const res = await cachingFetch(`${BASE}/plain`, {
      cacheManager: newCache(),
      cache: "no-store",
    });
    expect(res.status).to.equal(200);
  });

  it("keeps the authorization header when revalidating", async () => {
    const cacheManager = newCache();
    const headers = { authorization: "Bearer token" };
    nock(BASE, { reqheaders: headers })
      .get("/auth")
      .reply(200, { n: 1 }, { ETag: '"v1"', "Cache-Control": "no-cache" });
    await (
      await cachingFetch(`${BASE}/auth`, { cacheManager, headers })
    ).text();

    nock(BASE, {
      reqheaders: { ...headers, "if-none-match": '"v1"' },
    })
      .get("/auth")
      .reply(304, "", { ETag: '"v1"' });
    const res = await cachingFetch(`${BASE}/auth`, { cacheManager, headers });

    expect(nock.isDone()).to.be.true;
    expect(await res.json()).to.deep.equal({ n: 1 });
  });

  it("keeps the caller's connection header when revalidating", async () => {
    const cacheManager = newCache();
    const headers = { connection: "keep-alive" };
    nock(BASE)
      .get("/conn")
      .reply(200, { n: 1 }, { ETag: '"v1"', "Cache-Control": "no-cache" });
    await (
      await cachingFetch(`${BASE}/conn`, { cacheManager, headers })
    ).text();

    nock(BASE, { reqheaders: headers }).get("/conn").reply(304, "");
    await cachingFetch(`${BASE}/conn`, { cacheManager, headers });
    expect(nock.isDone()).to.be.true;
  });

  it("returns the revalidated body when the server sends new content", async () => {
    const cacheManager = newCache();
    nock(BASE)
      .get("/changed")
      .reply(200, { v: 1 }, { ETag: '"v1"', "Cache-Control": "no-cache" })
      .get("/changed")
      .reply(200, { v: 2 }, { ETag: '"v2"', "Cache-Control": "no-cache" });

    await (await cachingFetch(`${BASE}/changed`, { cacheManager })).text();
    const res = await cachingFetch(`${BASE}/changed`, { cacheManager });
    expect(await res.json()).to.deep.equal({ v: 2 });
  });

  it("invalidates the cached entry on a non-GET request", async () => {
    const cacheManager = newCache();
    nock(BASE)
      .get("/item")
      .reply(200, { v: 1 }, { "Cache-Control": "max-age=600" })
      .put("/item")
      .reply(204)
      .get("/item")
      .reply(200, { v: 2 }, { "Cache-Control": "max-age=600" });

    await (await cachingFetch(`${BASE}/item`, { cacheManager })).text();
    await cachingFetch(`${BASE}/item`, { cacheManager, method: "put" });
    const res = await cachingFetch(`${BASE}/item`, { cacheManager });
    expect(await res.json()).to.deep.equal({ v: 2 });
  });

  it("does not store non-200 responses", async () => {
    const cacheManager = newCache();
    nock(BASE)
      .get("/missing")
      .reply(404, {}, { "Cache-Control": "max-age=600" })
      .get("/missing")
      .reply(200, { found: true });

    expect(
      (await cachingFetch(`${BASE}/missing`, { cacheManager })).status
    ).to.equal(404);
    const res = await cachingFetch(`${BASE}/missing`, { cacheManager });
    expect(await res.json()).to.deep.equal({ found: true });
  });

  it("rejects with ENOTCACHED for only-if-cached misses", async () => {
    await expect(
      cachingFetch(`${BASE}/nothing`, {
        cacheManager: newCache(),
        cache: "only-if-cached",
      })
    ).to.be.rejected.and.eventually.have.property("code", "ENOTCACHED");
  });

  it("supports cache managers whose put resolves to void", async () => {
    const store = new Map<string, string>();
    const specCache: ICacheManager = {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      match: async (): Promise<any> => undefined,
      put: async (req, res): Promise<void> => {
        store.set(req.url, await res.text());
      },
      delete: async (): Promise<boolean> => false,
    };
    nock(BASE)
      .get("/spec")
      .reply(200, { spec: true }, { "Cache-Control": "max-age=600" });

    const res = await cachingFetch(`${BASE}/spec`, { cacheManager: specCache });
    expect(await res.json()).to.deep.equal({ spec: true });
    expect(store.get(`${BASE}/spec`)).to.equal('{"spec":true}');
  });

  it("goes straight to the network without a cache manager", async () => {
    nock(BASE).get("/nocache").twice().reply(200, { ok: true });
    await (
      await cachingFetch(`${BASE}/nocache`, { cacheManager: null })
    ).text();
    await (await cachingFetch(`${BASE}/nocache`)).text();
    expect(nock.isDone()).to.be.true;
  });
});
