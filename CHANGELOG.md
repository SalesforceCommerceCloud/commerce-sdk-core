# CHANGELOG

## 3.0.0
* **Breaking:** Node.js `^22.22.2 || ^24.15.0 || >=26.0.0` is now required (declared in `engines`). Node 20 is no longer supported
* Upgrade `make-fetch-happen` from `^8.0.14` to `^16.0.2`, along with `minipass-fetch` (`^6`) and `ssri` (`^14`). This removes `tar` from the dependency tree (previously pulled in via `make-fetch-happen` → `cacache@15` → `tar@6`), resolving the advisories reported in [#121](https://github.com/SalesforceCommerceCloud/commerce-sdk-core/issues/121)
* HTTP response caching through `cacheManager` (the default in-memory cache, `CacheManagerKeyv` and `CacheManagerRedis`) is unchanged for users. `make-fetch-happen` 9+ only supports an on-disk cache, so the RFC 7234 caching that used to run inside `make-fetch-happen` 8 now runs in the SDK, using `http-cache-semantics` as before
* Any `ICacheManager` whose `put` resolves to `void` (as in the Web Cache API) is now supported. Previously `put` had to resolve to the stored response
* Conditional (revalidation) requests now keep the caller's `Connection` header
* **Breaking:** `DefaultCache` is no longer exported from `dist/base/staticClient` (it was not exported from the package entry point). It was `make-fetch-happen`'s on-disk cache class, which no longer exists

## 2.0.1
* Raise the `jsonwebtoken` minimum to `^9.0.3` so the package loads on Node 26. Earlier versions depend on `jwa@1.x`, which crashes on load because Node 26 removed `SlowBuffer`
* CI now tests Node 24 and 26, and the publish workflow and `.nvmrc` use Node 24. The `mocha` dev dependency is raised to `^11` because `mocha@9` fails to start on Node 26

## 2.0.0
* Path parameter special characters are encoded by default

## 1.8.0
* Make request `body` for HTTP endpoint calls optional [#117](https://github.com/SalesforceCommerceCloud/commerce-sdk-core/pull/117/files)

## 1.7.0

* Expose underlying helper function for fetch calls [#110](https://github.com/SalesforceCommerceCloud/commerce-sdk-core/pull/110)

## 1.6.1

* Arrays passed as query parameters follow the comma separated format except for the `refine` query parameter which follows the repeated format

## 1.6.0

* Fetch options are able to be passed on the client configuration level as well as on a per call basis
* Homepage link now points to the [Salesforce Developer Portal](https://developer.salesforce.com/docs/commerce/commerce-api)

## 1.5.5

* Add support for endpoints that accept `application/x-www-form-urlencoded` instead of `application/json` (i.e. SLAS).

## 1.5.4

* Support boolean query parameters

## 1.5.3

* Different case headers specified when invoking a method will now properly be merged, rather than only one being used.
Headers specified when invoking a method will overwrite headers specified in the client config, regardless of case.

## 1.5.2

* Security updates

## 1.5.1

* Security updates

## 1.5.0

* Removed raml-toolkit as a runtime dependency
* Refactored cache manager to be more object orientated
  * Exposed more options within the cache manager
  * Fixed type definitions within the cache manager

## 1.4.10

* Updated to TypeScript 3.9
* Removed "beta" tag
