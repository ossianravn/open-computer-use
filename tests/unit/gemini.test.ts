import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_CONFIG, loadConfig, updateGeminiSettings, updateJevSettings } from "../../src/config.ts";
import {
  createDecisionBudget,
  ProviderCallError,
  resolveTarget,
  verifyOutcome,
} from "../../src/decisions.ts";
import {
  DEFAULT_GEMINI_MODEL,
  type GeminiContentBlock,
  GeminiDecisions,
  type GeminiScoreAnswer,
  topLevelProbability,
} from "../../src/gemini.ts";
import { createDecisionClient, createFallbackDecisionClient } from "../../src/providers.ts";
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

test("GeminiDecisions defaults to gemini-decision-2 and preserves explicit gemini-decision-1 pins", async () => {
  assert.equal(DEFAULT_GEMINI_MODEL, "gemini-decision-2");
  const modelsSeen: string[] = [];
  const fakeFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { model: string };
    modelsSeen.push(body.model);
    return new Response(
      JSON.stringify({ answers: { ok: { type: "noul", noul: 1, confidence: 1 } } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  await withEnv({ GEMINI_API_KEY: "test-key", GEMINI_DECISION_MODEL: undefined, OCU_GEMINI_MODEL: undefined }, async () => {
    const defaultClient = new GeminiDecisions({ ...DEFAULT_CONFIG.gemini, enabled: true }, { fetchImpl: fakeFetch });
    assert.equal(defaultClient.supportsVisual(), true);
    assert.equal(defaultClient.status().model, "gemini-decision-2");
    const v1 = await defaultClient.verify();
    assert.equal(v1.model, "gemini-decision-2");

    // Explicit settings.model pin.
    const pinnedSettings = new GeminiDecisions(
      { ...DEFAULT_CONFIG.gemini, enabled: true, model: "gemini-decision-1" },
      { fetchImpl: fakeFetch },
    );
    assert.equal(pinnedSettings.status().model, "gemini-decision-1");
    const v2 = await pinnedSettings.verify();
    assert.equal(v2.model, "gemini-decision-1");
  });

  // Explicit env var pin.
  await withEnv({ GEMINI_API_KEY: "test-key", GEMINI_DECISION_MODEL: "gemini-decision-1" }, async () => {
    const pinnedEnv = new GeminiDecisions({ ...DEFAULT_CONFIG.gemini, enabled: true }, { fetchImpl: fakeFetch });
    assert.equal(pinnedEnv.status().model, "gemini-decision-1");
    const v3 = await pinnedEnv.verify();
    assert.equal(v3.model, "gemini-decision-1");
  });

  // Explicit envFile pin.
  const dir = mkdtempSync(join(tmpdir(), "ocu-gemini-pin-"));
  const envFile = join(dir, "gemini.env");
  writeFileSync(envFile, "GEMINI_API_KEY=file-key\nGEMINI_DECISION_MODEL=gemini-decision-1\n");
  try {
    await withEnv({ GEMINI_API_KEY: undefined, GOOGLE_API_KEY: undefined, GEMINI_DECISION_MODEL: undefined }, async () => {
      const pinnedFile = new GeminiDecisions(
        { ...DEFAULT_CONFIG.gemini, enabled: true, envFile },
        { fetchImpl: fakeFetch },
      );
      assert.equal(pinnedFile.status().model, "gemini-decision-1");
      const v4 = await pinnedFile.verify();
      assert.equal(v4.model, "gemini-decision-1");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  assert.deepEqual(modelsSeen, ["gemini-decision-2", "gemini-decision-1", "gemini-decision-1", "gemini-decision-1"]);
});

test("GeminiDecisions sends v1beta/decisions request with opposite UTF-8 sorted orders and picks on agreement", async () => {
  const { state, view } = setup();
  const captured: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];

  const fakeFetch: typeof fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    captured.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body,
    });
    const questions = body.questions as Record<string, { criteria?: Record<string, string> }>;
    const fwdCriteria = questions.forward!.criteria!;
    const revCriteria = questions.reverse!.criteria!;
    // Find the option keys pointing to Save draft (e4 in helpers.ts form).
    const fwdKey = Object.entries(fwdCriteria).find(([, v]) => v === "e4")![0];
    const revKey = Object.entries(revCriteria).find(([, v]) => v === "e4")![0];
    return new Response(
      JSON.stringify({
        answers: {
          forward: { type: "choice", choice: fwdKey, confidence: 0.96, probabilities: { [fwdKey]: 0.96, none: 0.04 } },
          reverse: { type: "choice", choice: revKey, confidence: 0.92, probabilities: { [revKey]: 0.92, none: 0.08 } },
          present: { type: "noul", noul: 0.98, confidence: 0.98 },
        },
        usage: {
          total_input_tokens: 412,
          input_tokens_by_modality: [{ modality: "TEXT", tokens: 412 }],
          total_output_tokens: 0,
          total_tokens: 412,
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  await withEnv({ GEMINI_API_KEY: "test-gemini-key", GOOGLE_API_KEY: undefined }, async () => {
    let providerCalls = 0;
    const client = new GeminiDecisions({ ...DEFAULT_CONFIG.gemini, enabled: true }, { fetchImpl: fakeFetch });
    const res = await resolveTarget(state, view, "keep my progress without sending", "click", client, {
      onProviderCall: () => {
        providerCalls += 1;
      },
    });
    assert.equal(res.decision, "pick");
    assert.equal(res.method, "gemini");
    assert.equal(res.candidate?.node.name, "Save draft");
    assert.equal(res.agree, true);
    assert.equal(res.confidence, 0.92);
    assert.equal(res.presence, 0.98);
    assert.equal(res.usage?.totalInputTokens, 412);
    assert.equal(res.usage?.totalOutputTokens, 0);
    assert.deepEqual(res.usage?.inputTokensByModality, [{ modality: "TEXT", tokens: 412 }]);
    assert.equal(providerCalls, 1);
    assert.equal(captured.length, 1);

    const req = captured[0]!;
    assert.equal(req.url, "https://generativelanguage.googleapis.com/v1beta/decisions");
    assert.equal(req.headers["x-goog-api-key"], "test-gemini-key");
    assert.equal(req.body.model, "gemini-decision-2");
    assert.equal(typeof req.body.input, "string");

    // Verify UTF-8 alphabetical sort produces strictly reversed option orders and puts "none" last.
    const questions = req.body.questions as Record<string, { type: string; criteria: Record<string, string> }>;
    const fwdSorted = Object.keys(questions.forward!.criteria).sort();
    const revSorted = Object.keys(questions.reverse!.criteria).sort();
    assert.equal(fwdSorted.at(-1), "none");
    assert.equal(revSorted.at(-1), "none");
    const fwdIds = fwdSorted.slice(0, -1).map((k) => questions.forward!.criteria[k]);
    const revIds = revSorted.slice(0, -1).map((k) => questions.reverse!.criteria[k]);
    assert.deepEqual(revIds, [...fwdIds].reverse());

    // Verify Noul criteria field names match Gemini Decisions API schema.
    assert.equal(questions.present!.type, "noul");
    assert.ok(questions.present!.criteria.true_description);
    assert.ok(questions.present!.criteria.false_description);
  });
});

test("GeminiDecisions supports full [0, 1] Decision 2 noul bounds and topLevelProbability for scores", async () => {
  const { state, view } = setup();
  const noulValues = [0, 0.002, 0.998, 1];
  let idx = 0;

  const fakeFetch: typeof fetch = async () => {
    const val = noulValues[idx++]!;
    return new Response(
      JSON.stringify({ answers: { met: { type: "noul", noul: val, confidence: Math.max(val, 1 - val) } } }),
      { status: 200 },
    );
  };

  await withEnv({ GEMINI_API_KEY: "test-key" }, async () => {
    const client = new GeminiDecisions({ ...DEFAULT_CONFIG.gemini, enabled: true }, { fetchImpl: fakeFetch });
    for (const expected of noulValues) {
      const verdict = await verifyOutcome(client, state, "Clicked", "something happened", diffViews(view, view), undefined, []);
      assert.equal(verdict.probability, expected);
    }
  });

  // Decision 2 score confidence reflects spread-aware clustering; topLevelProbability returns max probability.
  const scoreAnswer: GeminiScoreAnswer = {
    type: "score",
    score: 2.1,
    legend: { "0": "poor", "1": "fair", "2": "good", "3": "excellent" },
    probabilities: { "0": 0.02, "1": 0.18, "2": 0.54, "3": 0.26 },
    confidence: 0.89,
  };
  assert.equal(topLevelProbability(scoreAnswer), 0.54);
  assert.equal(topLevelProbability({ ...scoreAnswer, probabilities: {} }), 0);
});

test("GeminiDecisions sends multimodal text+image blocks with newline separator, resolution, and candidate bounds", async () => {
  const { state, view } = setup();
  const payloads: Record<string, unknown>[] = [];

  const fakeFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    payloads.push(body);
    const questions = body.questions as Record<string, { criteria?: Record<string, string> }>;
    if (questions.met) {
      return new Response(
        JSON.stringify({
          answers: { met: { type: "noul", noul: 0.995, confidence: 0.995 } },
          usage: {
            total_input_tokens: 780,
            input_tokens_by_modality: [
              { modality: "TEXT", tokens: 220 },
              { modality: "IMAGE", tokens: 560 },
            ],
            total_output_tokens: 0,
            total_tokens: 780,
          },
        }),
        { status: 200 },
      );
    }
    const fwdKey = Object.entries(questions.forward!.criteria!).find(([, v]) => v === "e6")![0];
    const revKey = Object.entries(questions.reverse!.criteria!).find(([, v]) => v === "e6")![0];
    return new Response(
      JSON.stringify({
        answers: {
          forward: { type: "choice", choice: fwdKey, confidence: 0.97, probabilities: { [fwdKey]: 0.97 } },
          reverse: { type: "choice", choice: revKey, confidence: 0.95, probabilities: { [revKey]: 0.95 } },
          present: { type: "noul", noul: 0.998, confidence: 0.998 },
        },
        usage: {
          total_input_tokens: 1540,
          input_tokens_by_modality: [
            { modality: "TEXT", tokens: 420 },
            { modality: "IMAGE", tokens: 1120 },
          ],
          total_output_tokens: 0,
          total_tokens: 1540,
        },
      }),
      { status: 200 },
    );
  };

  await withEnv({ GEMINI_API_KEY: "test-key" }, async () => {
    const client = new GeminiDecisions(
      { ...DEFAULT_CONFIG.gemini, enabled: true, visual: "auto", imageResolution: "high" },
      { fetchImpl: fakeFetch },
    );

    // 1. Multimodal pickCandidate with normalized candidate bounds + data URL stripping.
    const res = await resolveTarget(state, view, "red danger delete button bottom right", "click", client, {
      image: { data: "data:image/jpeg;base64,/9j/4AAQSkZJRg==", mimeType: "image/jpeg", resolution: "ultra_high" },
    });
    assert.equal(res.decision, "pick");
    assert.equal(res.visual, true);
    assert.equal(res.candidate?.node.name, "Delete all data");
    assert.equal(res.usage?.totalInputTokens, 1540);

    const pickInput = payloads[0]!.input as GeminiContentBlock[];
    assert.ok(Array.isArray(pickInput));
    assert.equal(pickInput.length, 2);
    assert.equal(pickInput[0]!.type, "text");
    assert.ok((pickInput[0] as { text: string }).text.endsWith("\n"), "text block must end with newline separator");
    assert.deepEqual(pickInput[1], {
      type: "image",
      data: "/9j/4AAQSkZJRg==",
      mime_type: "image/jpeg",
      resolution: "ultra_high",
    });

    const parsedElements = JSON.parse((pickInput[0] as { text: string }).text) as {
      elements: { id: string; bounds?: [number, number, number, number] }[];
    };
    const deleteEntry = parsedElements.elements.find((e) => e.id === "e6");
    // Delete all data rect: { x: 700, y: 550, width: 80, height: 20 } inside 800x600 window.
    assert.deepEqual(deleteEntry?.bounds, [87.5, 91.7, 10, 3.3]);

    // 2. Multimodal verifyOutcome returning visual: true + default imageResolution from settings.
    const verdict = await verifyOutcome(
      client,
      state,
      "Clicked theme toggle",
      "page background turned dark",
      diffViews(view, view),
      undefined,
      [],
      { image: { data: "iVBORw0KGgo=", mimeType: "image/png" } },
    );
    assert.equal(verdict.visual, true);
    assert.equal(verdict.probability, 0.995);
    assert.equal(verdict.usage?.totalInputTokens, 780);

    const verifyInput = payloads[1]!.input as GeminiContentBlock[];
    assert.ok(Array.isArray(verifyInput));
    assert.equal(verifyInput[0]!.type, "text");
    assert.ok((verifyInput[0] as { text: string }).text.endsWith("\n"));
    assert.deepEqual(verifyInput[1], {
      type: "image",
      data: "iVBORw0KGgo=",
      mime_type: "image/png",
      resolution: "high",
    });
  });
});

test("GeminiDecisions parses HTTP 400 safety blocks cleanly and NEVER trips the circuit breaker", async () => {
  const { state, view } = setup();
  const codes = ["safety", "prohibited_content", "blocklist", "image_safety", "content_blocked"];
  let calls = 0;

  const fakeFetch: typeof fetch = async () => {
    const code = codes[calls % codes.length]!;
    calls++;
    return new Response(
      JSON.stringify({ error: { code, message: `Blocked by ${code}` } }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  };

  await withEnv({ GEMINI_API_KEY: "test-key" }, async () => {
    const client = new GeminiDecisions({ ...DEFAULT_CONFIG.gemini, enabled: true }, { fetchImpl: fakeFetch });
    for (const code of codes) {
      await assert.rejects(
        () => client.verify(),
        (err: unknown) => {
          assert.ok(err instanceof ProviderCallError);
          assert.equal(err.kind, "content_blocked");
          assert.equal(err.code, code);
          assert.equal(err.status, 400);
          return true;
        },
      );
      // Circuit must remain completely closed after every content safety 400!
      assert.equal(client.health().state, "closed");
      assert.equal(client.health().consecutiveFailures, 0);
    }
    assert.equal(calls, codes.length);

    // Inside resolveTarget, safety block falls back cleanly to lexical matching without opening circuit.
    const fallback = await resolveTarget(state, view, "draft save", "click", client);
    assert.equal(fallback.decision, "pick");
    assert.equal(fallback.method, "lexical");
    assert.match(fallback.reason ?? "", /blocked content/i);
    assert.equal(client.health().state, "closed");
  });
});

test("GeminiDecisions circuit breaker handles 401 (5m), 429 Retry-After cap (<=60s), and 2x 503 with half-open probe", async () => {
  let fakeNow = 1_000_000;

  await withEnv({ GEMINI_API_KEY: "test-key" }, async () => {
    // 1. 401 auth opens immediately for 5 min and skips 2nd fetch in 0 ms.
    let authCalls = 0;
    const authClient = new GeminiDecisions(
      { ...DEFAULT_CONFIG.gemini, enabled: true },
      {
        now: () => fakeNow,
        fetchImpl: async () => {
          authCalls++;
          return new Response(JSON.stringify({ error: { message: "API key invalid" } }), { status: 401 });
        },
      },
    );
    await assert.rejects(() => authClient.verify(), (err: unknown) => err instanceof ProviderCallError && err.kind === "auth");
    assert.equal(authCalls, 1);
    assert.equal(authClient.health().state, "open");
    assert.equal(authClient.health().cooldownRemainingMs, 300_000);

    // 2nd call skips fetch immediately.
    await assert.rejects(() => authClient.verify(), /circuit breaker is open/i);
    assert.equal(authCalls, 1);

    // 2. 429 Retry-After: 120s is capped to 60s; Retry-After: 5s uses 5s; absent uses 15s.
    let rlCalls = 0;
    const rlClient = new GeminiDecisions(
      { ...DEFAULT_CONFIG.gemini, enabled: true },
      {
        now: () => fakeNow,
        fetchImpl: async () => {
          rlCalls++;
          return new Response(JSON.stringify({ error: { message: "Rate limited" } }), {
            status: 429,
            headers: { "Retry-After": "120" },
          });
        },
      },
    );
    await assert.rejects(() => rlClient.verify(), (err: unknown) => err instanceof ProviderCallError && err.kind === "rate_limit");
    assert.equal(rlCalls, 1);
    assert.equal(rlClient.health().state, "open");
    assert.equal(rlClient.health().cooldownRemainingMs, 60_000);

    // Advance 60s -> half-open -> returns 429 with Retry-After: 5 -> opens for 5s.
    fakeNow += 60_000;
    assert.equal(rlClient.health().state, "half_open");
    const rlClient5 = new GeminiDecisions(
      { ...DEFAULT_CONFIG.gemini, enabled: true },
      {
        now: () => fakeNow,
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: { message: "Slow down" } }), {
            status: 429,
            headers: { "Retry-After": "5" },
          }),
      },
    );
    await assert.rejects(() => rlClient5.verify());
    assert.equal(rlClient5.health().cooldownRemainingMs, 5_000);

    const rlClientDefault = new GeminiDecisions(
      { ...DEFAULT_CONFIG.gemini, enabled: true },
      {
        now: () => fakeNow,
        fetchImpl: async () => new Response(JSON.stringify({ error: { message: "Quota" } }), { status: 429 }),
      },
    );
    await assert.rejects(() => rlClientDefault.verify());
    assert.equal(rlClientDefault.health().cooldownRemainingMs, 15_000);

    // 3. 2 consecutive 503 failures -> open for 30s -> half-open probe recovers on 200.
    let srvCalls = 0;
    let succeed = false;
    const srvClient = new GeminiDecisions(
      { ...DEFAULT_CONFIG.gemini, enabled: true, timeoutMs: 300 },
      {
        now: () => fakeNow,
        fetchImpl: async () => {
          srvCalls++;
          if (succeed) {
            return new Response(JSON.stringify({ answers: { ok: { type: "noul", noul: 0.99, confidence: 0.99 } } }), { status: 200 });
          }
          return new Response(JSON.stringify({ error: { message: "Unavailable" } }), { status: 503 });
        },
      },
    );
    // 1st failure -> still closed (consecutiveFailures = 1).
    await assert.rejects(() => srvClient.verify());
    assert.equal(srvClient.health().state, "closed");
    assert.equal(srvClient.health().consecutiveFailures, 1);

    // 2nd failure -> opens for 30s.
    await assert.rejects(() => srvClient.verify());
    assert.equal(srvClient.health().state, "open");
    assert.equal(srvClient.health().cooldownRemainingMs, 30_000);
    const callsWhenOpened = srvCalls;

    // Call during cooldown skips fetch completely.
    await assert.rejects(() => srvClient.verify(), /circuit breaker is open/i);
    assert.equal(srvCalls, callsWhenOpened);

    // Advance 30s -> half-open probe succeeds and closes circuit.
    fakeNow += 30_000;
    assert.equal(srvClient.health().state, "half_open");
    succeed = true;
    const ok = await srvClient.verify();
    assert.equal(ok.model, "gemini-decision-2");
    assert.equal(srvClient.health().state, "closed");
    assert.equal(srvClient.health().consecutiveFailures, 0);
  });
});

test("GeminiDecisions respects shared DecisionBudget deadlines and AbortSignal", async () => {
  await withEnv({ GEMINI_API_KEY: "test-key" }, async () => {
    let calls = 0;
    const client = new GeminiDecisions(
      { ...DEFAULT_CONFIG.gemini, enabled: true, timeoutMs: 5000 },
      {
        fetchImpl: async (_input, init) => {
          calls++;
          return new Promise<Response>((_resolve, reject) => {
            const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
            if (init?.signal?.aborted) return onAbort();
            init?.signal?.addEventListener("abort", onAbort, { once: true });
          });
        },
      },
    );

    // Already-expired budget skips fetch completely and does not trip circuit breaker.
    const expired = createDecisionBudget(0);
    await assert.rejects(
      () => client.verify({ deadlineMs: expired.deadlineMs - 10 }),
      (err: unknown) => err instanceof ProviderCallError && err.kind === "budget_exceeded",
    );
    assert.equal(calls, 0);
    assert.equal(client.health().state, "closed");

    // Active tight budget aborts in-flight fetch cleanly within ~100 ms.
    const started = Date.now();
    const tight = createDecisionBudget(60);
    await assert.rejects(
      () => client.verify({ deadlineMs: tight.deadlineMs }),
      (err: unknown) => err instanceof ProviderCallError && err.kind === "timeout",
    );
    assert.equal(calls, 1);
    assert.ok(Date.now() - started < 1000, "tight budget must not wait for 5s timeoutMs");

    // Caller AbortSignal cancels cleanly without tripping breaker.
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    await assert.rejects(
      () => client.verify({ signal: ac.signal }),
      (err: unknown) => err instanceof ProviderCallError && err.kind === "cancelled",
    );
    assert.equal(client.health().state, "closed");
  });
});

test("GeminiDecisions marks order disagreement as ambiguous and none as absent", async () => {
  const { state, view } = setup();
  let mode: "disagree" | "none" = "disagree";
  const fakeFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { questions: Record<string, { criteria: Record<string, string> }> };
    const fwdKeys = Object.keys(body.questions.forward!.criteria).filter((k) => k !== "none");
    const revKeys = Object.keys(body.questions.reverse!.criteria).filter((k) => k !== "none");
    if (mode === "disagree") {
      // Pick first element in each order (different elements).
      const f = fwdKeys[0]!;
      const r = revKeys[0]!;
      return new Response(
        JSON.stringify({
          answers: {
            forward: { type: "choice", choice: f, confidence: 0.8, probabilities: { [f]: 0.8 } },
            reverse: { type: "choice", choice: r, confidence: 0.8, probabilities: { [r]: 0.8 } },
            present: { type: "noul", noul: 0.9, confidence: 0.9 },
          },
        }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        answers: {
          forward: { type: "choice", choice: "none", confidence: 0.95, probabilities: { none: 0.95 } },
          reverse: { type: "choice", choice: "none", confidence: 0.95, probabilities: { none: 0.95 } },
          present: { type: "noul", noul: 0.05, confidence: 0.95 },
        },
      }),
      { status: 200 },
    );
  };

  await withEnv({ GEMINI_API_KEY: "test-key" }, async () => {
    const client = new GeminiDecisions({ ...DEFAULT_CONFIG.gemini, enabled: true }, { fetchImpl: fakeFetch });
    const disagreed = await resolveTarget(state, view, "some unclear control", "click", client);
    assert.equal(disagreed.decision, "ambiguous");
    assert.equal(disagreed.agree, false);
    assert.match(disagreed.reason ?? "", /order/);

    mode = "none";
    const absent = await resolveTarget(state, view, "nonexistent control", "click", client);
    assert.equal(absent.decision, "absent");
  });
});

test("GeminiDecisions confirms or blocks destructive picks using configurable destructiveThreshold", async () => {
  const { state, view } = setup();
  let confirmProb = 0.91;
  const fakeFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { questions: Record<string, { criteria?: Record<string, string> }> };
    if (body.questions.intended) {
      return new Response(
        JSON.stringify({ answers: { intended: { type: "noul", noul: confirmProb, confidence: confirmProb } } }),
        { status: 200 },
      );
    }
    const fwdKey = Object.entries(body.questions.forward!.criteria!).find(([, v]) => v === "e6")![0];
    const revKey = Object.entries(body.questions.reverse!.criteria!).find(([, v]) => v === "e6")![0];
    return new Response(
      JSON.stringify({
        answers: {
          forward: { type: "choice", choice: fwdKey, confidence: 0.95, probabilities: { [fwdKey]: 0.95 } },
          reverse: { type: "choice", choice: revKey, confidence: 0.95, probabilities: { [revKey]: 0.95 } },
          present: { type: "noul", noul: 0.96, confidence: 0.96 },
        },
      }),
      { status: 200 },
    );
  };

  await withEnv({ GEMINI_API_KEY: "test-key" }, async () => {
    const client = new GeminiDecisions({ ...DEFAULT_CONFIG.gemini, enabled: true }, { fetchImpl: fakeFetch });
    const allowed = await resolveTarget(state, view, "wipe everything permanently", "click", client);
    assert.equal(allowed.decision, "pick");
    assert.equal(allowed.candidate?.node.name, "Delete all data");
    assert.match(allowed.reason ?? "", /Gemini confirmed/);

    confirmProb = 0.42;
    const blocked = await resolveTarget(state, view, "the button on the far right", "click", client);
    assert.equal(blocked.decision, "ambiguous");
    assert.match(blocked.reason ?? "", /"delete".*Gemini p=0\.42/);

    // Custom strict threshold (0.95) blocks 0.91.
    confirmProb = 0.91;
    const strictClient = new GeminiDecisions(
      { ...DEFAULT_CONFIG.gemini, enabled: true, destructiveThreshold: 0.95 },
      { fetchImpl: fakeFetch },
    );
    const strictBlocked = await resolveTarget(state, view, "wipe everything permanently", "click", strictClient);
    assert.equal(strictBlocked.decision, "ambiguous");
  });
});

test("GeminiDecisions retries transient 503, falls back to lexical on failure, and verifies outcomes", async () => {
  const { state, view } = setup();
  let calls = 0;
  const retryingFetch: typeof fetch = async () => {
    calls++;
    if (calls === 1) return new Response(JSON.stringify({ error: { message: "Overloaded" } }), { status: 503 });
    return new Response(JSON.stringify({ answers: { ok: { type: "noul", noul: 0.99, confidence: 0.99 } } }), { status: 200 });
  };

  await withEnv({ GEMINI_API_KEY: "test-key" }, async () => {
    const client = new GeminiDecisions({ ...DEFAULT_CONFIG.gemini, enabled: true, timeoutMs: 3000 }, { fetchImpl: retryingFetch });
    const checked = await client.verify();
    assert.equal(calls, 2);
    assert.equal(checked.model, DEFAULT_GEMINI_MODEL);

    const failing = new GeminiDecisions(
      { ...DEFAULT_CONFIG.gemini, enabled: true },
      { fetchImpl: async () => new Response(JSON.stringify({ error: { message: "Invalid API key" } }), { status: 401 }) },
    );
    const fallback = await resolveTarget(state, view, "draft save", "click", failing);
    assert.equal(fallback.decision, "pick");
    assert.equal(fallback.method, "lexical");
    assert.match(fallback.reason ?? "", /Gemini was unavailable/);

    const verifier = new GeminiDecisions(
      { ...DEFAULT_CONFIG.gemini, enabled: true },
      {
        fetchImpl: async () =>
          new Response(JSON.stringify({ answers: { met: { type: "noul", noul: 0.94, confidence: 0.94 } } }), { status: 200 }),
      },
    );
    const verdict = await verifyOutcome(verifier, state, "Clicked Save draft", "status says draft saved", diffViews(view, view), undefined, []);
    assert.equal(verdict.provider, "gemini");
    assert.equal(verdict.label, "Gemini");
    assert.equal(verdict.probability, 0.94);
  });
});

test("createFallbackDecisionClient fails over from Gemini to Jev when primary hits outage", async () => {
  const { state, view } = setup();
  let geminiCalls = 0;
  let jevCalls = 0;

  await withEnv({ GEMINI_API_KEY: "g-key", TYPESAFE_API_KEY: "t-key" }, async () => {
    const cfg = {
      ...structuredClone(DEFAULT_CONFIG),
      gemini: { ...DEFAULT_CONFIG.gemini, enabled: true },
      jev: { ...DEFAULT_CONFIG.jev, enabled: true },
    };
    const client = createFallbackDecisionClient(cfg, {
      gemini: {
        fetchImpl: async () => {
          geminiCalls++;
          return new Response(JSON.stringify({ error: { message: "Unauthorized" } }), { status: 401 });
        },
      },
      jev: {
        fetchImpl: async () => {
          jevCalls++;
          return new Response(
            JSON.stringify({
              model: "jev-latest",
              answers: { met: { type: "noul", noul: 0.88 } },
              usage: { input_tokens: 50, output_tokens: 0 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    });
    assert.ok(client);
    const verdict = await verifyOutcome(
      client,
      state,
      "Clicked Save",
      "saved",
      diffViews(view, view),
      undefined,
      [],
      { image: { data: "AA==", mimeType: "image/jpeg" } },
    );
    assert.equal(verdict.provider, "jev");
    assert.equal(verdict.probability, 0.88);
    assert.equal(geminiCalls, 1);
    assert.equal(jevCalls, 1);

    // On the next call, Gemini's 401 circuit is open -> skips Gemini network call and goes directly to Jev!
    const verdict2 = await verifyOutcome(client, state, "Clicked Save", "saved", diffViews(view, view), undefined, []);
    assert.equal(verdict2.provider, "jev");
    assert.equal(geminiCalls, 1);
    assert.equal(jevCalls, 2);
  });
});

test("Gemini config, env file lookup, and mutual exclusion with Jev", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ocu-gemini-cfg-"));
  const cfgPath = join(dir, "config.json");
  const envFile = join(dir, "gemini.env");
  writeFileSync(envFile, "GEMINI_API_KEY=file-key-123\nGEMINI_DECISION_MODEL=gemini-decision-1\n");
  try {
    await withEnv(
      {
        OCU_CONFIG: cfgPath,
        GEMINI_API_KEY: undefined,
        GOOGLE_API_KEY: undefined,
        OCU_DECISIONS: undefined,
        OCU_GEMINI: undefined,
        OCU_JEV: undefined,
        OCU_ENV_FILE: undefined,
        OCU_GEMINI_ENV_FILE: undefined,
      },
      async () => {
        updateJevSettings({ enabled: true });
        assert.equal(loadConfig().jev.enabled, true);

        // Turning Gemini on disables Jev automatically.
        updateGeminiSettings({ enabled: true });
        const loaded = loadConfig();
        assert.equal(loaded.gemini.enabled, true);
        assert.equal(loaded.jev.enabled, false);

        // Automatically finds ~/.open-cu/gemini.env (configDir()/gemini.env) even without envFile set.
        const client = createDecisionClient(loaded);
        assert.equal(client?.provider, "gemini");
        assert.equal(client?.credentials().apiKey, "file-key-123");
        assert.equal(client?.isReady(), true);

        // OCU_DECISIONS=jev switches provider per-process.
        process.env.OCU_DECISIONS = "jev";
        const overridden = loadConfig();
        assert.equal(overridden.jev.enabled, true);
        assert.equal(overridden.gemini.enabled, false);
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
