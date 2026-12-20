import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CONFIG } from "../../src/config.ts";
import { createDecisionBudget, ProviderCallError, resolveTarget, verifyOutcome } from "../../src/decisions.ts";
import { Jev } from "../../src/jev.ts";
import { WindowState } from "../../src/state.ts";
import { buildView, diffViews } from "../../src/view.ts";
import { form, snapshot, windowInfo } from "./helpers.ts";

function setup() {
  const state = new WindowState(windowInfo());
  state.update(snapshot(form()));
  return { state, view: buildView(state) };
}

function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(vars)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const res = fn();
    if (res && typeof (res as Promise<void>).then === "function") {
      return (res as Promise<void>).finally(restore);
    }
    restore();
    return;
  } catch (error) {
    restore();
    throw error;
  }
}

test("Jev reports supportsVisual()=false, passes budget/usage, and picks candidates cleanly", async () => {
  const { state, view } = setup();
  let calls = 0;

  await withEnv({ TYPESAFE_API_KEY: "test-jev-key" }, async () => {
    const jev = new Jev(
      { ...DEFAULT_CONFIG.jev, enabled: true, timeoutMs: 3000 },
      {
        fetchImpl: async (_url, init) => {
          calls++;
          const body = JSON.parse(String(init?.body ?? "{}")) as { questions: Record<string, unknown> };
          if (body.questions.met) {
            return new Response(
              JSON.stringify({
                model: "jev-latest",
                answers: { met: { type: "noul", noul: 0.91 } },
                usage: { input_tokens: 120, output_tokens: 0 },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              model: "jev-latest",
              answers: {
                forward: { type: "choice", choice: "e4", confidence: 0.93, probabilities: { e4: 0.93, none: 0.07 } },
                reverse: { type: "choice", choice: "e4", confidence: 0.9, probabilities: { e4: 0.9, none: 0.1 } },
                present: { type: "noul", noul: 0.96 },
              },
              usage: { input_tokens: 240, output_tokens: 0 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    );

    assert.equal(jev.supportsVisual(), false);
    assert.equal(jev.health().state, "closed");

    let providerCalls = 0;
    const res = await resolveTarget(state, view, "keep my work for later", "click", jev, {
      onProviderCall: () => {
        providerCalls += 1;
      },
    });
    assert.equal(res.decision, "pick");
    assert.equal(res.method, "jev");
    assert.equal(res.candidate?.node.name, "Save draft");
    assert.equal(res.usage?.totalInputTokens, 240);
    assert.equal(providerCalls, 1);
    assert.equal(calls, 1);

    const verdict = await verifyOutcome(jev, state, "Clicked Save draft", "draft saved", diffViews(view, view), undefined, []);
    assert.equal(verdict.provider, "jev");
    assert.equal(verdict.probability, 0.91);
    assert.equal(verdict.usage?.totalInputTokens, 120);
  });
});

test("Jev caps retries when remaining budget <= 2000ms, caps Retry-After at 1000ms, and enforces timeout/AbortSignal", async () => {
  await withEnv({ TYPESAFE_API_KEY: "test-jev-key" }, async () => {
    // 1. Tight budget (<= 2000ms) sets maxRetries=0 -> 503 executes ONLY 1 attempt.
    let tightAttempts = 0;
    const tightJev = new Jev(
      { ...DEFAULT_CONFIG.jev, enabled: true, timeoutMs: 4000 },
      {
        fetchImpl: async () => {
          tightAttempts++;
          return new Response(JSON.stringify({ error: { message: "Overloaded" } }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        },
      },
    );
    const shortBudget = createDecisionBudget(1500);
    await assert.rejects(
      () => tightJev.verify({ deadlineMs: shortBudget.deadlineMs }),
      (err: unknown) => err instanceof ProviderCallError && err.kind === "server",
    );
    assert.equal(tightAttempts, 1, "budget <= 2000ms must disable SDK retries");

    // 2. 429 with Retry-After: 60 MUST NOT sleep 60s (maxRetryAfterMs: 1000 caps retry delay)!
    let rlAttempts = 0;
    const rlJev = new Jev(
      { ...DEFAULT_CONFIG.jev, enabled: true, timeoutMs: 4000 },
      {
        fetchImpl: async () => {
          rlAttempts++;
          return new Response(JSON.stringify({ error: { message: "Rate limited" } }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "60" },
          });
        },
      },
    );
    const rlStarted = Date.now();
    await assert.rejects(
      () => rlJev.verify({ deadlineMs: Date.now() + 3000 }),
      (err: unknown) => err instanceof ProviderCallError && err.kind === "rate_limit",
    );
    const rlElapsed = Date.now() - rlStarted;
    assert.ok(rlElapsed < 2000, `429 with Retry-After: 60 stalled for ${rlElapsed}ms instead of capping backoff`);
    assert.ok(rlAttempts <= 2);
    // And circuit breaker opens capped at 60s.
    assert.equal(rlJev.health().state, "open");
    assert.ok(rlJev.health().cooldownRemainingMs <= 60_000 && rlJev.health().cooldownRemainingMs > 50_000);

    // 3. Hanging fetch respects remaining budget deadline cleanly.
    const hangingJev = new Jev(
      { ...DEFAULT_CONFIG.jev, enabled: true, timeoutMs: 5000 },
      {
        fetchImpl: async (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
            if (init?.signal?.aborted) return onAbort();
            init?.signal?.addEventListener("abort", onAbort, { once: true });
          }),
      },
    );
    const hangStarted = Date.now();
    const tinyBudget = createDecisionBudget(80);
    await assert.rejects(
      () => hangingJev.verify({ deadlineMs: tinyBudget.deadlineMs }),
      (err: unknown) => err instanceof ProviderCallError && err.kind === "timeout",
    );
    assert.ok(Date.now() - hangStarted < 1000, "hanging Jev fetch must abort at budget deadline");

    // 4. Caller AbortSignal cancels cleanly and does NOT trip circuit breaker.
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 25);
    await assert.rejects(
      () => hangingJev.verify({ signal: ac.signal }),
      (err: unknown) => err instanceof ProviderCallError && err.kind === "cancelled",
    );
    assert.equal(hangingJev.health().state, "closed");

    // 5. Already-expired budget throws budget_exceeded without hitting fetch.
    let expiredCalls = 0;
    const expJev = new Jev(
      { ...DEFAULT_CONFIG.jev, enabled: true },
      {
        fetchImpl: async () => {
          expiredCalls++;
          return new Response("{}", { status: 200 });
        },
      },
    );
    await assert.rejects(
      () => expJev.verify({ deadlineMs: Date.now() - 10 }),
      (err: unknown) => err instanceof ProviderCallError && err.kind === "budget_exceeded",
    );
    assert.equal(expiredCalls, 0);
  });
});

test("Jev circuit breaker opens on 401 (5m) and 2x 503 (30s) with half-open recovery", async () => {
  let fakeNow = 2_000_000;

  await withEnv({ TYPESAFE_API_KEY: "test-jev-key" }, async () => {
    // 1. 401 auth error opens circuit for 5 min and skips 2nd network call in 0 ms.
    let authCalls = 0;
    const authJev = new Jev(
      { ...DEFAULT_CONFIG.jev, enabled: true, timeoutMs: 1000 },
      {
        now: () => fakeNow,
        fetchImpl: async () => {
          authCalls++;
          return new Response(JSON.stringify({ error: { message: "Invalid key" } }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        },
      },
    );
    await assert.rejects(
      () => authJev.verify(),
      (err: unknown) => err instanceof ProviderCallError && err.kind === "auth",
    );
    assert.equal(authCalls, 1);
    assert.equal(authJev.health().state, "open");
    assert.equal(authJev.health().cooldownRemainingMs, 300_000);

    await assert.rejects(() => authJev.verify(), /circuit breaker is open/i);
    assert.equal(authCalls, 1);

    // 2. 2 consecutive 503 failures open circuit for 30s -> half-open probe recovers.
    let srvCalls = 0;
    let healthy = false;
    const srvJev = new Jev(
      { ...DEFAULT_CONFIG.jev, enabled: true, timeoutMs: 1000 },
      {
        now: () => fakeNow,
        fetchImpl: async () => {
          srvCalls++;
          if (healthy) {
            return new Response(
              JSON.stringify({
                model: "jev-latest",
                answers: { ok: { type: "noul", noul: 0.99 } },
                usage: { input_tokens: 10, output_tokens: 0 },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ error: { message: "Down" } }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        },
      },
    );

    // 1st failure -> closed.
    await assert.rejects(() => srvJev.verify());
    assert.equal(srvJev.health().state, "closed");
    assert.equal(srvJev.health().consecutiveFailures, 1);

    // 2nd failure -> open for 30s.
    await assert.rejects(() => srvJev.verify());
    assert.equal(srvJev.health().state, "open");
    assert.equal(srvJev.health().cooldownRemainingMs, 30_000);
    const countWhenOpened = srvCalls;

    // Skips fetch while open.
    await assert.rejects(() => srvJev.verify(), /circuit breaker is open/i);
    assert.equal(srvCalls, countWhenOpened);

    // Advance 30s -> half-open probe recovers and closes breaker.
    fakeNow += 30_000;
    assert.equal(srvJev.health().state, "half_open");
    healthy = true;
    const ok = await srvJev.verify();
    assert.equal(ok.model, "jev-latest");
    assert.equal(srvJev.health().state, "closed");
    assert.equal(srvJev.health().consecutiveFailures, 0);
  });
});
