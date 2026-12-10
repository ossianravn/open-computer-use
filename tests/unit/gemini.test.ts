import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_CONFIG, loadConfig, updateGeminiSettings, updateJevSettings } from "../../src/config.ts";
import { resolveTarget, verifyOutcome } from "../../src/decisions.ts";
import { DEFAULT_GEMINI_MODEL, GeminiDecisions } from "../../src/gemini.ts";
import { createDecisionClient } from "../../src/providers.ts";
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
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  await withEnv({ GEMINI_API_KEY: "test-gemini-key", GOOGLE_API_KEY: undefined }, async () => {
    const client = new GeminiDecisions({ ...DEFAULT_CONFIG.gemini, enabled: true }, { fetchImpl: fakeFetch });
    const res = await resolveTarget(state, view, "keep my progress without sending", "click", client);
    assert.equal(res.decision, "pick");
    assert.equal(res.method, "gemini");
    assert.equal(res.candidate?.node.name, "Save draft");
    assert.equal(res.agree, true);
    assert.equal(res.confidence, 0.92);
    assert.equal(res.presence, 0.98);
    assert.equal(captured.length, 1);

    const req = captured[0]!;
    assert.equal(req.url, "https://generativelanguage.googleapis.com/v1beta/decisions");
    assert.equal(req.headers["x-goog-api-key"], "test-gemini-key");
    assert.equal(req.body.model, DEFAULT_GEMINI_MODEL);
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

test("GeminiDecisions confirms or blocks destructive picks based on Noul score", async () => {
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
