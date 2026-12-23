import test from "node:test";
import assert from "node:assert/strict";
import {
  createSpotChecker,
  createSpotCheckCache,
  spotCheckBatch,
  spotCheckFetch,
  evaluateGuardrails,
  DEFAULT_BATCH_ENDPOINT,
  BATCH_MAX_URLS,
} from "../index.js";

const KEY = "402x_live_1a2b3c4d_" + "B".repeat(43);
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PAY_TO_A = "0x" + "aa".repeat(20);
const PAY_TO_B = "0x" + "bb".repeat(20);

test("apiKey: sends Authorization Bearer and x-402xagent-key on single and batch checks", async () => {
  const seen = [];
  const mockFetch = async (url, init = {}) => {
    const h = new Headers(init.headers || {});
    seen.push({ url: String(url), auth: h.get("authorization"), xKey: h.get("x-402xagent-key") });
    if (String(url).includes("/v1/checks/batch")) {
      return Response.json({
        results: [{ url: "https://a.test/v1", status: "ok", verdict: "pay", quoted_price_usd: 0.01, pay_to: PAY_TO_A, network: "eip155:8453", charged: true }],
        count: 1, billable: 1, live_probes: 0, access: { tier: "prepaid", credits_remaining: 99 },
      });
    }
    return Response.json({ verdict: "pay", reason: "price_ok", quoted_price_usd: 0.01, pay_to: PAY_TO_A, asset: USDC_BASE, network: "eip155:8453" });
  };

  const check = createSpotChecker({ apiKey: KEY, fetch: mockFetch });
  await check("https://a.test/v1");
  await spotCheckBatch(["https://a.test/v1"], { apiKey: KEY, fetch: mockFetch });

  assert.equal(seen.length, 2);
  for (const s of seen) {
    assert.equal(s.auth, "Bearer " + KEY);
    assert.equal(s.xKey, KEY);
  }
});

test("spotCheckBatch: sends POST /v1/checks/batch with max_age_s, validates limits, handles stale/no_cached_result", async () => {
  assert.equal(DEFAULT_BATCH_ENDPOINT, "https://api.402xagent.com/v1/checks/batch");
  assert.equal(BATCH_MAX_URLS, 20);

  await assert.rejects(() => spotCheckBatch([]), TypeError);
  await assert.rejects(() => spotCheckBatch(Array.from({ length: 21 }, (_, i) => `https://x.test/${i}`)), RangeError);
  await assert.rejects(() => spotCheckBatch(["https://x.test/1"], { maxAgeS: 0 }), TypeError);
  await assert.rejects(() => spotCheckBatch(["https://x.test/1"], { maxAgeS: 1.5 }), TypeError);
  await assert.rejects(() => spotCheckBatch(["https://x.test/1"], { apiKey: "bad-key" }), TypeError);

  let sentBody = null;
  let sentMethod = null;
  const mockFetch = async (url, init = {}) => {
    sentMethod = init.method;
    sentBody = JSON.parse(init.body);
    return Response.json({
      results: [
        { url: "https://ok.test/1", status: "ok", verdict: "pay", quoted_price_usd: 0.02, pay_to: PAY_TO_A, network: "eip155:8453", charged: true },
        { url: "https://stale.test/2", status: "stale", age_s: 900, max_age_s: 300, charged: false },
        { url: "https://miss.test/3", status: "no_cached_result", charged: false },
      ],
      count: 3, billable: 1, live_probes: 0, access: { tier: "free", free_remaining_today: 4 },
    });
  };

  const out = await spotCheckBatch(
    ["https://ok.test/1", "https://stale.test/2", "https://miss.test/3"],
    { maxAgeS: 300, fetch: mockFetch },
  );
  assert.equal(sentMethod, "POST");
  assert.deepEqual(sentBody, { urls: ["https://ok.test/1", "https://stale.test/2", "https://miss.test/3"], max_age_s: 300 });
  assert.equal(out.count, 3);
  assert.equal(out.billable, 1);
  assert.equal(out.liveProbes, 0);
  assert.equal(out.results[0].allowed, true);
  assert.equal(out.results[1].status, "stale");
  assert.equal(out.results[1].allowed, false);
  assert.equal(out.results[2].status, "no_cached_result");
  assert.equal(out.results[2].allowed, false);
});

test("local TTL cache: avoids redundant HTTP calls on single & batch checks, expires after TTL, and supports clearCache()", async () => {
  let calls = 0;
  const mockFetch = async (url, init = {}) => {
    calls++;
    if (String(url).includes("/v1/checks/batch")) {
      const body = JSON.parse(init.body);
      return Response.json({
        results: body.urls.map((u) => ({ url: u, status: "ok", verdict: "pay", quoted_price_usd: 0.01, pay_to: PAY_TO_A, network: "eip155:8453", charged: true })),
        count: body.urls.length, billable: body.urls.length, live_probes: 0,
      });
    }
    return Response.json({ verdict: "pay", reason: "price_ok", quoted_price_usd: 0.01, pay_to: PAY_TO_A, asset: USDC_BASE, network: "eip155:8453" });
  };

  // Single check cache + clearCache()
  const shared = createSpotCheckCache({ ttlMs: 60_000 });
  const check = createSpotChecker({ fetch: mockFetch, cache: shared, cacheTtlMs: 60_000 });
  await check("https://repeat.test/a");
  await check("https://repeat.test/a");
  assert.equal(calls, 1, "second single check should hit cache");
  assert.equal(check.cacheSize(), 1);
  check.clearCache();
  assert.equal(check.cacheSize(), 0);
  await check("https://repeat.test/a");
  assert.equal(calls, 2, "after clearCache should fetch again");

  // Batch cache: caches only 'ok' results, fetches only uncached URLs on second batch
  const batchCache = createSpotCheckCache({ ttlMs: 60_000 });
  const r1 = await spotCheckBatch(["https://b.test/1", "https://b.test/2"], { cache: batchCache, fetch: mockFetch });
  assert.equal(r1.cachedCount, 0);
  assert.equal(calls, 3);
  const r2 = await spotCheckBatch(["https://b.test/1", "https://b.test/3"], { cache: batchCache, fetch: mockFetch });
  assert.equal(r2.cachedCount, 1);
  assert.equal(r2.results[0].fromCache, true);
  assert.equal(r2.results[1].fromCache, false);
  assert.equal(calls, 4);

  // Full cache hit avoids HTTP altogether
  const r3 = await spotCheckBatch(["https://b.test/1", "https://b.test/2"], { cache: batchCache, fetch: mockFetch });
  assert.equal(r3.cachedCount, 2);
  assert.equal(calls, 4, "all URLs cached -> 0 network calls");

  // TTL expiry
  const shortCache = createSpotCheckCache({ ttlMs: 15 });
  shortCache.set("k", "v", 15);
  assert.equal(shortCache.get("k"), "v");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(shortCache.get("k"), undefined);
});

test("guardrails: evaluateGuardrails + single & batch checks block on maxPriceUsd, expectedPayTo, expectedAsset, expectedNetwork", async () => {
  // Pure evaluateGuardrails checks
  const ok = evaluateGuardrails(
    { quoted_price_usd: 0.01, pay_to: PAY_TO_A, asset: USDC_BASE, network: "eip155:8453" },
    { maxPriceUsd: 0.05, expectedPayTo: PAY_TO_A.toUpperCase(), expectedAsset: USDC_BASE.toLowerCase(), expectedNetwork: "base" },
  );
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.reasons, []);

  const bad = evaluateGuardrails(
    { quoted_price_usd: 0.25, pay_to: PAY_TO_B, asset: "0x" + "cc".repeat(20), network: "eip155:84532" },
    { maxPriceUsd: 0.05, expectedPayTo: PAY_TO_A, expectedAsset: USDC_BASE, expectedNetwork: "base" },
  );
  assert.equal(bad.ok, false);
  assert.equal(bad.violations.length, 4);
  assert.deepEqual(bad.violations.map((v) => v.rule).sort(), ["expectedAsset", "expectedNetwork", "expectedPayTo", "maxPriceUsd"]);

  // Single check (createSpotChecker) enforces guardrails
  const check = createSpotChecker({
    maxPriceUsd: 0.05,
    expectedPayTo: PAY_TO_A,
    expectedAsset: USDC_BASE,
    expectedNetwork: "base",
    fetch: async () => Response.json({
      verdict: "pay",
      reason: "price_ok",
      quoted_price_usd: 0.12,
      pay_to: PAY_TO_B,
      asset: USDC_BASE,
      network: "eip155:8453",
    }),
  });
  const d = await check("https://expensive.test/v1");
  assert.equal(d.allowed, false);
  assert.equal(d.verdict, "skip");
  assert.equal(d.reason_code, "guardrail_violation");
  assert.equal(d.guardrail_failed, true);
  assert.equal(d.guardrail_reasons.length, 2);
  assert.match(d.reason, /exceeds maxPriceUsd/);
  assert.match(d.reason, /does not match expectedPayTo/);

  // Batch check enforces guardrails per-item
  const batchRes = await spotCheckBatch(
    ["https://good.test/1", "https://overpriced.test/2", "https://wrongpayto.test/3"],
    {
      maxPriceUsd: 0.05,
      expectedPayTo: PAY_TO_A,
      expectedNetwork: "base",
      fetch: async () => Response.json({
        results: [
          { url: "https://good.test/1", status: "ok", verdict: "pay", quoted_price_usd: 0.02, pay_to: PAY_TO_A, network: "eip155:8453", charged: true },
          { url: "https://overpriced.test/2", status: "ok", verdict: "pay", quoted_price_usd: 0.50, pay_to: PAY_TO_A, network: "eip155:8453", charged: true },
          { url: "https://wrongpayto.test/3", status: "ok", verdict: "pay", quoted_price_usd: 0.01, pay_to: PAY_TO_B, network: "eip155:8453", charged: true },
        ],
        count: 3, billable: 3, live_probes: 0,
      }),
    },
  );
  assert.equal(batchRes.results[0].allowed, true);
  assert.equal(batchRes.results[0].guardrail_failed, false);
  assert.equal(batchRes.results[1].allowed, false);
  assert.equal(batchRes.results[1].verdict, "skip");
  assert.equal(batchRes.results[1].reason_code, "guardrail_violation");
  assert.equal(batchRes.results[1].guardrail_failed, true);
  assert.equal(batchRes.results[2].allowed, false);
  assert.equal(batchRes.results[2].guardrail_failed, true);

  // Local mode spotCheckFetch enforces guardrails on 402 requirements too
  const mock402Fetch = async () => new Response("{}", {
    status: 402,
    headers: {
      "payment-required": Buffer.from(JSON.stringify({
        x402Version: 2,
        accepts: [{ scheme: "exact", network: "eip155:8453", asset: USDC_BASE, amount: "200000", payTo: PAY_TO_A }],
      })).toString("base64"),
    },
  });
  const guarded = spotCheckFetch(mock402Fetch, { mode: "local", maxPriceUsd: 0.05 });
  await assert.rejects(() => guarded("https://local-expensive.test/v1"), /exceeds maxPriceUsd/);
});
