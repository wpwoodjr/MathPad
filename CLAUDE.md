# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

MathPad is an algebraic equation solver web application, reimplemented from the original PalmOS app (1997-2000) by Rick Huebner. It solves systems of equations using Brent's root-finding method and supports 50+ built-in functions. (An optional Google Drive sync layer in `drive.js` provides cross-device sync — surfaced via the header Drive control, listed in the README features, and documented in help; not covered in the in-app tutorials.)

- **Web Application** (`docs/`) - Full-featured browser-based app, no build system
- **Legacy PalmOS** (`mathpad 1.5/`) - Original C source and utilities
- **Live site**: https://mathpad.hoodoop.com/ (custom domain; `wpwoodjr.github.io/MathPad/` 301-redirects here)

## Running and Testing

```bash
# Open directly in browser (no build step). From file://, solving falls back to
# synchronous (no Stop button) — browsers block the solve Web Worker from file://.
# Serve over http(s) for the worker: `python3 scripts/dev-server.py [port]` (serves docs/
# with Cache-Control: no-store — plain `python3 -m http.server` lets the browser keep
# stale copies of the worker's importScripts files, mixing old and new solve code)
open docs/index.html

# Check JavaScript syntax
node --check docs/js/ui.js
node --check docs/js/solve-runner.js
node --check docs/js/solve-worker.js
# etc.

# Run solver tests (31 tests: 30 fixtures + the given-output keepOutputLines check, one and two givens)
node tests/run-tests.js

# Run syntax highlighting tests (132 tests)
node tests/run-highlighting-tests.js

# Run variables-panel browser tests (21 scenarios: given outputs, multiple givens,
# ending display, undo/redo, retyping, clearing outputs, ⟲ on a given, entries
# after a failed solve, a failed solve that keeps a given not in the failing equation,
# goal seek, Tab vs. Enter, touch ⟲, panel entry vs. the debounced update,
# :> as an x~ seed, formula edits, Tab stops, entries surviving a stopped solve,
# pressing the panel right after a line-shifting formula edit, Clear, one-line textarea fields, a given's ⟲ pressed while a solve runs, failure colors: blank outputs red, a balance failure traced back to its known values). Starts its own server + headless Chromium with a fresh
# profile; needs Chromium/Chrome (CHROME=/path overrides), prints SKIP without one.
# Run after any panel change. -v lists every check.
node tests/run-panel-tests.js

# Run PWA / service-worker tests (13 checks: the real app served like GitHub Pages —
# max-age=600 + ETags — deploys on navigate/reload/new tab, 304s, manifest and
# installability, offline open and an offline solve in the worker). Needs Chromium.
# Run after any change to docs/sw.js, the manifest, or the files the app loads.
node tests/run-pwa-tests.js

# Generate expected test output
node tests/gen-expected.js TESTNAME
```

## Application Features

### UI Layout
- **Header**: Hamburger menu, title, action buttons (Solve, Clear, Undo ↶, Redo ↷), Drive controls, theme toggle, help (?), settings (⚙)
- **Sidebar**: Collapsible category groups with record list; special records (Constants ★, Functions ★) at top; Import/Export/Reset and Help/Theme buttons plus a "View on GitHub" link at bottom; resizable width with drag divider (persistent); scrolls to current record on selection
- **Editor area**: Tab bar for multiple open records; split-pane with variables panel (top, resizable) and formulas editor (bottom) with syntax highlighting.
- **Preview tabs** (VS Code-style): sidebar single-click opens a record in a single italicized preview slot — opening another preview replaces it (old editor destroyed). Preview is promoted to persistent on any record change (textarea edit via `record.text !== value` check in `editor.onChange`, title rename, details-panel field change) and on the deliberate **Solve/Clear** actions even when they produce no text change (`promotePreview(record.id)` at the top of `handleSolve`/`handleClearInput` — the same no-op-unless-preview helper rename and details edits use, so an already-solved solve or a nothing-to-clear still promotes). Preview tabs are excluded from `data.settings.openTabs` so they don't survive reload. Sidebar double-click promotes + renames; tab double-click promotes.
- **Details panel**: Record settings (category, decimal places, format, strip zeros, group digits, degrees mode)
- **Status bar**: Left shows per-record status; right shows Drive sync info (hidden below 768px, flashes on small screens)
- **Mobile responsive**: Hamburger sidebar at 768px, icons move to sidebar at 560px, cloud icon for Sign In at 480px, compact layout at 410px
- **Mobile keyboard**: Currently disabled (early return in VP resize handler) — browser handles keyboard natively. Infrastructure remains for panel-specific focusin guard, two-mode handling (small/tall screens), and `scrollIntoView`-based visual viewport reset. `_keyboardIsShowing` module-level flag guards divider save and window resize.

### Editor
- Syntax-highlighted formulas editor with line numbers
- Undo/redo stack with metadata caching (errors, highlights, status, modifiedAt restored on undo)
- Stack-top-is-current model: `setValue(text, undoable)` pushes or mutates top
- Global Ctrl+Z / Ctrl+Y keybindings routed to active editor
- Tab indent / Shift+Tab outdent / Ctrl+/ comment toggle, all undoable with cursor restoration
- `notifyChange(metadata, undoRedo, userInput, modifiedAt)` — listener receives `(value, metadata, undoRedo, userInput, modifiedAt)`. `userInput=true` only for direct typing/Tab/Ctrl+/ (not setValue).
- **Function-definition signature band**: `tokenizeMathPad` flags the `name(params)` signature of each parsed function definition (`fnDefSignature` set, `token.fnDef`), found as the first `name(` within the def's line range (so recursive calls, and equations/calls of the same `name(params) =` shape like a root-finding `f(x)=0`, are NOT flagged). Rendered with a subtle `--fn-def-bg` background (`.tok-fn-def`); inter-token gaps inside a signature are wrapped in the same class so the band stays continuous. Editor-only — deliberately NOT applied in the vars panel (its per-line tokenizing can't tell a definition from a call, and braced multi-line bodies merge into one row).
- **Clear-and-solve (`⟲`)**: a single undoable `setValue`. The vars panel builds the input-blanked text (`buildClearedText`) and passes it to `handleSolve` as `startText` (tokenized fresh); the editor keeps its current value until the solve writes the result, so a solve that restores the same value pushes no undo entry and one that changes it pushes exactly one — `setValue`'s own changed-check does the work. **Exception**: typing a value and then *immediately* pressing that field's `⟲` skips the blank and solves *with* your value (the touch-friendly "enter a value, tap ⟲" flow). Decided in the button's `pointerdown` (before the press moves focus): the row's field must still be focused and typed in since it got focus (`dataset.typed`, set on `input`, cleared on `focus`). No stored state — any other action in between (focus elsewhere, Escape, a solve) has already taken focus away.

### Variables Panel
- Displays parsed variable declarations with editable value fields — one-line `<textarea>`s (`rows=1`, `wrap=off`, styled like inputs), not `<input>`s, because Chrome on Android shows its autofill bar (passwords/cards/addresses) for text inputs even with `autocomplete="off"`; Enter is `preventDefault`ed (it solves/blurs), and the `input` handler flattens pasted line breaks to spaces
- Expression outputs use readonly `<input>` elements (selectable/copyable)
- **Editable outputs / given outputs**: see "Given outputs" below.
- Row types: declaration (name + input), expression output (label + readonly value), label (plain text), spacer
- `--Variables--` marker: only lines below it appear in the panel
- Variable name labels split into text + marker spans; names truncate with ellipsis on narrow panels while markers (`:`, `->`, etc.) stay visible
- Name widths re-aligned on window resize via `alignNameWidths()`
- Equation variable highlighting: green (balanced), orange (unbalanced), gray (in the failing equation but balanced in another one — probably fine; kept deliberately for balance failures too, the user's call: e.g. Retirement Calculator solved, then year1 entered → year1 orange, pv and yearlyPmtRate gray), red (error). An equation that doesn't balance is also **traced back to the known values**: the worked-out values in it are followed through the equations that balanced to the inputs/givens they came from, which turn gray (they balanced along the way — same reasoning) (`knownAtStart` + the trace in `solveEquations`' highlighting block; declared inputs given as expressions, `ratio<- 21/9`, count as known). E.g. ratio = h/w, d = sqrt(w*w + h*h), area = h*w with ratio, d and a given area: area orange, ratio and d gray, h and w (worked out) uncolored — also as blank `h<-`/`w<-` inputs, in the failing equation or not: a value the solve worked out was calculated, so it isn't one to change. The verify pass sees those inputs filled in, so `solveRecordTwoPass` hands it pass 1's worked-out names (`context.workedOutBefore`) — only when pass 1 failed too: if pass 1 balanced, the verify failure is rounding of the written-back values (`a<- 1.414` written as 1 at places 0), and those are colored as before. A heuristic: the solver doesn't record which equation set a value, so it follows every balanced equation sharing a worked-out value. Plain outputs never get equation status (see Given outputs)
- Tab / Shift+Tab cycle through the Tab stops (`tabStopFilter`): input fields and given outputs, skipping outputs that aren't givens (results); a record with no input fields (all-output Conversions) tabs through its outputs; a lone stop keeps focus. The stops are decided after the Tab's blur commits (so an output just typed into counts as a given, and givens an edit just ended don't); the field order is captured before it. Escape reverts; flash animation on value changes
- After a solve, `updateVariableRow` refreshes a focused field only if it's untouched (value still equals its `originalValue`) — e.g. the field Tab moved to while the solve ran — so it never shows, and then commits, a stale pre-solve value; a field being typed in is left alone.
- **Pending formula-edit update vs. panel use**: formula typing schedules a debounced (500ms) panel update (`scheduleVarsUpdate` → `_runVarsWork`: `updateFromText` + `clearErrors`). The panel flushes it (`flushPendingVarsUpdates`) on `pointerdown` (capture, before the press moves focus) and `focusin`; if the flush rebuilt the pressed row (a line-shifting formula edit — rows are keyed by line), a mouse/pen press is finished on the replacement under the pointer at `pointerup` (focus the field / click the ⟲; touch needs nothing — its compatibility mouse events land on the replacement), so it can't land mid-entry and wipe values/givens entered just after a formula edit; and `_runVarsWork` reads the editor's current text rather than the text captured at schedule time (`updateFromText` parses against the editor's current tokens).
- Edit tracking (`hasClearedInput`, plus `enteredOutputs` — see Given outputs) is reset by `clearLastEdited()` when a solve **starts** (in `handleSolve`, not when the result lands) and on Clear, so edits made while a solve runs survive for the next one.
- **Editing a value commits to the formula text on every blur (`handleValueChange`), but auto-solves only on Enter** (a `_solveOnBlur` flag set by the Enter handler). **Tab only moves** between fields (commit + focus next, never solves — so entering several values with Tab doesn't run a failing solve per field); clicking elsewhere commits without solving; Escape reverts without solving. Blur commits only a value the user actually changed (vs. the `dataset.originalValue` captured on focus) or an output retyped into a given. Enter solves only when **something changed in the panel since the last solve** (`changedSinceSolve`: set by any `handleValueChange` commit and by an edit that ended the givens; reset by `clearLastEdited()` at solve start, Clear, undo/redo) — in the field being left or an earlier one, so h Tab w Tab Enter-on-untouched-area solves. With nothing changed Enter does nothing (no wasted solves, and an all-outputs Conversions record isn't wiped by a no-givens solve). Formula edits don't count — use Solve/Ctrl+Enter (deliberately: a formula edit ends the givens, so an Enter-solve after it would wipe an all-output record). Clicking Solve/Clear/`⟲` (mouse clicks, not Enter) won't fire a redundant quick-solve before the button's own action, so no separate double-solve guard is needed.
- Column-preserved comment spacing

### Given outputs (editable outputs)
Typing a value into an output field makes it a **given**: the next solve keeps that value and treats the field like an input, so the other fields are derived from it. That's how the all-`->` Conversions records work (type one value, Enter), how `area = w*h` solves for whichever field isn't entered, and how goal seek works (enter an output, ⟲ an input). Nothing is stored in the text — givens are panel state, so a reload ends them.

**Which fields**
- Plain outputs (`->`, `->>`) are editable and can be givens.
- Persistent outputs (`:>`, `:>>`, `isPersistentOutput`) are editable but **never givens**: an entry just writes the value into the text, which the next solve's `x~` reads (resetting a counter, seeding a previous-value recall); the solve then recomputes the field. No ⟲, always output styling (`refreshGivenStyle` skips them), excluded from `enteredOutputs`/`solvedGivenNames`. Goal seek through a `:>` isn't offered — use `->`.
- Read-only: expression outputs, and an output of a name the record also declares as an input (anywhere, even above `--Variables--`) — it just displays that input (`info.displaysInput`, set in `updateFromText`; a change in it rebuilds the row).

**State**
- `enteredOutputs` (Set): outputs entered since the last solve. Entries accumulate (`handleValueChange` preserves the set across its `clearErrors()`); blanking an output removes it.
- `solveGivens` (Set): the givens of the last solve, set by `setErrors(errors, status, givens)` and cached in the solved state's undo metadata; `solvedGivenNames()` reads it.
- `givenOutputNames()` = solved givens ∪ `enteredOutputs`.
- `lastSolveFailed` (set by `setErrors`, so undo/redo restores it), `changedSinceSolve` (see Enter in Variables Panel), `_endingFor` (the field whose typing is showing the others ending).

**How a solve uses them**: `handleSolve` passes `getGivenOutputLines()` as `keepOutputLines` → `solveRecordTwoPass` → both `solveRecord` passes, which skip those lines in `clearVariables(..., 'solve', ...)` (their literals stay in context) **and flip their declarations to INPUT** (in `discoverVariables`, before its input-only checks: constant shadowing, duplicate inputs). So they join the solver's variable map and get solved/unsolved status like inputs; entering too many over-determines the record → a balance error, as with inputs. `handleSolve` snapshots `givenOutputNames()` as `solveGivens`; that snapshot — not the rows with status — is the next set of solved givens, whether the solve succeeded or failed (after a failure the status covers only the first failing equation's vars: with `x = sqrt(y)`, `v = x*y` and v entered, ⟲ on y fails on line 2, and v must stay a given). A later plain Solve keeps them. `setErrors` colors the givens' rows like inputs; a plain output gets no equation status (not in `variables`; never green — every solved output would be). A blank one is red anyway, via its own "Variable 'x' has no value to output" error, and its resting underline turns red with it (style.css).

**When givens end**
- **Any edit in a panel field after a successful solve**: a changed value, a blanked field, even the same value typed back (an unchanged-but-typed blur calls `clearErrors()`, keeping `enteredOutputs`, which are the new givens). Escape backs out. A value typed into an output starts a new set.
- **After a solve that reported errors, an entry keeps every given** — it's fixing the setup (wrong value → over-determined, missing one → unknowns), not starting over — and nothing is shown ending. Givens keep their givenness while there are errors.
- Formula typing ends them immediately (the typing path in ui.js calls `clearErrors()` when there are givens rather than waiting for the debounced vars update, so a quick Solve can't still keep them). So do Clear and reload.
- While a field is typed in, the solved givens other than that field are shown ending (`_endingFor`: plain output styling, ⟲ hidden, row class `given-ending` mutes the status-colored name); leaving the field ends them, Escape restores them.
- Accepted consequence: a "converter with a parameter" (`eur = usd*rate`) loses the given usd when rate is edited after a solve.

**Typing in an output field**
- **Retyping counts**: typing into an output makes it a given on blur even if the value is unchanged (`retypedOutput` in the blur handler) — a commit like a changed value, so Enter solves. Escape clears `dataset.typed`, so a reverted field doesn't become one.
- While a value is typed (not while blank), the field drops `variable-value-output` and the row gets `as-input` (input styling, green name); givens keep both. A given being blanked shows `given-ending` while focused, typed and blank.
- Plain output fields have class `variable-value-output`: borderless until hover/focus, with a faint underline at rest as the typeable cue (touch has no hover).

**The output ⟲**
- Shown while a value is typed in the field and while the field is a given (`refreshGivenStyle` toggles `variable-solve-btn-hidden`, `visibility:hidden` so the row doesn't shift); hidden otherwise.
- Works like an input's ⟲: right after typing, it solves *with* the value (the touch "solve from this value" button, same as Enter). On a given you haven't just typed in, it stops that field being a given and solves for it (e.g. after `h`, `w`, `area` over-determine `area = w*h`, area's ⟲ re-derives area); the other givens stay. If that solve still reports errors, the field stays a given with its newly solved value.
- Mechanics: the ⟲ passes the name as `solveFor` through `solveCallback` to `handleSolve`, which calls `dropGiven` after its running-solve guard (so a press while a solve runs drops nothing); `applySolveResult` adds it back to `solveGivens` if the solve failed and the field has a value. `dropGiven` + `_dropStatus` remove one given (from `solveGivens`) and its highlight, carrying the rest into `enteredOutputs` so the state's undo metadata records them. No text change is needed (un-kept outputs are cleared by the solve anyway), and no press-timing logic: a tap blurs the field first (on touch, at the compatibility mousedown after pointerup), that blur commits the value and makes the field a given, so the button is still there when the click lands.

**Undo/redo and solve lifecycle**
- A solved state restores its givens from cached `solveGivens`; an entry state from `enteredOutputs`, stored as an array in that state's undo metadata (the panel's `onValueChange` listener in ui.js stamps it with `setTopMetadata`; the undo path calls `setEnteredOutputs`). `clearLastEdited()` runs first on undo/redo so the state being left doesn't leak its entries.
- `clearLastEdited()` also resets `enteredOutputs` when a solve starts (after inputs are gathered); a solve that never applies (stopped, or `!out.ok`) puts them back, with `changedSinceSolve` (`restoreEdits` in `handleSolve`).

### Solving
- **Solve button** or Ctrl+Enter triggers `handleSolve()` (ui.js), which runs the solve through `SolveRunner` (see "Solve execution" below) — off the main thread when possible. The core entry is `solveRecord()` in solve-engine.js.
- Pipeline: discover variables → evaluate definitions → partition equations into independent components → solve each component (recursive backtracking) → merge → per-OUTPUT-with-limits re-solve → format output
- **Recursive backtracking solver** (`solveRecursive` in solve-engine.js): each depth runs `deterministicAdvance` ([1]-[4]: body defs, sub map, direct-eval, sweep subs), then `enumerateAlternatives` yields Kind 1/2/3 candidates. Backtracker snapshots state, applies a candidate, recurses. First balanced branch wins; otherwise `saveCandidate` keeps the most-progressed snapshot (compare-by-`context.variables.size` before snapshotting, so eager limit-rejection saves get replaced when subsequent branches bind more vars). `maxIterations = 50`.
- **Partitioning** (`solveEquationsByComponent`): splits equations into connected components by shared vars (transitively, including limit-expression refs and body-def RHS refs), runs `solveEquations` once per component with the shared `context`. Avoids the cartesian-product blow-up the backtracker would otherwise incur for independent contradictory sub-systems. Per-component calls pass `skipLimitValidation=true`; wrapper runs `validateLimits` once on the merged final context. Single-component records short-circuit to a direct call (no overhead).
- **OUTPUTs filtered from solver**: `buildVariablesMap` skips OUTPUT declarations — OUTPUT limits are display-only, handled by `resolveWithLimits` after the main solve.
- **Direct evaluation first**: fully-known substitutions (algebraic or definition) are evaluated directly in [3] before any Brent's; multiple alternates per variable trigger Kind 1 branching when ambiguous, NaN fallback when all alternates are NaN
- **Multi-sub derivation**: `deriveSubstitutions` (generator) yields every algebraically isolable variable per equation, both LHS and RHS directions. Cycles in the sub map are allowed; `substituteInAST`'s visited-set cycle guard ensures runtime termination
- **Subset-enumerated Kind 3**: `subCombinations` yields subsets in increasing size (0, 1, …, N), each with cartesian of per-key alternates. Smaller subsets tried first so cyclically-related sub pairs don't cancel via cycle-guard round-trips
- **Break-on-solve**: after a Kind 2/3 candidate applies, recursion re-runs `deterministicAdvance`, so definitions and direct-evals pick up the new value before further Brent's attempts
- **Body-def authority** (`context.firedBodyDefs`, `reportUnevaluableBodyDefs`): body defs (`:` declarations with a non-literal RHS) fire in phase [1] of each Advance pass when their RHS becomes evaluable. The solver isn't blocked from binding body-def-bound vars — direct-eval / Brent's may seed a value first; phase [1] then fires the body def and overrides the seeded value. Each def fires AT MOST ONCE per branch (apply-once via `context.firedBodyDefs`, snapshot/restored, automatically shared across components via the context). If a def never fires (RHS deps never bound, self-ref deadlock, etc.), `reportUnevaluableBodyDefs` emits a "Cannot evaluate" error — even when the solver bound the LHS to a value, so the body-def's failure isn't silent. **Known limitation**: solver-set vars derived from a value that a body def later overrides aren't invalidated, causing order-dependent staleness in patterns like `z: z+1` with `z = sqrt(x²+y²)` and a downstream `w = sqrt(z*z+...)`.
- **Always re-solve**: first pass skips tables; re-solve runs unconditionally and computes them. Re-solve also gives a second chance when the first solve filled in cleared variables but had balance errors. Same logic in `run-tests.js` and `gen-expected.js`.
- **A failed solve leaves the inputs it worked out blank** (end of `solveRecordTwoPass`): an input declaration that was blank in the starting text (`findBlankInputLines`, variables.js) and that's **implicated** in a failure in **both** passes — a worked-out value in the failing equation, or one the trace passed through (`failedVars`, recorded in `solveEquations`' highlighting block and returned by `solveRecord` before tables run) — is cleared again in the result. A worked-out input that isn't implicated keeps its value even in the same equation group (`z = c + 1` beside a failing `x*c = d`; edge-cases fixture). Written back, it would count as a supplied value next time — with ratio, d and a given area over-determining blank `h<-`/`w<-`, ⟲ on d would still fail against the pinned h and w. Not when pass 1 balanced (a verify failure then comes from rounding the written-back values — `a<- 1.414` written as 1 at places 0 — which stay visible). A stopgap until worked-out values get a notation in the text.
- **OUTPUT-with-limits re-solve** (`resolveWithLimits`): each OUTPUT declaration with limits runs its own re-solve after main solve. Fast path if main-solve value already in limits; slow path builds modifiedDecls (prepend INPUT+limits for target) and calls full `solveEquations`. Slow-path errors surface to the user; results stored under `__resolvevar_${lineIndex}` keys. When the slow-path's solve produces balance errors (e.g. Brent's finds a value via one equation that another equation rejects), the wrapper reframes them as `"Could not find a value for X in range [lo:hi] consistent with all equations"` — blames the limit constraint rather than the user's equations, since the main solve's success proves the equations are consistent without the limit.
- **Balance loop owns equation-level error reporting**: after `solveRecursive` returns, the balance loop iterates equations per component and produces all equation-line errors. Categories and behavior:
  - **Unknowns** (any vars not in `context.variables`): emits `"Line N: Unknown in equation: X"` (1 unknown) or `"Line N: Too many unknowns (X, Y)"` (≥2). Sets `firstFailedEq` for highlighting.
  - **Balance fails** (left ≠ right within tolerance, or NaN/Infinity mismatch): emits `"Line N: Equation doesn't balance: ..."`. Sets `firstFailedEq`.
  - **Exception during evaluation** (`"Unknown function: X"`, `"Maximum call stack size exceeded"`, etc.): emits `"Line N: <message>"` for *every* affected equation. Sets `firstFailedEq` only on first.
  - **Focus rule** applies to balance/unknowns failures (one error per component), NOT to evaluation exceptions (which are independent structural issues — every `modClose` reference, every wrong-arity call, etc. gets reported).
  - **Parse errors** for equations missing a side (`= expr` or bare `=`) reported up front as `"Line N: Equation missing left side"`. `expr =` is the PalmOS-legacy evaluate-LHS pattern (handled separately).
- **Under-determined detection**: a definition equation `x = a + b` with `b` unknown reports "Unknown in equation" symmetrically with `a + b = x`. `isDefinitionEquation` recognizes a bare-identifier on *either* side (LHS-first when both sides are bare), so `def.variable` is the bare side and `def.expressionAST` is the other side regardless of writing direction. `isSkippableDefEquation` (mid-recursion in Kind 2/Kind 3) skips a definition when its expression side is fully known (Kind 1 direct-eval will handle it) or its variable side is unbound (let substitutions propagate first) — keeps traces clean.
- **Slow-path noise filter**: `resolveWithLimits` strips `"Unknown in equation"` / `"Too many unknowns"` messages from the slow-path's internal `solveEquations` result before propagating. Those describe the slow-path's local view (target var forcibly unbound to be re-solved) and would mislead the user about the actual record state. Only the primary slow-path failure (Brent's no-root, limit rejection, "no consistent value") surfaces.
- **UI highlight layer is independent of error severity**: variables-panel.js no longer suppresses green/orange/partial when hard errors exist. The data layer drives colors honestly — vars in `equationVarStatus` get their status; vars whose declaration line appears in any error message get `has-error` (red) layered on top via the line-number regex.
- Results inserted back into text preserving comments and formatting
- Error reporting with line numbers shown in status bar (dedup by string)

### Solve execution: worker, fallback, Stop
- **`SolveRunner`** (`solve-runner.js`) owns *how* a solve runs; ui.js owns *what to do with inputs/results*. It runs the solve in a **Web Worker** (`solve-worker.js`) when possible — the main thread stays responsive and a long/runaway solve can be stopped by terminating the worker — and transparently **falls back to a synchronous solve** on the main thread when a worker isn't usable. It normalizes every outcome to one shape: `{ ok:true, text, solved, errors, equationVarStatus, tables }` | `{ ok:false, error }` | `null` (stopped), so `handleSolve` doesn't branch on worker-vs-sync.
- **Two-pass solve is shared**: `solveRecordTwoPass(text, record, parsedConstants, parsedFunctions, opts)` in solve-engine.js runs pass 1 (skip tables) → re-solve (compute tables, second chance for cleared vars) → re-append trace. It's the single copy called by the worker, `run-tests.js`, and `gen-expected.js` (previously three hand-kept copies). The worker's `onmessage` is a thin `solveRecordTwoPass → postMessage` shell; the runner injects it as the `syncSolve` callback for the fallback path.
- **`handleSolve` is async**: gather cloneable inputs → `if (runner.async) setSolveButtonMode('stop')` → `await runner.run(inputs)` → `applySolveResult` (the DOM tail — setValue, status, highlights, tables, cursor). `null` result ⇒ stopped, apply nothing. Callers are fire-and-forget.
- **Readiness gate** (the file:// fix): the worker posts `{ready:true}` after `importScripts` succeeds; a solve is routed to it only when ready. On `file://` the worker's load is blocked so it never becomes ready → the first solve goes straight to sync (no waiting on a doomed worker, no hang). `SolveRunner._spawn` also detects `location.protocol === 'file:'` up front and skips `new Worker()` entirely, so there's no `SecurityError`/`onerror` noise on load. A worker `onerror` (non-file:// failures — CSP, sandbox) marks it broken for the session and replays any in-flight solve synchronously.
- **Stop / cancellation** (Stop button, Escape, and `markDriveDirty` in drive.js on any record change): `stopSolve()` → `runner.stop()` (terminate + respawn, resolve the pending `run()` with `null`) and, **synchronously**, `setStatus('Solve stopped')`. That sync ordering is load-bearing: on a record switch, `openRecord` restores the destination record's status right after in the same tick, overwriting "Solve stopped" so the switch reads **silent**; `handleSolve`'s null continuation (a later microtask) touches nothing. `stopSolve` self-guards (no-op when idle). Fallback (sync) solves block the thread and have no Stop.

### Variable Limits
- **Limits are always linear**: `[50:0]` is auto-swapped to `[0:50]` — order doesn't matter. `°` on a declaration is display-only and does NOT affect search-range semantics. For wrap-through-0° search, write a linear range extending past M (e.g. `[327.8:365.5]`) — trig is periodic so Brent's evaluating 365° == evaluating 5°. Mod-aware solving semantics live entirely in `°=` equations.
- **Limit deferral**: when a limit expression depends on a not-yet-solved variable, the solve attempt returns `{ solved: false, limitsDeferred: true }` instead of running unconstrained. The iterative loop retries on subsequent passes.
- **End-of-solve validation**: catches undefined references in limit expressions even when the variable has a value (which would otherwise bypass the per-attempt check).

### Tables, Grids, and vectorDraw
- **`table("Title") = { body }`** — columnar output iterating 1+ variables over a range. Multiple iterators produce rows over the cartesian product (first declared = outermost loop, last declared = innermost). Iterator bounds are evaluated once up-front, so inner iterators can't depend on outer iterator values.
- **`tableGraph("Title") = { body }`** — like `table` but rendered as an SVG line graph. Column 0 is the X-axis; remaining columns are Y series. Multi-iterator grouping is opt-in: an inner iterator becomes a line-grouping variable only if it has a `iter->` output column. The column's label (e.g. `Y` in `Y y->`) is used in the legend (`Y = 1.0`). Without `y->`, the iterator just sweeps silently. Text output uses only the declared output columns.
- **`grid("Title") = { body }`** — 2D cell grid iterating 2+ variables
- **`vectorDraw("Title"; type[; fontSize]) = { body }`** — vector diagram with start/end pairs. `type` is required: `navigation` (0° = up, +° clockwise — bearings), `polar` (0° = right, +° counter-clockwise — math), or `cartesian` (raw x/y, no angle handling). For navigation/polar each pair is (direction, magnitude); for cartesian each pair is (x, y). The end pair is **relative displacement** for navigation/polar (added to the start) but **absolute destination** for cartesian (where the natural reading of `(x, y)` is a point, not a delta). Optional `fontSize` is the third argument.
- Body declarations: iterators (`x<- 0..10` or `x: 0..10..2`), unknowns (`z<-`), definitions (`v: 10`), outputs (`Label z->`)
- `..` range syntax (`DOT_DOT` token) for iterator bounds with optional step
- Tables/grids inherit outer equations when body has none; body equations override if present
- Each row/cell solved fresh using unified `solveEquations` pipeline
- Pre-solve context reset per row (user declarations only, no equation-computed intermediates)
- Per-cell error suppression (bad cells empty, good cells show values)
- Per-cell balance checking: equations containing unknowns verified after each solve (tables, grids, and vectorDraw)
- Unused variable warnings with actual line numbers
- Grid axes: iterator declaration order (first = rows, second = columns)
- Grid outputs: declaration order (first = row headers, second = col headers, third = cell value)
- Grid header values computed from output variable after solving (enables formatted headers like `hours@t->`)
- Grid hover: row + column + header highlighting
- Collapsible titles; optional font size parameter: `table("Title"; 12) = { ... }`
- **Graph hover crosshair** (`_renderGraph`): hovering a tableGraph/gridGraph shows a dashed crosshair tracking the pointer plus an `(x, y)` readout. The pointer is mapped screen→viewBox via `getScreenCTM().inverse()` (the SVG is CSS-scaled) then to data coords by inverting the `sx`/`sy` transforms; shown only inside the plot rect, the readout chip flips/clamps to stay in-bounds, and the crosshair `<g>` is `pointer-events:none`. The readout uses **~3 significant figures** (not the record's fixed `places`) — the value is rounded to 3 sig figs (so large values read `524000`, not `523847`), and the decimal count is chosen per number format (float by magnitude, sci fixed since the mantissa is `1.xx`, eng by the mantissa's 1–3 digit magnitude), routed through `formatVariableValue` so axis units (%, °, $) and grouping still apply.
- **vectorDraw legend mask**: the navigation compass rose is sized to the data radius and centered on the origin, so when the origin sits low it can spill past the plot bottom into the legend band; an opaque `var(--bg-secondary)` rect over the legend band (drawn after the rose/vectors, before the legend) hides the bleed-through.
- **Solve status indicator**: when table/grid/vectorDraw doesn't fully solve, shows "(n/m solved)" after title (85% font size, 70% opacity); hidden when everything solves. Tracks per-row (table), per-cell (grid), or per-unknown (vectorDraw) success.
- Table output text section (`"--- Table Outputs ---"`) appended for copy/export; includes vectorDraw blocks with per-vector header+value pairs
- All table result objects include `keyword` field for text output type prefix (e.g., `table "Title"`, `grid "Title"`, `vectordraw "Title"`)

### Number Formatting
- Decimal places, strip trailing zeros, comma grouping, scientific/engineering notation
- **Float keeps ≥ `places+1` significant figures for sub-1 values** (`formatNumber` default/float branch): a value `< 1` extends its decimal count to `effPlaces = places − ⌊log10|v|⌋` so it shows at least `places+1` sig figs, instead of being crushed by fixed decimal places (`0.0284` at places=3 would otherwise round to `0.028`, 2 sig figs). This keeps a small value precision-compatible with a larger *related* one under algebraic rearrangement (the scale-invariance sci has), so e.g. `liters = ml/1000` **and** the rearranged `l2*1000 = ml` both balance from the written-back values. At full precision (`->>`/`::`, internal `places=15`) this yields the full ~16 sig figs — identical to the sci mantissa, trailing FP digits included (the honest meaning of full precision).
- **Leading-zeros → scientific**: when a value has more leading zeros after the decimal than the record's `places`, it renders in scientific notation rather than a wall of zeros (`pi/1e14` → `3.14e-14`). Strict `>` (leading zeros `== places` stays decimal). The check is anchored on the record's *display* `places` even at full precision — threaded as the `displayPlaces` arg of `formatNumber`, set by `formatVariableValue` (variable values) and the expression-output path in `solve-engine.js` (`__exprout_` formatting) — so `->` and `->>` agree and the rule keys off the user's setting, not the internal 15.
- `$` suffix → money format ($1,234.56, always 2 decimals or `currencyPlaces[symbol]`). Configurable currency symbol per-record (`currencySymbol`); suffix currencies (`₽₸₼₾৳`) display the symbol after the number.
- `%` suffix → percent format (×100, follows record's places setting)
- `°` suffix → angular format (**mode-aware**): degrees mode displays mod 360 with `°` suffix; radians mode displays mod 2π without symbol. `formatDegrees(value, places, degreesMode)`.
- `@d` suffix → date format (locale-aware MM/DD/YYYY or DD/MM/YYYY); `@d->>` includes time
- `@t` suffix → duration format (H:MM:SS, or `Nd H:MM:SS` for ≥ 24h); `@t->>` includes fractional seconds. `parseDurationText` accepts the same forms (`H:MM:SS`, `H:MM`, plain hours, and `Nd H:MM:SS`).
- `@d:` and `@t:` parse date/duration text as input values
- Base notation: `#16` for hex, `#2` for binary, etc. (bases 2-36)
- Custom `toFixed()` avoids IEEE 754 midpoint rounding errors

### Date/Time
- Dates stored as epoch seconds (seconds since Jan 1, 1970 UTC)
- Locale-aware formatting: detects date field order (mdy/dmy/ymd) and separator via `Intl.DateTimeFormat`
- Input parsing accepts any separator (`-`, `/`, `.`) regardless of locale
- Built-in functions: `Now`, `Date(y;m;d;h;min;s)`, `Days(d1;d2)`, `Year`, `Month`, `Day`, `Weekday`, `Hour`, `Minute`, `Second`, `Hours`, `TimePart`
- `TimePart(d)` returns seconds since midnight (local time) — use with `@t` to display time-of-day
- Constants: `secsPerHour` (3600), `secsPerDay` (86400)

### Special Records
- **"Constants"** — variables available to all records
- **"Functions"** — user-defined functions: `f(x;y) = expr`
- **"Default Settings"** — template for new record settings

### Seeded categories & records
- Default category order (`createDefaultData` in storage.js): `Tutorial`, `Examples`, `Unfiled`, `Finance`, `Math`, `Medical`, `Science`, `Conversions`, `Reference`
- **Conversions** holds Length/Volume/Mass/Time conversion records whose fields are all `->` outputs (see Editable outputs / given outputs) — enter any one value and solve
- **Examples** holds standalone demo records: "Sample tables", "Sample tableGraphs", "Table inheritance" (shows a table inheriting the record's equation/inputs and overriding `rate`/`pmt` per row). The `Finance`/`Math`/etc. categories hold the "Example: …" worked records (Retirement, Loan, …)
- Seeded records (and changes to them) only apply to **new** data / after Reset or Import — existing localStorage isn't migrated
- **Seed ids**: `createDefaultData` stamps sequential `seed_N` ids (`seed_1`…`seed_n`) over the `generateId()` placeholders. User records keep `r_*` ids, so the prefixes never collide. Reset matches built-ins purely by the `seed_` prefix (not specific numbers), so adding/removing/reordering a seed needs no bookkeeping. The numbers aren't stable across app versions (reordering shifts them) — only cosmetic, affecting which record a preserved tab/selection reopens after a refresh.
- **Reset has two modes** (`resetDefaultRecords` in storage.js; `handleReset` in ui.js shows the Drive `showChoiceDialog`): *Refresh built-in records only* (default) replaces just the `seed_*` records (matched by id) with fresh copies and keeps the user's own records — **Constants/Functions/Default Settings are excluded** from the refresh since they hold user data (but a deleted one IS recreated) — preserving `settings` (selected record/tabs/width); *Reset everything* returns fresh `createDefaultData()`.

### PWA (installable, offline)
- `docs/manifest.json` (standalone, dark `background_color` `#1e1e1e`, `theme_color` `#252526`) with icons in `docs/icons/` — the PalmOS screenshot (`MathPad.png`) on the dark background; `icon-*` at 78% for "any", `icon-maskable-*` at 56% (inside the maskable safe zone), `apple-touch-icon.png`. Rendered with headless Chromium (no image library here): an HTML page with the image centered on `#1e1e1e`, `--screenshot` at `--window-size=N,N --force-device-scale-factor=1`.
- `docs/sw.js` (from the pwa skill's template; keeps its names `APP_SHELL`/`CACHE_VERSION`/`SLOW_MODE` so the skill's `test-sw.mjs` runs on it), registered from `app.js` on http(s) only with `updateViaCache: 'none'`. Same-origin GETs, including the solve worker and its `importScripts`; cross-origin (Google sign-in/Drive) passes through.
  - **Network first, past the host's cache**: `fetch(request, { cache: 'no-cache' })` (GitHub Pages sends `max-age=600`, which otherwise held a deploy back up to 10 minutes), and every response goes to the page marked `Cache-Control: no-cache` (`checkEachTime`) so a tab's in-memory copy can't run a new page with an old script on reload. Unchanged files cost a 304.
  - **Timeout**: a request with a cached copy waits `NETWORK_TIMEOUT` (3 s), then uses the cache; after a timeout, non-page requests come straight from the cache for `SLOW_MODE` (30 s), still refreshed in the background. Offline: the cache at once; navigations without a copy fall back to `./`. Pages are cached without their query string.
  - **Install**: precaches `APP_SHELL` with `cache: 'reload'` (straight from the server) via `addAll` — a missing file fails the install, so add new js/css files there and bump `CACHE_VERSION` (`mathpad-vN`) when the list changes; changed files don't need a bump.
  - Tested by `tests/run-pwa-tests.js` (the real app, served like GitHub Pages: deploy on navigate/reload/new tab, 304s, manifest + installability, offline open and an offline solve in the worker). The old plain-`fetch` worker failed its deploy checks (v1 after a deploy; new page + old script on reload).
- **Page height is `100%`, not `100dvh`** (`.app-container`, and the mobile sidebar drawer's `calc(100% - header)`): in an Android desktop-mode PWA window, the status bar was missing at launch until the window was resized — presumably Chrome sizing `dvh` from the wrong height there. The page never scrolls, so the mobile URL bar never hides and `dvh` gained nothing. A `ResizeObserver` on `#editor-container` (in ui.js, next to the window `resize` handler) also re-runs `restoreDividerHeight` when the editor area's height changes without a window resize.
- `<meta name="theme-color">` follows the app theme (`applyTheme` in theme.js sets the header's `--bg-secondary`: `#252526` dark / `#eff5e4` light).
- **No `viewport-fit=cover`** (tried and removed): in a Chrome tab (Chrome 135+) it extends the page under the Android gesture bar, and padding the status bar by `env(safe-area-inset-bottom)` made it too tall (user's call); the installed app ignores it anyway — Chrome paints the navigation-bar strip with the manifest `theme_color` (`#252526`, both themes), and there's no documented edge-to-edge opt-in for standalone PWAs. `html` keeps the app background (never the browser's white).
- **Foldable inner screen, Chrome tab**: the status bar sits under the taskbar. That's Chrome (Google Maps does the same); `env(safe-area-inset-bottom)` reports less than the taskbar height there, so padding by it only made the bar taller (tried, reverted). The installed app is inset correctly.
- **Tiny desktop layout after monitor → inner screen → outer screen** (Chrome tab and installed app): Chrome keeps laying the page out at the monitor's density (scale 0.45 = 1.32/2.925; 816px layout on a 444px screen), ignoring `minimum-scale`. A Chrome bug — example.com and a bare test page do it too, with every viewport-tag variant tried; monitor → outer directly is fine; a reload fixes it. Rewriting/pinning the viewport tag on resize didn't help (tried, reverted).

### Import/Export
- PalmOS-compatible text format with `~~~~~~~~~~~~~~~~~~~~~~~~~~~` record separator
- Import: `.txt` export files, or a MathPad `.json` data file (`importFromJson` in storage.js — the localStorage/Drive `{records,categories,settings}` shape; lets a user re-import a `MathPad.json` copied out of Drive, which the `drive.file` scope can't surface). `handleFileSelect` (ui.js) routes by extension/content; both paths REPLACE all records.
- Export: all records, with a format choice (`showChoiceDialog` in `handleExport`) — a `.json` data file (`JSON.stringify(cleanDataForSave(UI.data))`, the same shape `importFromJson` reads / Drive stores) or the legacy `.txt` text format (`exportToText`)

### Google Drive Integration
- OAuth via Google Identity Services (GIS); `drive.file` scope (per-file — the app only ever sees files it created)
- **Canonical single file** `MathPad.json` in a "MathPad" folder on Drive root. On sign-in, a fresh device auto-discovers and adopts it by name (`findCanonicalFile`/`adoptCanonicalFile`), so the same data follows the user across browsers/hosts. The chooser ("Open") and Save As are escape hatches for additional files.
- 15-second sync cycle: checks md5Checksum for conflicts; when Drive has a different version, a **labeled 3-button dialog** (`showChoiceDialog`) offers Load from Drive / Keep both (fork to a new file) / Keep mine (overwrite). Same dialog drives fresh-device adoption (`resolveSyncConflict`) and the trashed-file recovery (`resolveTrashedFile`).
- **Gesture-coupled token renewal**: GIS implicit-flow tokens (~1h, no refresh token) can only be renewed inside a user gesture — `ensureToken` is validate-only (never popups); `maybeRenewToken` (on document pointerdown/keydown) renews near expiry. Brief GIS popup flash ~hourly is the tradeoff.
- Dirty flag tracking (`localOnly` param avoids spurious syncing); a `dirtySeq` counter guards against an in-flight save clearing a newer edit's dirty flag (data-loss race).
- **Trashed-file recovery**: deleting the file in the Drive UI only trashes it (still reachable by id); detected via the `trashed` metadata flag, the user is asked to recreate / save to a new file / stop syncing and sign out.
- Token persistence across refreshes; graceful degradation if Google scripts fail to load.

## Architecture

### Module Dependency Graph

```
app.js (entry point, ~170 lines)
  ↓
ui.js (main orchestration, ~2150 lines)
  ├→ storage.js (localStorage, import/export, tutorial + example records, ~3255 lines)
  ├→ drive.js (Google Drive cross-device sync — canonical file, gesture-renewed auth, conflict dialogs, ~1635 lines)
  ├→ editor.js (syntax highlighting editor, ~1350 lines)
  ├→ variables-panel.js (structured variable display, ~2885 lines)
  ├→ solve-runner.js (SolveRunner: worker/sync solve orchestration + Stop, ~145 lines)
  │     └→ solve-worker.js (Web Worker entry: importScripts the solve modules, runs solveRecordTwoPass off-thread)
  ├→ solve-engine.js (solving + table/grid eval, `solveRecordTwoPass`, ~2870 lines)
  │     ├→ solver.js (Brent's algorithm, ~700 lines)
  │     ├→ evaluator.js (expression eval, 50+ builtins, ~970 lines)
  │     └→ variables.js (variable parsing + table detection, ~1150 lines)
  ├→ parser.js (tokenizer & AST, ~1020 lines)
  ├→ line-parser.js (token-based line parsing, ~735 lines)
  └→ theme.js (light/dark toggle, ~120 lines)
```

Script load order in `index.html`: theme → parser → line-parser → evaluator → solver → variables → storage → drive → editor → variables-panel → solve-engine → solve-runner → ui → app. (`solve-worker.js` is not a `<script>` — it's loaded by `new Worker()`; inside the worker it `importScripts` parser…solve-engine.)

All modules use global scope (no ES modules, no build system). Test files use `require()` for Node.js compatibility.

### Key Modules

| File | Purpose |
|------|---------|
| `ui.js` | UI state, event handling, record management, sidebar/tabs/details rendering, `handleSolve()`/`applySolveResult()` |
| `solve-runner.js` | `SolveRunner` class — runs a solve in a Web Worker when possible, else synchronously; readiness gate, terminate-to-stop, error/`file://` fallback; normalizes outcomes to `{ok,…}` \| `null` |
| `solve-worker.js` | Web Worker entry — `importScripts` the solve modules, posts `{ready:true}`, runs `solveRecordTwoPass` on each message; not a page `<script>` |
| `solve-engine.js` | `solveRecord()` main entry, `solveRecordTwoPass()` (shared two-pass solve), equation solving orchestration, output formatting, table/grid evaluation (`evaluateTable`) |
| `solver.js` | Brent's root-finding algorithm, equation detection, substitution derivation (`deriveSubstitutions` generator, `tryIsolateVariables` generator, single-result wrappers for back-compat) |
| `evaluator.js` | Expression evaluation, 50+ built-in functions, `formatNumber()`, `checkBalance()` |
| `variables.js` | Variable declaration parsing, `parseAllVariables()`, `setVariableValue()`, `buildOutputLine()`, `findTableDefinitions()` |
| `parser.js` | Tokenizer (tokens have `.ws` whitespace, `.raw` error text), AST generation, `VarType`/`ClearBehavior` enums |
| `line-parser.js` | Token-based line parser for declarations and expression outputs, `LineParser`, `tokensToText()` |
| `storage.js` | localStorage persistence, `debouncedSave()`, `cancelPendingSave()`, import/export |
| `drive.js` | Google Drive auth (GIS), file CRUD, sync cycle, conflict detection, `DriveState` |
| `editor.js` | `SimpleEditor` class with syntax highlighting, undo/redo stack, `tokenizeMathPad()` |
| `variables-panel.js` | `VariablesPanel` class, structured variable display, value editing, equation highlights, table/grid rendering |
| `theme.js` | Light/dark theme detection, toggle, persistence (IIFE, ES2015-safe) |

### Data Structures

**Record** (stored in localStorage):
```javascript
{
  id: number, title: string, text: string, category: string,
  places: number,          // decimal precision (default 4, from the "Default Settings" record)
  stripZeros: boolean, groupDigits: boolean,
  format: 'float' | 'sci' | 'eng',
  degreesMode: boolean,    // false = radians
  shadowConstants: boolean,// parsed-and-ignored: documented intent was "output markers shadow reference constants when true", but no code currently reads this flag
  currencySymbol: string,  // currency symbol for $ format (default '$')
  created: number | null,  // Unix ms; sentinel default for legacy records
  modified: number | null  // Unix ms; null until first user edit (typing, rename, or settings change)
}
```

**Created/Modified tracking** (shown in details panel):
- `created` is set on `createRecord` and duplication; backfilled from sentinel `Date.UTC(2026, 3, 1, 3, 14, 15, 926)` (April 1, 2026 03:14:15.926 UTC) for legacy records via `backfillRecordTimestamps()` in `loadData`/`reloadUIWithData`/`handleImport`
- `modified` updates on user-initiated changes: direct textarea input (typing, Tab, Ctrl+/) via the `userInput` arg in `notifyChange`, **title rename** (`renameRecord`), and **details-panel field changes** (`updateRecordDetail` — category, places, format, stripZeros, groupDigits, degreesMode, currencySymbol). The latter two go through `bumpRecordModified()` which also refreshes the panel's "Modified" line in place. Solve, clear, vars-panel value edits, and other programmatic textarea changes do NOT update it.
- **Per-undo-state `modifiedAt`**: each undo state stores the modified time at push time. Editor tracks `lastUserEditAt`; programmatic pushes inherit unchanged. Undo/redo restores `record.modified` from the popped state, so undoing across a solve preserves the user's actual last-edit time.
- New records and duplicates start with `modified = null` (displays as "—")
- Persisted to localStorage and Drive via JSON; export/import as `Created = "ISO8601"; Modified = "ISO8601"` line

**Variable Declaration** (from `LineParser.parse()`):
```javascript
{
  kind: 'declaration' | 'expression-output',
  name: string, exprTokens: Token[],
  type: VarType,              // INPUT or OUTPUT
  clearBehavior: ClearBehavior, // NONE, ON_CLEAR, ON_SOLVE, ON_SOLVE_ONLY
  valueTokens: Token[], limits: { lowTokens, highTokens },
  base: number, fullPrecision: boolean,
  format: 'money' | 'percent' | null,
  marker: ':' | '<-' | '<<-' | '->' | '->>' | '::' | ':>' | ':>>',
  markerEndCol: number, comment: string | null, commentUnquoted: boolean,
  label: string              // prefix text before variable name
}
```

**DriveState** (in `drive.js`):
```javascript
{
  tokenClient, accessToken, tokenExpiry,
  userEmail, fileId, fileName, folderId,
  lastModifiedTime, lastModifiedBy, lastChecksum, declinedRemoteTime,
  driveDirty, dirtySeq, syncInProgress, syncTimer, statusInterval, ready
}
```

### Key Enums

**VarType** (`parser.js`): `INPUT` (`:`, `<-`, `<<-`, `::`), `OUTPUT` (`->`, `->>`, `:>`, `:>>`)

**ClearBehavior** (`parser.js`): `NONE` (`:`, `::`), `ON_CLEAR` (`<-`, `<<-`), `ON_SOLVE` (`->`, `->>`), `ON_SOLVE_ONLY` (`:>`, `:>>`)

**Marker precedence** (`line-parser.js`): `->>`, `:>>`, `<<-` (3) > `->`, `:>`, `<-` (2) > `::` (1) > `:` (0)

## Variable Syntax

| Pattern | Type | Behavior |
|---------|------|----------|
| `var: value` | INPUT | Persistent |
| `var<- value` | INPUT | Cleared on Clear button |
| `var<<- value` | INPUT | Full precision, cleared on Clear |
| `var:: value` | INPUT | Full precision, persistent |
| `var->` | OUTPUT | Cleared before solve |
| `var->>` | OUTPUT | Full precision, cleared before solve |
| `var:>` | OUTPUT | Persistent output (cleared before solve, NOT by Clear) |
| `var:>>` | OUTPUT | Persistent output, full precision |
| `var[lo:hi]:` | With limits | Constrain Brent's search range |
| `price$:` | Money format | `$` before marker = money format |
| `rate%: 7.5%` | Percentage | `%` before marker = percent (stored as 0.075) |
| `angle°: 400°` | Degrees | `°` before marker = degrees format (mod 360 on output); `400°` literal = 400 (no mod) |
| `when@d: 4/1/2026` | Date format | `@d` before marker = date (locale format); `@d->>` includes time |
| `dur@t: 1:30:00` | Duration format | `@t` before marker = duration H:MM:SS; `@t->>` includes fractional seconds |
| `a °= b` | Degree equality | Mod-aware equation operator (mod 360 or mod 2π per degreesMode) — top-level equation only, for balance checks and Brent's solving. Not a general expression operator. |
| `expr$->` | Expression output | Format expression result as money |
| `x: x` | Self-ref unknown | Shadow a constant `x` and keep it an equation-driven unknown that **re-resolves every solve** (never pinned). See "Self-referencing declarations" below. |
| `x~` | Pre-solve value | Strictly returns value before this solve started. **Inside a table/grid/vectorDraw body**, refers to the PREVIOUS ROW (preSolveValues is reset to prevValues each row; empty Map for row 0). |
| `x~?` | Existence check | 1 if x has a pre-solve value, 0 otherwise |
| `\expr\` | Inline eval (table/grid titles only) | Evaluates expression for display in title |

### Self-referencing declarations (`x: x`) — shadow a constant, stay equation-driven

`x: x` is the idiom for "make `x` a local unknown that the equations re-derive on **every** solve, never pinned." Useful when `x` is a global Constant but a particular record should solve for `x` instead of using the constant value. Three behaviors combine:

1. **Shadows the constant** — any INPUT declaration of a constant's name calls `shadowConstant` (`variables.js:270`, `!isOutput` gate), so the global value is gone for that record and `x` starts unbound.
2. **Never pins** — the RHS `x` is a non-literal expression, so `parseLiteralValue` returns null and the line becomes a **body definition**, not a fixed input. On write-back the solver preserves the source expression (`x: x` stays `x: x`) rather than serializing the computed value in.
3. **Re-resolves every solve** — with no baked-in value, each solve starts with `x` unbound and the equation re-derives it; the body def `x: x` then fires harmlessly (sets `x = x`, a no-op via `firedBodyDefs`).

Contrast with bare `x:` (empty slot): it also shadows the constant, but the solved value **is** written back (`x:` → `x: 5.00`), pinning it — subsequent solves treat it as a fixed input and a changed equation produces a balance error.

**Caveat**: `x: x` requires that something determines `x` on each solve. If a solve leaves `x` under-determined (no equation binds it), the self-referential body def can't evaluate and `reportUnevaluableBodyDefs` emits `Cannot evaluate "x" - Variable 'x' has no value`.

## Built-in Functions

**Math**: Abs, Sign, Int, Frac, Round, Floor, Ceil, Mod, Sqrt, Cbrt, Root, Exp, Ln, Log, Fact, Pi, Rand

**Trig** (degrees/radians mode): Sin, ASin, SinH, ASinH, Cos, ACos, CosH, ACosH, Tan, ATan, TanH, ATanH, Radians, Degrees

**Date/Time**: Now, Date(y;m;d;h;min;s), Days(d1;d2), Year, Month, Day, Weekday, Hour, Minute, Second, Hours, TimePart

**Control**: If(cond;then;else), Choose(n;v1;v2;...), Min, Max, Avg, Sum (variadic)

**Iteration**: Sum(expr; var; start; end), Prod(expr; var; start; end) — binding-variable forms

**Other**: isClose / modIsClose (balance tolerance checks; `modIsClose(a;b;n;places)` is mod-aware), Tau, Perigon, Places

**Shipped in default Functions record** (user-editable, not hardcoded): `pmt(pv;rate;n;fv)`, `compound(pv;rate;n)`, `ctof(c)`, `ftoc(f)`, `hypot(a;b)`, `disc(a;b;c)`. Available globally to every record unless the user edits/removes them.

## CSS Theming

- CSS custom properties for all colors, defined on `:root` (dark default) and `[data-theme="light"]`
- Syntax highlighting (lowercase `tok-<type>`): `.tok-number`, `.tok-comment`, `.tok-function`, `.tok-builtin`, `.tok-variable`, `.tok-variable-def`, `.tok-operator`, `.tok-paren`, `.tok-bracket`, `.tok-brace`, `.tok-punctuation`, `.tok-error`, `.tok-section-marker` (the `--Variables--` marker), `.tok-fn-def` (subtle `--fn-def-bg` background band on a function-definition signature — see Editor)
- Graph hover crosshair: `.graph-crosshair` (dashed lines), `.graph-crosshair-bg` / `.graph-crosshair-text` (the coordinate-readout chip)
- Variable states: `.has-solved` (green), `.has-unsolved` (orange), `.has-error` (red), `.has-partial` (muted — "passed an earlier equation but not this one")
- Key sizing vars: `--header-height: 48px`, `--sidebar-width: 220px`, `--tab-height: 35px`
- Responsive breakpoints: 768px (sidebar collapses, Drive status hidden), 560px (help/theme to sidebar), 480px (compact)

## Google Drive Integration

### Sync Architecture
```
User types → debouncedSave(500ms) → localStorage + markDriveDirty() (bumps dirtySeq)
                                          ↓
                             15-second timer checks flag
                                          ↓
              if dirty → pushLocalToDrive → driveSaveFile (clears dirty only if dirtySeq unchanged)

Sign in → adoptCanonicalFile (find MathPad.json by name) → resolveSyncConflict dialog
              ↓                                                ↓
         bind the file                          Load / Keep both / Keep mine
```

### Key Patterns
- `DriveState` + `DRIVE_KEYS` for localStorage persistence across refreshes
- `fileId`/`fileName`/`folderId` use protective write pattern (never removed by `saveDriveState`, only by `driveSignOut`)
- **`driveFetch(url, opts)`** is the one authenticated-fetch helper (injects the token, retries once on 401); `driveLoadFile`/`driveGetMetadata`/`driveListFiles`/folder ops all route through it
- **`ensureToken()` is validate-only** (never opens a popup — see gesture renewal above); `maybeRenewToken` is the only renewal path
- **`showChoiceDialog({title, message, options, dismissable})`** — promise-based labeled-button modal; `resolveSyncConflict` (adoption + newer-data) and `resolveTrashedFile` are built on it
- `CANONICAL_FILE_NAME` (`MathPad.json`); `ensureJsonExt` appends `.json` to user-entered names
- `applyDriveData(data)` is the consolidated load-from-Drive helper; `cancelPendingSave()` clears the debounce before `reloadUIWithData`

### Error / Edge Handling
- 401: `driveFetch` clears the token and retries once; if no valid token remains, the op fails and the UI shows "click to sync" (the next gesture renews)
- 404 on save: file permanently deleted → clear fileId, retry creates new file
- **Trashed** (soft-deleted in Drive UI): `driveSaveFile` requests the `trashed` field and self-heals by recreating; `runSyncCycle` routes to `resolveTrashedFile`
- **dirtySeq guard**: `pushLocalToDrive`/`flushDriveSync` clear the dirty flag only if no edit landed during the upload — otherwise the newer value is kept dirty and re-pushed
- **Save As to an existing name** offers to overwrite that file instead of creating a duplicate
- `flushDriveSync`: skips if `syncInProgress`; only called by `driveSignOut` (beforeunload saves to localStorage, not Drive)
- `driveSignOut`: async, awaits flush before revoking token

## Common Development Patterns

**Adding a built-in function**: Add to `builtins` object in `evaluator.js`

**Adding a variable type**:
1. Add to `VarType` enum in `parser.js`
2. Add marker token type and metadata in `parser.js` tokenizer
3. Handle in `line-parser.js` `LineParser` and `getMarkerString()`
4. Handle in `solveRecord()` if special behavior needed

**Modifying solving behavior**: Edit `solveRecord()` in `solve-engine.js`. The two-pass sequence (skip-tables → re-solve → re-append trace) lives once in `solveRecordTwoPass()` — change it there and the worker, `run-tests.js`, and `gen-expected.js` all follow (don't re-copy it). Execution (worker vs. sync, Stop) is in `SolveRunner` (`solve-runner.js`), not the solve code. `solveEquations(context, declarations, record, equations, bodyDefinitions)` takes equations and optional body definitions as parameters, enabling reuse by both the main solver and table/grid per-row evaluation. The recursive `solveRecursive` + `deterministicAdvance` + `enumerateAlternatives` structure handles body defs, substitutions, direct-eval, and Kind 1/2/3 branching within each level. Body definitions (`:` declarations with a non-literal RHS) are evaluated in phase [1] of each Advance pass with apply-once tracking via `context.firedBodyDefs`; the body def overrides any solver-set value when it fires. See "Body-def authority" above.

**Adding a table/grid/vectorDraw feature**: Table detection is in `findTableDefinitions()` (variables.js), evaluation in `evaluateTable()` (solve-engine.js), rendering in `setTableData()` / `_renderTable2()` (variables-panel.js), styling in style.css (`.mathpad-table`, `.mathpad-grid`)

**Algebraic substitution** (`deriveSubstitutions` in `solver.js`): Generator yielding every algebraically isolable unknown per equation, symmetric (both LHS-with-RHS-as-target and RHS-with-LHS-as-target). Uses `tryIsolateVariables` (generator) to peel off binary operations one level at a time via `invertOperation`, handling arbitrary-depth nesting (e.g., `a*b/D = C` → `a = C*D/b` AND `b = C*D/a`). Subsumes additive patterns (`var*B + C = D`), nested products/quotients, and `**` (power) inversion. `substituteInAST` recursively applies subs with a visited-set cycle guard so cyclically-related subs (e.g., `x → z/2` and `z → 2*x`) terminate safely at runtime.

**Kind 3 combo enumeration** (`subCombinations` in `solve-engine.js`): yields (subset × cartesian-of-alternates) combos in increasing subset size (0, 1, …, N). The backtracker's DFS tries smaller subsets first, so cyclically-related sub pairs don't cancel via the cycle guard's round-trip (width/height-style records still reduce to 1-unknown on size-1 combos). Full cartesian is last resort.

**Component partitioning** (`partitionEquationsByComponent` + `solveEquationsByComponent` in `solve-engine.js`): union-find over variable names; vars are unioned if they share an equation, a limit-expression reference, or a body-def RHS reference. Equations group by union representative. Wrapper runs `solveEquations` per component with the shared `context` and full declarations/body-defs (cross-component vars are inert). Per-component calls pass `skipLimitValidation=true`; `validateLimits` runs once at the wrapper after merging. Avoids backtracker cartesian-product blow-up on independent contradictory sub-systems.

**bestCandidate progress-wins** (`saveCandidate` in `solve-engine.js`): when the recursive backtracker can't find a balanced branch, it falls back to the most-progressed snapshot. The save check keeps the new snapshot only when it binds **more** vars than the saved one (`context.variables.size > bestCandidate.variables.size`), or binds the same count but scores higher on `naturalnessScore(context)` (the tie-breaker; the saved candidate stores its `naturalness`). This lets eager saves (from limit-rejection) get replaced when later branches bind more — or equally-many-but-more-naturally derived — vars. Without it, an early shallow save would lock in a partial state and end-of-solve validation could spuriously report "Variable X has no value" for limits referencing vars that deeper branches set.

**OUTPUT-with-limits re-solve** (`resolveWithLimits` in `solve-engine.js`): each OUTPUT declaration with limits runs its own re-solve after the main solve. Fast path uses the main-solve value if already in limits; slow path builds modifiedDecls (prepend INPUT+limits entry for the target), calls full `solveEquations`, and surfaces any balance/root errors to the user. Stored under `__resolvevar_${lineIndex}` keys; `formatOutput` reads them per-declaration.

**Debugging equations**: The solver logs substitutions and solving steps to console

## Legacy PalmOS Utilities

```bash
gcc -o mpexport "mathpad 1.5/MpExport.c"
gcc -o mpimport "mathpad 1.5/MpImport.c"
```

Text export format (compatible with web app import):
```
Category = "Finance"; Secret = 0
Places = 2; StripZeros = 1
equation text
~~~~~~~~~~~~~~~~~~~~~~~~~~~
```
