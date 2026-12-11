import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { once } from "node:events";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^\.\/[\w-]+$/.test(specifier) && context.parentURL?.endsWith(".ts")) specifier += ".ts";
    return nextResolve(specifier, context);
  },
});
test.after(() => hooks.deregister());

const { fetchDonationTotals, refreshDonationTotals } = await import("../lib/donations.ts");
const range = { from: "2020-01-01", through: "2020-12-31" };
const purpose = "synthetic campaign";
const html = "<table><tr><th>序號</th><th>日期</th><th>捐贈方式</th><th>捐贈用途</th><th>金額</th></tr>"
  + "<tr><td>1</td><td>2020-01-02</td><td>現金</td><td>synthetic campaign</td><td>100</td></tr></table>";

async function openServer(handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: "http://127.0.0.1:" + server.address().port,
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

function delayedResponse(response, ms, proceed) {
  const timer = setTimeout(proceed, ms);
  response.once("close", () => clearTimeout(timer));
}

test("measures deadlines against loopback headers, content and broken connections", async (t) => {
  const calls = new Map();
  const upstream = await openServer((request, response) => {
    const [scenario, delayMs] = request.url.slice(1).split("/");
    calls.set(request.url, (calls.get(request.url) ?? 0) + 1);
    response.setHeader("Content-Type", "text/html");
    if (scenario === "never") return;
    if (scenario === "headers") {
      delayedResponse(response, Number(delayMs), () => response.end(html));
      return;
    }

    response.flushHeaders();
    if (scenario === "disconnect") {
      response.write(html.slice(0, 30));
      delayedResponse(response, 100, () => response.destroy());
    } else {
      delayedResponse(response, Number(delayMs), () => response.end(html));
    }
  });
  t.after(upstream.close);
  const refused = await openServer(() => assert.fail("Closed server accepted a connection"));
  await refused.close();

  const scopes = new AsyncLocalStorage();
  const nativeTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (timeoutMs) => {
    assert.equal(timeoutMs, 6000);
    return nativeTimeout(scopes.getStore() ?? timeoutMs);
  });

  const timeouts = [6000, 10000, 15000];
  const scenarios = [
    { name: "fast", path: "headers/0", delayMs: 0 },
    { name: "headers-2s", path: "headers/2000", delayMs: 2000 },
    { name: "headers-8s", path: "headers/8000", delayMs: 8000 },
    { name: "headers-12s", path: "headers/12000", delayMs: 12000 },
    { name: "body-8s", path: "body/8000", delayMs: 8000 },
    { name: "body-12s", path: "body/12000", delayMs: 12000 },
    { name: "never", path: "never/0", delayMs: Infinity },
  ];
  async function measure(deadline, name, url, expectedCode, expectRequest = true) {
    const started = performance.now();
    let error;
    let result;
    try {
      result = await fetchDonationTotals([{ ...range, url }], purpose, range);
    } catch (cause) {
      error = cause;
    }
    const elapsedMs = Math.round(performance.now() - started);
    assert.equal(error?.code, expectedCode, name);
    if (!expectedCode) assert.deepEqual(result, { amount: 100, count: 1 });
    if (expectedCode === "DOWNLOAD_TIMEOUT") {
      assert.ok(elapsedMs >= deadline - 100);
      const { download, downloadPhase, httpStatus } = error.details;
      assert.ok(download.fetchStartedAtMs >= 0);
      assert.ok(download.abortAtMs - download.fetchStartedAtMs >= deadline - 100);
      assert.ok(download.abortToRejectionMs >= 0);
      if (name.startsWith("body")) {
        assert.equal(downloadPhase, "reading_body");
        assert.equal(httpStatus, 200);
        assert.ok(download.bodyElapsedMs > 0);
        assert.ok(download.bodyRejectedAtMs >= download.abortAtMs);
        assert.equal(download.fetchRejectedAtMs, undefined);
      } else {
        assert.equal(downloadPhase, "awaiting_headers");
        assert.equal(httpStatus, undefined);
        assert.ok(download.headersElapsedMs > 0);
        assert.ok(download.fetchRejectedAtMs >= download.abortAtMs);
        assert.equal(download.bodyElapsedMs, undefined);
      }
    }
    if (name === "refused") {
      assert.equal(error.details.downloadPhase, "awaiting_headers");
      assert.deepEqual(error.details.transportCodes, ["ECONNREFUSED"]);
    }
    if (name === "disconnected-during-body") {
      assert.equal(error.details.downloadPhase, "reading_body");
      assert.equal(error.details.httpStatus, 200);
      assert.ok(error.details.transportCodes.includes("UND_ERR_SOCKET") || error.details.transportCodes.includes("ECONNRESET"));
      assert.equal(error.details.download.abortAtMs, undefined);
    }
    if (expectRequest) assert.equal(calls.get(new URL(url).pathname), 1);
    return { deadline, name, elapsedMs, code: error?.code ?? "OK", details: error?.details };
  }

  const cases = timeouts.flatMap((deadline) => scenarios.map(({ name, path, delayMs }) => scopes.run(
    deadline,
    () => measure(deadline, name, upstream.url + "/" + path + "/" + deadline,
      delayMs > deadline ? "DOWNLOAD_TIMEOUT" : undefined),
  )));
  cases.push(
    measure(6000, "refused", refused.url, "NETWORK_FAILED", false),
    measure(6000, "disconnected-during-body", upstream.url + "/disconnect/0", "NETWORK_FAILED"),
  );
  for (const result of await Promise.all(cases)) t.diagnostic(JSON.stringify(result));
});

test("measures delayed fetch rejection with an underlying timeout after the abort", async (t) => {
  const nativeTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", () => nativeTimeout(50));
  const privateMarker = "synthetic-private-error";
  const logs = t.mock.method(console, "error", () => {});
  const started = performance.now();
  t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    await once(signal, "abort");
    await delay(100);
    throw new TypeError(privateMarker, {
      cause: new AggregateError([
        Object.assign(new Error(privateMarker), { code: "UND_ERR_CONNECT_TIMEOUT" }),
        Object.assign(new Error(privateMarker), { code: "ETIMEDOUT" }),
        Object.assign(new Error(privateMarker), { code: privateMarker }),
      ], privateMarker),
    });
  });
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    await assert.rejects(refreshDonationTotals([{ ...range, url: "http://127.0.0.1" }], purpose, range), {
      code: "DOWNLOAD_TIMEOUT",
    });
  } finally {
    clearTimeout(keepAlive);
  }
  const log = JSON.parse(logs.mock.calls.at(-1).arguments[0]);
  assert.ok(!JSON.stringify(log).includes(privateMarker));
  assert.equal(log.downloadPhase, "awaiting_headers");
  assert.deepEqual(log.transportCodes, ["UND_ERR_CONNECT_TIMEOUT", "ETIMEDOUT"]);
  assert.ok(log.download.abortToRejectionMs >= 90);
  assert.equal(log.download.abortToRejectionMs, log.download.fetchRejectedAtMs - log.download.abortAtMs);
  assert.equal(log.download.bodyElapsedMs, undefined);
  t.diagnostic(JSON.stringify({ measuredMs: Math.round(performance.now() - started), ...log }));
});

test("separates a late abort timer from a late fetch rejection", async (t) => {
  const nativeTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", () => nativeTimeout(25));
  const logs = t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    const aborted = once(signal, "abort");
    const latch = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    Atomics.wait(latch, 0, 0, 125);
    await aborted;
    throw signal.reason;
  });
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    await assert.rejects(refreshDonationTotals([{ ...range, url: "http://127.0.0.1" }], purpose, range), {
      code: "DOWNLOAD_TIMEOUT",
    });
  } finally {
    clearTimeout(keepAlive);
  }
  const log = JSON.parse(logs.mock.calls.at(-1).arguments[0]);
  const { download } = log;
  assert.ok(download.abortAtMs - download.fetchStartedAtMs >= 120);
  assert.ok(download.abortToRejectionMs >= 0);
  assert.equal(log.transportCodes, undefined);
  t.diagnostic(JSON.stringify(log));
});
