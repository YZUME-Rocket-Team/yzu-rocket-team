import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire, registerHooks } from "node:module";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

import { fetchDonationTotals, maxDonationListBytes, parseDonationList } from "../lib/donations.ts";

const require = createRequire(import.meta.url);
require("next/dist/server/node-environment-baseline");
const { workAsyncStorage } = require("next/dist/server/app-render/work-async-storage.external");
const { workUnitAsyncStorage } = require("next/dist/server/app-render/work-unit-async-storage.external");
const { CachedRouteKind } = require("next/dist/server/response-cache");

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") {
      return nextResolve(specifier, { ...context, conditions: [...context.conditions, "react-server"] });
    }
    if (specifier.startsWith("@/")) specifier = new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href;
    if (/^\.\/[\w-]+$/.test(specifier) && context.parentURL?.includes(".ts")) specifier += ".ts";
    if (specifier === "next/cache" || specifier === "next/server") specifier += ".js";
    return nextResolve(specifier, context);
  },
});
test.after(() => hooks.deregister());

const { donationCampaign2027 } = await import("../data/donationCampaign.ts");
const purpose = donationCampaign2027.purpose;
const startTime = new Date("2026-12-01T00:00:00Z");
const range = { from: "2026-11-05", through: "2026-11-30" };
const list = { url: "https://example.test/donation-list", from: "2026-08-01", through: "2027-07-31" };
const row = (amount = "1,000", use = purpose, date = "115.11.10", id = 1) =>
  `<tr><td>${id}</td><td>${date}</td><td>匯款</td><td>${use}</td><td>${amount}</td></tr>`;
const table = (...rows) => `<table><tr><td>編號</td><td>日期</td><td>捐款方式</td><td>捐款用途</td><td>金額</td></tr>${rows.join("")}</table>`;
const validHtml = table(row());
const paddedHtml = (bytes) => validHtml.padEnd(validHtml.length + bytes - Buffer.byteLength(validHtml), " ");
const reply = (body, headers = {}, status = 200) => new Response(body, {
  status, headers: { "content-type": "text/html; charset=UTF-8", ...headers },
});
const totals = (fetcher, campaignRange = range) => fetchDonationTotals([list], purpose, campaignRange, fetcher);

test("distinguishes a complete list with no matching rows from incomplete data", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: startTime });
  assert.deepEqual(await totals(async () => reply(table(row("12", `${purpose}（其他計畫）`)))), { amount: 0, count: 0 });
  for (const html of [" ", "<html>", table(), validHtml.slice(0, -8), `<div>${validHtml.slice(0, -8)}</div>`, table(row("100", ""))]) {
    await assert.rejects(totals(async () => reply(html)), /table|no records|purpose/);
  }
  assert.throws(() => parseDonationList(validHtml, "。", range, list), /Missing campaign purpose/);
});

test("rejects invalid dates, unsafe amounts and totals while preserving unrelated date handling", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: startTime });
  for (const amount of ["", "NaN", "Infinity", "9007199254740992", "-1000", "1e3", "1,00", "10.50"]) {
    await assert.rejects(totals(async () => reply(table(row(amount)))), /amount/);
  }
  for (const date of ["115.11.", "115.11.31", "115.11/10", "民國2026/11/10", "0000-11-10"]) {
    await assert.rejects(totals(async () => reply(table(row("1000", purpose, date)))), /date/);
  }
  await assert.rejects(totals(async () => reply(table(row("9007199254740991"), row("1", purpose, "115.11.10", 2)))), /total is out of range/);
  const fetcher = t.mock.fn(async () => reply(validHtml));
  await assert.rejects(totals(fetcher, { from: "2026-11-31", through: "2026-12-02" }), /dates/);
  await assert.rejects(totals(fetcher, { from: "2026-12-03", through: "2026-12-31" }), /has not started/);
  assert.equal(fetcher.mock.callCount(), 0);
});

test("rejects HTTP status and MIME mismatches and cancels each response", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: startTime });
  for (const [status, mediaType, redirected] of [[201, "text/html"], [206, "text/html"], [302, "text/html"], [503, "text/html"], [200, "text/plain; note=text/html"], [200, "text/html", true]]) {
    const cancel = t.mock.fn();
    const response = reply(new ReadableStream({ cancel }), { "content-type": mediaType }, status);
    if (redirected) Object.defineProperty(response, "redirected", { value: true });
    let signal;
    await assert.rejects(totals(async (_, options) => { signal = options.signal; return response; }), /HTTP/);
    assert.equal(cancel.mock.callCount(), 1);
    assert.equal(response.body.locked, false);
    assert.equal(signal.aborted, true);
  }
});

test("reads up to the byte limit including an exact fit without relying on Content-Length", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: startTime });
  const expected = { amount: 1000, count: 1 };
  assert.deepEqual(await totals(async () => reply(paddedHtml(maxDonationListBytes - 1))), expected);
  assert.deepEqual(await totals(async () => reply(paddedHtml(maxDonationListBytes), { "content-length": "n/a" })), expected);
  await assert.rejects(totals(async () => reply(paddedHtml(maxDonationListBytes + 1), { "content-length": "100" })), /too large/);
  await assert.rejects(totals(async () => reply(paddedHtml(maxDonationListBytes + 1))), /too large/);
  const pull = t.mock.fn();
  const cancel = t.mock.fn();
  const response = reply(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }), { "content-length": String(maxDonationListBytes + 1) });
  await assert.rejects(totals(async () => response), /too large/);
  assert.equal(pull.mock.callCount(), 0);
  assert.equal(cancel.mock.callCount(), 1);
});

test("stops reading and releases the reader as soon as a chunk exceeds the limit", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: startTime });
  const chunks = [Buffer.from(paddedHtml(maxDonationListBytes)), Buffer.from(" ")];
  const pull = t.mock.fn((controller) => controller.enqueue(chunks.shift()));
  const cancel = t.mock.fn(() => new Promise(() => {}));
  const response = reply(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }), { "content-length": "50" });
  let signal;
  await assert.rejects(totals(async (_, options) => { signal = options.signal; return response; }), /too large/);
  assert.equal(pull.mock.callCount(), 2);
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(signal.aborted, true);
  assert.equal(response.body.locked, false);
});

test("decodes UTF-8 and BOM across chunk boundaries and rejects malformed UTF-8", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: startTime });
  const bytes = Buffer.from(`\uFEFF${validHtml}`);
  const index = bytes.indexOf(Buffer.from("捐")) + 1;
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of [bytes.subarray(0, 1), bytes.subarray(1, index), bytes.subarray(index)]) controller.enqueue(chunk);
      controller.close();
    },
  });
  assert.deepEqual(await totals(async () => reply(body)), { amount: 1000, count: 1 });
  await assert.rejects(totals(async () => reply(Buffer.concat([Buffer.from(validHtml), Buffer.from([0xc3])]))), /utf-8/i);
});

test("limits decompressed bytes from real fetch and does not follow a redirect on loopback", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: startTime });
  const zipped = gzipSync(paddedHtml(maxDonationListBytes + 1));
  assert(zipped.length < maxDonationListBytes);
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    if (request.url === "/redirect") {
      response.writeHead(302, { location: "/compressed" }).end();
    } else {
      response.writeHead(200, { "content-type": "text/html", "content-length": zipped.length, "content-encoding": "gzip" }).end(zipped);
    }
  });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const url = `http://127.0.0.1:${server.address().port}`;
  let loopbackBlocked = false;
  await assert.rejects(fetchDonationTotals([{ ...list, url: `${url}/redirect` }], purpose, range), (error) => {
    loopbackBlocked = error.cause?.code === "EACCES" || error.cause?.code === "EPERM";
    return loopbackBlocked || error.cause?.message === "unexpected redirect";
  });
  if (loopbackBlocked) return t.skip("Loopback connections are blocked by the runtime");
  assert.deepEqual(requests, ["/redirect"]);
  await assert.rejects(fetchDonationTotals([{ ...list, url: `${url}/compressed` }], purpose, range), /too large/);
  assert.deepEqual(requests, ["/redirect", "/compressed"]);
});

test("aborts a stalled connection and a stalled body at the same 6-second deadline", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: startTime });
  for (const beforeHeaders of [true, false]) {
    let signal;
    const cancel = t.mock.fn();
    const readerStarted = Promise.withResolvers();
    const response = reply(new ReadableStream({ pull() { readerStarted.resolve(); }, cancel }, { highWaterMark: 0 }));
    const pending = totals(async (_, options) => {
      signal = options.signal;
      if (!beforeHeaders) {
        await new Promise((resolve) => setTimeout(resolve, 4_500));
        return response;
      }
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    });
    const rejected = assert.rejects(pending, /download timed out/);
    t.mock.timers.tick(4_500);
    if (!beforeHeaders) await readerStarted.promise;
    t.mock.timers.tick(1_499);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    await rejected;
    assert.equal(signal.aborted, true);
    assert.equal(cancel.mock.callCount(), beforeHeaders ? 0 : 1);
    assert.equal(response.body.locked, false);
  }
  let successfulSignal;
  await totals(async (_, options) => { successfulSignal = options.signal; return reply(validHtml); });
  t.mock.timers.tick(6_000);
  assert.equal(successfulSignal.aborted, false);
});

test("cancels other annual downloads when any required list fails", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: startTime });
  const previous = { url: "https://example.test/previous", from: "2025-08-01", through: "2026-07-31" };
  const cancel = t.mock.fn();
  const stalled = reply(new ReadableStream({ cancel }));
  const invalid = reply("<p>Maintenance</p>");
  await assert.rejects(fetchDonationTotals([previous, list], purpose, { from: "2026-07-30", through: "2026-08-03" }, async (url) => (
    url === previous.url ? invalid : stalled
  )), /table/);
  await setImmediate();
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(stalled.body.locked, false);
});

// Use Next's installed unstable_cache and connection with a temporary in-memory cache backend.
function createDataCache() {
  const entries = new Map();
  const writes = [];
  return {
    writes,
    async generateSimpleCacheKey(key) { return key; },
    async get(key, { revalidate }) {
      const entry = entries.get(key);
      if (!entry) return null;
      assert.equal(revalidate, 86_400);
      return { value: entry.value, isStale: Date.now() - entry.writtenAt > revalidate * 1000 };
    },
    async set(key, value) {
      assert.equal(value.kind, CachedRouteKind.FETCH);
      assert.equal(value.revalidate, 86_400);
      writes.push(JSON.parse(value.data.body));
      entries.set(key, { value, writtenAt: Date.now() });
    },
  };
}

async function render(read, incrementalCache, route = "/plan-2027") {
  const work = { route, incrementalCache };
  const request = { type: "request", phase: "render", url: { pathname: route, search: "" } };
  const snapshot = await workAsyncStorage.run(work, () => workUnitAsyncStorage.run(request, read));
  return { snapshot, settled: Promise.all(Object.values(work.pendingRevalidates ?? {})) };
}

let instanceCount = 0;
async function loadInstance() {
  return (await import(`../lib/donationProgress.ts?instance=${++instanceCount}`)).getDonationProgress;
}

function setUp(t, overrides) {
  t.mock.timers.enable({ apis: ["Date"], now: startTime });
  const env = {
    ...process.env,
    DONATION_SCRAPE_ENABLED: "true",
    DONATION_CAMPAIGN_START: range.from,
    DONATION_CAMPAIGN_END: range.through,
    DONATION_FALLBACK_AMOUNT: "500",
    DONATION_FALLBACK_DATE: "2026-11-01",
    ...overrides,
  };
  t.mock.property(process, "env", env);
  return env;
}

const fallback = { amount: 500, updatedAt: "2026-11-01" };

test("disabled or invalid settings use manual data without requesting or caching a list", async (t) => {
  const env = setUp(t, { DONATION_SCRAPE_ENABLED: "false" });
  const fetcher = t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected fetch"));
  const cache = createDataCache();
  const read = await loadInstance();
  assert.deepEqual((await render(read, cache)).snapshot, fallback);
  env.DONATION_SCRAPE_ENABLED = "true";
  env.DONATION_CAMPAIGN_END = "2026-11-99";
  assert.deepEqual((await render(read, cache)).snapshot, fallback);
  env.DONATION_FALLBACK_AMOUNT = "";
  assert.equal((await render(read, cache)).snapshot, null);
  assert.equal(fetcher.mock.callCount(), 0);
  assert.deepEqual(cache.writes, []);
});

test("20 concurrent cold renders share one fetch, then hit the cache until expiry", async (t) => {
  setUp(t);
  const { promise: gate, resolve } = Promise.withResolvers();
  const fetcher = t.mock.method(globalThis, "fetch", async () => { await gate; return reply(validHtml); });
  const cache = createDataCache();
  const read = await loadInstance();
  const renders = Array.from({ length: 20 }, () => render(read, cache));
  await setImmediate();
  assert.equal(fetcher.mock.callCount(), 1);
  resolve();
  const snapshot = { amount: 1000, updatedAt: startTime.toISOString() };
  for (const result of await Promise.all(renders)) {
    assert.deepEqual(result.snapshot, snapshot);
    await result.settled;
  }
  t.mock.timers.tick(86_399_999);
  assert.deepEqual((await render(read, cache)).snapshot, snapshot);
  assert.equal(fetcher.mock.callCount(), 1);
  t.mock.timers.tick(2);
  const revalidated = await render(read, cache);
  assert.deepEqual(revalidated.snapshot, snapshot);
  await revalidated.settled;
  assert.equal(fetcher.mock.callCount(), 2);
  assert.deepEqual((await render(read, cache)).snapshot, { amount: 1000, updatedAt: new Date().toISOString() });
});

test("cold failure shares the request, skips cache writes, and retries after five minutes", async (t) => {
  const env = setUp(t);
  const { promise: gate, resolve } = Promise.withResolvers();
  let body = validHtml.slice(0, -8);
  const fetcher = t.mock.method(globalThis, "fetch", async () => { await gate; return reply(body); });
  const cache = createDataCache();
  const read = await loadInstance();
  const renders = Array.from({ length: 20 }, () => render(read, cache));
  await setImmediate();
  assert.equal(fetcher.mock.callCount(), 1);
  resolve();
  for (const result of await Promise.all(renders)) assert.deepEqual(result.snapshot, fallback);
  assert.deepEqual(cache.writes, []);
  t.mock.timers.tick(299_999);
  env.DONATION_FALLBACK_AMOUNT = "broken";
  assert.equal((await render(read, cache)).snapshot, null);
  assert.equal(fetcher.mock.callCount(), 1);
  body = table(row("1", "其他用途"));
  t.mock.timers.tick(1);
  const recovered = await render(read, cache);
  await recovered.settled;
  assert.deepEqual(recovered.snapshot, { amount: 0, updatedAt: new Date().toISOString() });
  assert.deepEqual(cache.writes, [recovered.snapshot]);
  assert.equal(fetcher.mock.callCount(), 2);
});

test("failed refresh retains the last valid amount and date, then accepts a valid downward correction", async (t) => {
  setUp(t);
  const errorLog = t.mock.method(console, "error", () => {});
  let body = validHtml;
  const fetcher = t.mock.method(globalThis, "fetch", async () => reply(body));
  const cache = createDataCache();
  const read = await loadInstance();
  const original = await render(read, cache);
  await original.settled;
  t.mock.timers.tick(86_400_001);
  body = table(row("sensitive test value"));
  const failed = await render(read, cache);
  assert.deepEqual(failed.snapshot, original.snapshot);
  await failed.settled;
  const cooling = await render(read, cache);
  assert.deepEqual(cooling.snapshot, original.snapshot);
  await cooling.settled;
  assert.deepEqual(cache.writes, [original.snapshot]);
  assert.equal(fetcher.mock.callCount(), 2);
  assert.equal(errorLog.mock.callCount(), 2);
  assert(!errorLog.mock.calls.some(({ arguments: args }) => args.some((arg) => String(arg).includes("sensitive test value"))));
  body = table(row("900"));
  t.mock.timers.tick(300_000);
  const corrected = await render(read, cache);
  assert.deepEqual(corrected.snapshot, original.snapshot);
  await corrected.settled;
  assert.deepEqual((await render(read, cache)).snapshot, { amount: 900, updatedAt: new Date().toISOString() });
  assert.equal(fetcher.mock.callCount(), 3);
});

test("isolates dates, purposes and sources while sharing a data backend across routes and instances", async (t) => {
  const env = setUp(t);
  const initialSources = donationCampaign2027.sources;
  t.mock.property(donationCampaign2027, "purpose", purpose);
  t.mock.property(donationCampaign2027, "sources", initialSources);
  const { promise: gate, resolve } = Promise.withResolvers();
  const fetcher = t.mock.method(globalThis, "fetch", async () => {
    await gate;
    return reply(table(row(), row("200", "其他用途", "115.11.10", 2)));
  });
  const cache = createDataCache();
  const read = await loadInstance();
  const original = render(read, cache);
  await setImmediate();
  env.DONATION_CAMPAIGN_START = "2026-11-11";
  const otherDates = render(read, cache);
  await setImmediate();
  env.DONATION_CAMPAIGN_START = range.from;
  donationCampaign2027.purpose = "其他用途";
  const otherPurpose = render(read, cache);
  await setImmediate();
  donationCampaign2027.purpose = purpose;
  donationCampaign2027.sources = [{ ...initialSources[0], url: list.url }];
  const otherSource = render(read, cache);
  await setImmediate();
  assert.equal(fetcher.mock.callCount(), 4);
  resolve();
  for (const [result, amount] of [[original, 1000], [otherDates, 0], [otherPurpose, 200], [otherSource, 1000]]) {
    assert.equal((await result).snapshot.amount, amount);
    await (await result).settled;
  }
  donationCampaign2027.sources = initialSources;
  const newInstance = await loadInstance();
  assert.equal((await render(newInstance, cache, "/another-render-context")).snapshot.amount, 1000);
  assert.equal(fetcher.mock.callCount(), 4);
  const emptySharedCache = createDataCache();
  const anotherInstance = await loadInstance();
  await Promise.all([render(newInstance, emptySharedCache), render(anotherInstance, emptySharedCache)]);
  assert.equal(fetcher.mock.callCount(), 6);
});

test("a cooldown is scoped to one configuration and one process instance", async (t) => {
  const env = setUp(t);
  const fetcher = t.mock.method(globalThis, "fetch", async () => reply("<h1>Unavailable</h1>"));
  const cache = createDataCache();
  const read = await loadInstance();
  assert.deepEqual((await render(read, cache)).snapshot, fallback);
  assert.deepEqual((await render(read, cache)).snapshot, fallback);
  assert.equal(fetcher.mock.callCount(), 1);
  env.DONATION_CAMPAIGN_END = "2026-11-29";
  assert.deepEqual((await render(read, cache)).snapshot, fallback);
  assert.equal(fetcher.mock.callCount(), 2);
  env.DONATION_CAMPAIGN_END = range.through;
  assert.deepEqual((await render(await loadInstance(), cache)).snapshot, fallback);
  assert.equal(fetcher.mock.callCount(), 3);
  assert.deepEqual(cache.writes, []);
});
