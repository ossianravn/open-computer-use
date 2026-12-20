# Decision targeting (Gemini Decision 2 & TypeSafe Jev)

Most of an agent's computer-use time goes into reading. To click "Save", it fetches a
tree that can run to thousands of tokens, finds the right line, and then makes another
call. A zero-output judgment model—either Google's **Gemini Decision 2**
(`gemini-decision-2`, default Gemini model; `gemini-decision-1` also supported) or
TypeSafe's [Jev](https://docs.typesafe.ai)—returns typed judgments with calibrated
probabilities in a few hundred milliseconds. open-cu uses it to resolve a description to
an element on the server side, so the agent can act in one call:

```text
click(app: "OCU Fixture", target: "the button that keeps my progress without sending anything",
      expect: "the status says the draft was saved")

Target "…" → 17 button Save draft (Gemini, confidence 1.00, presence 0.99, 168 ms).
Clicked 17 Save draft via UI Automation (invoke).
Changes (+ added, - removed, ~ changed):
~ 16 text Status: draft saved, ID: status
Expectation "the status says the draft was saved": likely met (Gemini p=0.98, 142 ms).
```

Decision targeting is optional and off by default. Without it, deterministic structured
`selector` queries and exact/lexical `target` name matching still work locally with zero
network traffic.

## Gemini Decision 2 highlights

`gemini-decision-2` (default when Gemini is enabled) upgrades decision targeting over
`gemini-decision-1`:

- **Full `[0, 1]` calibrated `noul` probabilities** (no `[0.01, 0.99]` clamping) and
  **spread-aware `score.confidence`** clustering (use `topLevelProbability(answer)` in
  `src/gemini.ts` when you need the single highest bin probability).
- **Optional multimodal visual perception (`gemini.visual`).** Off by default (`"off"`).
  When enabled (`"auto"` or `"always"`), open-cu attaches a window screenshot alongside
  the JSON state (with normalized candidate `bounds: [xPct, yPct, wPct, hPct]`) for
  empty-diff/unclear `expect` checks and ambiguous/unlabeled-icon candidate disambiguation.
  Image resolution is configurable (`low`, `medium` default, `high`, `ultra_high`).
- **Larger default shortlist.** Default `gemini.maxCandidates` is `200` (capped at `254`,
  the API's 255-option Choice limit including `none`).
- **Zero output tokens.** `$0.10 / 1M` input tokens, `$0` output, with a free tier in
  Google AI Studio.
- **Decision 1 compatibility.** Pin `gemini.model: "gemini-decision-1"` (or pass
  `--model gemini-decision-1` / `OCU_GEMINI_MODEL=gemini-decision-1`) at any time.

## Resolution pipeline

`resolveSelector` and `resolveTarget` in `src/decisions.ts` (backed by `src/targets.ts`,
`src/gemini.ts`, `src/jev.ts`, and `src/providers.ts`):

1. **Structured `selector` fast path (0 model calls).** When the caller passes
   `selector: { role, name, name_contains, automation_id, within, value, enabled }`,
   `resolveSelector` filters candidates deterministically against unified role aliases and
   the full ancestor chain (`within`), prefers enabled interactive controls on mutating
   actions, refuses silently acting on disabled controls, and enforces the destructive-verb
   guard.
2. **Candidates.** Lines of the current view (including inline links in text lines) that
   support the purpose (`click`, `set_value`, `scroll`, `type`, `secondary`, `find`). Each
   candidate carries its rendered line, up to three named ancestors as context, and a
   word position (`"bottom right"`). When Gemini visual mode attaches a screenshot, each
   candidate also includes normalized window-relative `bounds: [xPct, yPct, wPct, hPct]`.
3. **Role-aware exact name (0 model calls).** `parseExactTarget` recognizes leading
   (`"button Save"`) and trailing (`"Save button"`) role qualifiers. When a role is named,
   only matching roles qualify; enabled interactive controls beat passive static text; and
   disabled controls never silently execute on mutating actions.
4. **Validated `ResolutionCache` (0 ms repeat hits).** A bounded 256-entry LRU cache keyed
   by `(windowGeneration, purpose, normalizedTarget)` revalidates index existence, role,
   cleaned name, parent container, enabled state, and absence of newly added duplicate
   siblings/controls before reusing a previous model pick.
5. **Stratified `shortlist` + Decision model (Gemini or Jev).** When a window exceeds
   `maxCandidates` (default `200` for Gemini, `120` for Jev; hard cap `254`), `shortlist`
   prioritizes:
   - Tier 1: strong lexical hits (interactive before passive text);
   - Tier 2: enabled on-screen interactive controls;
   - Tier 3: remaining interactive controls;
   - Tier 4: remaining static text / off-screen nodes — always preserving tree order and
     reporting `coverage: { examined, total }`. If a truncated shortlist returns `absent`,
     the resolver performs one optional expansion pass over unseen candidates.

   Each call asks three questions over shared input in one forward pass:
   - `forward`: a Choice over element IDs in tree order, plus `none`;
   - `reverse`: the same Choice with element IDs reversed to eliminate position bias (for
     Gemini, which sorts Choice `criteria` keys in UTF-8 alphabetical order, keys are
     prefixed `c000_e12`, … so forward and reverse stay in strict opposite orders);
   - `present`: a Noul asking whether `elements` contains the described element.

   **Decision rule:**
   - Act only if both orders pick the same element, the weaker confidence is at least
     `minConfidence` (`0.5`), and presence is at least `minPresence` (`0.5`).
   - Both orders picking `none`, or presence below `minPresence / 2`, means `absent`.
   - Anything else is `ambiguous`; candidates are ranked by the average of the two
     distributions. With `gemini.visual: "auto"` or `"always"`, an ambiguous text-only pick
     can run one visual disambiguation pass with a window screenshot.
6. **Lexical fallback.** Used when decision models are off, unconfigured, rate-limited, or
   unreachable. Accepts only a strong match (`>= 4`) leading the runner-up by `1.6×`.
7. **Multilingual destructive check.** A pick whose name carries a destructive verb
   (English `delete`, `remove`, `send`, `submit`, `pay`, `buy`, `order`, `confirm`,
   `reset`, `sign out`, … plus Danish/German/French/Spanish equivalents such as `slet`,
   `fjern`, `betal`, `køb`, `löschen`, `entfernen`, `bezahlen`, `supprimer`, `eliminar`,
   `borrar`) that the target did not name requires a Noul confirmation (`>= destructiveThreshold`,
   default `0.8`):
   - `"wipe all the data"` → *Delete all data*: p = 0.92, allowed;
   - `"the button on the far right"` → *Delete all data*: p = 0.63, refused with candidates.

   Without a ready model, or if the check fails, the pick is downgraded to `ambiguous`.

When nothing qualifies, the tool fails with `target_ambiguous` or `target_not_found`,
lists the top candidates with their indices (and probabilities), and changes nothing.

## Resilience, budgets & failover

- **Transaction budget (`transactionBudgetMs`, default `8000` ms).** One deadline bounds
  target resolution, destructive confirmation, and `expect` verification inside a single
  tool call so a slow network response cannot stall a batch.
- **Per-provider circuit breaker (`ProviderHealth`).**
  - `401` / `403` auth errors open the circuit for 5 minutes (subsequent calls fall back
    locally in 0 ms).
  - `429` rate limits honor `Retry-After` (capped at 15–60 s).
  - Two consecutive `5xx` / timeout / network errors open for 30 s, then allow a single
    half-open probe.
  - HTTP `400` content-safety refusals (`safety`, `prohibited_content`, `blocklist`,
    `image_safety`, `content_blocked`) are per-payload refusals and **never** trip the
    outage circuit breaker.
- **Automatic failover (`FallbackDecisionClient`).** When both `gemini.enabled` and
  `jev.enabled` are true with ready keys, open-cu uses Gemini as primary and fails over
  transparently to Jev on outages, rate limits, or auth errors (stripping image blocks for
  text-only Jev).

## Outcome checks (`expect`)

When an action includes `expect` and a decision model is ready, open-cu sends the observed
diff (added, removed, and changed lines, capped at 60 each), new windows, and the focused
element, and asks one Noul: *"After `action`, do `changes` and `focused` show that
`expected` happened?"*

- `>= expectMetThreshold` (default `0.75`): `likely met`
- `<= expectNotMetThreshold` (default `0.25`): `likely NOT met`
- between thresholds: `unclear`

When **Gemini Decision 2** is active and `gemini.visual` is `"auto"` (and the AX diff is
empty or the text-only verdict is unclear) or `"always"`, open-cu attaches a fresh window
screenshot so visual-only changes (canvas updates, status icons, color states) can be
verified without an extra `get_app_state` round trip.

## Spot checks

| Case | Result |
|---|---|
| Paraphrase on a form: `"button that keeps my progress without sending anything"` | `Save draft`, p=1.00 |
| English targets on a Danish Calculator: `"the 7 key"`, `"multiply"`, `"the 6 key"`, `"equals"` | 4/4 correct, confidence 1.00; `expect: "the display shows 42"` → p=0.96 |
| Wikipedia (~150 candidates): `"link to the article about personal computers"` | `Personal computer`, p=0.94 |
| `"the colour of a clear sky"` (Blue vs. its list) | orders disagreed → refused safely |
| `"the button on the far right"` (*Delete all data*) | refused (p=0.63) |
| `"wipe all the data"` (*Delete all data*) | allowed (p=0.92) |

## Setup

### Option A: Google Gemini Decision 2 (`gemini-decision-2`, default)

1. **Get a key** in Google AI Studio at <https://aistudio.google.com/apikey>.
2. **Run setup** in your terminal:

   ```sh
   open-cu gemini setup
   ```

   This saves `GEMINI_API_KEY=...` atomically to `~/.open-cu/gemini.env` (mode `0600`),
   enables `gemini` (`gemini-decision-2`) in `~/.open-cu/config.json`, and verifies the key.
   Optional flags:
   - `--visual auto` (or `--visual always`) to opt into multimodal screenshots;
   - `--resolution low|medium|high|ultra_high` to tune image resolution (default `medium`);
   - `--model gemini-decision-1` to pin Decision 1 instead of Decision 2.

   You can also export `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) and enable Gemini with
   `open-cu gemini on`, `--gemini`, `OCU_GEMINI=1`, or `OCU_DECISIONS=gemini`.
3. **Check it.** `open-cu doctor` (or `open-cu gemini status`) prints the active model
   (`gemini-decision-2`), visual mode, and probe latency.

### Option B: TypeSafe Jev

1. **Get a key** at <https://console.typesafe.ai/keys>.
2. **Run setup** with `open-cu jev setup`, or set `TYPESAFE_API_KEY` (or reuse an existing
   JEV 9000 `.env` file via `open-cu jev on --env-file <path>`).
3. **Check it.** `open-cu doctor --jev` or `open-cu jev status` verifies the key and model.

Settings under `gemini` or `jev` in `~/.open-cu/config.json`:

| Setting | Default (`gemini` / `jev`) | Meaning |
|---|---|---|
| `model` | `gemini-decision-2` / `jev-latest` | Model ID (`gemini-decision-1` also supported for Gemini). |
| `minConfidence` | `0.5` | Weaker of the two Choice confidences needed to act. |
| `minPresence` | `0.5` | Probability that the element exists needed to act. |
| `maxCandidates` | `200` / `120` | Options per Choice pass (capped at `254`). |
| `timeoutMs` | `5000` / `4000` | Per-request timeout. |
| `destructiveThreshold` | `0.8` | Minimum Noul probability to approve a vague destructive pick. |
| `expectMetThreshold` | `0.75` | Minimum Noul probability for `expect` `"likely met"`. |
| `expectNotMetThreshold` | `0.25` | Maximum Noul probability for `expect` `"likely NOT met"`. |
| `transactionBudgetMs` | `8000` | Shared deadline per tool call. |
| `visual` *(Gemini only)* | `off` | `off` (text-only), `auto` (empty-diff/unclear `expect` & ambiguous picks), or `always`. |
| `imageResolution` *(Gemini only)* | `medium` | `low`, `medium`, `high`, or `ultra_high`. |

## Privacy and cost

- **Text-only by default:** when Gemini or Jev is enabled with default settings, only the
  app/window title, target text, and candidate element lines (role, name, value, states,
  context) are sent to `generativelanguage.googleapis.com` (Gemini) or `api.typesafe.ai`
  (Jev).
- **Screenshots are off by default (`gemini.visual: "off"`):** window screenshots are
  **never** sent to any model unless you explicitly opt into Gemini Decision 2 visual mode
  (`gemini.visual: "auto"` or `"always"`, `--visual auto|always`, or `OCU_GEMINI_VISUAL`).
  Screenshots are never sent to TypeSafe Jev.
- **When nothing is sent:** with both providers off, nothing leaves your computer.
  Structured `selector` queries, exact-name matches, and validated `ResolutionCache` hits
  also make zero network calls even when a provider is enabled.
- **Cost:** both APIs generate zero output tokens and bill only input tokens:
  - Gemini Decision 2 (`gemini-decision-2`): **$0.10 / 1M input tokens, $0 output** (free
    tier available in Google AI Studio).
  - TypeSafe Jev: about **$0.04 / 1M input tokens, $0 output**.
  A typical text lookup uses 1–8k input tokens—a fraction of a cent.
- **Logs:** SDK and helper diagnostics go to stderr only and never touch the MCP stdio stream.
