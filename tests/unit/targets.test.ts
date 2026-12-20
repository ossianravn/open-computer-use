import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CONFIG } from "../../src/config.ts";
import {
  type DecisionClient,
  parseExactTarget,
  ResolutionCache,
  resolveSelector,
  shortlist,
} from "../../src/decisions.ts";
import { resolveTarget } from "../../src/jev.ts";
import { WindowState } from "../../src/state.ts";
import {
  candidatesFor,
  destructiveMismatch,
  isInteractiveNode,
  normalizedBounds,
  normalizeRole,
  ROLE_ALIASES,
} from "../../src/targets.ts";
import { buildView } from "../../src/view.ts";
import { form, snapshot, windowInfo } from "./helpers.ts";

function setup() {
  const state = new WindowState(windowInfo());
  state.update(snapshot(form()));
  return { state, view: buildView(state) };
}

test("an exact name (role word allowed) is picked without any model", async () => {
  const { state, view } = setup();
  const resolution = await resolveTarget(state, view, "Submit button", "click", undefined);
  assert.equal(resolution.decision, "pick");
  assert.equal(resolution.method, "exact");
  assert.equal(resolution.candidate?.node.name, "Submit");
});

test("a clear word match is picked lexically", async () => {
  const { state, view } = setup();
  const resolution = await resolveTarget(state, view, "draft save", "click", undefined);
  assert.equal(resolution.decision, "pick");
  assert.equal(resolution.method, "lexical");
  assert.equal(resolution.candidate?.node.name, "Save draft");
});

test("a vague description returns candidates instead of acting", async () => {
  const { state, view } = setup();
  const resolution = await resolveTarget(state, view, "button", "click", undefined);
  assert.equal(resolution.decision, "ambiguous");
  assert.ok(resolution.ranked.length >= 3);
});

test("set_value only considers settable elements", async () => {
  const { state, view } = setup();
  const resolution = await resolveTarget(state, view, "full name", "set_value", undefined);
  assert.equal(resolution.decision, "pick");
  assert.equal(resolution.candidate?.node.role, "Edit");
});

test("destructive picks need the agent to say the verb", async () => {
  const { state, view } = setup();
  const named = await resolveTarget(state, view, "delete all data", "click", undefined);
  assert.equal(named.decision, "pick");
  const vague = await resolveTarget(state, view, "all data", "click", undefined);
  assert.equal(vague.decision, "ambiguous");
  assert.match(vague.reason ?? "", /"delete"/);
});

test("nothing matching is reported as absent", async () => {
  const { state, view } = setup();
  const resolution = await resolveTarget(state, view, "zebra crossing", "click", undefined);
  assert.equal(resolution.decision, "absent");
});

test("single-digit targets match lexically and role words disambiguate exact names", async () => {
  const spec = form("Status: ready", [
    { role: "Button", name: "7", runtimeId: "42.70", actions: ["invoke"] },
    { role: "Button", name: "8", runtimeId: "42.71", actions: ["invoke"] },
    { role: "Text", name: "Apply", runtimeId: "42.72" },
    { role: "Button", name: "Apply", runtimeId: "42.73", actions: ["invoke"] },
    { role: "Edit", name: "", runtimeId: "42.74", actions: ["setValue"], focusable: true },
    { role: "Button", name: "Log out", runtimeId: "42.75", actions: ["invoke"] },
  ]);
  const state = new WindowState(windowInfo());
  state.update(snapshot(spec));
  const view = buildView(state);

  const digit = await resolveTarget(state, view, "the 7 button", "click", undefined);
  assert.equal(digit.decision, "pick");
  assert.equal(digit.candidate?.node.name, "7");

  const disambiguated = await resolveTarget(state, view, "Apply button", "click", undefined);
  assert.equal(disambiguated.decision, "pick");
  assert.equal(disambiguated.method, "exact");
  assert.equal(disambiguated.candidate?.node.role, "Button");

  // Empty/blank target must not accidentally exact-match an unnamed Edit control.
  const blank = await resolveTarget(state, view, "the  ", "set_value", undefined);
  assert.notEqual(blank.decision, "pick");

  // "logout" matches "Log out" without a false destructive mismatch.
  const logout = await resolveTarget(state, view, "logout", "click", undefined);
  assert.equal(logout.decision, "pick");
  assert.equal(logout.candidate?.node.name, "Log out");
});

// ---------------------------------------------------------------- OCU-006

test("OCU-006: wantedRoles always filters exact matches, leading/trailing roles work, interactive beats Text, disabled is guarded", async () => {
  assert.ok(ROLE_ALIASES.button?.includes("Button"));
  assert.deepEqual(normalizeRole("split button"), ["SplitButton"]);
  assert.deepEqual(normalizeRole("text_field"), ["Edit", "Document"]);
  assert.deepEqual(normalizeRole("ComboBox"), ["ComboBox"]);
  assert.deepEqual(parseExactTarget("Save button"), { name: "save", roles: ["Button", "SplitButton"] });
  assert.deepEqual(parseExactTarget("button Save"), { name: "save", roles: ["Button", "SplitButton"] });
  assert.deepEqual(parseExactTarget("the button 'Save'"), { name: "save", roles: ["Button", "SplitButton"] });
  assert.deepEqual(parseExactTarget("button Edit"), { name: "edit", roles: ["Button", "SplitButton"] });
  assert.deepEqual(parseExactTarget("Edit button"), { name: "edit", roles: ["Button", "SplitButton"] });

  const spec = {
    role: "Window",
    name: "Fixture",
    runtimeId: "1.1",
    children: [
      { role: "Text", name: "Save", runtimeId: "1.2" },
      { role: "Button", name: "Save file", runtimeId: "1.3", actions: ["invoke"] as const },
      { role: "Text", name: "Confirm", runtimeId: "1.4" },
      { role: "Button", name: "Confirm", runtimeId: "1.5", actions: ["invoke"] as const },
      { role: "Button", name: "Export", runtimeId: "1.6", actions: ["invoke"] as const, enabled: false },
      { role: "Slider", name: "Volume", runtimeId: "1.7", actions: ["setValue"] as const, focusable: true },
      { role: "Edit", name: "Email", runtimeId: "1.8", actions: ["setValue"] as const, focusable: true },
      { role: "Button", name: "Edit profile", runtimeId: "1.9", actions: ["invoke"] as const },
      { role: "Button", name: "Slet konto", runtimeId: "1.10", actions: ["invoke"] as const },
      { role: "Button", name: "Löschen", runtimeId: "1.11", actions: ["invoke"] as const },
      { role: "Button", name: "Supprimer", runtimeId: "1.12", actions: ["invoke"] as const },
      { role: "Button", name: "Eliminar", runtimeId: "1.13", actions: ["invoke"] as const },
      { role: "Button", name: "Køb nu", runtimeId: "1.14", actions: ["invoke"] as const },
    ],
  };
  const state = new WindowState(windowInfo());
  state.update(snapshot(spec as never));
  const view = buildView(state);

  // 1. "Save button" MUST NOT exact-match unique static Text "Save" when Button "Save file" exists!
  const saveBtn = await resolveTarget(state, view, "Save button", "click", undefined);
  assert.notEqual(saveBtn.candidate?.node.role, "Text");
  assert.equal(saveBtn.decision, "pick");
  assert.equal(saveBtn.candidate?.node.name, "Save file");

  // 2. Leading role qualifier "button Confirm" picks Button "Confirm".
  const leading = await resolveTarget(state, view, "button Confirm", "click", undefined);
  assert.equal(leading.decision, "pick");
  assert.equal(leading.method, "exact");
  assert.equal(leading.candidate?.node.role, "Button");

  // 3. Plain "Confirm" on mutating click prefers interactive Button over static Text.
  const plainConfirm = await resolveTarget(state, view, "Confirm", "click", undefined);
  assert.equal(plainConfirm.decision, "pick");
  assert.equal(plainConfirm.candidate?.node.role, "Button");

  // 4. Disabled exact match is NOT clicked on mutating purpose, but IS found on purpose="find".
  const disabledClick = await resolveTarget(state, view, "Export button", "click", undefined);
  assert.equal(disabledClick.decision, "ambiguous");
  assert.match(disabledClick.reason ?? "", /disabled/i);

  const disabledFind = await resolveTarget(state, view, "Export button", "find", undefined);
  assert.equal(disabledFind.decision, "pick");
  assert.equal(disabledFind.candidate?.node.name, "Export");

  // 5. Additional unified role aliases: slider, input, and unstripped "Edit profile".
  const slider = await resolveTarget(state, view, "Volume slider", "click", undefined);
  assert.equal(slider.decision, "pick");
  assert.equal(slider.candidate?.node.role, "Slider");

  const email = await resolveTarget(state, view, "Email input", "set_value", undefined);
  assert.equal(email.decision, "pick");
  assert.equal(email.candidate?.node.role, "Edit");

  const editProfile = await resolveTarget(state, view, "Edit profile", "click", undefined);
  assert.equal(editProfile.decision, "pick");
  assert.equal(editProfile.candidate?.node.name, "Edit profile");

  // 6. Multilingual destructive verbs guarded when omitted and allowed when named.
  for (const [nodeName, expectedVerb] of [
    ["Slet konto", "slet"],
    ["Löschen", "löschen"],
    ["Supprimer", "supprimer"],
    ["Eliminar", "eliminar"],
    ["Køb nu", "køb"],
  ] as const) {
    const node = state.nodes.find((n) => n.name === nodeName)!;
    assert.equal(destructiveMismatch("the primary button", node), expectedVerb);
    assert.equal(destructiveMismatch(nodeName, node), undefined);
  }

  // 7. isInteractiveNode and normalizedBounds sanity checks.
  const textNode = state.nodes.find((n) => n.name === "Save" && n.role === "Text")!;
  const buttonNode = state.nodes.find((n) => n.name === "Save file")!;
  assert.equal(isInteractiveNode(textNode), false);
  assert.equal(isInteractiveNode(buttonNode), true);
  assert.deepEqual(normalizedBounds(buttonNode, state), [1.3, 1.7, 6.3, 3.3]);
});

// ---------------------------------------------------------------- OCU-019

test("OCU-019: resolveSelector supports role, name, name_contains, automation_id, deep within (>3 levels), value, enabled & destructive guard", () => {
  const spec = {
    role: "Window",
    name: "Settings App",
    runtimeId: "s.1",
    children: [
      {
        role: "Group",
        name: "Account Settings",
        runtimeId: "s.2",
        children: [
          {
            role: "Group",
            name: "Security",
            runtimeId: "s.3",
            children: [
              {
                role: "Group",
                name: "Sessions",
                runtimeId: "s.4",
                children: [
                  {
                    role: "Group",
                    name: "Active Devices",
                    runtimeId: "s.5",
                    children: [
                      { role: "Button", name: "Revoke", runtimeId: "s.6", actions: ["invoke"] as const },
                    ],
                  },
                ],
              },
            ],
          },
          {
            role: "Group",
            name: "Danger Zone",
            runtimeId: "s.7",
            children: [
              { role: "Button", name: "Delete all data", runtimeId: "s.8", actions: ["invoke"] as const, automationId: "dangerDelete" },
            ],
          },
        ],
      },
      {
        role: "Group",
        name: "Billing",
        runtimeId: "s.9",
        children: [
          { role: "Button", name: "Revoke", runtimeId: "s.10", actions: ["invoke"] as const },
          { role: "Edit", name: "Primary Email", value: "alice@example.com", runtimeId: "s.11", actions: ["setValue"] as const, focusable: true, automationId: "billingEmail" },
          { role: "Edit", name: "Backup Email", value: "bob@example.com", runtimeId: "s.12", actions: ["setValue"] as const, focusable: true },
          { role: "Button", name: "Archive", runtimeId: "s.13", actions: ["invoke"] as const, enabled: false },
          { role: "Text", name: "Save", runtimeId: "s.14" },
          { role: "Button", name: "Save", runtimeId: "s.15", actions: ["invoke"] as const },
        ],
      },
    ],
  };
  const state = new WindowState(windowInfo({ title: "Settings App" }));
  state.update(snapshot(spec as never));
  const view = buildView(state);

  // 1. Deep `within` (>3 ancestor levels: Button -> Active Devices -> Sessions -> Security -> Account Settings).
  const deepWithin = resolveSelector(state, view, { role: "button", name: "Revoke", within: "Account Settings" }, "click");
  assert.equal(deepWithin.decision, "pick");
  assert.equal(deepWithin.method, "exact");
  assert.equal(deepWithin.candidate?.node.runtimeId, "s.6");

  // Multi-segment `within` path.
  const pathWithin = resolveSelector(state, view, { role: "button", name: "Revoke", within: "Account Settings > Security > Active Devices" }, "click");
  assert.equal(pathWithin.decision, "pick");
  assert.equal(pathWithin.candidate?.node.runtimeId, "s.6");

  // 2. Ambiguous selector returns both matches cleanly.
  const ambig = resolveSelector(state, view, { role: "button", name: "Revoke" }, "click");
  assert.equal(ambig.decision, "ambiguous");
  assert.equal(ambig.ranked.length, 2);

  // 3. automation_id match.
  const byId = resolveSelector(state, view, { automation_id: "billingEmail" }, "set_value");
  assert.equal(byId.decision, "pick");
  assert.equal(byId.candidate?.node.name, "Primary Email");

  // 4. name_contains + value disambiguation.
  const byContainsVal = resolveSelector(state, view, { role: "text field", name_contains: "Email", value: "bob@example.com" }, "set_value");
  assert.equal(byContainsVal.decision, "pick");
  assert.equal(byContainsVal.candidate?.node.name, "Backup Email");

  // 5. Interactive beats static Text when role is omitted.
  const interactiveWins = resolveSelector(state, view, { name: "Save" }, "click");
  assert.equal(interactiveWins.decision, "pick");
  assert.equal(interactiveWins.candidate?.node.role, "Button");

  // 6. Disabled control blocked on mutating click, allowed on find.
  const disabledClick = resolveSelector(state, view, { role: "button", name: "Archive" }, "click");
  assert.equal(disabledClick.decision, "ambiguous");
  assert.match(disabledClick.reason ?? "", /disabled/i);

  const disabledFind = resolveSelector(state, view, { role: "button", name: "Archive", enabled: false }, "find");
  assert.equal(disabledFind.decision, "pick");
  assert.equal(disabledFind.candidate?.node.name, "Archive");

  // 7. Destructive guard when selector.name omits destructive verb vs allowed when named.
  const guarded = resolveSelector(state, view, { role: "button", within: "Danger Zone" }, "click");
  assert.equal(guarded.decision, "ambiguous");
  assert.match(guarded.reason ?? "", /"delete"/);

  const explicitDelete = resolveSelector(state, view, { role: "button", name: "Delete all data" }, "click");
  assert.equal(explicitDelete.decision, "pick");
  assert.equal(explicitDelete.candidate?.node.name, "Delete all data");

  // 8. Empty selector returns absent with helpful reason.
  const empty = resolveSelector(state, view, {}, "click");
  assert.equal(empty.decision, "absent");
});

// ---------------------------------------------------------------- OCU-020

test("OCU-020: stratified shortlist includes localized Danish button past 250 Text nodes, expands once on absent, and discloses coverage", async () => {
  const children: Record<string, unknown>[] = [];
  for (let i = 0; i < 250; i++) {
    // Realistic non-mergeable static Text items (each carrying its own meaningful automationId).
    children.push({
      role: "Text",
      name: `Paragraph line ${i}`,
      automationId: `settings_section_label_${i}`,
      runtimeId: `t.${i}`,
    });
  }
  children.push({ role: "Button", name: "Indstillinger", runtimeId: "b.danish", actions: ["invoke"] });
  // Add 15 more buttons so we can also test expansion slice with a small maxCandidates.
  for (let i = 0; i < 15; i++) {
    children.push({ role: "Button", name: `Handling ${i}`, runtimeId: `b.extra.${i}`, actions: ["invoke"] });
  }

  const state = new WindowState(windowInfo({ title: "Dansk App" }));
  state.update(snapshot({ role: "Window", name: "Dansk App", runtimeId: "w.1", children } as never));
  const view = buildView(state);

  // 1. Stratified shortlist with cap 120 MUST include Danish "Indstillinger" despite 250 preceding Text nodes
  // (even when the English target "Settings" gives Indstillinger lexical=0 while Text nodes match "settings"!).
  const all = candidatesFor(state, view, "Settings", "click");
  assert.ok(all.length > 250, `expected >250 candidates, got ${all.length}`);
  const sliced = shortlist(all, 120, "click");
  assert.equal(sliced.length, 120);
  assert.ok(sliced.some((c) => c.node.name === "Indstillinger"), "interactive Danish button must not be drowned by 250 Text nodes");
  // Verify tree order is preserved.
  for (let i = 1; i < sliced.length; i++) {
    assert.ok(sliced[i]!.node.index > sliced[i - 1]!.node.index, "shortlist must preserve tree order");
  }

  // 2. Expansion slice on absent + coverage disclosure when truncated.
  const slicesSeen: string[][] = [];
  let mode: "find_in_second" | "always_absent" = "find_in_second";
  const fakeClient: DecisionClient = {
    provider: "gemini",
    label: "Gemini",
    settings: { ...DEFAULT_CONFIG.gemini, enabled: true, maxCandidates: 10 },
    credentials: () => ({ apiKey: "k" }),
    status: () => ({ provider: "gemini", label: "Gemini", enabled: true, ready: true, model: "gemini-decision-2" }),
    health: () => ({ state: "closed", consecutiveFailures: 0, cooldownRemainingMs: 0 }),
    supportsVisual: () => true,
    isReady: () => true,
    verify: async () => ({ model: "gemini-decision-2", ms: 1 }),
    confirmDestructive: async () => 0.9,
    verifyOutcome: async () => ({ probability: 0.9, ms: 1, provider: "gemini", label: "Gemini" }),
    pickCandidate: async (_state, _target, _purpose, candidates) => {
      slicesSeen.push(candidates.map((c) => c.node.name ?? ""));
      const target = candidates.find((c) => c.node.name === "Handling 12");
      if (mode === "find_in_second" && target) {
        return {
          decision: "pick",
          candidate: target,
          method: "gemini",
          ranked: [{ candidate: target, probability: 0.95 }],
          confidence: 0.95,
          presence: 0.98,
          agree: true,
        };
      }
      return {
        decision: "absent",
        method: "gemini",
        ranked: [],
        confidence: 0.95,
        presence: 0.02,
        agree: true,
        reason: "Gemini found no element matching the description (presence 0.02).",
      };
    },
  };

  // First slice (10 buttons) doesn't have "Handling 12"; automatic expansion slice (next 6 buttons) finds it!
  const foundExpanded = await resolveTarget(state, view, "twelfth Danish action", "click", fakeClient);
  assert.equal(foundExpanded.decision, "pick");
  assert.equal(foundExpanded.candidate?.node.name, "Handling 12");
  assert.equal(slicesSeen.length, 2);
  assert.equal(foundExpanded.coverage?.examined, 16);
  assert.equal(foundExpanded.coverage?.total, all.length);

  // When still absent after expansion, coverage is disclosed in reason.
  slicesSeen.length = 0;
  mode = "always_absent";
  const notFound = await resolveTarget(state, view, "nonexistent widget", "click", fakeClient);
  assert.equal(notFound.decision, "absent");
  assert.equal(slicesSeen.length, 2);
  assert.equal(notFound.coverage?.examined, 16);
  assert.equal(notFound.coverage?.total, all.length);
  assert.match(notFound.reason ?? "", new RegExp(`Examined 16 of ${all.length}`));
});

test("OCU-020: ResolutionCache hits in 0 ms on unchanged tree and invalidates on rename, disable, or new duplicate sibling", async () => {
  let providerCalls = 0;
  const fakeClient: DecisionClient = {
    provider: "gemini",
    label: "Gemini",
    settings: { ...DEFAULT_CONFIG.gemini, enabled: true },
    credentials: () => ({ apiKey: "k" }),
    status: () => ({ provider: "gemini", label: "Gemini", enabled: true, ready: true, model: "gemini-decision-2" }),
    health: () => ({ state: "closed", consecutiveFailures: 0, cooldownRemainingMs: 0 }),
    supportsVisual: () => true,
    isReady: () => true,
    verify: async () => ({ model: "gemini-decision-2", ms: 1 }),
    confirmDestructive: async () => 0.9,
    verifyOutcome: async () => ({ probability: 0.9, ms: 1, provider: "gemini", label: "Gemini" }),
    pickCandidate: async (_state, _target, _purpose, candidates) => {
      providerCalls++;
      const picked = candidates.find((c) => c.node.runtimeId === "42.5") ?? candidates[0]!;
      return {
        decision: "pick",
        candidate: picked,
        method: "gemini",
        ranked: [{ candidate: picked, probability: 0.94 }],
        confidence: 0.94,
        presence: 0.97,
        agree: true,
      };
    },
  };

  const cache = new ResolutionCache(256);
  const state = new WindowState(windowInfo());
  state.update(snapshot(form()));
  let view = buildView(state);

  // 1st resolution calls provider and caches pick.
  const first = await resolveTarget(state, view, "keep my progress", "click", fakeClient, { cache });
  assert.equal(first.decision, "pick");
  assert.equal(first.candidate?.node.name, "Save draft");
  assert.equal(first.cached, undefined);
  assert.equal(providerCalls, 1);
  assert.equal(cache.size, 1);

  // 2nd resolution hits cache with ZERO provider calls!
  const second = await resolveTarget(state, view, "  keep   my progress ", "click", fakeClient, { cache });
  assert.equal(second.decision, "pick");
  assert.equal(second.candidate?.node.name, "Save draft");
  assert.equal(second.cached, true);
  assert.equal(providerCalls, 1);

  // 3. Adding a new duplicate sibling with identical role+name MUST invalidate cache!
  const withDup = form("Status: ready");
  (withDup.children![2] as { children: unknown[] }).children.push({
    role: "Button",
    name: "Save draft",
    runtimeId: "42.999",
    actions: ["invoke"],
  });
  state.update(snapshot(withDup as never, 2));
  view = buildView(state);

  const afterDup = await resolveTarget(state, view, "keep my progress", "click", fakeClient, { cache });
  assert.equal(afterDup.cached, undefined);
  assert.equal(providerCalls, 2);

  // 4. Disabling the cached node MUST invalidate cache for mutating click!
  const disabledSpec = form("Status: ready");
  (disabledSpec.children![2] as { children: Record<string, unknown>[] }).children[0]!.enabled = false;
  state.update(snapshot(disabledSpec as never, 3));
  view = buildView(state);

  const afterDisable = await resolveTarget(state, view, "keep my progress", "click", fakeClient, { cache });
  assert.equal(afterDisable.cached, undefined);
  assert.equal(providerCalls, 3);

  // 5. Renaming the cached node MUST invalidate cache!
  const renamedSpec = form("Status: ready");
  (renamedSpec.children![2] as { children: Record<string, unknown>[] }).children[0]!.name = "Keep copy";
  state.update(snapshot(renamedSpec as never, 4));
  view = buildView(state);

  const afterRename = await resolveTarget(state, view, "keep my progress", "click", fakeClient, { cache });
  assert.equal(afterRename.cached, undefined);
  assert.equal(providerCalls, 4);

  // 6. LRU cap eviction works cleanly.
  const tinyCache = new ResolutionCache(2);
  state.update(snapshot(form(), 5));
  view = buildView(state);
  await resolveTarget(state, view, "target one", "click", fakeClient, { cache: tinyCache });
  await resolveTarget(state, view, "target two", "click", fakeClient, { cache: tinyCache });
  await resolveTarget(state, view, "target three", "click", fakeClient, { cache: tinyCache });
  assert.equal(tinyCache.size, 2);
});
