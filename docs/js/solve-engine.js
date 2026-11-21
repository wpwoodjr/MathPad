/**
 * MathPad Solve Engine - Main solving orchestration
 * Extracted from ui.js for better separation of concerns
 */

/**
 * Build the solver's variables map from the declarations array. Contains
 * only INPUT declarations (OUTPUTs are display instructions, not solver
 * constraints — handled separately by resolveWithLimits and formatOutput).
 * First-wins on duplicate INPUT names.
 */
function buildVariablesMap(declarations) {
    const map = new Map();
    for (const info of declarations) {
        if (info.declaration.type === VarType.OUTPUT) continue;
        if (!map.has(info.name)) {
            map.set(info.name, info);
        }
    }
    return map;
}

// findVariablesInAST is provided by solver.js (loaded earlier in index.html;
// re-exported via tests/run-tests.js for Node) — no local copy needed here.

/**
 * Pre-parse equation ASTs onto equation objects (call once, reuse everywhere)
 */
function preParseEquations(equations) {
    for (const eq of equations) {
        if (eq.leftAST !== undefined) continue; // already parsed
        try {
            eq.leftAST = eq.leftText ? parseExpression(eq.leftText) : null;
            eq.rightAST = eq.rightText ? parseExpression(eq.rightText) : null;
            if (eq.leftAST && eq.rightAST) {
                eq.allVars = new Set([
                    ...findVariablesInAST(eq.leftAST),
                    ...findVariablesInAST(eq.rightAST)
                ]);
            } else {
                eq.allVars = new Set();
            }
            // Precompute the "natural" definition shape (bare-variable LHS,
            // e.g. `b = speed`) once. Used by the saveCandidate naturalness
            // tiebreaker; null for relational equations like a/sin(A)=b/sin(B).
            eq.definition = isDefinitionEquation(eq.leftText, eq.rightText, eq.leftAST, eq.rightAST);
            // `expr =` (LHS only) is the PalmOS-legacy evaluate-this pattern;
            // handled by the incomplete-equation branch. Any equation with
            // no LHS (`= expr` or bare `=`) is a parse error — the user
            // should see something instead of it being silently dropped.
            if (!eq.leftAST) {
                eq.parseError = "Equation missing left side";
            } else {
                eq.parseError = null;
            }
        } catch (e) {
            eq.leftAST = null;
            eq.rightAST = null;
            eq.allVars = new Set();
            eq.definition = null;
            eq.parseError = e.message;
        }
    }
}

/**
 * Evaluate a declaration's limit token ranges against the context.
 * Returns { low, high } (plus step when withStep and stepTokens are present),
 * with low/high auto-swapped. Limits are always linear; the `°` format is
 * display-only. For wrap-through-0 search (e.g. cmg spanning 327.8° through
 * 0° to 5.5°), write a linear range that extends past M, e.g. [327.8:365.5]
 * — trig is periodic so Brent's evaluating 365° == evaluating 5°.
 *
 * Throws when an expression can't evaluate yet — callers decide whether
 * that means defer, tolerate, or report. Parsed ASTs are cached on the
 * limits object (tokens never change after parsing), so the per-branch,
 * per-attempt re-parse cost is paid once per solve.
 */
function evalLimitRange(limits, context, withStep = false) {
    let asts = limits._asts;
    if (!asts) {
        asts = limits._asts = {
            low: parseTokens(limits.lowTokens),
            high: parseTokens(limits.highTokens),
            step: limits.stepTokens ? parseTokens(limits.stepTokens) : null
        };
    }
    let low = evaluate(asts.low, context);
    let high = evaluate(asts.high, context);
    if (low > high) [low, high] = [high, low];
    const range = { low, high };
    if (withStep && asts.step) range.step = evaluate(asts.step, context);
    return range;
}

/**
 * Solve a single equation in context
 *
 * @param {Object} [options] - { allRoots: boolean }. When true, returns all Brent's roots
 *                             in preference order (result.values array) instead of just
 *                             the single best root (result.value). Used by the recursive
 *                             solver to enumerate candidates for backtracking.
 */
function solveEquationInContext(eqLine, context, variables, substitutions = new Map(), modN = null, leftAST, rightAST, { allRoots = false } = {}) {
    if (!leftAST || !rightAST) {
        return { solved: false };
    }

    // Find variables in equation
    let leftVars = findVariablesInAST(leftAST);
    let rightVars = findVariablesInAST(rightAST);
    let allVars = new Set([...leftVars, ...rightVars]);

    // Find unknowns (variables without values in context)
    let unknowns = [...allVars].filter(v => !context.hasVariable(v));

    if (unknowns.length === 0) {
        // All variables known — evaluate both sides so evaluation errors
        // (unknown function, etc.) surface to the caller; balance checking
        // itself happens in the post-recursion balance loop.
        evaluate(leftAST, context);
        evaluate(rightAST, context);
        return { solved: false };
    }

    // If multiple unknowns, try applying substitutions
    if (unknowns.length >= 1 && substitutions.size > 0) {
        // Filter out substitutions derived from this equation (they would create an identity)
        // and extract just the AST from each substitution entry
        const applicableSubs = new Map();
        for (const [varName, sub] of substitutions) {
            if (sub.sourceLine !== eqLine) {
                applicableSubs.set(varName, sub.ast);
            }
        }

        // Apply substitutions to reduce unknowns
        leftAST = substituteInAST(leftAST, applicableSubs);
        rightAST = substituteInAST(rightAST, applicableSubs);

        // Re-find variables after substitution
        leftVars = findVariablesInAST(leftAST);
        rightVars = findVariablesInAST(rightAST);
        allVars = new Set([...leftVars, ...rightVars]);
        unknowns = [...allVars].filter(v => !context.hasVariable(v));
    }

    if (unknowns.length === 0) {
        // All variables known after substitution
        return { solved: false };
    }

    if (unknowns.length > 1) {
        // Still too many unknowns after substitution
        return { solved: false, tooManyUnknowns: unknowns };
    }

    // Exactly one unknown - solve for it
    const unknown = unknowns[0];

    // Get search limits if specified. Variables map contains only INPUTs
    // (OUTPUT limits are display instructions handled by resolveWithLimits).
    let limits = null;
    const varInfo = variables.get(unknown);
    if (varInfo && varInfo.declaration && varInfo.declaration.limits) {
        try {
            limits = evalLimitRange(varInfo.declaration.limits, context, true);
        } catch (e) {
            // Limits can't evaluate yet — defer this variable.
            // Iterative loop will retry once dependencies are solved.
            // If still unevaluable after convergence, end-of-solve validation reports it.
            return { solved: false, limitsDeferred: true };
        }
    }

    // Create equation function: f(x) = left - right = 0
    const f = (x) => {
        const ctx = context.clone();
        ctx.setVariable(unknown, x);
        try {
            const leftVal = evaluate(leftAST, ctx);
            const rightVal = evaluate(rightAST, ctx);
            let diff = leftVal - rightVal;
            if (modN) diff -= modN * Math.round(diff / modN);
            return diff;
        } catch (e) {
            return NaN;
        }
    };

    // Compute scale hint from known variable magnitudes for search range
    let knownScale = 0;
    for (const v of allVars) {
        if (v !== unknown && context.hasVariable(v)) {
            const val = Math.abs(context.getVariable(v));
            if (isFinite(val)) knownScale = Math.max(knownScale, val);
        }
    }

    // Solve — pass modN so solver can reject wrapping discontinuities
    try {
        const result = solveEquation(f, limits, knownScale, modN, { allRoots });
        if (allRoots) {
            return {
                solved: true,
                variable: unknown,
                values: result // array in preference order
            };
        }
        return {
            solved: true,
            variable: unknown,
            value: result
        };
    } catch (e) {
        // Solving failed (e.g., couldn't bracket root)
        return { solved: false, error: e.message, variable: unknown };
    }
}

/**
 * Re-solve a variable using its OUTPUT declaration's limits via the full
 * solveEquations pipeline. Used for OUTPUT-with-limits display (e.g.
 * `z[0:10]->`) — the display instruction gets its own complete solve
 * independent of the main solve's choices.
 *
 * @param {string} varName
 * @param {Object} decl - Object with `.limits` and optional `.format`. Outer
 *     caller passes `decl.declaration` (full parser decl); table caller
 *     passes the column spec (`{ limits, format, ... }`).
 * @param {Array} equations - Equations to consult
 * @param {Array} declarations - Declarations array (target is filtered out
 *     and replaced by a single INPUT entry carrying the OUTPUT's limits)
 * @param {EvalContext} context
 * @param {Object} record - Record settings (degreesMode, places, ...)
 * @param {Map} preSolveVars - Pre-solve variable state to reset to
 * @param {number} [targetLineIndex] - Line of the OUTPUT declaration being
 *     re-solved; used as the lineIndex of the replacement entry so any
 *     slow-path error about the target points at the right line.
 * @returns {{ value, reason, errors }} reason: 'noEquation' | 'noRoot' | null.
 *     `errors` is slow-path's error list (empty on fast path / noEquation).
 */
function resolveWithLimits(varName, decl, equations, declarations, context, record, preSolveVars, targetLineIndex, ownDeclNames) {
    const limits = decl.limits;

    // Check if any equation references this variable
    const hasEquation = equations.some(eq =>
        eq.leftAST && eq.rightAST && eq.allVars && eq.allVars.has(varName));
    if (!hasEquation) return { value: undefined, reason: 'noEquation', errors: [] };

    // Check value against the OUTPUT's limits; return value if in limits,
    // else undefined. Limits are always linear with auto-swap — `°` format
    // is purely display. For wrap-through-0 semantics use a linear range
    // that extends past M (e.g. [350:370]); trig is periodic.
    function valueInLimits(value) {
        if (!limits) return value;
        try {
            const { low, high } = evalLimitRange(limits, context);
            return (value >= low && value <= high) ? value : undefined;
        } catch (e) {
            return undefined;
        }
    }

    // Helper: build the "no consistent value in range" error message.
    function noConsistentValueError() {
        const lineNum = (targetLineIndex != null ? targetLineIndex : 0) + 1;
        const lo = limits && limits.lowTokens ? tokensToText(limits.lowTokens).trim() : '?';
        const hi = limits && limits.highTokens ? tokensToText(limits.highTokens).trim() : '?';
        return `Line ${lineNum}: Could not find a value for '${varName}' in range [${lo}:${hi}] consistent with all equations`;
    }

    // Fast path: existing context value already in limits → use it. For per-
    // cell table re-solves, the caller passes ownDeclNames (the set of body
    // input/definition names); fast path only applies when the target has a
    // body decl, since otherwise the value is just inherited from the outer
    // solve and per-row iterators may demand a different value.
    if (context.variables.has(varName) &&
        (!ownDeclNames || ownDeclNames.has(varName))) {
        const raw = context.variables.get(varName);
        const value = valueInLimits(raw);
        if (value !== undefined) return { value, reason: null, errors: [] };
    }

    // Slow path: full pipeline re-solve with OUTPUT's limits.
    // Prepend a single INPUT entry for the target carrying the OUTPUT's
    // limits and (if provided) the correct re-solve-target lineIndex.
    // buildVariablesMap is first-wins and filters out OUTPUTs, so this
    // entry naturally wins over any other declarations for the same name.
    // Slow-path errors about the target then point at the current
    // re-solved OUTPUT's line.
    const modifiedDecls = [
        {
            name: varName,
            value: null,
            lineIndex: targetLineIndex != null ? targetLineIndex : 0,
            declaration: {
                type: VarType.INPUT,
                limits
            }
        },
        ...declarations
    ];

    // Reset to pre-solve state; delete target so re-solve treats it as unknown.
    const savedVars = new Map(context.variables);
    if (preSolveVars) context.variables = new Map(preSolveVars);
    context.variables.delete(varName);
    let solveResult;
    try {
        solveResult = solveEquationsByComponent(context, modifiedDecls, record, equations);
    } catch (e) {
        context.variables = savedVars;
        return { value: undefined, reason: 'noRoot', errors: [] };
    }
    const raw = context.variables.has(varName) ? context.variables.get(varName) : undefined;
    context.variables = savedVars;

    let errors = (solveResult && solveResult.errors) || [];
    // Drop the slow-path's internal "Unknown in equation" / "Too many unknowns"
    // classifier output. Those describe the slow-path's local view (where the
    // target var is forcibly unbound to be re-solved) and are noise from the
    // user's perspective — the main solve already established the actual
    // record state. The user only needs the slow-path's primary failure
    // (Brent's no-root, limit rejection, or the noConsistentValueError below).
    errors = errors.filter(e =>
        !/^Line \d+: (Unknown in equation|Too many unknowns)/.test(e));
    // If the slow-path couldn't satisfy all equations — i.e. Brent's found a
    // value via one equation but other equations don't balance with it —
    // treat it as "no consistent value" rather than surfacing the confusing
    // balance error. The balance error would blame the user's equations when
    // really the limit constraint is the source of the conflict.
    const hasBalanceError = errors.some(e => e.includes("doesn't balance"));
    if (hasBalanceError) {
        return { value: undefined, reason: 'noRoot', errors: [noConsistentValueError()] };
    }
    if (raw !== undefined) {
        const value = valueInLimits(raw);
        if (value !== undefined) return { value, reason: null, errors };
    }
    // Defensive fallback: slow path produced no value and no balance error.
    // The main-solve unknowns classifier normally catches under-determined
    // cases first, but if we get here without an explicit failure reason
    // the formatOutput `__resolvevar_${lineIndex} === undefined` branch
    // would skip silently. Emit the same "no consistent value" message
    // used elsewhere so the user still sees something actionable.
    if (errors.length === 0) {
        return { value: undefined, reason: 'noRoot', errors: [noConsistentValueError()] };
    }
    return { value: undefined, reason: 'noRoot', errors };
}

/**
 * Solve equations and return computed values (no text modification).
 * Used by both the main solver and table/grid per-row evaluation.
 * @param {EvalContext} context - Context with known variables
 * @param {Array} declarations - Variable declarations (for limits and user-provided tracking)
 * @param {Object} record - Record settings (places, degreesMode, etc.)
 * @param {Array} equations - Equations to solve (from findEquationsAndOutputs)
 * @returns {{ computedValues: Map, solved: number, errors: Array, solveFailures: Map, equationVarStatus: Map }}
 */
// Trace buffer: null = disabled, [] = collecting lines for user-visible output.
// Set by solveRecord(..., traceMode=true) for the outer solve only.
let _traceBuffer = null;
function _trace(msg) {
    if (_traceBuffer !== null) _traceBuffer.push(msg);
}

// Simple AST to string for debug logging
const _astStr = (n) => {
    if (!n) return '?';
    if (n.type === 'NUMBER') return String(n.value);
    if (n.type === 'VARIABLE') return n.name;
    if (n.type === 'BINARY_OP') return `(${_astStr(n.left)} ${n.op} ${_astStr(n.right)})`;
    if (n.type === 'UNARY_OP') return `${n.op}${_astStr(n.operand)}`;
    if (n.type === 'FUNCTION_CALL') return `${n.name}(${(n.args||[]).map(_astStr).join('; ')})`;
    return n.type;
};

/**
 * Check whether every variable referenced by an AST is already in context.
 * Used to split body definitions into pre-recursion and in-recursion phases:
 * fully-known defs (e.g. `r: rand()` with no deps, `r: rate/100/12` when rate is
 * a user input) evaluate exactly once before the recursive solver starts.
 */
function isFullyKnownAST(ast, context) {
    if (!ast) return false;
    for (const v of findVariablesInAST(ast)) {
        if (!context.hasVariable(v)) return false;
    }
    return true;
}

/**
 * Boolean terminal check for the recursive solver: returns true iff all
 * `requiredVars` have values AND every fully-evaluable equation balances.
 *
 * NaN handling: equations where either side evaluates to NaN are treated as
 * unverifiable (not as failures). This matches the semantics the user wants
 * for Test 7 (a = sqrt(-b) with a=6, b=3 is degenerate but shouldn't block
 * the solve) — the final post-recursion balance pass still reports it as
 * a user-visible error.
 *
 * `requiredVars` is the Set of variables that were unknown at the start of
 * the solve. This guard prevents a trivially-empty no-progress state from
 * returning true: a record where nothing got solved must not be mistaken
 * for "balanced".
 */
function checkAllEquationsBalance(context, equations, record, places, requiredVars, erroredEquations) {
    for (const v of requiredVars) {
        if (!context.hasVariable(v)) return false;
    }
    for (const eq of equations) {
        if (!eq.leftAST || !eq.rightAST) continue;
        if (erroredEquations && erroredEquations.has(eq.startLine)) continue;
        const unknowns = [...eq.allVars].filter(v => !context.hasVariable(v));
        if (unknowns.length > 0) continue; // not yet fully evaluable — skip
        let leftVal, rightVal;
        try {
            leftVal = evaluate(eq.leftAST, context);
            rightVal = evaluate(eq.rightAST, context);
        } catch (e) {
            // Evaluation error — treat as unverifiable, not a failure.
            // (The post-recursion pass reports it to the user.)
            continue;
        }
        // NaN on either side: unverifiable, skip.
        if (!Number.isFinite(leftVal) || !Number.isFinite(rightVal)) continue;
        const result = eq.modN
            ? modCheckBalance(leftVal, rightVal, record.degreesMode ? 360 : 2 * Math.PI, places)
            : checkBalance(leftVal, rightVal, places);
        if (!result.balanced) return false;
    }
    return true;
}

/**
 * Capture the minimum state needed to roll a recursive branch back.
 * See the big comment in restoreState for what is and isn't snapshotted.
 */
function snapshotState(context, solveFailures, unsolvedEquations, erroredEquations, computedValues, errors, solved) {
    return {
        variables: new Map(context.variables),
        firedBodyDefs: new Set(context.firedBodyDefs),
        solveFailures: new Map(solveFailures),
        unsolvedEquations: new Map(unsolvedEquations),
        erroredEquations: new Set(erroredEquations),
        computedValues: new Map(computedValues),
        errorsLen: errors.length,
        solved,
    };
}

/**
 * Roll a branch back to a snapshot. REPLACES context.variables with a fresh
 * Map (doesn't merge), so no code outside solveEquations may hold a reference
 * to context.variables across a restore call.
 *
 * NOT restored (append-only): context.constants, context.userFunctions,
 * context.usedConstants, context.usedFunctions, context.preSolveValues.
 * Small leakage on rejected branches is accepted — these only affect the
 * "Reference Constants and Functions" section and don't change solve
 * correctness.
 */
function restoreState(context, solveFailures, unsolvedEquations, erroredEquations, computedValues, errors, snap) {
    context.variables = new Map(snap.variables);
    context.firedBodyDefs = new Set(snap.firedBodyDefs);
    solveFailures.clear();
    for (const [k, v] of snap.solveFailures) solveFailures.set(k, v);
    unsolvedEquations.clear();
    for (const [k, v] of snap.unsolvedEquations) unsolvedEquations.set(k, v);
    erroredEquations.clear();
    for (const v of snap.erroredEquations) erroredEquations.add(v);
    computedValues.clear();
    for (const [k, v] of snap.computedValues) computedValues.set(k, v);
    errors.length = snap.errorsLen;
    return snap.solved;
}

/**
 * Yield all (subset × cartesian-of-alternates) combos from defSubs, in
 * order of increasing subset size. Each yielded Map contains one sub
 * entry per chosen key.
 *
 * Ordering matters: the backtracker's DFS tries candidates in the order
 * they're yielded, so preferring smaller subsets first keeps exploration
 * cheap. A smaller subset leaves more variables free in the substituted
 * equations, which is usually what reduces a multi-unknown system to a
 * 1-unknown Brent's target. Full cartesian comes last (rarely needed).
 *
 * For cyclically-related sub pairs (e.g., `x → z/2` and `z → 2*x` from
 * the same equation), size-1 combos try each direction independently
 * before any size-2 combo applies both simultaneously. This avoids the
 * cycle-guarded no-op case where both subs applied together round-trip
 * back to the original equation.
 */
function* subCombinations(defSubs) {
    const keys = [...defSubs.keys()];
    if (keys.length === 0) { yield new Map(); return; }
    for (let size = 0; size <= keys.length; size++) {
        yield* subsetsOfSize(keys, size, defSubs);
    }
}

function* subsetsOfSize(keys, size, defSubs, start = 0, chosen = []) {
    if (chosen.length === size) {
        yield* cartesianOver(chosen, defSubs);
        return;
    }
    const remaining = size - chosen.length;
    for (let i = start; i <= keys.length - remaining; i++) {
        yield* subsetsOfSize(keys, size, defSubs, i + 1, [...chosen, keys[i]]);
    }
}

function* cartesianOver(chosenKeys, defSubs) {
    if (chosenKeys.length === 0) { yield new Map(); return; }
    const [first, ...rest] = chosenKeys;
    for (const alt of defSubs.get(first)) {
        for (const m of cartesianOver(rest, defSubs)) {
            m.set(first, alt);
            yield m;
        }
    }
}

/**
 * Dedupe mod-equivalent roots for °= equations. Two roots that differ by
 * a multiple of modN collapse to one, keeping the smallest positive rep.
 */
function dedupeModEquivalent(values, modN) {
    const seen = new Map(); // canonical rep → value
    const out = [];
    for (const v of values) {
        let canon = ((v % modN) + modN) % modN;
        if (canon > modN / 2) canon -= modN; // fold to (-modN/2, modN/2]
        const key = Math.round(canon * 1e9) / 1e9; // bucket nearby values
        if (!seen.has(key)) {
            seen.set(key, v);
            out.push(v);
        }
    }
    return out;
}

function solveEquations(context, declarations, record = {}, equations, bodyDefinitions = [], skipLimitValidation = false) {
    _trace(`========== solveEquations (${equations.length} equations, ${bodyDefinitions.length} input expressions) ==========`);
    const places = record.places != null ? record.places : 4;
    const errors = [];
    // Report any equation parse errors from preParseEquations
    for (const eq of equations) {
        if (eq.parseError) errors.push(`Line ${eq.startLine + 1}: ${eq.parseError}`);
    }
    const computedValues = new Map();
    const solveFailures = new Map(); // Track last failure per variable
    let solved = 0;

    // Build variables map for lookup (never reassigned after setup)
    const variables = buildVariablesMap(declarations);

    // Body-def authority is enforced by phase [1] firing, not by blocking
    // the solver. The solver binds vars freely (via direct-eval, Brent's,
    // sweeps); when a body def's RHS becomes evaluable, phase [1] fires it
    // and overrides any solver-set value. If the body def never becomes
    // evaluable, reportUnevaluableBodyDefs emits a "Cannot evaluate" error.
    //
    // firedBodyDefs tracks apply-once status: each def fires at most once
    // per branch (so `s: s+1` doesn't loop forever, and `salt: rand()`
    // doesn't re-roll). Snapshot/restored through context.
    context.firedBodyDefs = new Set();

    // Derive requiredVars for the terminal check: every variable that appears in
    // some equation and isn't yet in context is required. Declared-but-unreferenced
    // outputs (e.g. `d->` with no equation) are NOT required — the post-solve
    // formatOutput pass reports them as "no value to output". Including
    // equation-referenced-but-undeclared variables (e.g. `y` in `f(y;...) = 0`)
    // matches the old iterative solver's behavior of looping until no further
    // equations could be solved.
    const requiredVars = new Set();
    // Had a value before the solve (inputs, givens, constants). Not a blank
    // `<-` input the first pass filled in: it keeps that value into the
    // verify pass, but it was worked out (solveRecordTwoPass passes the
    // first pass's worked-out names as context.workedOutBefore, when that
    // pass failed too).
    const knownAtStart = new Set();
    if (!context.workedOut) context.workedOut = new Set();
    for (const eq of equations) {
        if (!eq.allVars) continue;
        for (const v of eq.allVars) {
            if (!context.hasVariable(v)) { requiredVars.add(v); context.workedOut.add(v); }
            else if (!(context.workedOutBefore && context.workedOutBefore.has(v))) knownAtStart.add(v);
        }
    }

    const maxIterations = 50;
    const erroredEquations = new Set();
    const unsolvedEquations = new Map(); // line → [unknown names]

    // Split body definitions into two phases:
    //   Pre-recursion: defs whose RHS references only already-known vars.
    //     Evaluates ONCE per solve — covers `r: rand()`, `t: Now()`, and
    //     `r: rate/100/12` when rate is a user input. No re-evaluation on backtrack.
    //   In-recursion (pendingBodyDefs): defs that depend on unknowns. These retry
    //     in pass [1] of the deterministic advance loop as their deps get solved.
    //     Snapshot/restore handles them naturally via context.variables.
    const pendingBodyDefs = [];
    if (bodyDefinitions.length > 0) {
        _trace(`--- Pre-recursion body definitions ---`);
        for (const def of bodyDefinitions) {
            if (!def.ast || context.hasVariable(def.name)) continue;
            if (isFullyKnownAST(def.ast, context)) {
                try {
                    const value = evaluate(def.ast, context);
                    context.setVariable(def.name, value);
                    context.firedBodyDefs.add(def.name);
                    // Body defs don't count toward "Solved N" — they're declaration
                    // evaluations, not equation solves (matches old iterative solver).
                    _trace(`  ${def.name} = ${_astStr(def.ast)} = ${value}`);
                } catch (e) {
                    // No unknowns but still errors — push to errors at terminal pass.
                    pendingBodyDefs.push(def);
                    _trace(`  ${def.name}: eval error, deferred (${e.message})`);
                }
            } else {
                pendingBodyDefs.push(def);
                _trace(`  ${def.name}: deferred (has unknown deps)`);
            }
        }
    }
    // A declared input given as an expression (`ratio<- 21/9`) is a value the
    // user supplied, like a literal: the failure tracing stops there
    for (const def of bodyDefinitions) knownAtStart.add(def.name);

    // Apply a direct-eval computed value for a variable, respecting its limits.
    // Returns true if the value was accepted; false if it failed limit validation
    // (recording a solveFailure in that case). Variables map has only INPUTs,
    // so OUTPUT limits don't reach this code path.
    function applyDirectValue(varName, value, sourceLine) {
        const varInfo = variables.get(varName);
        if (varInfo && varInfo.declaration && varInfo.declaration.limits) {
            try {
                const { low, high } = evalLimitRange(varInfo.declaration.limits, context);
                const inRange = value >= low && value <= high;
                if (!inRange) {
                    solveFailures.set(varName, {
                        error: `Computed value ${value} is outside limits [${low}, ${high}]`,
                        line: sourceLine
                    });
                    return false;
                }
            } catch (e) {
                // Limit eval errors are tolerated here; end-of-solve validation reports them.
            }
        }
        context.setVariable(varName, value);
        computedValues.set(varName, value);
        solveFailures.delete(varName);
        if (sourceLine != null) unsolvedEquations.delete(sourceLine);
        solved++;
        return true;
    }

    // Deterministic advance: run passes [1] pendingBodyDefs retry,
    // [2] substitution map, [3] unambiguous direct-eval,
    // [4] build sweep subs. Loops until no progress.
    //
    // [3] "unambiguous only" — a variable is resolved here only when exactly one
    // of its subs evaluates to a finite value. Multiple finite subs defer the
    // decision to enumerateAlternatives (Kind 1 branching).
    //
    // Returns { substitutions, definitionSubs } from the final pass (used by
    // the branching step).
    function deterministicAdvance() {
        let substitutions = null;
        let definitionSubs = null;
        let progressed = true;
        while (progressed) {
            progressed = false;

            // [1] Retry pending body defs (those with unknown deps at start).
            // Body defs don't count toward "Solved N" (matches old iterative solver).
            // Body defs are AUTHORITATIVE: a def fires as soon as all its RHS
            // vars (including self) are bound — even if its LHS var is already
            // bound by the solver — and overrides that value. evaluate() throws
            // while any dep is unbound, naturally deferring until ready. The
            // firedBodyDefs gate fires each def exactly once (so `s: s+1` lifts
            // a solver-set s=5 to s=6 without looping).
            _trace(`  [1] Input expressions${pendingBodyDefs.length === 0 ? ' (none)' : ''}`);
            for (const { name, ast } of pendingBodyDefs) {
                if (!ast || context.firedBodyDefs.has(name)) continue;
                try {
                    const value = evaluate(ast, context);
                    context.setVariable(name, value);
                    context.firedBodyDefs.add(name);
                    progressed = true;
                    _trace(`    ${name} = ${_astStr(ast)} = ${value}`);
                } catch (e) {
                    _trace(`    ${name}: deferred (${e.message})`);
                }
            }

            // Handle incomplete equations (expr =) — deterministic side-effect-free
            // computation, not a branching decision. Save to computedValues.
            for (const eq of equations) {
                if (!eq.leftAST || eq.rightAST) continue;
                const key = `__incomplete_${eq.startLine}`;
                if (computedValues.has(key)) continue;
                try {
                    const value = evaluate(eq.leftAST, context);
                    if (Number.isFinite(value)) {
                        computedValues.set(key, value);
                        solved++;
                        progressed = true;
                        _trace(`    Incomplete: ${eq.leftText} = ${value}`);
                    }
                } catch (e) { /* unknown variables — skip */ }
            }

            // [2] Build substitution map
            substitutions = buildSubstitutionMap(equations, context);
            _trace('  [2] Substitution map');
            if (substitutions.size > 0) {
                for (const [k, subs] of substitutions) {
                    for (const s of subs) {
                        _trace(`    line ${s.sourceLine + 1}: ${k} → ${_astStr(s.ast)}`);
                    }
                }
            } else {
                _trace('    (none)');
            }

            // [3] Evaluate fully-known substitutions.
            //
            // Each fully-known sub is classified as either a non-NaN candidate
            // (real value, Infinity, or -Infinity) or a NaN fallback. NaN is
            // treated as inferior to any real/Infinity answer because it usually
            // signals "this substitution path failed in this context" (e.g.
            // sqrt of negative, 0/0). But when a variable has exactly one
            // fully-known sub and it's NaN, we still store NaN so the user sees
            // the degenerate answer directly instead of a generic "no value"
            // error.
            //
            // Resolution rule:
            //   0 non-NaN + 0 NaN  → deferred (wait for more info next iteration)
            //   1 non-NaN          → forced choice, resolve here
            //   2+ non-NaN         → ambiguous, defer to Kind 1 branching
            //   0 non-NaN + 1 NaN  → NaN fallback, resolve (single option)
            //   0 non-NaN + 2+ NaN → deferred (multiple NaN subs — no obvious pick)
            _trace('  [3] Evaluate fully-known substitutions');
            for (const [varName, subs] of substitutions) {
                if (context.hasVariable(varName)) continue;
                const candidates = [];
                const nanFallbacks = [];
                const unknownSubs = [];
                for (const sub of subs) {
                    const subUnknowns = [...findVariablesInAST(sub.ast)]
                        .filter(v => !context.hasVariable(v));
                    if (subUnknowns.length > 0) {
                        unknownSubs.push({ sub, unknowns: subUnknowns });
                        continue;
                    }
                    try {
                        const v = evaluate(sub.ast, context);
                        if (typeof v !== 'number') continue;
                        if (Number.isNaN(v)) nanFallbacks.push({ sub, value: v });
                        else candidates.push({ sub, value: v });
                    } catch (e) {
                        // EvalError = "this sub doesn't apply" (skip silently).
                        // Anything else (e.g. RangeError stack overflow from a
                        // recursive user function) is a real failure — surface it.
                        if (!(e instanceof EvalError)) {
                            errors.push(`Line ${sub.sourceLine + 1}: ${e.message}`);
                        }
                    }
                }
                let chosen = null;
                if (candidates.length === 1) {
                    chosen = candidates[0];
                } else if (candidates.length === 0 && nanFallbacks.length === 1) {
                    chosen = nanFallbacks[0];
                }
                if (chosen) {
                    const { sub, value } = chosen;
                    try {
                        if (applyDirectValue(varName, value, sub.sourceLine)) {
                            progressed = true;
                            _trace(`    ${varName} = ${_astStr(sub.ast)} = ${value}`);
                        } else {
                            _trace(`    ${varName}: outside limits, skipped`);
                        }
                    } catch (e) {
                        if (!(e instanceof EvalError)) {
                            errors.push(`Line ${sub.sourceLine + 1}: ${e.message}`);
                        }
                    }
                } else if (candidates.length >= 2) {
                    // Ambiguous — leave for Kind 1 branching.
                    _trace(`    ${varName}: ambiguous (${candidates.length} alternates) — deferred to branching`);
                } else if (_traceBuffer !== null) {
                    _trace(`    ${varName}: deferred`);
                    for (const { sub, unknowns } of unknownSubs) {
                        _trace(`      line ${sub.sourceLine + 1}: unknowns ${unknowns.join(', ')}`);
                    }
                }
            }

            // [4] Build sweep subs — only if [3] didn't resolve everything.
            // Stores full alternate arrays for the cartesian product in branching.
            // Variables with INPUT limits are "answer variables" being Brent's'd
            // on directly; skip them so we don't substitute them away. Since
            // the variables map contains only INPUTs, OUTPUT limits never enter.
            definitionSubs = new Map();
            if (!progressed) {
                for (const [varName, subs] of substitutions) {
                    if (context.hasVariable(varName)) continue;
                    const varInfo = variables.get(varName);
                    if (varInfo && varInfo.declaration && varInfo.declaration.limits) continue;
                    definitionSubs.set(varName, subs);
                }
            }
            _trace(`  [4] Sweep subs: ${[...definitionSubs.keys()].join(', ') || '(none)'}`);
        }
        return { substitutions, definitionSubs };
    }

    // Definition-equation guard used by Kind 2 and Kind 3 during recursive solving.
    // `eq.definition` recognizes either-side-bare equations (`x = a+b` or `(a+b)/c = x`),
    // with the bare side as `def.variable` and the other side as `def.expressionAST`.
    // Skip when either:
    //   - expression side is fully known: pure substitution, Kind 1 direct-eval handles it.
    //   - bare-side variable is unbound: let substitutions propagate first.
    // The post-recursion classifier doesn't need this filter — if the expression side
    // is fully known, direct-eval has already bound the var, so the equation has <2
    // remaining unknowns and is harmlessly skipped by the ≥2 check.
    function isSkippableDefEquation(eq) {
        if (eq.modN || !eq.definition) return false;
        const def = eq.definition;
        const exprUnknowns = [...findVariablesInAST(def.expressionAST)]
            .filter(v => !context.hasVariable(v));
        if (exprUnknowns.length === 0) return true;
        if (!context.hasVariable(def.variable)) return true;
        return false;
    }

    // Run Brent's on an equation with a given sub combo and yield each root as
    // a branching candidate. Handles the error / limitsDeferred / tooManyUnknowns
    // bookkeeping that Kind 2 and Kind 3 would otherwise duplicate.
    function* rootsFromBrents(eq, comboSubs, kind) {
        const modValue = eq.modN ? (record.degreesMode ? 360 : 2 * Math.PI) : null;
        // Build trace annotations: the combo's non-self subs (showing what was
        // applied) and the substituted equation form (showing the result Brent's
        // was given). Skip when tracing is off or combo is empty/all-self.
        // Mirrors the applicableSubs construction in solveEquationInContext.
        let comboStr = '', subStr = '';
        if (_traceBuffer !== null && comboSubs && comboSubs.size > 0) {
            const applicable = new Map();
            const parts = [];
            for (const [v, s] of comboSubs) {
                if (s.sourceLine === eq.startLine) continue;
                applicable.set(v, s.ast);
                parts.push(`${v}@${s.sourceLine + 1}→${_astStr(s.ast)}`);
            }
            if (applicable.size > 0) {
                comboStr = ` [${parts.join(', ')}]`;
                const L = substituteInAST(eq.leftAST, applicable);
                const R = substituteInAST(eq.rightAST, applicable);
                subStr = ` in ${_astStr(L)} = ${_astStr(R)}`;
            }
        }
        let r;
        try {
            r = solveEquationInContext(eq.startLine, context, variables,
                comboSubs, modValue, eq.leftAST, eq.rightAST, { allRoots: true });
        } catch (e) {
            _trace(`    ${kind} line ${eq.startLine + 1}${comboStr}: ${e.message}${subStr}`);
            errors.push(`Line ${eq.startLine + 1}: ${e.message}`);
            erroredEquations.add(eq.startLine);
            return;
        }
        if (r.limitsDeferred) {
            _trace(`    ${kind} line ${eq.startLine + 1}${comboStr}: limits deferred${subStr}`);
            return;
        }
        if (r.tooManyUnknowns) {
            _trace(`    ${kind} line ${eq.startLine + 1}${comboStr}: too many unknowns (${r.tooManyUnknowns.join(', ')})${subStr}`);
            unsolvedEquations.set(eq.startLine, r.tooManyUnknowns);
            return;
        }
        if (!r.solved) {
            if (r.error && r.variable) {
                _trace(`    ${kind} line ${eq.startLine + 1}${comboStr}: ${r.error} for '${r.variable}'${subStr}`);
                solveFailures.set(r.variable, { error: r.error, line: eq.startLine });
            }
            return;
        }
        const roots = eq.modN ? dedupeModEquivalent(r.values, modValue) : r.values;
        for (const value of roots) {
            yield {
                kind,
                variable: r.variable,
                value,
                eq,
                combo: comboSubs.size > 0 ? comboSubs : null,
                sourceLabel: `from line ${eq.startLine + 1}`,
            };
        }
    }

    // Build the candidates the branching step will try, in preference order.
    // Generator so unused alternatives aren't computed.
    //
    //   Kind 1: direct-eval alternates (variables with ≥2 finite fully-known subs).
    //           Cheapest; catches Test 7's NaN recovery.
    //   Kind 2: sweep-0 natural 1-unknown equations (all roots via allRoots).
    //   Kind 3: sweep-1 with cartesian combos of sub alternates (all roots).
    function* enumerateAlternatives(substitutions, definitionSubs) {
        // --- Kind 1: direct-eval alternates ---
        // Matches [3]'s candidate rule: non-NaN (finite or ±Infinity) counts.
        // Yield each sub when the variable has ≥2 candidates ([3] would have
        // deferred it here).
        for (const [varName, subs] of substitutions) {
            if (context.hasVariable(varName)) continue;
            const cands = [];
            for (const sub of subs) {
                const subUnknowns = [...findVariablesInAST(sub.ast)].filter(v => !context.hasVariable(v));
                if (subUnknowns.length > 0) continue;
                try {
                    const v = evaluate(sub.ast, context);
                    if (!Number.isNaN(v)) cands.push({ sub, value: v });
                } catch (e) {
                    // Same policy as phase [3]: skip EvalError ("doesn't apply"),
                    // surface anything else (stack overflow, real bugs).
                    if (!(e instanceof EvalError)) {
                        errors.push(`Line ${sub.sourceLine + 1}: ${e.message}`);
                    }
                }
            }
            if (cands.length < 2) continue; // [3] already resolved (1) or deferred (0)
            for (const { sub, value } of cands) {
                yield {
                    kind: 'directEval',
                    variable: varName,
                    value,
                    sub,
                    sourceLine: sub.sourceLine,
                    sourceLabel: `from line ${sub.sourceLine + 1}, direct eval`,
                };
            }
        }

        // --- Kind 2: sweep-0 natural 1-unknown equations ---
        for (const eq of equations) {
            if (!eq.leftAST || !eq.rightAST) continue;
            if (erroredEquations.has(eq.startLine)) continue;
            if (isSkippableDefEquation(eq)) continue;
            // Only natural 1-unknown for sweep 0.
            const eqUnknowns = [...eq.allVars].filter(v => !context.hasVariable(v));
            if (eqUnknowns.length !== 1) continue;
            // Skip if the unknown is in definitionSubs (would be substituted in sweep 1).
            if (definitionSubs.has(eqUnknowns[0])) continue;
            yield* rootsFromBrents(eq, new Map(), 'sweep0');
        }

        // --- Kind 3: sweep-1 cartesian sub combos × equations × roots ---
        if (definitionSubs.size === 0) return;
        for (const comboSubs of subCombinations(definitionSubs)) {
            for (const eq of equations) {
                if (!eq.leftAST || !eq.rightAST) continue;
                if (erroredEquations.has(eq.startLine)) continue;
                // Skip non-empty combos that can't change the equation. A combo
                // entry is "useful" only if its key appears in eq.allVars (chain
                // substitution can only start from a present variable) AND its
                // sourceLine differs from eq.startLine (same-line entries get
                // filtered out inside solveEquationInContext). The empty combo
                // (size 0) is preserved — it runs Brent's on the bare equation,
                // which catches eqs whose sole unknown was passed over by
                // sweep0 because it's in definitionSubs.
                if (comboSubs.size > 0) {
                    let hasUseful = false;
                    for (const [k, s] of comboSubs) {
                        if (s.sourceLine !== eq.startLine && eq.allVars.has(k)) {
                            hasUseful = true;
                            break;
                        }
                    }
                    if (!hasUseful) continue;
                }
                // isSkippableDefEquation filters "bare definition of unbound
                // var" equations; but in Kind 3 a non-self sub from the combo
                // can reduce such an equation (e.g., applying `x → z/2` from
                // eq1 to `x = sqrt(25-z²)` yields `z/2 = sqrt(25-z²)`, a
                // 1-unknown equation in z). Skip only when the combo has no
                // non-self sub to offer — self-source subs are filtered by
                // solveEquationInContext and would leave the eq multi-unknown.
                if (isSkippableDefEquation(eq)) {
                    const hasNonSelf = [...comboSubs.values()]
                        .some(sub => sub.sourceLine !== eq.startLine);
                    if (!hasNonSelf) continue;
                }
                yield* rootsFromBrents(eq, comboSubs, 'sweep1');
            }
        }
    }

    // Apply a branching decision: set the variable and, for sweep-1 combos,
    // lock in the chosen sub alternates so the next recursion level doesn't
    // have to re-discover the combo's forced values. Returns true if the
    // primary variable was successfully bound; false if applyDirectValue
    // rejected it (e.g. limit check failure).
    function applyDecision(alt) {
        const sourceLine = alt.kind === 'directEval'
            ? alt.sourceLine
            : (alt.eq ? alt.eq.startLine : null);
        if (!applyDirectValue(alt.variable, alt.value, sourceLine)) {
            return false;
        }
        // For sweep-1 combos: evaluate each chosen sub against the now-updated
        // context so subsequent advance passes don't re-explore the combo.
        if (alt.combo && alt.combo.size > 0) {
            for (const [subVar, sub] of alt.combo) {
                if (context.hasVariable(subVar)) continue;
                try {
                    const v = evaluate(sub.ast, context);
                    if (Number.isFinite(v)) {
                        applyDirectValue(subVar, v, sub.sourceLine);
                    }
                } catch (e) { /* leave for next advance pass */ }
            }
        }
        return true;
    }

    function buildAttemptTraceLines(alt) {
        const lines = [];
        if (alt.kind === 'directEval') {
            lines.push(`      from (line ${alt.sub.sourceLine + 1}): ${alt.variable} = ${_astStr(alt.sub.ast)}`);
            return lines;
        }
        lines.push(`      from (line ${alt.eq.startLine + 1}): ${alt.eq.text.trim()}`);
        // Show every sub in the combo (except those from the equation's own
        // line, which would substitute a definition into itself). The old
        // `allVars` filter hid subs whose target variable wasn't in the
        // equation's literal vars — but chain substitution can pull such
        // subs in transitively (e.g. a → sqrt(z) then z → c2**3), so they
        // are load-bearing and should be visible in the trace.
        if (alt.combo && alt.combo.size > 0) {
            for (const [varName, sub] of alt.combo) {
                if (sub.sourceLine === alt.eq.startLine) continue;
                lines.push(`      with (line ${sub.sourceLine + 1}): ${varName} → ${_astStr(sub.ast)}`);
            }
        }
        return lines;
    }

    // bestCandidate is a snapshot of a "final but imperfect" state — used to
    // surface partial answers to the user when no branch reaches a fully-
    // balanced solution. Most-progress-wins: keep the snapshot with the most
    // bound variables. This handles two callers symmetrically:
    //   (a) Inside the branching loop, eagerly on limit-rejection — captures
    //       the solveFailures entry that would otherwise be wiped by the
    //       subsequent restoreState. If nothing else makes more progress,
    //       this stays as bestCandidate (so the user sees "outside limits").
    //   (b) At the end of solveRecursive before returning 'none' — catches
    //       the "stuck with no alternatives", "all set but balance failed",
    //       and "all branches exhausted without balancing" cases. When a
    //       deeper branch made progress (more vars set), this replaces an
    //       earlier shallow eager save so end-of-solve validation has the
    //       full context (e.g. limit expressions referencing other vars).
    //
    // On top-level failure, we restore bestCandidate before post-solve error
    // reporting so values and solveFailures reflect the actual best-effort state.
    let bestCandidate = null;
    // Count "natural" definition equations (one side is a bare variable, e.g.
    // `b = speed` or `(a+b)/c = x`) that are satisfied in the given context.
    // Used only as a tiebreaker when two fallback snapshots bind the same number
    // of variables: prefer the one that keeps the user's direct assignments
    // intact over one where a relational equation silently re-derived the same
    // variable. Relational equations like `a/sin(A) = b/sin(B)` have no bare
    // side so isDefinitionEquation returns null — they don't count.
    function naturalnessScore(ctx) {
        let n = 0;
        for (const eq of equations) {
            const def = eq.definition;
            if (!def || !ctx.hasVariable(def.variable)) continue;
            try {
                const lv = ctx.getVariable(def.variable);
                const rv = evaluate(def.expressionAST, ctx);
                if (typeof lv !== 'number' || typeof rv !== 'number') continue;
                const res = eq.modN
                    ? modCheckBalance(lv, rv, record.degreesMode ? 360 : 2 * Math.PI, places)
                    : checkBalance(lv, rv, places);
                if (res.balanced) n++;
            } catch (e) { /* skip */ }
        }
        return n;
    }
    function saveCandidate(depth, reason) {
        if (bestCandidate) {
            const oldSize = bestCandidate.variables.size;
            const newSize = context.variables.size;
            if (oldSize > newSize) return;
            if (oldSize === newSize &&
                bestCandidate.naturalness >= naturalnessScore(context)) return;
        }
        bestCandidate = snapshotState(context, solveFailures, unsolvedEquations,
                                      erroredEquations, computedValues, errors, solved);
        bestCandidate.naturalness = naturalnessScore(context);
        _trace(`  · candidate (depth ${depth}): ${reason}`);
    }

    function solveRecursive(depth) {
        if (depth >= maxIterations) return 'none';
        const myDepth = depth + 1;
        _trace(`--- Advance (depth ${myDepth}) ---`);
        const { substitutions, definitionSubs } = deterministicAdvance();

        const allSet = [...requiredVars].every(v => context.hasVariable(v));
        if (allSet) {
            if (checkAllEquationsBalance(context, equations, record, places, requiredVars, erroredEquations)) {
                _trace(`  ✓ balanced (depth ${myDepth})`);
                return 'balanced';
            }
            // Fall through to branching; the stuck-save below will catch this
            // state (branching won't yield anything when allSet is true).
        }

        _trace(`  [5] Branching (depth ${myDepth})`);
        let anyAlt = false;
        for (const alt of enumerateAlternatives(substitutions, definitionSubs)) {
            anyAlt = true;
            const snap = snapshotState(context, solveFailures, unsolvedEquations,
                                       erroredEquations, computedValues, errors, solved);

            _trace(`    Try ${alt.kind}: ${alt.variable} = ${alt.value} (${alt.sourceLabel})`);
            for (const line of buildAttemptTraceLines(alt)) _trace(line);

            if (!applyDecision(alt)) {
                // applyDirectValue rejected the value (limit failure). The branch
                // made no progress, so recursing would see the same state and
                // yield the same alternatives — explosion. Save the rejection
                // state eagerly (the solveFailures entry would otherwise be
                // wiped by the restoreState call below) so the user still sees
                // the "outside limits" error, then skip the recursion.
                saveCandidate(myDepth, `rejected by limit check: ${alt.variable} = ${alt.value}`);
                solved = restoreState(context, solveFailures, unsolvedEquations,
                                      erroredEquations, computedValues, errors, snap);
                _trace(`    Rejected: ${alt.variable} = ${alt.value} (limit check)`);
                continue;
            }

            if (solveRecursive(myDepth) === 'balanced') return 'balanced';

            solved = restoreState(context, solveFailures, unsolvedEquations,
                                  erroredEquations, computedValues, errors, snap);
            _trace(`    Rejected: ${alt.variable} = ${alt.value} (downstream failed)`);
        }
        if (!anyAlt) _trace(`    (no alternatives available)`);

        // Fallback save: if no eager save fired during this invocation and
        // nothing reached 'balanced' downstream, capture the post-advance state
        // as a last-resort candidate. First-wins ensures the deepest such call
        // (which unwinds first in DFS order) captures the most-progressed state.
        saveCandidate(myDepth, 'no balanced branch found');
        return 'none';
    }

    const status = solveRecursive(0);
    if (status !== 'balanced' && bestCandidate) {
        // No perfectly-balanced branch was found. Fall back to the first state
        // in which all unknowns were bound so error reporting uses real values.
        solved = restoreState(context, solveFailures, unsolvedEquations,
                              erroredEquations, computedValues, errors, bestCandidate);
        _trace(`========== solveEquations fell back to candidate (no balanced branch) ==========`);
    } else if (status !== 'balanced') {
        _trace(`========== solveEquations FAILED (no complete solution) ==========`);
    }

    // Report body definitions that still couldn't evaluate. Skipped for
    // per-component calls (skipLimitValidation) — the wrapper runs this once on
    // the merged context so a def whose variable lives in another component
    // isn't flagged against this component's incomplete view.
    if (!skipLimitValidation) reportUnevaluableBodyDefs(bodyDefinitions, context, variables, errors);

    // Report solve failures before expression output evaluation
    // so solver errors ("Could not find a root") appear before "has no value" errors.
    // For INPUT vars use the declaration's lineIndex; for OUTPUT-only vars
    // (filtered from `variables` map by Option A) look up the OUTPUT decl
    // explicitly — otherwise these errors silently disappear and the user
    // sees "Nothing to solve" when the solver actually tried and failed.
    // Failures for vars without any declaration (e.g. function parameters
    // appearing in function-definition equations) are skipped — they're not
    // user-facing "solve this" requests.
    for (const [varName, failure] of solveFailures) {
        let lineIdx;
        const varInfo = variables.get(varName);
        if (varInfo) {
            lineIdx = varInfo.lineIndex;
        } else {
            const outputDecl = declarations.find(d => d.name === varName && d.declaration.type === VarType.OUTPUT);
            if (!outputDecl) continue;
            lineIdx = outputDecl.lineIndex;
        }
        errors.push(`Line ${lineIdx + 1}: ${failure.error} for '${varName}'`);
    }

    // Validate limit expressions for all declared variables (catches undefined references
    // even when the variable wasn't actually solved via Brent's). Skipped when called
    // from solveEquationsByComponent — wrapper runs validation once on the merged
    // context (each component only sees its own vars, so per-component validation
    // would spuriously flag limits referencing vars in other components).
    if (!skipLimitValidation) validateLimits(declarations, context, errors);

    // Check equation consistency (reuses precomputed equations)
    // First-wins ordering: a variable's status is set by the first equation it appears in
    // Check equation balance and build highlighting status
    const equationVarStatus = new Map();
    let firstFailedEq = null;
    const balancedEqs = new Set();  // equations that balance-checked AND balanced. Used by priorBalanced
                                     // collection so a var verified by any balanced equation in this
                                     // component counts — including equations AFTER firstFailedEq in
                                     // document order (writing order shouldn't determine highlight color).
    const definitionDeps = new Map(); // undeclared var → RHS vars (for highlighting expansion)
    const definedByEq = new Map();    // undeclared var → the FIRST equation that introduced it (its definition).
                                       // Subsequent equations with the same bare-undeclared LHS are real
                                       // constraints (their balance is meaningful), not trivial definitions.
    for (const eq of equations) {
        try {
            if (!eq.leftAST || !eq.rightAST) continue;
            // Track undeclared-var definitions for highlighting expansion
            if (eq.leftAST.type === 'VARIABLE' && !variables.has(eq.leftAST.name) && !definitionDeps.has(eq.leftAST.name)) {
                definitionDeps.set(eq.leftAST.name, findVariablesInAST(eq.rightAST));
                definedByEq.set(eq.leftAST.name, eq);
            }
            if (erroredEquations.has(eq.startLine)) continue;

            // Focus rule: once an equation has failed (balance / unknowns),
            // skip pushing further balance-style errors. Definition tracking
            // (definitionDeps) above still runs for every equation so
            // expandVars works on the full record. Exception messages (from
            // the catch block below) are NOT subject to this focus rule —
            // every equation that throws during evaluation gets reported,
            // since those usually indicate independent structural issues
            // (e.g. "Unknown function: modClose" in two separate equations).

            const unknowns = [...eq.allVars].filter(v => !context.hasVariable(v));

            if (unknowns.length > 0) {
                if (!firstFailedEq) {
                    const msg = unknowns.length === 1
                        ? `Line ${eq.startLine + 1}: Unknown in equation: ${unknowns[0]}`
                        : `Line ${eq.startLine + 1}: Too many unknowns (${unknowns.join(', ')})`;
                    errors.push(msg);
                    firstFailedEq = eq;
                }
                continue;
            }

            // All vars known — balance-check.
            const leftVal = evaluate(eq.leftAST, context);
            const rightVal = evaluate(eq.rightAST, context);
            const eqText = eq.text.length > 30 ? eq.text.substring(0, 30) + '...' : eq.text;

            // Non-finite shortcut: if either side is NaN or ±Infinity and
            // they're not strictly equal, emit a concrete message naming the
            // actual values instead of routing through checkBalance (which
            // produces misleading "relative diff NaN%" phrasing because the
            // diff arithmetic on non-finite inputs produces NaN).
            if (!Number.isFinite(leftVal) || !Number.isFinite(rightVal)) {
                if (leftVal === rightVal) continue; // Infinity === Infinity etc.
                if (!firstFailedEq) {
                    const fmt = (v) => Number.isNaN(v) ? 'NaN'
                        : v === Infinity ? 'Infinity'
                        : v === -Infinity ? '-Infinity'
                        : String(v);
                    errors.push(`Line ${eq.startLine + 1}: Equation doesn't balance: ${eqText} (left = ${fmt(leftVal)}, right = ${fmt(rightVal)})`);
                    firstFailedEq = eq;
                }
                continue;
            }

            const result = eq.modN
                ? modCheckBalance(leftVal, rightVal, record.degreesMode ? 360 : 2 * Math.PI, places)
                : checkBalance(leftVal, rightVal, places);
            const balanced = result.balanced;

            if (!balanced) {
                if (!firstFailedEq) {
                    if (result.relative) {
                        const pctPlaces = Math.max(0, result.tolPlaces - 2);
                        const diffPct = parseFloat(toFixed(result.difference * 100, pctPlaces));
                        const tolPct = parseFloat(toFixed(result.tolerance * 100, pctPlaces));
                        errors.push(`Line ${eq.startLine + 1}: Equation doesn't balance: ${eqText} (relative diff ${diffPct}% >= ${tolPct}%)`);
                    } else {
                        const diff = result.difference < 0.001
                            ? parseFloat(result.difference.toPrecision(2))
                            : parseFloat(toFixed(result.difference, result.tolPlaces));
                        errors.push(`Line ${eq.startLine + 1}: Equation doesn't balance: ${eqText} (absolute diff ${diff} >= ${result.tolerance})`);
                    }
                    firstFailedEq = eq;
                }
            } else {
                balancedEqs.add(eq);
            }
        } catch (e) {
            errors.push(`Line ${eq.startLine + 1}: ${e.message}`);
            if (!firstFailedEq) firstFailedEq = eq;
        }
    }

    // Expand undeclared vars through definition substitutions
    function expandVars(allVars) {
        const expanded = new Set();
        for (const v of allVars) {
            if (definitionDeps.has(v)) {
                for (const dep of definitionDeps.get(v)) expanded.add(dep);
            } else {
                expanded.add(v);
            }
        }
        return expanded;
    }

    // Apply highlighting:
    //   any failure  → for each var in the first failing equation:
    //                    - if it balanced in an earlier equation
    //                      (priorBalanced) → 'partial': "passed earlier
    //                      balance checks but not this one" (yellow-ish)
    //                    - otherwise → 'unsolved' (orange)
    //                  Vars in priorBalanced but NOT in firstFailedEq stay
    //                  un-marked (genuinely shielded — no conflict surfaced).
    //   all balanced → all green (only when at least one equation actually
    //                  balance-checked — guards against half-filled records).
    if (firstFailedEq) {
        // The worked-out values implicated in the failure — in the failing
        // equation, or passed through by the trace below — for
        // solveRecordTwoPass: a failed solve leaves those inputs blank
        // (solveRecord returns them as failedVars). Others keep their values.
        if (!context.failedVars) context.failedVars = new Set();
        const implicate = v => { if (!knownAtStart.has(v)) context.failedVars.add(v); };
        for (const v of firstFailedEq.allVars) implicate(v);
        // Second pass to collect priorBalanced — must run AFTER the balance
        // loop because definitionDeps is built in document order during it,
        // so expanding an earlier equation's allVars only resolves to
        // declared rows once all the later `a = drift`-style definitions
        // have populated definitionDeps. (The committed baseline used the
        // same two-pass structure for this reason.)
        const priorBalanced = new Set();
        // Iterate the set of equations that actually balanced — order in the
        // source doesn't matter. A var verified by any balanced equation in
        // this component counts as "passed earlier check" for the purpose
        // of softening its highlight from unsolved (orange) to partial (gray).
        for (const eq of balancedEqs) {
            // Skip the ORIGINATING definition for each undeclared var (it
            // balances trivially because the solver assigned the var from
            // this equation's RHS). Subsequent equations with the same
            // bare-undeclared LHS are real constraints — keep them.
            if (definedByEq.get(eq.leftAST.name) === eq) continue;
            for (const v of expandVars(eq.allVars)) {
                if (variables.has(v)) priorBalanced.add(v);
            }
        }
        // A balance failure (every value present): a value the solve worked
        // out (a blank input) isn't one to change — it was calculated — so
        // only the known values in the equation are colored. With unknowns,
        // a still-blank input is what's missing and is colored.
        const balanceFailure = [...firstFailedEq.allVars].every(v => context.hasVariable(v));
        for (const v of expandVars(firstFailedEq.allVars)) {
            if (!variables.has(v)) continue;
            if (balanceFailure && !knownAtStart.has(v)) continue;
            equationVarStatus.set(v, priorBalanced.has(v) ? 'partial' : 'unsolved');
        }
        // An equation that doesn't balance: trace each value the solve worked
        // out back through the equations that balanced, to the known values
        // (inputs, givens) they came from — e.g. with ratio = h/w,
        // d = sqrt(w*w + h*h) and a given area failing area = h*w, ratio and
        // d are candidates to change too. They're reached through equations
        // that balanced, so they're gray (partial), like a value in the
        // failing equation that balanced elsewhere. A heuristic (the solver
        // doesn't record which equation set a value): it follows every
        // balanced equation that shares a worked-out value.
        if (balanceFailure) {
            const seen = new Set(firstFailedEq.allVars);
            const queue = [...firstFailedEq.allVars].filter(v => !knownAtStart.has(v));
            while (queue.length > 0) {
                const v = queue.pop();
                for (const eq of balancedEqs) {
                    if (!eq.allVars.has(v)) continue;
                    for (const u of eq.allVars) {
                        if (seen.has(u)) continue;
                        seen.add(u);
                        if (!knownAtStart.has(u)) { queue.push(u); implicate(u); }
                        else if (variables.has(u) && !equationVarStatus.has(u)) equationVarStatus.set(u, 'partial');
                    }
                }
            }
        }
    } else if (balancedEqs.size > 0) {
        // Only mark vars green when at least one equation actually balanced.
        // Without this, a record like Ohm's Law with one input filled in
        // (rest blank) would skip all balance checks (every equation has
        // unknowns) and falsely paint everything green.
        for (const eq of equations) {
            if (!eq.leftAST || !eq.rightAST) continue;
            for (const v of expandVars(eq.allVars)) {
                if (variables.has(v)) equationVarStatus.set(v, 'solved');
            }
        }
    }

    return { computedValues, solved, errors, solveFailures, equationVarStatus };
}

/**
 * Validate every declared variable's limit expressions in the given context.
 * Pushes errors for any limit AST that fails to evaluate (e.g. references an
 * unsolved variable). Used both inside solveEquations (single-component path)
 * and by solveEquationsByComponent's wrapper after merging component results.
 */
function validateLimits(declarations, context, errors) {
    for (const decl of declarations) {
        if (!decl.declaration.limits) continue;
        try {
            evaluate(parseTokens(decl.declaration.limits.lowTokens), context);
        } catch (e) {
            errors.push(`Line ${decl.lineIndex + 1}: Invalid lower limit for '${decl.name}' - ${e.message}`);
        }
        try {
            evaluate(parseTokens(decl.declaration.limits.highTokens), context);
        } catch (e) {
            errors.push(`Line ${decl.lineIndex + 1}: Invalid upper limit for '${decl.name}' - ${e.message}`);
        }
        if (decl.declaration.limits.stepTokens) {
            try {
                evaluate(parseTokens(decl.declaration.limits.stepTokens), context);
            } catch (e) {
                errors.push(`Line ${decl.lineIndex + 1}: Invalid step for '${decl.name}' - ${e.message}`);
            }
        }
    }
}

// Report body definitions that never fired. The check uses firedBodyDefs
// rather than hasVariable: a body-def-bound var may have a solver-derived
// value while the body def itself was never honored (e.g. `z: z+w` with w
// unbound — z got 5 from `z = y+3`, but the body def couldn't evaluate).
// In that case the solver's value stays in context but the user sees the
// "Cannot evaluate" error so the body-def's failure isn't silent.
//
// Pulled out of solveEquations so the component wrapper can run it once on the
// merged context. Per-component calls must skip it: a def's variable may belong
// to a component that hasn't run yet (or never will, from this component's
// perspective), so evaluating it against an incomplete shared context would
// spuriously report "Variable X has no value" — the same hazard validateLimits
// defers for cross-component limit references.
function reportUnevaluableBodyDefs(bodyDefinitions, context, variables, errors) {
    for (const { name, ast, exprText } of bodyDefinitions) {
        if (!ast || context.firedBodyDefs.has(name)) continue;
        try { evaluate(ast, context); } catch (e) {
            const lineIndex = (variables.get(name) || {}).lineIndex;
            errors.push(`Line ${(lineIndex != null ? lineIndex : 0) + 1}: Cannot evaluate "${exprText || name}" - ${e.message}`);
        }
    }
}

/**
 * Partition equations into connected components by shared variables.
 * Two equations are in the same component if they share at least one
 * variable (transitively). Limit-expression references and body-def RHS
 * references also union vars, so chained-deferral cases (e.g. z[y:0],
 * b: rate/100) keep their dependencies in the same component.
 */
function partitionEquationsByComponent(equations, declarations, bodyDefinitions) {
    const parent = new Map();
    function find(x) {
        if (!parent.has(x)) parent.set(x, x);
        let r = x;
        while (parent.get(r) !== r) r = parent.get(r);
        let cur = x;
        while (parent.get(cur) !== r) { const next = parent.get(cur); parent.set(cur, r); cur = next; }
        return r;
    }
    function union(a, b) {
        const ra = find(a), rb = find(b);
        if (ra !== rb) parent.set(ra, rb);
    }
    for (const eq of equations) {
        if (!eq.allVars) continue;
        const vars = [...eq.allVars];
        for (let i = 1; i < vars.length; i++) union(vars[0], vars[i]);
    }
    if (declarations) {
        for (const decl of declarations) {
            if (!decl.declaration || !decl.declaration.limits) continue;
            const limits = decl.declaration.limits;
            for (const tokenKey of ['lowTokens', 'highTokens', 'stepTokens']) {
                if (!limits[tokenKey]) continue;
                try {
                    const ast = parseTokens(limits[tokenKey]);
                    for (const v of findVariablesInAST(ast)) union(decl.name, v);
                } catch (e) { /* ignore parse errors */ }
            }
        }
    }
    if (bodyDefinitions) {
        for (const def of bodyDefinitions) {
            if (!def.ast || !def.name) continue;
            for (const v of findVariablesInAST(def.ast)) union(def.name, v);
        }
    }
    const groups = new Map();
    let parseErrorBucket = null;
    for (const eq of equations) {
        if (!eq.allVars || eq.allVars.size === 0) {
            if (!parseErrorBucket) parseErrorBucket = [];
            parseErrorBucket.push(eq);
            continue;
        }
        const rep = find([...eq.allVars][0]);
        if (!groups.has(rep)) groups.set(rep, []);
        groups.get(rep).push(eq);
    }
    const result = [...groups.values()];
    if (parseErrorBucket) result.push(parseErrorBucket);
    return result;
}

/**
 * Partition equations into independent components and solve each separately.
 * Avoids the backtracker's cartesian-product blow-up when independent sub-
 * systems are present (e.g. {b=120, b=-120} alongside {a=120, a=-120}).
 *
 * Per-component solveEquations runs with full declarations and body defs,
 * but skips its own end-of-solve limit validation. The wrapper runs limit
 * validation once on the merged context — this avoids spurious "Variable
 * X has no value" errors for vars belonging to other components that
 * haven't run yet from a given component's perspective.
 *
 * Returns the same shape as solveEquations.
 */
function solveEquationsByComponent(context, declarations, record, equations, bodyDefinitions = []) {
    const components = partitionEquationsByComponent(equations, declarations, bodyDefinitions);
    if (components.length <= 1) {
        return solveEquations(context, declarations, record, equations, bodyDefinitions);
    }
    _trace(`========== Partitioned into ${components.length} independent components ==========`);
    const merged = {
        computedValues: new Map(),
        solved: 0,
        errors: [],
        solveFailures: new Map(),
        equationVarStatus: new Map()
    };
    for (const compEqs of components) {
        const result = solveEquations(context, declarations, record, compEqs, bodyDefinitions, /* skipLimitValidation */ true);
        for (const [k, v] of result.computedValues) merged.computedValues.set(k, v);
        merged.solved += result.solved;
        merged.errors.push(...result.errors);
        for (const [k, v] of result.solveFailures) merged.solveFailures.set(k, v);
        for (const [k, v] of result.equationVarStatus) merged.equationVarStatus.set(k, v);
    }
    // Wrapper-level body-def and limit validation: now context has all
    // components' results, so defs/limits referencing cross-component vars
    // resolve correctly. Body defs reported before limits to match the
    // single-component ordering inside solveEquations.
    reportUnevaluableBodyDefs(bodyDefinitions, context, buildVariablesMap(declarations), merged.errors);
    validateLimits(declarations, context, merged.errors);
    return merged;
}

/**
 * Format output - insert computed values into text
 * @param {string} text - The formula text
 * @param {Array} declarations - Parsed declarations
 * @param {EvalContext} context - Context with all computed values
 * @param {Map} computedValues - Pre-computed values from solveEquations
 * @param {object} record - Record settings for formatting
 * @returns {{ text: string, errors: Array }} Formatted text and any errors
 */
function formatOutput(text, declarations, context, computedValues, record, solveFailures = new Map(), precomputedEquations, precomputedExprOutputs) {
    const errors = [];
    const format = {
        places: record.places != null ? record.places : 4,
        stripZeros: record.stripZeros !== false,
        groupDigits: record.groupDigits || false,
        format: record.format || 'float',
        currencySymbol: record.currencySymbol || '$',
        degreesMode: record.degreesMode
    };

    // Fill empty variable declarations with computed values (or constants)
    // Uses pre-parsed declarations to avoid re-tokenizing lines
    const lines = text.split('\n');
    for (const info of declarations) {
        if (!info.valueTokens || info.valueTokens.length === 0) {
            let value = null;
            // Check for per-declaration re-solve value (OUTPUT-with-limits)
            if (computedValues.has(`__resolvevar_${info.lineIndex}`)) {
                value = computedValues.get(`__resolvevar_${info.lineIndex}`);
                if (value === undefined) continue; // re-solve failed; specific error already pushed
            } else if (context.variables.has(info.name)) {
                value = context.variables.get(info.name);
            } else if (context.constants.has(info.name) && !context.shadowedConstants.has(info.name)) {
                value = context.constants.get(info.name);
                context.usedConstants.add(info.name);
            } else {
                // Check if there was a solve failure for this variable (already reported in solveEquations)
                if (solveFailures.has(info.name)) {
                    // Skip — already reported before expression output evaluation
                } else {
                    // Output declaration with no value is an error
                    const decl = info.declaration;
                    const isOutput = decl.type === VarType.OUTPUT;
                    if (isOutput) {
                        errors.push(`Line ${info.lineIndex + 1}: Variable '${info.name}' has no value to output`);
                    }
                }
                continue;
            }
            // Use pre-parsed declaration to insert value directly (no re-tokenization)
            const decl = info.declaration;
            let formatted;
            // Evaluate angular limits for in-range mod normalization (° format).
            // Silent-fail: if the limits can't evaluate yet, fall back to mod [0, M).
            let limitLow, limitHigh;
            if (decl.format === 'degrees' && decl.limits) {
                try {
                    limitLow = evaluate(parseTokens(decl.limits.lowTokens), context);
                    limitHigh = evaluate(parseTokens(decl.limits.highTokens), context);
                } catch (e) { /* fall back below */ }
            }
            try {
                formatted = formatVariableValue(value, decl.format, decl.fullPrecision, {
                    places: format.places,
                    stripZeros: format.stripZeros,
                    numberFormat: format.format,
                    base: decl.base,
                    groupDigits: format.groupDigits,
                    currencySymbol: format.currencySymbol || '$',
                    degreesMode: format.degreesMode,
                    limitLow, limitHigh
                });
            } catch (e) {
                errors.push(`Line ${info.lineIndex + 1}: ${e.message}`);
                continue;
            }
            const commentInfo = { comment: decl.comment, commentUnquoted: decl.commentUnquoted };
            const markerEndIndex = info.markerEndCol - 1;
            lines[info.lineIndex] = buildOutputLine(lines[info.lineIndex], markerEndIndex, formatted, commentInfo);
        }
    }
    text = lines.join('\n');

    // Handle incomplete equations and expression outputs using pre-computed values.
    // Single split/join cycle for both passes.
    const equations = precomputedEquations;
    const exprOutputs = precomputedExprOutputs;
    const outLines = text.split('\n');

    // Incomplete equations: replacement is scoped to the equation's own
    // source line so a docstring containing the equation text (e.g. comment
    // text mentioning `a =`) doesn't get rewritten.
    for (const eq of equations) {
        const key = `__incomplete_${eq.startLine}`;
        if (!computedValues.has(key)) continue;
        if (eq.startLine < 0 || eq.startLine >= outLines.length) continue;
        const value = computedValues.get(key);
        const formatted = formatNumber(value, format.places, format.stripZeros, format.format, 10, format.groupDigits);
        const eqPattern = eq.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        outLines[eq.startLine] = outLines[eq.startLine].replace(
            new RegExp(eqPattern), eq.text + ' ' + formatted);
    }

    for (const output of exprOutputs) {
        const key = `__exprout_${output.startLine}`;
        if (computedValues.has(key)) {
            const { value, fullPrecision, format: varFormat, base: exprBase } = computedValues.get(key);
            const places = fullPrecision ? 15 : format.places;
            let formatted;
            try {
                formatted = varFormat
                    ? formatVariableValue(value, varFormat, fullPrecision, format)
                    : formatNumber(value, places, format.stripZeros, format.format, exprBase || 10, format.groupDigits, format.places);
            } catch (e) {
                errors.push(`Line ${output.startLine + 1}: ${e.message}`);
                continue;
            }

            // Insert the value after the marker
            const line = outLines[output.startLine];
            const markerEndIndex = output.markerEndCol - 1;
            const commentInfo = { comment: output.comment, commentUnquoted: output.commentUnquoted };
            outLines[output.startLine] = buildOutputLine(line, markerEndIndex, formatted, commentInfo);
        }
    }
    text = outLines.join('\n');

    return { text, errors };
}

/**
 * Remove existing references, trace, and table outputs sections from text.
 * All are appended at the end of each solve and should be stripped first.
 */
function removeReferencesSection(text) {
    const before = text;
    text = stripStaleSections(text);
    // If anything was stripped, leave a single trailing newline
    if (text !== before) text = text.trimEnd() + '\n';
    return text;
}

/**
 * Append solve trace section showing the outer-solve decision steps as text.
 * Headers (---..., ===...) are emitted as "*label" lines that render as
 * prominent section headers in the variables panel; content lines are
 * grouped into multi-line quoted comment blocks. Appended at the end of text.
 */
function appendTraceSection(text, trace) {
    if (!trace || trace.length === 0) return text;

    const out = ['"*--- Solve Trace ---"'];
    let contentBuf = [];
    const flushContent = () => {
        if (contentBuf.length > 0) {
            out.push('"' + contentBuf.join('\n') + '\n"');
            contentBuf = [];
        }
    };
    const isHeader = (line) => /^(-{3,}|={3,})/.test(line);
    for (const line of trace) {
        if (isHeader(line)) {
            flushContent();
            out.push(`"*${line}"`);
        } else {
            contentBuf.push(line);
        }
    }
    flushContent();

    return text.trimEnd() + '\n\n\n\n' + out.join('\n');
}

/**
 * Append table outputs section showing table results as text
 */
function appendTableOutputsSection(text, tables) {
    if (!tables || tables.length === 0) return text;

    // Check if any tables have data
    const isGridType = (t) => t.type === 'grid' || t.type === 'gridGraph';
    const hasTables = tables.some(t => {
        if (isGridType(t)) return t.grid && t.grid.length > 0;
        if (t.type === 'vectorDraw') return t.vectors && t.vectors.length > 0;
        return t.rows && t.rows.length > 0;
    });
    if (!hasTables) return text;

    const lines = ['"--- Table Outputs ---"'];

    for (const table of tables) {
        // Title line with table type prefix. Append a "(N/M solved)" indicator
        // inside the title quotes when the table didn't fully solve — matches
        // the UI's variables panel status display (see CLAUDE.md
        // "Solve status indicator").
        if (table.title) {
            const status = table.solveInfo
                ? ` (${table.solveInfo.solved}/${table.solveInfo.total} solved)`
                : '';
            lines.push(`${table.keyword} "${table.title}${status}"`);
        }

        if (isGridType(table)) {
            if (!table.grid || table.grid.length === 0) continue;
            lines.push(`"${table.iter1Label}"\t"${table.iter2Label}"\t"${table.cellHeader}"`);
            lines.push(`\t${table.colValues.join('\t')}`);
            for (let r = 0; r < table.rowValues.length; r++) {
                lines.push(`${table.rowValues[r]}\t${table.grid[r].join('\t')}`);
            }
        } else if (table.type === 'vectorDraw') {
            if (!table.vectors || table.vectors.length === 0) continue;
            // Each vector has its own set of 4 column labels, so emit a header+value
            // pair per vector. This keeps every label paired with its value even when
            // different vectors use different column names.
            for (const v of table.vectors) {
                if (v.cols) {
                    lines.push(v.cols.map(c => '"' + (c.header || c.name) + '"').join('\t'));
                }
                lines.push((v.formatted || []).join('\t'));
            }
        } else {
            if (!table.rows || table.rows.length === 0) continue;
            lines.push(table.columns.map(c => '"' + (c.header || c.name) + '"').join('\t'));
            for (const row of table.rows) {
                lines.push(row.join('\t'));
            }
        }
        lines.push(''); // blank line between tables
    }

    // Strip only trailing newlines — using `trimEnd()` would also strip
    // tabs, eating data rows whose cells are all blank (e.g. `'\t\n'`
    // for a 2-column row of two empty strings).
    text = text.trimEnd() + '\n\n' + lines.join('\n').replace(/\n+$/, '');
    return text;
}

/**
 * Append references section showing used constants and functions
 */
function appendReferencesSection(text, context) {
    const usedConstants = context.getUsedConstants();
    const usedFunctions = context.getUsedFunctions();

    // Skip if nothing was used from Constants/Functions records
    if (usedConstants.size === 0 && usedFunctions.size === 0) {
        return text;
    }

    const lines = ['"*--- Reference Constants and Functions ---"'];

    // Add used constants (including those shadowed by local declarations)
    // Use ->> so they appear as full-precision read-only output rows in the panel
    for (const name of [...usedConstants].sort()) {
        const value = context.constants.get(name);
        const comment = context.constantComments.get(name);
        if (value !== undefined) {
            let line = `${name}->> ${value}`;
            if (comment) {
                line += ` "${comment}"`;
            }
            lines.push(line);
        }
    }

    // Add functions
    for (const name of [...usedFunctions].sort()) {
        const func = context.userFunctions.get(name);
        if (func && func.sourceText) {
            lines.push(func.sourceText);
        }
    }

    if (lines.length > 1) {
        text = text.trimEnd() + '\n\n\n\n' + lines.join('\n');
    }

    return text;
}

/**
 * Main solve function - orchestrates discovery, solving, and formatting
 * @param {boolean} traceMode - If true, collect a user-visible solve trace
 * @param {boolean} includeTableOutputs - If true, append "--- Table Outputs ---"
 *   section to the text. Defaults off so the section is opt-in per solve
 *   (e.g. via Shift+Solve).
 * @param {Array<number>|null} keepOutputLines - 1-based lines of output
 *   declarations the user typed a value into since the last solve. Those
 *   values are NOT cleared before solving, so they act as the givens and the
 *   other outputs are re-derived from them (e.g. the Conversions records).
 */
function solveRecord(text, context, record, parserTokens, skipTables = false, traceMode = false, includeTableOutputs = false, keepOutputLines = null) {
    // Set up trace buffer for this solve (outer only — paused during table eval)
    const prevTraceBuffer = _traceBuffer;
    if (traceMode) _traceBuffer = [];

    // Remove any existing references, trace, and table outputs sections before solving
    text = removeReferencesSection(text);

    let allTokens = parserTokens;

    // Capture pre-solve values (before they are cleared)
    // These are available via the ? operator and as stale fallback for ~
    context.preSolveValues = context.preSolveValues || capturePreSolveValues(text, allTokens);

    // Detect table definitions and build skip set
    const tableDefs = findTableDefinitions(text, allTokens);
    const tableLines = new Set();
    for (const td of tableDefs) {
        for (let l = td.startLine; l <= td.endLine; l++) tableLines.add(l);
    }
    // Merge table lines into function def lines for equation skipping
    if (context.localFunctionLines) {
        for (const l of tableLines) context.localFunctionLines.add(l);
    }

    // Clear output variables and expression outputs so they become unknowns for solving
    // Uses 'solve' mode to also clear persistent outputs (:> :>>)
    // User-entered output values (keepOutputLines) are skipped so they stay as givens.
    let clearSkipLines = tableLines;
    if (keepOutputLines && keepOutputLines.length > 0) {
        clearSkipLines = new Set([...tableLines, ...keepOutputLines]);
    }
    const clearResult = clearVariables(text, 'solve', allTokens, clearSkipLines.size > 0 ? clearSkipLines : null);
    text = clearResult.text;
    allTokens = clearResult.allTokens;

    // Clear usage tracking from any previous solve
    context.clearUsageTracking();

    // Pass 1: Variable Discovery (parses declarations, evaluates definitions)
    const discovery = discoverVariables(text, context, record, allTokens, tableLines.size > 0 ? tableLines : null,
        keepOutputLines && keepOutputLines.length > 0 ? new Set(keepOutputLines) : null);
    text = discovery.text;
    allTokens = discovery.allTokens;
    const declarations = discovery.declarations;
    const errors = [...(context.functionErrors || []), ...discovery.errors];

    // Save pre-solve variable state for tables. Captured BEFORE the outer
    // equation solve so that equation-solved intermediates (e.g. `adjTemp`
    // falling out of a chain of equations, or any unknown Brent's resolves
    // for an OUTPUT decl) do NOT leak into the per-cell context — those are
    // outer-iteration-specific and would be stale if the table iterates a
    // var they depend on. Tables get only outer's input decls (`v: 5`,
    // `v<- 5`, etc.); input decls with expression values (`v: x*2`) get
    // synced back below after solveEquations evaluates them. This matches
    // the design rule: input decls are constraints inherited by tables;
    // intermediates and OUTPUT-decl results are not.
    const preSolveVars = new Map(context.variables);

    // Trace discovered variables (grouped by whether they have a known value)
    if (_traceBuffer !== null) {
        _trace('--- Variable discovery ---');
        const withValue = [];
        const unknown = [];
        for (const decl of declarations) {
            if (context.hasVariable(decl.name)) {
                withValue.push(`${decl.name} = ${context.getVariable(decl.name)}`);
            } else {
                unknown.push(decl.name);
            }
        }
        if (withValue.length > 0) {
            _trace('  known:');
            for (const line of withValue) _trace(`    ${line}`);
        }
        if (unknown.length > 0) {
            _trace(`  unknown: ${unknown.join(', ')}`);
        }
    }

    // Find equations and expression outputs
    const { equations: outerEquations, exprOutputs } = findEquationsAndOutputs(text, allTokens, context.localFunctionLines);
    preParseEquations(outerEquations);

    if (_traceBuffer !== null && outerEquations.length > 0) {
        _trace(`--- Equations (${outerEquations.length}) ---`);
        for (const eq of outerEquations) {
            const modTag = eq.modN ? ' [°=]' : '';
            _trace(`  line ${eq.startLine + 1}${modTag}: ${eq.text.substring(0, 80)}`);
        }
    }

    // Build body definitions from declarations that couldn't evaluate during discovery
    // (e.g. x<- pmt*2 where pmt is equation-solved). solveEquations retries these.
    const bodyDefinitions = [];
    for (const decl of declarations) {
        if (decl.valueTokens && decl.valueTokens.length > 0 &&
            decl.value === null &&
            decl.declaration.type !== VarType.OUTPUT) {
            try {
                const exprText = tokensToText(decl.valueTokens).trim();
                bodyDefinitions.push({ name: decl.name, ast: parseTokens(decl.valueTokens), exprText });
            } catch (e) {
                errors.push(`Line ${decl.lineIndex + 1}: Cannot evaluate "${tokensToText(decl.valueTokens).trim()}" - ${e.message}`);
            }
        }
    }

    // Pass 2: Equation Solving
    const solveResult = solveEquationsByComponent(context, declarations, record, outerEquations, bodyDefinitions);
    const failedVars = new Set(context.failedVars || []);  // before tables add their own
    errors.push(...solveResult.errors);

    // Update preSolveVars with body definitions resolved by solveEquations
    // (safe: these are INPUT definitions, not equation intermediates)
    for (const { name } of bodyDefinitions) {
        if (context.hasVariable(name)) preSolveVars.set(name, context.getVariable(name));
    }

    // Re-solve each OUTPUT-with-limits via full pipeline. INPUT drives the main
    // solve; OUTPUT-with-limits is a display instruction that does its own
    // complete solve (fast path when main value is in limits). Each OUTPUT
    // stores its result under `__resolvevar_${lineIndex}` so multiple outputs
    // of the same variable with different limits produce distinct display values.
    const computedValues = solveResult.computedValues;
    for (const decl of declarations) {
        if (decl.declaration.type !== VarType.OUTPUT) continue;
        if (!decl.declaration.limits) continue;
        const { value, reason, errors: reErrors } = resolveWithLimits(
            decl.name, decl.declaration, outerEquations, declarations,
            context, record, preSolveVars, decl.lineIndex);
        errors.push(...reErrors);
        if (reason === 'noEquation' && !solveResult.solveFailures.has(decl.name)) {
            errors.push(`Line ${decl.lineIndex + 1}: No equation references '${decl.name}' — cannot apply limits`);
        }
        computedValues.set(`__resolvevar_${decl.lineIndex}`, value);
    }

    // Evaluate expression outputs
    for (const output of exprOutputs) {
        if (computedValues.has(`__exprout_${output.startLine}`)) continue;
        if (!output.recalculates && output.valueTokens && output.valueTokens.length > 0) continue;
        try {
            const ast = parseTokens(output.exprTokens);
            const value = evaluate(ast, context);
            computedValues.set(`__exprout_${output.startLine}`, {
                value, fullPrecision: output.fullPrecision,
                marker: output.marker, format: output.format, base: output.base
            });
        } catch (e) {
            errors.push(`Line ${output.startLine + 1}: ${e.message}`);
        }
    }

    // Pass 3: Format Output
    const formatResult = formatOutput(text, declarations, context, computedValues, record, solveResult.solveFailures, outerEquations, exprOutputs);
    text = formatResult.text;
    errors.push(...formatResult.errors);

    // Pass 4: Evaluate tables (after all normal solving is complete) — pause tracing
    const tables = [];
    if (!skipTables) {
        const savedBuf = _traceBuffer;
        _traceBuffer = null; // skip table internals in trace
        const savedVars = new Map(context.variables);
        const savedDeclared = new Set(context.declaredVariables);
        for (const td of tableDefs) {
            // Restore outer context so tables don't leak state to each other.
            // Both `variables` and `declaredVariables` need restoring: setVariable
            // adds to both, and `evaluate` distinguishes "no value" (declared) vs
            // "undefined" (not declared) when reporting errors — leaking
            // declaredVariables makes identical tables report different errors.
            context.variables = new Map(savedVars);
            context.declaredVariables = new Set(savedDeclared);
            const tableResult = evaluateTable(td, context, record, outerEquations, preSolveVars);
            errors.push(...tableResult.errors);
            tables.push(tableResult);
        }
        context.variables = savedVars;
        context.declaredVariables = savedDeclared;
        _traceBuffer = savedBuf;
    }

    // Pass 5: Append references section showing used constants and functions
    // Skip for reference records (Constants, Functions, Default Settings)
    const isInReferenceCategory = record.category === 'Reference';
    if (!isInReferenceCategory) {
        text = appendReferencesSection(text, context);
    }

    // Pass 6: Append trace section (before table outputs) and table outputs section
    const trace = (traceMode && _traceBuffer) ? _traceBuffer.slice() : null;
    if (trace && trace.length > 0) {
        text = appendTraceSection(text, trace);
    }
    if (includeTableOutputs) {
        text = appendTableOutputsSection(text, tables);
    }

    // Restore previous trace buffer
    _traceBuffer = prevTraceBuffer;

    // Dedup errors: main solve and each slow-path re-solve can produce
    // overlapping messages (e.g. the same balance error surfacing from
    // multiple OUTPUT-with-limits re-solves, or a slow-path message
    // identical to one already pushed by main solve). Drop exact duplicates,
    // then sort by source-line number so the displayed order matches the
    // top-to-bottom order of the gutter markers in the editor. Errors
    // without a `Line N:` prefix (none currently, but defensive) sort last.
    // Array.prototype.sort is stable, so two errors on the same line keep
    // their original insertion order.
    const dedupedErrors = [...new Set(errors)];
    dedupedErrors.sort((a, b) => {
        const ma = a.match(/^Line (\d+):/);
        const mb = b.match(/^Line (\d+):/);
        const na = ma ? parseInt(ma[1], 10) : Infinity;
        const nb = mb ? parseInt(mb[1], 10) : Infinity;
        return na - nb;
    });

    return { text, solved: solveResult.solved, errors: dedupedErrors, equationVarStatus: solveResult.equationVarStatus, tables, trace, failedVars };
}

/**
 * The standard two-pass solve, shared by the solve worker (production) and the
 * test scripts (run-tests.js / gen-expected.js) so the sequence lives in one
 * place. Builds its own EvalContexts from the given inputs — all cloneable, so
 * the worker can call it after receiving them over postMessage.
 *
 * Pass 1 skips tables (captures pre-solve values, clears outputs). The re-solve
 * computes tables, does the idempotency/rounding check, and gives cleared
 * variables a second chance; it inherits pass 1's preSolveValues so x~ counters
 * don't double-increment. The first-pass trace is re-appended (the re-solve
 * strips it).
 *
 * Returns { text, solved, errors, equationVarStatus, tables }. `solved` is the
 * first-pass count (drives the "Solved N" status); errors/status/tables come
 * from the re-solve.
 *
 * @param {object} opts - { traceMode, includeTableOutputs, keepOutputLines }
 *   (keepOutputLines: see solveRecord — applied to both passes so a
 *   user-entered output stays the given through the re-solve too)
 */
function solveRecordTwoPass(text, record, parsedConstants, parsedFunctions, opts = {}) {
    const traceMode = opts.traceMode || false;
    const includeTableOutputs = opts.includeTableOutputs || false;
    const keepOutputLines = opts.keepOutputLines || null;

    const tokens1 = new Tokenizer(text).tokenize();
    const context = createEvalContext(record, parsedConstants, parsedFunctions, text, tokens1);
    const result = solveRecord(text, context, record, tokens1, true, traceMode, includeTableOutputs, keepOutputLines);

    let outText = result.text;
    const tokens2 = new Tokenizer(outText).tokenize();
    const verifyContext = createEvalContext(record, parsedConstants, parsedFunctions, outText, tokens2);
    verifyContext.preSolveValues = context.preSolveValues;
    // The values pass 1 worked out aren't "known" to the verify pass's failure
    // coloring (see knownAtStart in solveEquations) — when pass 1 failed too.
    // If pass 1 balanced, a verify failure comes from rounding the written-back
    // values (a<- 1.414 written as 1), and those are what to color.
    if (result.errors && result.errors.length > 0) verifyContext.workedOutBefore = context.workedOut || null;
    const verifyResult = solveRecord(outText, verifyContext, record, tokens2, false, false, includeTableOutputs, keepOutputLines);
    outText = verifyResult.text;

    // A solve that failed leaves the inputs it worked out blank, as they
    // started: written back, they'd count as supplied values on the next solve
    // (ratio = h/w with blank h<- w<- and a given area that doesn't fit: ⟲ on
    // another value would still fail against the pinned h and w). Only inputs
    // in an equation group that failed in both passes — not one that solved
    // beside an unrelated error, and not when pass 1 balanced it (then the
    // verify failure comes from rounding the written-back values, which are
    // worth seeing).
    const failed = [...result.failedVars].filter(v => verifyResult.failedVars.has(v));
    if (failed.length > 0) {
        const failedSet = new Set(failed);
        const blank = new Set();
        for (const [n, name] of findBlankInputLines(text, tokens1)) {  // (givens are outputs: never in it)
            if (failedSet.has(name)) blank.add(n);
        }
        if (blank.size > 0) {
            // clearVariables 'all' with every other line skipped
            outText = clearVariables(outText, 'all', new Tokenizer(outText).tokenize(),
                { has: n => !blank.has(n) }).text;
        }
    }

    if (traceMode && result.trace && result.trace.length > 0) {
        outText = appendTraceSection(outText, result.trace);
    }

    return {
        text: outText,
        solved: result.solved,
        errors: verifyResult.errors,
        equationVarStatus: verifyResult.equationVarStatus,
        tables: verifyResult.tables || []
    };
}

/**
 * Evaluate a table definition (unified 1D/2D).
 * Parses body for iterators (x<- 0..4), unknowns (z<-), definitions (v: 10),
 * outputs (z->), and equations. Dimensionality determined by iterator count.
 */
// Reconstruct the limits text from parsed token arrays for use in auto-
// generated column headers (e.g. `x[1:8]` instead of just `x` when the
// declaration is `x[1:8]->` with no user-provided label). Returns ''
// when the declaration has no limits.
function buildLimitsSuffix(limits) {
    if (!limits || !limits.lowTokens || !limits.highTokens) return '';
    const lo = tokensToText(limits.lowTokens).trim();
    const hi = tokensToText(limits.highTokens).trim();
    const step = limits.stepTokens ? ':' + tokensToText(limits.stepTokens).trim() : '';
    return `[${lo}:${hi}${step}]`;
}

/**
 * Expand an evaluated iterator ({ start, end, step }) into its value list.
 * Allows up to cap+1 entries (the length check runs after push); callers
 * compare totals against their own row limits afterward.
 */
function buildIterValues(iter, cap = 10000) {
    const arr = [];
    for (let i = 0; ; i++) {
        const v = iter.start + i * iter.step;
        if (iter.step > 0 ? v > iter.end : v < iter.end) break;
        arr.push(v);
        if (arr.length > cap) break;
    }
    return arr;
}

function evaluateTable(tableDef, context, record, outerEquations, preSolveVars) {
    const errors = [];
    const isGrid = tableDef.keyword === 'grid' || tableDef.keyword === 'gridgraph';
    const isGridGraph = tableDef.keyword === 'gridgraph';
    const isVectorDraw = tableDef.keyword === 'vectordraw';
    const isTable = tableDef.keyword === 'table' || tableDef.keyword === 'tablegraph';
    const keyword = tableDef.keyword;
    const emptyResult = () => {
        if (isGrid) return { type: 'grid', keyword, title: tableDef.title, iter1Label: '', iter2Label: '', rowValues: [], colValues: [], cellHeader: '', grid: [], fontSize: null, startLine: tableDef.startLine, endLine: tableDef.endLine, errors };
        if (isVectorDraw) return { type: 'vectorDraw', keyword, title: tableDef.title, vectorType: (tableDef.vectorType || '').toLowerCase() || null, vectors: [], formatOpts: null, fontSize: null, startLine: tableDef.startLine, endLine: tableDef.endLine, errors };
        return { type: 'table', keyword, title: tableDef.title, columns: [], rows: [], fontSize: null, startLine: tableDef.startLine, endLine: tableDef.endLine, errors };
    };

    // Evaluate optional font size
    let fontSize = null;
    if (tableDef.fontSizeExpr) {
        try { fontSize = evaluate(parseExpression(tableDef.fontSizeExpr), context); } catch (e) { }
    }

    // Parse body lines: iterators, definitions, unknowns, outputs, equations
    const bodyTokens = new Tokenizer(tableDef.bodyText).tokenize();
    const iterators = [];    // { name, startExpr, endExpr, stepExpr, header }
    const definitions = [];  // { name, exprText, limits }
    const unknowns = [];     // { name, limits }
    const columns = [];      // { name, header, format, fullPrecision, base, limits, ast }
    const declaredNames = new Set(); // track duplicate input declarations

    for (let i = 0; i < bodyTokens.length; i++) {
        const lineTokens = bodyTokens[i].filter(t => t.type !== TokenType.EOF);
        if (lineTokens.length === 0) continue;

        const parsed = parseMarkedLine(tableDef.bodyLines[i] || '', lineTokens);
        if (!parsed) continue;

        if (parsed.kind === 'declaration') {
            // Check for duplicate input declarations
            if (parsed.type === VarType.INPUT && declaredNames.has(parsed.name)) {
                errors.push(`Line ${tableDef.startLine + i}: Variable "${parsed.name}" is already defined`);
                continue;
            }
            if (parsed.type === VarType.INPUT) {
                declaredNames.add(parsed.name);
                // Check if valueTokens contain DOT_DOT → iterator
                const hasDotDot = parsed.valueTokens && parsed.valueTokens.some(t => t.type === TokenType.DOT_DOT);
                if (hasDotDot) {
                    // Parse range: start..end or start..end..step
                    const parts = [[]];
                    for (const t of parsed.valueTokens) {
                        if (t.type === TokenType.DOT_DOT) parts.push([]);
                        else parts[parts.length - 1].push(t);
                    }
                    if (parts.length >= 2) {
                        iterators.push({
                            name: parsed.name,
                            startExpr: tokensToText(parts[0]).trim(),
                            endExpr: tokensToText(parts[1]).trim(),
                            stepExpr: parts.length >= 3 ? tokensToText(parts[2]).trim() : null,
                            header: (parsed.label && parsed.label.trim()) || parsed.name,
                            lineIdx: i
                        });
                    }
                } else if (parsed.valueTokens && parsed.valueTokens.length > 0) {
                    // Definition with expression
                    const exprText = parsed.valueTokens.map(t => (t.ws || '') + (typeof t.value === 'object' ? t.value.raw || t.value : t.value)).join('');
                    definitions.push({ name: parsed.name, exprText, limits: parsed.limits || null, lineIdx: i });
                } else {
                    // Bare declaration → unknown for equation solving
                    unknowns.push({ name: parsed.name, limits: parsed.limits || null, lineIdx: i });
                }
            } else if (parsed.type === VarType.OUTPUT) {
                columns.push({
                    name: parsed.name,
                    header: (parsed.label && parsed.label.trim()) || (parsed.name + buildLimitsSuffix(parsed.limits)),
                    format: parsed.format || null,
                    fullPrecision: parsed.fullPrecision || false,
                    base: parsed.base || 10,
                    limits: parsed.limits || null
                });
            }
        } else if (parsed.kind === 'expression-output') {
            const exprText = tokensToText(parsed.exprTokens).trim();
            const name = parsed.name || exprText;
            let ast = null;
            try { ast = parseExpression(exprText); } catch (e) {
                errors.push(`Line ${tableDef.startLine}: Error in table expression '${exprText}' — ${e.message}`);
            }
            columns.push({
                name, header: (parsed.label && parsed.label.trim()) || (name + buildLimitsSuffix(parsed.limits)),
                format: parsed.format || null, fullPrecision: parsed.fullPrecision || false,
                base: parsed.base || 10, limits: parsed.limits || null, ast
            });
        }
    }

    // Find equations in body — if none, inherit outer equations from the record
    const bodyEqs = findEquationsAndOutputs(tableDef.bodyText, bodyTokens, null);
    const equations = bodyEqs.equations.length > 0 ? bodyEqs.equations : (outerEquations || []);
    preParseEquations(equations); // no-op if outer equations already parsed

    // Pre-parse definition expressions and cache each one's referenced var
    // names — the badVars propagation loop walks defASTs once per fixpoint
    // pass per row, and findVariablesInAST allocates a fresh Set every call.
    const defASTs = [];
    for (const def of definitions) {
        if (!def.exprText) { defASTs.push({ name: def.name, ast: null, vars: null }); continue; }
        try {
            const ast = parseExpression(def.exprText.trim());
            defASTs.push({ name: def.name, ast, vars: findVariablesInAST(ast) });
        }
        catch (e) { defASTs.push({ name: def.name, ast: null, vars: null }); }
    }
    // Add unknowns as bare entries (no AST)
    for (const unk of unknowns) {
        defASTs.push({ name: unk.name, ast: null, vars: null });
    }
    // Same for AST output columns — findVariablesInAST is hit per row.
    for (const col of columns) {
        if (col.ast) col.astVars = findVariablesInAST(col.ast);
    }
    // Iterator names — used by per-row blanking (iterators are exempt from
    // blanking on balance failure because they're the user's input axis) and
    // by bodyOwnedNames below. Computed once at table init since iterators
    // don't change between rows.
    const iteratorNames = new Set(iterators.map(it => it.name));

    // Names the table body owns: iterators (set per row), plus inputs and
    // definitions (NOT inherited from the outer solve). Used by getColumnValue's
    // resolveWithLimits call to decide whether the fast path may use the
    // existing context value or must re-solve per row — for non-body-owned
    // names (i.e. inherited outer values) the per-row iterator state may
    // demand a different value.
    const bodyOwnedNames = new Set([
        ...iteratorNames,
        ...defASTs.map(d => d.name)
    ]);

    // Pre-evaluate body definitions needed for iterator bounds
    // (e.g., lastPmt: years*pmtsYr - pmtDue used in paymentNum: 0..lastPmt)
    for (const { name, ast } of defASTs) {
        if (!ast) continue;
        try {
            context.setVariable(name, evaluate(ast, context));
        } catch (e) {
            // May depend on iterators or unknowns — skip, will be evaluated later
        }
    }

    // Evaluate iterator bounds
    const evaledIterators = [];
    for (const iter of iterators) {
        try {
            const start = evaluate(parseExpression(iter.startExpr), context);
            const end = evaluate(parseExpression(iter.endExpr), context);
            let step;
            if (iter.stepExpr) {
                step = evaluate(parseExpression(iter.stepExpr), context);
            } else {
                step = start <= end ? 1 : -1;
            }
            if (step === 0) {
                errors.push(`Line ${tableDef.startLine}: Table step cannot be zero for '${iter.name}'`);
                return emptyResult();
            }
            if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(step)) {
                errors.push(`Line ${tableDef.startLine}: Table bounds for '${iter.name}' must be finite (got start=${start}, end=${end}, step=${step})`);
                return emptyResult();
            }
            evaledIterators.push({ ...iter, start, end, step });
        } catch (e) {
            errors.push(`Line ${tableDef.startLine}: Table bounds error for '${iter.name}' — ${e.message}`);
            return emptyResult();
        }
    }

    // Check for unused declared variables (iterators, unknowns, definitions).
    // Definition and column var sets were already computed above (defASTs,
    // col.astVars) — reuse them rather than re-parsing.
    const referencedVars = new Set();
    for (const eq of equations) {
        for (const v of eq.allVars) referencedVars.add(v);
    }
    for (const { vars } of defASTs) {
        if (vars) for (const v of vars) referencedVars.add(v);
    }
    for (const col of columns) {
        if (col.astVars) {
            for (const v of col.astVars) referencedVars.add(v);
        }
        referencedVars.add(col.name);
    }
    for (const iter of iterators) {
        // Include variables used in iterator bounds (e.g., lastPmt in 0..lastPmt).
        // Iterators themselves aren't checked for "unused" — they may legitimately
        // exist just to drive row count (e.g. produce N copies of the same row, or
        // an outer counter for a nested iterator). Unknowns and definitions still
        // get the check because they're load-bearing — an unreferenced unknown
        // can never be solved, and an unreferenced definition is wasted work.
        for (const expr of [iter.startExpr, iter.endExpr, iter.stepExpr]) {
            if (expr) {
                try { for (const v of findVariablesInAST(parseExpression(expr))) referencedVars.add(v); }
                catch (e) { }
            }
        }
    }
    for (const unk of unknowns) {
        if (!referencedVars.has(unk.name)) {
            errors.push(`Line ${tableDef.startLine + unk.lineIdx}: Table variable '${unk.name}' is not used in any equation or output`);
        }
    }
    for (const def of definitions) {
        if (!referencedVars.has(def.name)) {
            errors.push(`Line ${tableDef.startLine + def.lineIdx}: Table variable '${def.name}' is not used in any equation or output`);
        }
    }

    // Expand \expr\ in title before iteration modifies context
    const expandedTitle = tableDef.title ? expandInlineExprs(tableDef.title, context, record) : '';

    const formatOpts = {
        places: record.places != null ? record.places : 4,
        stripZeros: record.stripZeros !== false,
        numberFormat: record.format || 'float',
        groupDigits: record.groupDigits || false,
        currencySymbol: record.currencySymbol || '$',
        degreesMode: record.degreesMode
    };

    // Build declarations for solveEquations from table body definitions and limits
    const tableDeclarations = [];
    for (const def of definitions) {
        tableDeclarations.push({
            name: def.name, value: null,
            declaration: { type: VarType.INPUT, limits: def.limits || null }
        });
    }
    for (const unk of unknowns) {
        tableDeclarations.push({
            name: unk.name, value: null,
            declaration: { type: VarType.INPUT, limits: unk.limits || null }
        });
    }
    for (const col of columns) {
        if (col.limits) {
            tableDeclarations.push({
                name: col.name, value: null,
                declaration: { type: VarType.OUTPUT, limits: col.limits, format: col.format }
            });
        }
    }

    // Structural check: columns with limits but no body equation referencing the
    // variable can't be re-solved. Report once (not per row/cell) and mark in
    // noEquationColumns so getColumnValue returns undefined without attempting
    // a guaranteed-to-fail re-solve.
    const noEquationColumns = new Set();
    for (const col of columns) {
        if (!col.limits || col.ast) continue;
        const hasEq = equations.some(eq =>
            eq.leftAST && eq.rightAST && eq.allVars && eq.allVars.has(col.name));
        if (!hasEq) {
            noEquationColumns.add(col.name);
            errors.push(`Line ${tableDef.startLine}: No equation references '${col.name}' — cannot apply limits`);
        }
    }

    // Per-cell balance check inputs: every well-formed equation. The previous
    // version filtered to equations whose allVars directly intersected the
    // unknowns, but that missed indirect references — e.g. `a/sin(A) = b/sin(B)`
    // uses `a, b, A, B` (none of them the actual unknowns `cmg, drift`), yet
    // the equation's truth depends on cmg/drift through the substitutions
    // `a = drift, A = cmg - cts, B = set - cmg`. Checking every equation uniformly
    // catches these cases; equations whose vars all come from preSolveVars still
    // balance trivially (they balanced in the outer solve), so the extra checks
    // are cheap no-ops.
    const balancePlaces = record.places != null ? record.places : 4;
    const balanceEquations = [];
    for (const eq of equations) {
        if (!eq.leftAST || !eq.rightAST) continue;
        const eqVars = new Set([
            ...findVariablesInAST(eq.leftAST),
            ...findVariablesInAST(eq.rightAST)
        ]);
        balanceEquations.push({
            leftAST: eq.leftAST, rightAST: eq.rightAST, modN: eq.modN, eqVars
        });
    }

    // Per-cell pre-solve snapshot used by getColumnValue's OUTPUT-with-limits
    // re-solve path. Captured after iterators are set but before solveEquations
    // runs, so re-solves restart from the row's clean state (not outer
    // preSolveVars, which would lose iterator values).
    let cellPreSolveVars = null;

    // Shared per-cell evaluation: reset context, set up variables, solve via solveEquations
    function evaluateCell(iterValues) {
        // Reset to pre-solve state (user declarations only, no equation-computed values)
        if (preSolveVars) context.variables = new Map(preSolveVars);
        // Clear body variables for re-evaluation per row
        for (const { name, ast } of defASTs) {
            context.variables.delete(name);
            if (!ast) context.declareVariable(name); // unknowns need declaration
        }
        // Set iterators
        for (const iv of iterValues) {
            context.setVariable(iv.name, iv.value);
        }
        // Snapshot for per-column re-solves (before solveEquations mutates context)
        cellPreSolveVars = new Map(context.variables);
        // Solve with body definitions handled inside the iterative loop
        const solveResult = solveEquationsByComponent(context, tableDeclarations, record, equations, defASTs);
        // Collect variables that failed to solve
        const badVars = new Set(solveResult.solveFailures.keys());
        // On balance failure, blank every variable in the failing equation
        // except iterators. Iterators are the user's input axis — blanking
        // them would hide which row failed. Other vars (outer INPUTs with
        // limits, outer constants referenced by the equation) get blanked
        // too: their currently-displayed values aren't consistent with the
        // equation for this row, so showing them is misleading.
        const isBlankable = (name) => !iteratorNames.has(name);

        // Per-cell balance check: track failure separately from blanking,
        // because a row can fail balance without any var to blame (e.g. the
        // user's outer INPUTs and the iterator together don't satisfy an
        // equation). The row still counts as unsolved — we just don't hide
        // any column. Vars in the failing equation get blanked (except
        // iterators); the propagation loop below transitively reaches
        // unknowns connected through shared variables.
        let balanceFailed = false;
        for (const beq of balanceEquations) {
            try {
                const leftVal = evaluate(beq.leftAST, context);
                const rightVal = evaluate(beq.rightAST, context);
                const modN = beq.modN ? (record.degreesMode ? 360 : 2 * Math.PI) : null;
                const result = modN
                    ? modCheckBalance(leftVal, rightVal, modN, balancePlaces)
                    : checkBalance(leftVal, rightVal, balancePlaces);
                if (!result.balanced) {
                    balanceFailed = true;
                    for (const v of beq.eqVars) {
                        if (isBlankable(v)) badVars.add(v);
                    }
                }
            } catch (e) { }
        }
        // Transitive propagation: if any variable in an equation is already
        // bad, treat the equation's other body-derived vars as bad too —
        // their values were computed from (or constrained with) a bad var.
        // Same for body definitions (`w: z*3`): if z is bad, w (computed
        // from z) is bad too. Handles cases like `x = x + 1` (fails → x bad)
        // then `x = z` (balances trivially because z was derived from x, but
        // z is still unreliable). Outer INPUTs and iterators aren't propagated
        // to (their values came from the user, not from the failing solve).
        // Repeat until stable.
        let changed = true;
        while (changed) {
            changed = false;
            for (const beq of balanceEquations) {
                let hasBad = false;
                for (const v of beq.eqVars) {
                    if (badVars.has(v)) { hasBad = true; break; }
                }
                if (!hasBad) continue;
                for (const v of beq.eqVars) {
                    if (isBlankable(v) && !badVars.has(v)) {
                        badVars.add(v);
                        changed = true;
                    }
                }
            }
            for (const { name, vars } of defASTs) {
                if (!vars || badVars.has(name) || !isBlankable(name)) continue;
                for (const v of vars) {
                    if (badVars.has(v)) {
                        badVars.add(name);
                        changed = true;
                        break;
                    }
                }
            }
        }
        return { badVars, balanceFailed };
    }

    // Extract a column's value after evaluateCell ran. Three cases:
    //   AST column (`Label z+1->`)  → evaluate expression
    //   Column with limits          → full-pipeline re-solve (fast path if
    //                                 the cell-solve value is already in range)
    //   Plain column (`z->`)        → read from context
    // Callers apply their own badVars filter and angular normalization.
    function getColumnValue(col) {
        if (col.ast) {
            try { return evaluate(col.ast, context); } catch (e) { return undefined; }
        }
        if (col.limits) {
            if (noEquationColumns.has(col.name)) return undefined;
            const { value } = resolveWithLimits(
                col.name, col, equations, tableDeclarations,
                context, record, cellPreSolveVars, undefined, bodyOwnedNames);
            return value;
        }
        return context.getVariable(col.name);
    }

    // ==================== VECTORDRAW (polar/cartesian vector diagram) ====================
    if (isVectorDraw) {
        // Coordinate type is required: navigation (default historic), polar,
        // or cartesian. Validates here so a typo or missing arg fails loudly
        // rather than silently picking a default.
        const validVectorTypes = new Set(['navigation', 'polar', 'cartesian']);
        const vectorType = (tableDef.vectorType || '').toLowerCase();
        if (!vectorType) {
            errors.push(`Line ${tableDef.startLine}: vectorDraw requires a type as the second argument (navigation, polar, or cartesian) — e.g. vectorDraw("Title"; navigation)`);
            return emptyResult();
        }
        if (!validVectorTypes.has(vectorType)) {
            errors.push(`Line ${tableDef.startLine}: vectorDraw type must be one of: navigation, polar, cartesian (got: '${tableDef.vectorType}')`);
            return emptyResult();
        }
        // Each vector is 4 columns. For navigation/polar these are
        // (start_dir, start_mag, end_dir, end_mag); for cartesian they're
        // (start_x, start_y, end_x, end_y). Layout-wise it's identical —
        // only the rendering math differs.
        if (columns.length === 0 || columns.length % 4 !== 0) {
            const cols = vectorType === 'cartesian'
                ? '(start_x, start_y, end_x, end_y per vector)'
                : '(start_dir, start_mag, end_dir, end_mag per vector)';
            errors.push(`Line ${tableDef.startLine}: vectorDraw requires multiples of 4 outputs ${cols}`);
            return emptyResult();
        }
        // Solve once (no iteration yet) — use balance check to suppress bad values
        const { badVars } = evaluateCell([]);
        // Wraparound normalization for 'degrees'-format columns: large values
        // (or bogus solver results far outside the principal range) lose
        // precision in Math.sin/cos when the graph is rendered.
        const angularM = record.degreesMode ? 360 : 2 * Math.PI;
        function getColValue(col) {
            if (!col.ast && badVars.has(col.name)) return undefined;
            let value = getColumnValue(col);
            if (value != null && isFinite(value) && col.format === 'degrees') {
                value = value - angularM * Math.floor(value / angularM);
            }
            return value;
        }
        // Format a column's value for text output using its own format specifier
        function formatColValue(col, value) {
            if (value == null || !isFinite(value)) return '';
            return formatVariableValue(value, col.format, !!col.fullPrecision, formatOpts);
        }
        // Tally solveInfo by *distinct variables* referenced across all
        // columns: how many unique vars produce a renderable value vs. how
        // many are referenced. A var is "solved" if at least one of its
        // columns yields a finite value via getColValue (which accounts for
        // OUTPUT-with-limits no-root cases — main value present in context
        // but per-column re-solve failed). Collapses duplicate var refs
        // across columns and ignores pure-constant columns.
        // Evaluate each column exactly once, up front. A column with limits
        // runs a full resolveWithLimits re-solve inside getColValue, so
        // evaluating per-use would double that work — and two evaluations
        // aren't guaranteed to agree for rand()-dependent records.
        const colValues = columns.map(getColValue);
        const refVars = new Set();
        const solvedRefVars = new Set();
        columns.forEach((col, idx) => {
            if (col.ast) {
                for (const v of findVariablesInAST(col.ast)) refVars.add(v);
            } else if (col.name) {
                refVars.add(col.name);
            }
            const v = colValues[idx];
            if (v !== undefined && isFinite(v)) {
                if (col.ast) {
                    for (const rv of findVariablesInAST(col.ast)) solvedRefVars.add(rv);
                } else if (col.name) {
                    solvedRefVars.add(col.name);
                }
            }
        });
        const solveInfo = solvedRefVars.size < refVars.size
            ? { solved: solvedRefVars.size, total: refVars.size }
            : null;

        // Group columns into vectors of 4 for the output.
        const vectors = [];
        for (let i = 0; i < columns.length; i += 4) {
            const sdCol = columns[i], smCol = columns[i + 1];
            const edCol = columns[i + 2], emCol = columns[i + 3];
            const startDir = colValues[i];
            const startMag = colValues[i + 1];
            const endDir = colValues[i + 2];
            const endMag = colValues[i + 3];
            // Label preference: end-direction column's label, then end-mag's label
            const dirLabel = (edCol.header && edCol.header !== edCol.name) ? edCol.header : null;
            const magLabel = (emCol.header && emCol.header !== emCol.name) ? emCol.header : null;
            vectors.push({
                startDir, startMag, endDir, endMag,
                dirName: edCol.name, dirLabel,
                magName: emCol.name, magLabel,
                // Column info + formatted values for text output
                cols: [sdCol, smCol, edCol, emCol],
                formatted: [
                    formatColValue(sdCol, startDir),
                    formatColValue(smCol, startMag),
                    formatColValue(edCol, endDir),
                    formatColValue(emCol, endMag)
                ]
            });
        }
        return {
            type: 'vectorDraw',
            keyword,
            title: expandedTitle,
            vectorType,
            vectors,
            formatOpts,
            fontSize,
            solveInfo,
            startLine: tableDef.startLine,
            endLine: tableDef.endLine,
            errors
        };
    }

    // ==================== TABLE and TABLEGRAPH (columnar) ====================
    if (isTable) {
        if (evaledIterators.length === 0) {
            errors.push(`Line ${tableDef.startLine}: Table has no iterator (use x<- 0..10)`);
            return emptyResult();
        }

        // tableGraph needs ≥2 output columns (col 0 = X-axis, col 1+ = Y).
        // Any declared output works as X — it doesn't have to be the iterator.
        if (tableDef.keyword === 'tablegraph' && columns.length < 2) {
            const iterList = evaledIterators.map(it => `${it.name}->`).join(' or ');
            errors.push(`Line ${tableDef.startLine}: tableGraph needs at least 2 output columns (X-axis + Y-series) — add ${iterList || 'an output'}`);
            return emptyResult();
        }

        const rows = [];
        const rawRows = [];
        let prevValues = new Map();
        const maxRows = 10000;
        let goodRows = 0, totalRows = 0;

        // Build per-iterator value lists. First-declared iterator is the
        // outermost loop (changes slowest); last-declared changes fastest.
        // Iterator bounds are evaluated once up-front, so inner iterators
        // can't depend on outer iterator values.
        const iterValueLists = evaledIterators.map(iter => buildIterValues(iter, maxRows));
        const totalRowCount = iterValueLists.reduce((a, b) => a * b.length, 1);
        if (totalRowCount > maxRows) {
            errors.push(`Line ${tableDef.startLine}: Table exceeded ${maxRows} rows`);
        }
        const rowLimit = Math.min(totalRowCount, maxRows);

        for (let rowCount = 0; rowCount < rowLimit; rowCount++) {
            // Decompose rowCount into per-iterator indices in lexicographic
            // order: last iterator's index changes fastest.
            let idx = rowCount;
            const iterValues = new Array(evaledIterators.length);
            for (let d = evaledIterators.length - 1; d >= 0; d--) {
                const len = iterValueLists[d].length;
                const di = idx % len;
                idx = Math.floor(idx / len);
                iterValues[d] = { name: evaledIterators[d].name, value: iterValueLists[d][di] };
            }

            context.preSolveValues = rowCount === 0 ? new Map() : prevValues;
            const { badVars, balanceFailed } = evaluateCell(iterValues);
            totalRows++;
            // Row counts as fully solved only if no balance failure, no body
            // unknowns blank, AND every column produced a value. The column-
            // empty case fires when OUTPUT-with-limits resolveWithLimits
            // returns no root (e.g. polynomial with no root in the limit
            // range) — without checking columns, the indicator would falsely
            // claim "all rows solved" while displaying blank cells.
            let rowFullySolved = !balanceFailed && badVars.size === 0
                && unknowns.every(u => context.hasVariable(u.name));

            // Collect output values (formatted and raw)
            const row = [];
            const rawRow = [];
            for (const col of columns) {
                // Limits columns (`z[0:10]->`) do their own per-cell re-solve
                // via resolveWithLimits — that re-solve has its own success
                // state and shouldn't be blanked by badVars on the bare name.
                if (!col.limits && badVars.has(col.name)) { row.push(''); rawRow.push(null); rowFullySolved = false; continue; }
                // AST columns (`z*2->`): blank if any referenced var is bad,
                // so a failing z propagates symmetrically to expressions that
                // would otherwise leak its value (z*2 = -9.062 → user infers z).
                if (col.ast) {
                    let astBad = false;
                    for (const v of col.astVars) {
                        if (badVars.has(v)) { astBad = true; break; }
                    }
                    if (astBad) { row.push(''); rawRow.push(null); rowFullySolved = false; continue; }
                }
                const value = getColumnValue(col);
                if (value !== undefined) {
                    row.push(formatVariableValue(value, col.format, col.fullPrecision, formatOpts));
                    rawRow.push(value);
                } else {
                    row.push(''); rawRow.push(null);
                    rowFullySolved = false;
                }
            }
            if (rowFullySolved) goodRows++;
            rows.push(row);
            rawRows.push(rawRow);

            // Capture for next row's pre-solve
            prevValues = new Map();
            for (const { name } of defASTs) {
                const v = context.getVariable(name);
                if (v !== undefined) prevValues.set(name, v);
            }
            for (const col of columns) {
                if (!col.ast) { const v = context.getVariable(col.name); if (v !== undefined) prevValues.set(col.name, v); }
            }
            for (const iv of iterValues) prevValues.set(iv.name, iv.value);
        }

        const type = tableDef.keyword === 'tablegraph' ? 'graph' : 'table';
        const solveInfo = goodRows < totalRows ? { solved: goodRows, total: totalRows } : null;
        // Result payload wants an array (not the outer iteratorNames Set)
        const iteratorNameList = evaledIterators.map(it => it.name);
        return { type, keyword, title: expandedTitle, columns, rows, rawRows, iteratorNames: iteratorNameList, formatOpts, fontSize, solveInfo, startLine: tableDef.startLine, endLine: tableDef.endLine, errors };
    }

    // ==================== GRID (2D cell values) ====================
    if (evaledIterators.length < 2) {
        errors.push(`Line ${tableDef.startLine}: Grid requires at least 2 iterators (use x<- 0..10)`);
        return emptyResult();
    }
    // Iterator declaration order determines axes: first = rows, second = columns
    // Output declaration order determines display: first = row headers, second = col headers, third = cell value
    const iter1 = evaledIterators[0];
    const iter2 = evaledIterators[1];

    const rowHeaderCol = columns.length > 0 ? columns[0] : null;
    const colHeaderCol = columns.length > 1 ? columns[1] : null;
    const cellVar = columns.length > 2 ? columns[2] : null;

    const iter1Label = rowHeaderCol ? rowHeaderCol.header || iter1.header : iter1.header;
    const iter2Label = colHeaderCol ? colHeaderCol.header || iter2.header : iter2.header;
    const iter1Format = rowHeaderCol ? rowHeaderCol.format : null;
    const iter2Format = colHeaderCol ? colHeaderCol.format : null;
    const iter1FullPrec = rowHeaderCol ? rowHeaderCol.fullPrecision : false;
    const iter2FullPrec = colHeaderCol ? colHeaderCol.fullPrecision : false;

    // Build value arrays
    const rowValues = buildIterValues(iter1);
    const colValues = buildIterValues(iter2);

    // Thin wrapper around the shared getColumnValue that tolerates null col
    // (grid call sites pass rowHeaderCol/colHeaderCol/cellVar which may be absent).
    function getColValue(col) {
        if (!col) return undefined;
        return getColumnValue(col);
    }

    const grid = [];
    // For gridGraph: flat rows of [rowHdr, colHdr, cellVal] for _renderGraph.
    // Col headers (captured at r=0) are reused across rows, so kept as a 1D
    // array. Row headers (captured at c=0) only need to live across the
    // current row's c-loop, so a single scalar suffices.
    const rawRows = isGridGraph ? [] : null;
    const rawColHeaderValues = isGridGraph ? [] : null;
    const formattedRowValues = [];
    const formattedColValues = [];
    let goodCells = 0, totalCells = 0;
    for (let r = 0; r < rowValues.length; r++) {
        const gridRow = [];
        let currentRowHdr = null;
        for (let c = 0; c < colValues.length; c++) {
            context.preSolveValues = new Map();
            const { badVars, balanceFailed } = evaluateCell([
                { name: iter1.name, value: rowValues[r] },
                { name: iter2.name, value: colValues[c] }
            ]);

            // Row headers: use first output value from first column
            if (c === 0) {
                const v = rowHeaderCol ? getColValue(rowHeaderCol) : undefined;
                const rawV = v !== undefined ? v : rowValues[r];
                currentRowHdr = rawV;
                formattedRowValues.push(formatVariableValue(rawV, iter1Format, iter1FullPrec, formatOpts));
            }
            // Column headers: use second output value from first row
            if (r === 0) {
                const v = colHeaderCol ? getColValue(colHeaderCol) : undefined;
                const rawV = v !== undefined ? v : colValues[c];
                if (isGridGraph) rawColHeaderValues.push(rawV);
                formattedColValues.push(formatVariableValue(rawV, iter2Format, iter2FullPrec, formatOpts));
            }

            // Track solve success per cell
            totalCells++;
            // Cell value: third output. Only count as solved if the cell
            // actually produced a value (badVars or no-root from
            // resolveWithLimits both produce blank cells).
            let cellSolved = !balanceFailed && badVars.size === 0
                && unknowns.every(u => context.hasVariable(u.name));
            let cellRaw = null;
            if (cellVar && !badVars.has(cellVar.name)) {
                const value = getColValue(cellVar);
                if (value !== undefined) {
                    gridRow.push(formatVariableValue(value, cellVar.format, cellVar.fullPrecision, formatOpts));
                    cellRaw = value;
                } else {
                    gridRow.push('');
                    cellSolved = false;
                }
            } else {
                gridRow.push('');
                cellSolved = false;
            }
            if (cellSolved) goodCells++;
            if (isGridGraph) {
                rawRows.push([currentRowHdr, rawColHeaderValues[c], cellRaw]);
            }
        }
        grid.push(gridRow);
    }

    const type = isGridGraph ? 'gridGraph' : 'grid';
    const solveInfo = goodCells < totalCells ? { solved: goodCells, total: totalCells } : null;
    const result = {
        type, keyword, title: expandedTitle, solveInfo,
        iter1Label, iter2Label,
        rowValues: formattedRowValues,
        colValues: formattedColValues,
        columns, formatOpts,
        cellHeader: cellVar ? cellVar.header : '',
        grid, fontSize,
        startLine: tableDef.startLine, endLine: tableDef.endLine, errors
    };
    // For gridGraph, route through _renderGraph by emitting tableGraph's flat
    // rawRows shape. Force col 1 (col-header) as the grouping column by
    // including its name in iteratorNames — preserves gridGraph's positional
    // contract regardless of whether col 1's variable is itself an iterator
    // (e.g. `Hours hours@t->` where hours is a derived value, not the inner
    // iterator nHours).
    if (isGridGraph) {
        result.rawRows = rawRows;
        result.iteratorNames = columns.length > 1 ? [columns[1].name] : [];
    }
    return result;
}


// Export for use in other modules
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        solveRecord, solveRecordTwoPass, solveEquations, formatOutput, solveEquationInContext, findVariablesInAST, buildVariablesMap, appendTraceSection
    };
}
