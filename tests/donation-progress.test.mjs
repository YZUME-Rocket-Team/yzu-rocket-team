import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createRequire, registerHooks } from "node:module";


const require = createRequire(import.meta.url);
require("next/dist/server/node-environment-baseline");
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

const { fetchDonationTotals, parseDonationList, readManualSnapshot, refreshDonationTotals } = await import("../lib/donations.ts");

const purpose = "捐贈機械工程學系火箭競賽相關經費專用";
const campaign = { from: "2026-11-05", through: "2026-11-30" };
const list115 = { url: "https://example.test/list-115", from: "2026-08-01", through: "2027-07-31" };
const row = (id, date, method, use, amount) =>
  `<tr><td>${amount}</td><td>${use}</td><td>${id}</td><td>${method}</td><td>${date}</td></tr>`;
const table = (...rows) => `<table><tr><td>捐款金額</td><td>捐款用途</td><td>編號</td><td>捐款方式</td><td>日期</td></tr>${rows.join("")}</table>`;
const response = (body, status = 200) => new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });

test("parses actual column names in any order and normalizes dates, amounts and purposes", () => {
  const html = table(
    row(64, "１１５．１１．０５", "信用卡", "捐贈機械工程學系&nbsp;<br>火箭競賽相關經費專用", "ＮＴ＄１，０００"),
    row(67, "2026/11/09", "匯款", purpose, "新臺幣2,000元"),
    row(68, "民國115/11/10", "現金", purpose, "$100"),
  );
  assert.deepEqual(parseDonationList(html, purpose, campaign, list115), { amount: 3100, count: 3 });
});

test("matches the full purpose after removing whitespace and an optional final period", () => {
  const html = table(
    row(1, "115.11.10", "信用卡", `${purpose}。`, "100"),
    row(2, "115.11.10", "匯款", `　捐贈機械工程學系&nbsp;<br>火箭競賽\u200B相關經費專用 ．　`, "200"),
    row(3, "115.11.10", "現金", `${purpose}.`, "300"),
    row(4, "115.11.10", "信用卡", `${purpose}。其他計畫`, "10,000"),
    row(5, "115.11.10", "信用卡", `額外支持 ${purpose}。`, "10,000"),
    row(6, "115.11.10", "信用卡", "捐贈機械工程學系。火箭競賽相關經費專用", "10,000"),
    row(7, "115.11.10", "信用卡", "捐贈機械工程學系無人機競賽相關經費專用。", "10,000"),
  );
  assert.deepEqual(parseDonationList(html, purpose, campaign, list115), { amount: 600, count: 3 });
});

test("excludes other purposes, records outside the inclusive window and in-kind donations", () => {
  const html = table(
    row(1, "115.11.04", "信用卡", purpose, "30,000"),
    row(2, "115.11.05", "信用卡", purpose, "100"),
    row(3, "115.11.30", "信用卡", purpose, "200"),
    row(4, "115.12.01", "信用卡", purpose, "30,000"),
    row(5, "115.11.10", "信用卡", purpose + "（其他計畫）", "10,000"),
    row(6, "115.11.10", "實物", purpose, "10,000"),
  );
  assert.deepEqual(parseDonationList(html, purpose, campaign, list115), { amount: 300, count: 2 });
  assert.deepEqual(parseDonationList(table(row(7, "115.11.10", "信用卡", "其他計畫", "1000")), purpose, campaign, list115), { amount: 0, count: 0 });
});

test("accepts official blank and total rows and ignores incomplete dates on unrelated donations", () => {
  const html = table(
    row(9, "", "", "", ""),
    row(39, "115.09.", "信用卡", "其他計畫", "30,000"),
    row(64, "115.11.05", "信用卡", purpose, "1,000"),
    row("", "", "", "總計", "$31,000"),
  );
  assert.deepEqual(parseDonationList(html, purpose, campaign, list115), { amount: 1000, count: 1 });
});

test("deduplicates list numbers and retains separate rows with the same date and amount", () => {
  const first = row(9, "115.11.10", "信用卡", purpose, "1,000");
  const second = row(10, "115.11.10", "信用卡", purpose, "1,000");
  assert.deepEqual(parseDonationList(table(first, first, second), purpose, campaign, list115), { amount: 2000, count: 2 });
  assert.throws(() => parseDonationList(table(first, row(9, "115.11.10", "信用卡", purpose, "2,000")), purpose, campaign, list115), /Conflicting/);
});

test("does not turn malformed or ambiguous lists into a zero snapshot", () => {
  assert.throws(() => parseDonationList("<table><tr><td>Maintenance</td></tr></table>", purpose, campaign, list115), /table/);
  assert.throws(() => parseDonationList(table(), purpose, campaign, list115), /no records/);
  assert.throws(() => parseDonationList(table(row(1, "115.11.10", "其他", purpose, "1000")), purpose, campaign, list115), /Unconfirmed/);
  assert.throws(() => parseDonationList(table(row(1, "115.11.10", "現金", purpose, "1,00")), purpose, campaign, list115), /amount/);
  assert.throws(() => parseDonationList(table(row(1, "115.02.31", "現金", purpose, "100")), purpose, campaign, list115), /Invalid donation date/);
});

test("fetches annual lists server-side and handles repeated annual numbers without double-counting publication overlap", async () => {
  const list114 = { url: "https://example.test/list-114", from: "2025-08-01", through: "2026-07-31" };
  const overlap = row(2, "115.08.01", "匯款", purpose, "200");
  const urls = [];
  const totals = await fetchDonationTotals([list114, list115], purpose, { from: "2026-07-25", through: "2026-08-05" }, async (url, options) => {
    urls.push(url);
    assert.equal(options.cache, "no-store");
    assert.equal(options.redirect, "error");
    assert(options.signal instanceof AbortSignal);
    return response(url === list114.url
      ? table(row(1, "115.07.30", "現金", purpose, "100"), overlap)
      : table(row(1, "115.08.01", "匯款", purpose, "200")));
  });
  assert.deepEqual(urls, [list114.url, list115.url]);
  assert.deepEqual(totals, { amount: 300, count: 2 });
});

test("rejects network errors, unexpected responses and required lists with invalid schemas", async () => {
  await assert.rejects(fetchDonationTotals([list115], purpose, campaign, async () => { throw new Error("network unavailable"); }), /network/);
  await assert.rejects(fetchDonationTotals([list115], purpose, campaign, async () => response("Temporary failure", 503)), /HTTP/);
  await assert.rejects(fetchDonationTotals([list115], purpose, campaign, async () => response("<p>List replaced</p>")), /table/);
  await assert.rejects(fetchDonationTotals([list115, { ...list115, url: "https://example.test/duplicate" }], purpose, campaign), /non-overlapping/);
});

test("accepts confirmed manual zero and preserves the date, and treats incomplete settings as unavailable", () => {
  assert.deepEqual(readManualSnapshot("0", "2026-11-10"), { amount: 0, updatedAt: "2026-11-10" });
  assert.deepEqual(readManualSnapshot("3100", "2026-11-10"), { amount: 3100, updatedAt: "2026-11-10" });
  assert.equal(readManualSnapshot(), null);
  assert.equal(readManualSnapshot("3100"), null);
  assert.equal(readManualSnapshot("3100", "2026-02-30"), null);
  assert.equal(readManualSnapshot("3,100", "2026-11-10"), null);
});

const { workAsyncStorage } = require("next/dist/server/app-render/work-async-storage.external");
const { workUnitAsyncStorage } = require("next/dist/server/app-render/work-unit-async-storage.external");

function readProgress(t, overrides = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-01T00:00:00Z") });
  const env = {
    ...process.env,
    DONATION_SCRAPE_ENABLED: "true",
    DONATION_CAMPAIGN_START: campaign.from,
    DONATION_CAMPAIGN_END: campaign.through,
    DONATION_FALLBACK_AMOUNT: "500",
    DONATION_FALLBACK_DATE: "2026-11-01",
    ...overrides,
  };
  t.mock.property(process, "env", env);
  return { env, log: t.mock.method(console, "error", () => {}) };
}

function diagnostics(log) {
  return log.mock.calls.flatMap(({ arguments: [line] }) => (
    typeof line === "string" && line.startsWith('{"event":"donation_progress_failure"')
      ? [JSON.parse(line)]
      : []
  ));
}

async function render(cache, read) {
  const getDonationProgress = read ?? (await import("../lib/donationProgress.ts")).getDonationProgress;
  const route = "/plan-2027";
  const work = { route, incrementalCache: cache };
  const request = { type: "request", phase: "render", url: { pathname: route, search: "" } };
  const snapshot = await workAsyncStorage.run(work, () => workUnitAsyncStorage.run(request, getDonationProgress));
  return { snapshot, settled: Promise.all(Object.values(work.pendingRevalidates ?? {})) };
}

test("classifies nested DNS, TLS, network, timeout, redirect and response failures without exposing input", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const sensitive = "synthetic-private-marker";
  const rejected = (code) => async () => {
    const cause = Object.assign(new Error(sensitive), { code });
    throw new TypeError("fetch failed", { cause });
  };
  const cases = [
    [rejected("ENOTFOUND"), "DNS_LOOKUP_FAILED", "dns"],
    [rejected("ERR_TLS_CERT_ALTNAME_INVALID"), "TLS_HANDSHAKE_FAILED", "tls"],
    [rejected("ECONNRESET"), "NETWORK_FAILED", "network"],
    [rejected("UND_ERR_CONNECT_TIMEOUT"), "DOWNLOAD_TIMEOUT", "timeout"],
    [async () => { throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") }); }, "HTTP_REDIRECT_REJECTED", "http"],
    [async () => response(sensitive, 503), "HTTP_STATUS_FAILED", "http"],
    [async () => new Response(sensitive, { headers: { "Content-Type": "application/" + sensitive, "Content-Length": "24" } }), "UNEXPECTED_CONTENT_TYPE", "response_format"],
    [async () => {
      const stream = new ReadableStream({ start(controller) { controller.error(new Error(sensitive)); } });
      return response(stream);
    }, "BODY_READ_FAILED", "response_format"],
    [async () => response("<p>" + sensitive + "</p>"), "INVALID_TABLE", "html_table"],
    [async () => response(table(row(1, "115.11.31", "現金", purpose, "500"))), "INVALID_DONATION_DATE", "date_filter"],
    [async () => response(table(row(1, "115.11.08", "現金", "", "500"))), "NO_USABLE_PURPOSES", "purpose_filter"],
  ];

  for (const [fetcher, code, category] of cases) {
    t.mock.method(globalThis, "fetch", fetcher);
    await assert.rejects(refreshDonationTotals([list115], purpose, campaign), { code });
    const latest = diagnostics(log).at(-1);
    assert.equal(latest.code, code);
    assert.equal(latest.category, category);
    assert.ok(latest.elapsedMs >= 0);
    assert.ok(!JSON.stringify(latest).includes(sensitive));
    if (code === "HTTP_STATUS_FAILED") assert.equal(latest.httpStatus, 503);
    if (code === "UNEXPECTED_CONTENT_TYPE") {
      assert.equal(latest.contentType, "other");
      assert.equal(latest.declaredContentLengthBytes, 24);
    }
    if (code === "INVALID_TABLE") assert.equal(latest.responseBytes, Buffer.byteLength("<p>" + sensitive + "</p>"));
  }
  assert.equal(diagnostics(log).length, cases.length);
});

test("invalid settings and cache access errors preserve the manual fallback with throttled diagnostics", async (t) => {
  const { env, log } = readProgress(t, { DONATION_CAMPAIGN_END: "synthetic-private-marker" });
  const fetcher = t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected fetch"));
  const cache = {
    async generateSimpleCacheKey(key) { return key; },
    async get() { throw new Error("synthetic-private-marker"); },
  };
  const fallback = { amount: 500, updatedAt: "2026-11-01" };
  for (let index = 0; index < 2; index += 1) assert.deepEqual((await render(cache)).snapshot, fallback);
  env.DONATION_CAMPAIGN_END = campaign.through;
  for (let index = 0; index < 2; index += 1) assert.deepEqual((await render(cache)).snapshot, fallback);
  assert.equal(fetcher.mock.callCount(), 0);
  const events = diagnostics(log);
  assert.deepEqual(events.map(({ code }) => code), ["INVALID_CAMPAIGN_DATES", "CACHE_ACCESS_FAILED"]);
  assert.ok(!JSON.stringify(events).includes("synthetic-private-marker"));
});

test("a failed stale refresh preserves the last snapshot and emits one diagnostic per actual attempt", async (t) => {
  const { log } = readProgress(t);
  const generated = t.mock.method(console, "info", () => {});
  let entry;
  let stale = false;
  let reply = response(table(row(1, "115.11.10", "現金", purpose, "1,000")));
  const fetcher = t.mock.method(globalThis, "fetch", async () => reply);
  const cache = {
    async generateSimpleCacheKey(key) {
      const delimiter = "-yzu-2027-donation-progress-v1-";
      assert.ok(key.includes(delimiter));
      const [callback, args] = key.split(delimiter);
      assert.equal(createHash("sha256").update(callback).digest("hex"), "cb1515066d718c9cc2b563a27042fa34541ad35052ccabb8393a8c9bcaeeecc3");
      const { donationCampaign2027 } = await import("../data/donationCampaign.ts");
      assert.deepEqual(JSON.parse(args), [donationCampaign2027.sources, purpose, campaign]);
      return key;
    },
    async get(_, options) {
      assert.equal(options.revalidate, 86_400);
      return entry && { value: entry, isStale: stale };
    },
    async set(_, value) { entry = value; },
  };

  const original = await render(cache);
  await original.settled;
  assert.deepEqual(original.snapshot, { amount: 1000, updatedAt: new Date().toISOString() });
  stale = true;
  reply = response("synthetic-private-marker", 503);
  for (let index = 0; index < 3; index += 1) {
    const result = await render(cache);
    assert.deepEqual(result.snapshot, original.snapshot);
    await result.settled;
  }
  assert.deepEqual(JSON.parse(entry.data.body), original.snapshot);
  assert.equal(fetcher.mock.callCount(), 2);
  assert.deepEqual(diagnostics(log).map(({ code }) => code), ["HTTP_STATUS_FAILED"]);

  reply = response(table(row(2, "115.11.10", "現金", "其他用途", "1,000")));
  t.mock.timers.tick(300_000);
  const retry = await render(cache);
  assert.deepEqual(retry.snapshot, original.snapshot);
  await retry.settled;
  assert.deepEqual(JSON.parse(entry.data.body), { amount: 0, updatedAt: new Date().toISOString() });
  assert.equal(fetcher.mock.callCount(), 3);
  const successes = generated.mock.calls.map(({ arguments: [line] }) => JSON.parse(line));
  assert.equal(successes.length, 2);
  assert.equal(successes[0].event, "donation_progress_snapshot_generated");
  assert.equal(successes[0].snapshotGeneratedAt, original.snapshot.updatedAt);
  assert.equal(successes[1].snapshotGeneratedAt, JSON.parse(entry.data.body).updatedAt);
  assert.ok(successes[0].elapsedMs >= 0);
  assert.equal(successes[0].downloads.length, 1);
  const [download] = successes[0].downloads;
  assert.ok(download.fetchStartedAtMs >= 0);
  assert.ok(download.headersElapsedMs >= 0);
  assert.ok(download.bodyElapsedMs >= 0);
  assert.equal(download.abortAtMs, undefined);
  assert.equal(successes[0].cacheWrittenAt, undefined);
});

test("concurrent cold failures share one HTTP request and preserve the manual fallback", async (t) => {
  const { log } = readProgress(t);
  const { getDonationProgress } = await import("../lib/donationProgress.ts?cold-failure");
  const started = Promise.withResolvers();
  const upstream = Promise.withResolvers();
  const fetcher = t.mock.method(globalThis, "fetch", () => {
    started.resolve();
    return upstream.promise;
  });
  const cache = {
    async generateSimpleCacheKey(key) { return key; },
    async get() { return null; },
    set: t.mock.fn(),
  };
  const fallback = { amount: 500, updatedAt: "2026-11-01" };

  const requests = Array.from({ length: 8 }, () => render(cache, getDonationProgress));
  await started.promise;
  upstream.resolve(response("synthetic-private-marker", 503));
  for (const result of await Promise.all(requests)) {
    assert.deepEqual(result.snapshot, fallback);
    await result.settled;
  }

  const cooling = await render(cache, getDonationProgress);
  assert.deepEqual(cooling.snapshot, fallback);
  await cooling.settled;
  assert.equal(fetcher.mock.callCount(), 1);
  assert.equal(cache.set.mock.callCount(), 0);

  const events = diagnostics(log);
  assert.equal(events.length, 1);
  assert.equal(events[0].code, "HTTP_STATUS_FAILED");
  assert.equal(events[0].httpStatus, 503);
  assert.ok(!JSON.stringify(events).includes("synthetic-private-marker"));
});
