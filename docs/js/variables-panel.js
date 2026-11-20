/**
 * MathPad Variables Panel - Structured view of extracted variables
 */

/**
 * Syntax-highlight a label text string, returning HTML
 * @param {string} text - The label text
 * @param {Object} options - Forwarded to tokenizeMathPad (referenceConstants,
 *   referenceFunctions). Without these, identifiers like `e` or `pi` would
 *   highlight as plain variables instead of builtins.
 */
function highlightLabelText(text, options = {}) {
    const { stripQuotes = false, ...tokenizerOptions } = options;
    const { tokens } = tokenizeMathPad(text, tokenizerOptions);
    let html = '';
    let lastPos = 0;
    for (const token of tokens) {
        if (token.from > lastPos) {
            html += escapeHtml(text.slice(lastPos, token.from));
        }
        let tokenText = text.slice(token.from, token.to);
        // For label rendering, the surrounding quotes on a quoted comment
        // ('"Equation"') are visual noise — strip them so the label reads
        // as plain text while still being styled as a comment.
        if (stripQuotes && token.type === 'comment'
            && tokenText.length >= 2
            && tokenText.startsWith('"') && tokenText.endsWith('"')) {
            tokenText = tokenText.slice(1, -1);
        }
        // No fn-def band in the vars panel: a label row tokenizes in isolation
        // (can't tell a def from an equation/call of the same shape) and merges
        // multi-line braced blocks (so a row's lineIndex won't match the def's
        // line). The editor band — whole-record context — handles definitions.
        html += `<span class="tok-${token.type}">${escapeHtml(tokenText)}</span>`;
        lastPos = token.to;
    }
    if (lastPos < text.length) {
        html += escapeHtml(text.slice(lastPos));
    }
    return html;
}

/**
 * Parse 0-based line indices out of an errors array. Each error string
 * starts with "Line N: ..." per the solver's convention; everything
 * else is ignored. Single source for the error-line convention — used by
 * the panel's setErrors and by ui.js to mark editor gutter lines.
 */
function findErrorLines(errors) {
    const lines = new Set();
    if (!errors) return lines;
    for (const e of errors) {
        const m = e.match(/^Line (\d+):/);
        if (m) lines.add(parseInt(m[1], 10) - 1);
    }
    return lines;
}

/** SVG namespace + element builder: one-call createElementNS + attributes. */
const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs = {}, textContent = null) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const k in attrs) el.setAttribute(k, attrs[k]);
    if (textContent != null) el.textContent = textContent;
    return el;
}

/**
 * Shared hidden span for measuring input text width. Module-level singleton:
 * panels are created/destroyed constantly (preview tabs), and a per-panel
 * span appended to document.body would be orphaned on every panel destroy.
 * Stateless between uses — font and text are reset on every measurement.
 */
let _measureSpan = null;
function getMeasureSpan() {
    if (!_measureSpan) {
        _measureSpan = document.createElement('span');
        _measureSpan.style.cssText = 'position:absolute;visibility:hidden;white-space:pre;';
        document.body.appendChild(_measureSpan);
    }
    return _measureSpan;
}

/**
 * VariablesPanel - Manages the structured variables view
 */
class VariablesPanel {
    constructor(container, record, editor) {
        this.container = container;
        this.record = record;
        this.editor = editor;
        this.declarations = new Map(); // keyed by lineIndex
        this.changeListeners = [];
        this.solveCallback = null;
        this.inputElements = new Map();
        this.hasClearedInput = false; // True if user cleared an input since last solve/clear
        // Given outputs: outputs the user typed a value into, which a solve keeps
        // (and treats as inputs) instead of clearing. Until that solve they
        // accumulate in enteredOutputs; after it, they're the outputs that solve
        // kept (solveGivens, passed to setErrors — not derived from the status,
        // which after a failed solve covers only the failing equation). Those
        // last as long as the highlights: the next panel entry (which starts a new
        // set), a formula edit, or Clear ends them, and undo/redo restores them.
        // See givenOutputNames().
        this.enteredOutputs = new Set();
        this.solveGivens = new Set();
        // The last solve reported errors: entries then keep the givens (you're
        // fixing the setup) instead of starting a new set
        this.lastSolveFailed = false;
        // While a field is being typed in after a solve, the solve's givens
        // (other than that field) are shown ending: its name, else null
        this._endingFor = null;
        this._solveOnBlur = false; // True only when a blur was triggered by Enter (not Tab or a click)
        // Something changed in the panel since the last solve (a committed value,
        // an output made a given, givens ended by an edit): Enter solves only then
        this.changedSinceSolve = false;
        this.errorLines = new Set(); // Lines with errors
        this.flashChanges = false;
        this._oldDisplayValues = null;

        this.container.addEventListener('animationend', (e) => {
            if (e.target.classList.contains('value-changed')) {
                e.target.classList.remove('value-changed');
            }
        });

        // Handle Tab key to cycle through inputs
        this.container.addEventListener('keydown', (e) => {
            if (e.key === 'Tab' && e.target.classList.contains('variable-value-input')) {
                e.preventDefault();
                // The fields in panel order, captured before the blur; which of
                // them are Tab stops is decided after it, since the commit can
                // change the givens (a typed output becomes one, an edit after a
                // successful solve ends them)
                const fields = Array.from(this.container.querySelectorAll('.variable-value-input'));
                // Blur first (commits the value), then focus next. Tab only
                // moves between fields — it never solves (Enter does).
                e.target.blur();
                const nextInput = this.getNextInput(e.target, e.shiftKey, fields);
                if (nextInput) {
                    nextInput.focus();
                }
            }
        });
    }

    enableFlash() {
        this.flashChanges = true;
    }

    /**
     * Get next/previous input in the variables panel (wraps around)
     */
    getNextInput(currentInput, reverse = false, fields = null) {
        fields = fields || Array.from(this.container.querySelectorAll('.variable-value-input'));
        if (fields.length === 0) return null;
        const isStop = this.tabStopFilter();
        const n = fields.length;
        const currentIndex = fields.indexOf(currentInput);
        const step = reverse ? -1 : 1;
        // From the current field (or before the first / after the last when it
        // isn't one), the next Tab stop that's still in the panel, wrapping
        for (let k = 1; k <= n; k++) {
            const i = currentIndex < 0
                ? (reverse ? n - k : k - 1)
                : ((currentIndex + step * k) % n + n) % n;
            const f = fields[i];
            // (k = n comes back to the current field: the only stop stays focused)
            if (f.isConnected && isStop(f)) return f;
        }
        return null;
    }

    /**
     * Which fields Tab stops at: inputs and given outputs — not outputs that
     * aren't givens (they're results). A record with no input fields (an
     * all-output Conversions record) tabs through its outputs instead.
     * @returns {function(HTMLTextAreaElement): boolean}
     */
    tabStopFilter() {
        const outputFields = new Set();
        let hasInputField = false;
        for (const [lineIndex, input] of this.inputElements) {
            const info = this.declarations.get(lineIndex);
            if (info && info.declaration && info.declaration.type === VarType.OUTPUT) outputFields.add(input);
            else hasInputField = true;
        }
        if (!hasInputField) return () => true;
        const givenFields = new Set();
        for (const name of this.givenOutputNames()) {
            for (const [lineIndex, info] of this.declarations) {
                if (info.name === name && this.inputElements.has(lineIndex)) givenFields.add(this.inputElements.get(lineIndex));
            }
        }
        return f => !outputFields.has(f) || givenFields.has(f);
    }

    /**
     * Update variables panel from text
     * Shows one row per declaration line and expression output
     */
    updateFromText(text) {
        // Detect --Variables-- section marker
        const varsSectionStart = text.indexOf('--Variables--');
        const varsSectionLineIndex = varsSectionStart >= 0
            ? text.substring(0, varsSectionStart).split('\n').length - 1
            : -1; // -1 means no marker → current behavior

        // Table Outputs section is always excluded from the panel.
        // References section is excluded by default. It's shown only when
        // BOTH Ctrl+Solve was used (Trace section in text is the signal) AND
        // --Variables-- is present (so the header line can render as a
        // labeled section). Solve Trace itself always renders as a label.
        // Append order in solveRecord: refs → tableOutputs → trace, so refs
        // and tableOutputs are contiguous and end at the trace marker.
        const tableOutputStart = text.indexOf('"--- Table Outputs ---"');
        const tableOutputLineIndex = tableOutputStart >= 0
            ? text.substring(0, tableOutputStart).split('\n').length - 1
            : Infinity;
        const traceMatch = text.match(/"\*?--- Solve Trace ---"/);
        const traceSectionLineIndex = traceMatch
            ? text.substring(0, traceMatch.index).split('\n').length - 1
            : Infinity;
        const refsMatch = text.match(/"\*?--- Reference Constants and Functions ---"/);
        const showRefs = traceMatch && varsSectionLineIndex >= 0;
        const refsSectionLineIndex = (refsMatch && !showRefs)
            ? text.substring(0, refsMatch.index).split('\n').length - 1
            : Infinity;

        this.varsSectionLineIndex = varsSectionLineIndex;

        const allTokens = this.editor.parserTokens;

        // Detect table definitions and build skip set
        const tableDefs = findTableDefinitions(text, allTokens);
        const tableSkipLines = new Set();
        for (const td of tableDefs) {
            for (let l = td.startLine; l <= td.endLine; l++) tableSkipLines.add(l);
        }
        this._tableDefs = tableDefs;

        const newDeclarations = parseAllVariables(text, allTokens, tableSkipLines.size > 0 ? tableSkipLines : null);

        // Build map keyed by lineIndex for diffing
        const newDeclMap = new Map();
        for (const info of newDeclarations) {
            newDeclMap.set(info.lineIndex, info);
        }
        // An output of a name the record also declares as an input (anywhere,
        // even above --Variables--) just displays that input: read-only, never
        // a given (the input's value is what the solve uses)
        const inputNames = new Set(newDeclarations
            .filter(info => info.declaration && info.declaration.type === VarType.INPUT)
            .map(info => info.name));
        for (const info of newDeclarations) {
            if (info.declaration && info.declaration.type === VarType.OUTPUT && inputNames.has(info.name)) {
                info.displaysInput = true;
            }
        }

        // Also include expression outputs (expr:, expr::, expr->, expr->>)
        if (typeof findExpressionOutputs === 'function') {
            const exprOutputs = findExpressionOutputs(text, allTokens);
            for (const output of exprOutputs) {
                // Convert expression output to declaration-like format
                newDeclMap.set(output.startLine, {
                    name: tokensToText(output.exprTokens).trim(),
                    declaration: {
                        label: output.label || null,
                        marker: output.marker,
                        type: output.recalculates ? VarType.OUTPUT : VarType.INPUT,
                        clearBehavior: output.recalculates ? ClearBehavior.ON_SOLVE : ClearBehavior.NONE,
                        fullPrecision: output.fullPrecision,
                        format: output.format || null,
                        base: output.base,
                        comment: output.comment,
                        commentUnquoted: output.commentUnquoted
                    },
                    lineIndex: output.startLine,
                    markerEndCol: output.markerEndCol,
                    value: null,
                    valueTokens: output.valueTokens,
                    isExpressionOutput: true
                });
            }
        }

        // Remove References + Table Outputs section items from panel (shown in
        // formulas only). Trace section after them is preserved.
        const excludeStart = Math.min(refsSectionLineIndex, tableOutputLineIndex);
        for (const lineIndex of [...newDeclMap.keys()]) {
            if (lineIndex >= excludeStart && lineIndex < traceSectionLineIndex) {
                newDeclMap.delete(lineIndex);
            }
        }

        // If --Variables-- marker present, filter to only items below it
        if (varsSectionLineIndex >= 0) {
            for (const lineIndex of [...newDeclMap.keys()]) {
                if (lineIndex <= varsSectionLineIndex) {
                    newDeclMap.delete(lineIndex);
                }
            }

            // Add label/spacer rows for non-declaration lines below the marker
            // Build a map of line → comment text from tokens (handles multi-line comments)
            const commentLines = new Map(); // startLine → { text, endLine, isQuoted }
            const consumedLines = new Set(); // lines consumed by multi-line comments
            if (allTokens) {
                for (const lineTokens of allTokens) for (const t of lineTokens) {
                    if (t.type !== TokenType.COMMENT) continue;
                    if (t.line - 1 <= varsSectionLineIndex) continue;
                    if (t.lineComment) continue; // skip // comments
                    const startLine = t.line - 1; // 0-based
                    // Count lines in the comment value
                    const valueLines = t.value.split('\n');
                    const endLine = startLine + valueLines.length - 1;
                    commentLines.set(startLine, { text: t.value, endLine, isQuoted: true });
                    for (let l = startLine + 1; l <= endLine; l++) {
                        consumedLines.add(l);
                    }
                }
            }

            // Detect multi-line braced blocks (e.g. "{ rate = if(...) ... }" spread
            // over several lines). Tables already get their own placeholder render,
            // so skip any brace block whose start sits inside a table. For other
            // multi-line braces (continued equations), merge the whole block onto
            // one label so the syntax highlighter spans all the lines.
            const bracedStarts = new Map(); // startLine (0-based) → endLine (0-based)
            const bracedConsumed = new Set();
            if (allTokens) {
                let inBrace = false;
                let braceStart = -1;
                for (const lineTokens of allTokens) {
                    for (const t of lineTokens) {
                        if (!inBrace && t.type === TokenType.LBRACE) {
                            inBrace = true;
                            braceStart = t.line - 1; // 0-based
                        } else if (inBrace && t.type === TokenType.RBRACE) {
                            const braceEnd = t.line - 1;
                            if (braceEnd > braceStart
                                && braceStart > varsSectionLineIndex
                                && !tableSkipLines.has(braceStart + 1)) {
                                bracedStarts.set(braceStart, braceEnd);
                                for (let l = braceStart + 1; l <= braceEnd; l++) {
                                    bracedConsumed.add(l);
                                }
                            }
                            inBrace = false;
                        }
                    }
                }
            }

            const lines = text.split('\n');
            for (let i = varsSectionLineIndex + 1; i < lines.length; i++) {
                if (newDeclMap.has(i)) continue; // Already a declaration
                // In References or Table Outputs section (but not Solve Trace after them)
                if (i >= excludeStart && i < traceSectionLineIndex) continue;
                if (consumedLines.has(i)) continue; // Part of a multi-line comment
                if (tableSkipLines.has(i + 1)) continue; // Inside table definition
                if (bracedConsumed.has(i)) continue; // Inside a multi-line braced equation

                // Multi-line braced equation: merge the whole block (label-line +
                // continuation lines) into a single label so the syntax highlighter
                // styles it as one piece.
                const braceEnd = bracedStarts.get(i);
                if (braceEnd != null) {
                    const blockText = lines.slice(i, braceEnd + 1).join('\n');
                    newDeclMap.set(i, {
                        name: blockText,
                        declaration: { marker: null, comment: null },
                        lineIndex: i,
                        isLabel: true,
                        isQuoted: false
                    });
                    continue;
                }

                const line = lines[i];
                const trimmed = line.trim();

                // Skip // comment-only lines
                if (trimmed.startsWith('//')) continue;

                // Use token-based comment text if available (handles multi-line)
                const commentInfo = commentLines.get(i);
                const isMultiLineComment = commentInfo && commentInfo.endLine > i;
                let labelText, isQuoted;

                if (isMultiLineComment) {
                    // Multi-line quoted comment — render the full comment body
                    labelText = commentInfo.text;
                    isQuoted = true;
                } else if (commentInfo && trimmed === `"${commentInfo.text}"`) {
                    // Single-line quoted comment, alone on the line — render
                    // the body plainly without the surrounding quotes
                    labelText = commentInfo.text;
                    isQuoted = true;
                } else {
                    // Either no comment, or comment with other content on the
                    // line (e.g. '"Equation" a + b = c'). Render the whole
                    // line through the highlighter so the rest stays visible.
                    labelText = line;
                    isQuoted = false;
                    // Legacy fallback: line wraps in quotes but the tokenizer
                    // didn't catch it as a comment — strip them.
                    if (!commentInfo && trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
                        labelText = trimmed.slice(1, -1);
                        isQuoted = true;
                    }
                }

                // Empty lines → spacer row
                // Plain text lines → label row
                newDeclMap.set(i, {
                    name: labelText,
                    declaration: { marker: null, comment: null },
                    lineIndex: i,
                    isLabel: true,
                    isQuoted
                });
            }
        }

        // Diff and update only changed declarations
        const toAdd = [];
        const toUpdate = [];
        const toRemove = [];

        for (const [lineIndex, info] of newDeclMap) {
            if (!this.declarations.has(lineIndex)) {
                toAdd.push(info);
            } else {
                const existing = this.declarations.get(lineIndex);
                // If name, marker, format, limits, or comment changed, remove old row and add new one
                const limitsChanged = JSON.stringify(existing.declaration.limits) !== JSON.stringify(info.declaration.limits);
                const formatChanged = existing.declaration.format !== info.declaration.format || existing.declaration.base !== info.declaration.base;
                if (existing.name !== info.name || existing.declaration.marker !== info.declaration.marker || existing.declaration.label !== info.declaration.label || formatChanged || limitsChanged || existing.declaration.comment !== info.declaration.comment || existing.isQuoted !== info.isQuoted ||
                    !!existing.displaysInput !== !!info.displaysInput) {
                    toRemove.push(lineIndex);
                    toAdd.push(info);
                } else if (this.declarationChanged(existing, info)) {
                    toUpdate.push(info);
                }
            }
        }

        for (const lineIndex of this.declarations.keys()) {
            if (!newDeclMap.has(lineIndex)) {
                toRemove.push(lineIndex);
            }
        }

        // Reference info (Constants / Functions records) can change without
        // any text change in this record — in which case labels with the
        // same text wouldn't be picked up by the diff above. setReferenceInfo
        // creates a fresh Set each call, so reference equality is enough.
        const refConsts = this.editor.referenceConstants;
        const refFns = this.editor.referenceFunctions;
        if (this._lastReferenceConstants !== undefined
            && (this._lastReferenceConstants !== refConsts || this._lastReferenceFunctions !== refFns)) {
            const toRemoveSet = new Set(toRemove);
            for (const [lineIndex, info] of newDeclMap) {
                if (!info.isLabel) continue;
                if (toRemoveSet.has(lineIndex)) continue;
                if (!this.declarations.has(lineIndex)) continue; // already in toAdd
                toRemove.push(lineIndex);
                toAdd.push(info);
            }
        }
        this._lastReferenceConstants = refConsts;
        this._lastReferenceFunctions = refFns;

        // Snapshot old display values before removing rows (for flash comparison on re-added rows)
        // Key by name (not lineIndex) so line insertions/deletions don't cause false flashes
        if (this.flashChanges) {
            this._oldDisplayValues = new Map();
            for (const lineIndex of toRemove) {
                const existing = this.declarations.get(lineIndex);
                if (existing) {
                    this._oldDisplayValues.set(existing.name, this.formatValueForDisplay(existing));
                }
            }
        }

        // Apply changes - remove first, then add, then update
        toRemove.forEach(lineIndex => this.removeVariableRow(lineIndex));
        toAdd.forEach(info => this.addVariableRow(info));
        toUpdate.forEach(info => this.updateVariableRow(info));

        this.declarations = newDeclMap;
        this.flashChanges = false;
        this.refreshGivenStyle();
        this._oldDisplayValues = null;

        // Show title-only placeholders for any detected table definitions
        // so the user can see them in the panel even before pressing Solve.
        // setTableData will replace these with rendered tables once solved.
        this._renderAllTablePlaceholders();

        // Align all value inputs/outputs by setting name elements to the same width
        this.alignNameWidths();

        // Auto-size value fields that overflow
        for (const input of this.container.querySelectorAll('.variable-value-input, .variable-value-readonly')) {
            this.autoSizeInput(input);
        }
    }

    /**
     * Parse a table title's collapse-state prefix.
     * Returns { unsolvedCollapsed, solvedCollapsed, displayTitle }.
     *
     * Canonical 2-char form: [unsolvedChar][solvedChar] where each char is
     * 'v' (expanded) or '>' (collapsed). E.g., '>v Title' = collapsed when
     * unsolved, expanded when solved (the default if no prefix).
     *
     * Legacy 1-char form ('v Title' / '> Title') is treated as setting the
     * solved state only; unsolved defaults to collapsed.
     */
    _parseTablePrefix(title) {
        if (!title) return { unsolvedCollapsed: true, solvedCollapsed: false, displayTitle: '' };
        const c1 = title.charAt(0);
        const c2 = title.charAt(1);
        const isChev1 = c1 === 'v' || c1 === '>';
        const isChev2 = c2 === 'v' || c2 === '>';
        if (isChev1 && isChev2) {
            return {
                unsolvedCollapsed: c1 === '>',
                solvedCollapsed: c2 === '>',
                displayTitle: title.substring(2).trimStart()
            };
        }
        if (isChev1) {
            return {
                unsolvedCollapsed: true,
                solvedCollapsed: c1 === '>',
                displayTitle: title.substring(1).trimStart()
            };
        }
        return { unsolvedCollapsed: true, solvedCollapsed: false, displayTitle: title };
    }

    /**
     * Build the canonical 2-char prefix from the two state flags.
     * Returns e.g. '>v ' (with trailing space).
     */
    _buildTablePrefix(unsolvedCollapsed, solvedCollapsed) {
        return (unsolvedCollapsed ? '>' : 'v') + (solvedCollapsed ? '>' : 'v') + ' ';
    }

    /**
     * Render a source-text placeholder for one unsolved table definition.
     * Shows the table's full declaration text (collapsible) so the user
     * can read it (including any explanatory comments in the body) before
     * pressing Solve. Toggle state persists via the source title's 2-char
     * prefix (first char = unsolved state).
     */
    _renderTablePlaceholder(td) {
        if (!td || !td.title) return;

        const wrapper = document.createElement('div');
        wrapper.className = 'variable-row variable-table-container variable-table-placeholder';
        wrapper.dataset.lineIndex = td.startLine - 1;
        wrapper.dataset.type = (td.keyword || 'table').toLowerCase();

        const parsed = this._parseTablePrefix(td.title);
        const collapsed = parsed.unsolvedCollapsed;

        // Just the title — keyword (table/grid/etc) shows in the source body
        // when the placeholder is expanded, so no need to prefix it here.
        const titleEl = document.createElement('div');
        titleEl.className = 'mathpad-table-title' + (collapsed ? ' collapsed' : '');
        titleEl.textContent = parsed.displayTitle;
        wrapper.appendChild(titleEl);

        // Body: the full table source from startLine through endLine,
        // so the user sees `keyword("title") = { ... }` exactly as written.
        // Syntax-highlight via tokenizeMathPad → tok-* spans (same CSS the
        // editor uses), so numbers/identifiers/keywords/etc. read clearly.
        const bodyEl = document.createElement('pre');
        bodyEl.className = 'mathpad-table-placeholder-body';
        const lines = this.editor.getValue().split('\n');
        const sourceText = lines.slice(td.startLine - 1, td.endLine).join('\n');
        bodyEl.innerHTML = highlightLabelText(sourceText, {
            referenceConstants: this.editor.referenceConstants,
            referenceFunctions: this.editor.referenceFunctions
        });
        if (collapsed) bodyEl.style.display = 'none';
        wrapper.appendChild(bodyEl);

        // Click title to toggle the unsolved state; persist as 2-char prefix.
        titleEl.addEventListener('click', () => {
            const isCollapsed = titleEl.classList.toggle('collapsed');
            bodyEl.style.display = isCollapsed ? 'none' : '';
            this._writeTablePrefix(td.startLine, isCollapsed, /* whichState */ 'unsolved');
        });

        this.insertRowInOrder(wrapper, td.startLine - 1);
    }

    /**
     * Update the table title's 2-char collapse prefix in source.
     * `whichState` is 'unsolved' (writes 1st char) or 'solved' (writes 2nd).
     * The other state is preserved from the existing prefix.
     */
    _writeTablePrefix(startLine, isCollapsed, whichState) {
        if (!this.editor || startLine == null) return;
        const text = this.editor.getValue();
        const srcLines = text.split('\n');
        const lineIdx = startLine - 1;
        const line = srcLines[lineIdx];
        if (!line) return;
        const match = line.match(/^((?:\s*)(?:table|grid|tablegraph|gridgraph|vectordraw)\s*\(\s*")(.*)("\s*[;)])/i);
        if (!match) return;
        const parsed = this._parseTablePrefix(match[2]);
        const unsolved = whichState === 'unsolved' ? isCollapsed : parsed.unsolvedCollapsed;
        const solved = whichState === 'solved' ? isCollapsed : parsed.solvedCollapsed;
        const newPrefix = this._buildTablePrefix(unsolved, solved);
        srcLines[lineIdx] = line.replace(match[0], match[1] + newPrefix + parsed.displayTitle + match[3]);
        this.editor.setValue(srcLines.join('\n'), false);
    }

    /**
     * Render placeholders for every detected table definition.
     * Removes any existing placeholder containers first (re-renders triggered
     * by editor edits would otherwise accumulate duplicates), and skips any
     * table that already has a solved (non-placeholder) container — those
     * are owned by setTableData and shouldn't be doubled up with a source view.
     */
    _renderAllTablePlaceholders() {
        for (const el of this.container.querySelectorAll('.variable-table-placeholder')) {
            el.remove();
        }
        if (!this._tableDefs || this._tableDefs.length === 0) return;
        for (const td of this._tableDefs) {
            const lineIdx = td.startLine - 1;
            const existing = this.container.querySelector(
                `.variable-table-container:not(.variable-table-placeholder)[data-line-index="${lineIdx}"]`
            );
            if (existing) continue;
            this._renderTablePlaceholder(td);
        }
    }

    /**
     * Set all .variable-name elements to the same width so value columns align
     */
    alignNameWidths() {
        const names = this.container.querySelectorAll('.variable-name');
        // Reset to natural width first
        for (const el of names) el.style.minWidth = '';
        // Find max natural width
        let maxWidth = 0;
        for (const el of names) {
            maxWidth = Math.max(maxWidth, el.offsetWidth);
        }
        // Apply uniform width
        if (maxWidth > 0) {
            const px = maxWidth + 'px';
            for (const el of names) el.style.minWidth = px;
        }
    }

    /**
     * Add a variable row to the panel
     */
    addVariableRow(info) {
        // Handle label/spacer rows (from --Variables-- section)
        if (info.isLabel) {
            const row = document.createElement('div');
            row.className = 'variable-row';
            row.dataset.lineIndex = info.lineIndex;
            row.dataset.type = 'label';

            if (info.name && /^-{3,}$/.test(info.name.trim())) {
                // Dash line → horizontal rule
                const hr = document.createElement('hr');
                hr.className = 'variable-divider';
                row.appendChild(hr);
            } else if (info.name) {
                // Label row with text - use same styling as declaration comments
                const label = document.createElement('span');
                label.className = 'variable-comment';
                let labelText = info.name;
                if (labelText.startsWith('*')) {
                    labelText = labelText.slice(1).trimStart();
                    label.style.color = 'var(--star-label-color)';
                    row.style.background = 'var(--bg-hover)';
                }
                label.style.whiteSpace = 'pre-wrap';
                if (!info.isQuoted) {
                    // Syntax-highlight non-quoted labels (equations, expressions).
                    // Pass reference info so builtins (e, pi, ...) and reference
                    // functions are styled as builtin, not plain variables.
                    // stripQuotes: hide the surrounding quotes on inline quoted
                    // comments — they read better without them in the panel.
                    label.innerHTML = highlightLabelText(labelText, {
                        stripQuotes: true,
                        referenceConstants: this.editor.referenceConstants,
                        referenceFunctions: this.editor.referenceFunctions
                    });
                } else {
                    label.textContent = labelText;
                }
                row.appendChild(label);
            } else {
                // Spacer row
                row.classList.add('variable-label-spacer');
            }

            this.insertRowInOrder(row, info.lineIndex);
            return;
        }

        const row = document.createElement('div');
        row.className = 'variable-row';
        row.dataset.lineIndex = info.lineIndex;

        const decl = info.declaration;
        const clearBehavior = decl.clearBehavior;

        // Set data-type for CSS styling based on clear behavior
        if (decl.type === VarType.OUTPUT) {
            row.dataset.type = 'output';
        } else {
            row.dataset.type = 'input';
        }

        // Variable name label (includes format suffix, limits, and marker)
        const limitsStr = decl.limits
            ? `[${tokensToText(decl.limits.lowTokens).trim()}:${tokensToText(decl.limits.highTokens).trim()}${decl.limits.stepTokens ? ':' + tokensToText(decl.limits.stepTokens).trim() : ''}]`
            : '';
        const nameLabel = document.createElement('span');
        nameLabel.className = 'variable-name';
        const displayName = (decl.label && decl.label.trim()) ? decl.label.trim() : info.name + limitsStr;
        const nameText = document.createElement('span');
        nameText.className = 'variable-name-text';
        nameText.textContent = displayName;
        const markerText = document.createElement('span');
        markerText.className = 'variable-name-marker';
        nameLabel.appendChild(nameText);
        nameLabel.appendChild(markerText);

        // Value input or display
        // Plain outputs (-> ->>) are editable: entering a value makes the field
        // a given output, which the solve keeps (as an input) so the other
        // outputs re-derive from it — see the constructor and handleValueChange().
        // Persistent outputs (:> :>>) are editable too, but never givens: an
        // entry just writes the value into the text, where the next solve's x~
        // reads it (resetting a counter, seeding a previous-value recall); the
        // solve then recomputes the field. Expression outputs stay read-only, as
        // do outputs that display an input of the same name (displaysInput).
        const isOutput = decl.type === VarType.OUTPUT;
        const isPersistentOutput = isOutput && clearBehavior === ClearBehavior.ON_SOLVE_ONLY;
        const isExpressionOutput = info.isExpressionOutput || false;
        const isEditable = !isExpressionOutput && !info.displaysInput;
        let valueElement;

        if (isEditable) {
            // A one-line <textarea>, not an <input>: Chrome on Android shows its
            // autofill bar (passwords / cards / addresses) for text inputs even
            // with autocomplete="off", but not for textareas. Enter is handled
            // below (never a newline) and pasted line breaks are flattened.
            valueElement = document.createElement('textarea');
            valueElement.rows = 1;
            valueElement.wrap = 'off';
            valueElement.className = 'variable-value-input';
            valueElement.inputMode = 'text';
            valueElement.enterKeyHint = 'done';
            valueElement.spellcheck = false;
            valueElement.setAttribute('autocapitalize', 'none');
            valueElement.setAttribute('autocorrect', 'off');
            valueElement.autocomplete = 'off';
            valueElement.value = this.formatValueForDisplay(info);
            // Update formula pane on blur (when user is done typing), not during typing
            valueElement.addEventListener('blur', (e) => {
                // Only commit a value the user actually changed. For outputs this
                // matters: committing makes it a given for the next solve, so a
                // mere focus/blur (or Escape) must not turn a computed value into one.
                // But typing a value into an output makes it a given even if the
                // number is the same: being a given is panel state, not text (an
                // input's value in the text already is its "given"). That's a
                // commit like a changed value, so Enter solves.
                const typed = e.target.dataset.typed === '1';
                const retypedOutput = isOutput && !isPersistentOutput && typed && e.target.value.trim() !== '';
                const unchanged = e.target.value === e.target.dataset.originalValue;
                if (!unchanged || retypedOutput) {
                    this.handleValueChange(info.lineIndex, e.target.value);
                } else if (typed && !this.lastSolveFailed) {
                    // Any edit after a successful solve ends its givens, even one
                    // typed back to the same value (Escape is the way to back out).
                    // Outputs entered since then are new givens, not the solve's: kept.
                    if (this.solvedGivenNames().size > 0) this.changedSinceSolve = true;
                    const entered = this.enteredOutputs;
                    this.clearErrors();
                    this.enteredOutputs = entered;
                    this.refreshGivenStyle();
                }
                // Done typing: the givens shown ending have ended (or Escape kept
                // them); also restores a field Escape reverted to plain styling.
                this._endingFor = null;
                this.refreshGivenStyle();
                // (Blanking an output doesn't count — outputs are re-derived anyway.)
                if (!e.target.value.trim() && !isOutput) this.hasClearedInput = true;
                // Auto-solve only when the blur was triggered by Enter (the user
                // signaling "done"), not by Tab (moving between fields) or by
                // clicking elsewhere. So clicking Solve/Clear/the ⟲ icon won't
                // fire a redundant quick-solve before the button's own action.
                // The edited value is committed via handleValueChange either way.
                // Enter solves only when something changed in the panel since the
                // last solve — in this field or an earlier one (changedSinceSolve).
                // With nothing new there's nothing to solve from (and for an
                // all-output record, a solve with no givens would clear them all →
                // "Too many unknowns"). Formula edits don't count: use Solve.
                const solveRequested = this._solveOnBlur && this.changedSinceSolve;
                this._solveOnBlur = false;
                if (solveRequested && this.blurCallback && !this.hasClearedInput) this.blurCallback();
            });
            valueElement.addEventListener('focus', (e) => {
                // Save original value for Escape restore
                e.target.dataset.originalValue = e.target.value;
                // Reset "typed since focus" (read by this row's ⟲ button)
                delete e.target.dataset.typed;
            });
            valueElement.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') {
                    // Restore original value and blur (forgetting the typing, so a
                    // reverted output doesn't become the given)
                    e.target.value = e.target.dataset.originalValue ?? e.target.value;
                    delete e.target.dataset.typed;
                    e.target.blur();
                } else if (e.key === 'Enter') {
                    e.preventDefault();  // a textarea would insert a newline
                    this._solveOnBlur = true;
                    e.target.blur();
                }
            });
            valueElement.addEventListener('input', (e) => {
                // One line only: flatten line breaks (paste, drop, soft keyboards
                // that ignore the Enter preventDefault)
                if (/[\r\n]/.test(e.target.value)) {
                    const pos = e.target.selectionStart;
                    const before = e.target.value.slice(0, pos).replace(/\r\n|[\r\n]/g, ' ');
                    e.target.value = before + e.target.value.slice(pos).replace(/\r\n|[\r\n]/g, ' ');
                    e.target.setSelectionRange(before.length, before.length);
                }
                e.target.dataset.typed = '1';
                this.autoSizeInput(e.target);
                // An output being typed in looks like an input (it becomes a given
                // when the field is left) — except while blank (refreshGivenStyle)
                if (isOutput) this.refreshGivenStyle();
                // Any edit after a successful solve ends its givens when the field
                // is left, so show them ending now; Escape brings them back (see
                // the blur handler). After a failed solve they stay.
                const ends = !this.lastSolveFailed && this.solvedGivenNames().size > 0;
                const endingFor = ends ? info.name : null;
                if (this._endingFor !== endingFor) {
                    this._endingFor = endingFor;
                    this.refreshGivenStyle();
                }
            });
            this.inputElements.set(info.lineIndex, valueElement);
        } else {
            valueElement = document.createElement('input');
            valueElement.type = 'text';
            valueElement.className = 'variable-value-readonly';
            valueElement.readOnly = true;
            valueElement.value = this.formatValueForDisplay(info);
        }
        this.applyMarkerToRow(nameLabel, valueElement, decl);

        // Add solve button for editable fields (before name). On inputs it's always
        // shown ("clear and solve for this"). On outputs it appears only once you
        // type in the field and acts as a "solve from this value" button for touch
        // (the same as Enter) — untyped, an output's ⟲ would just be Solve.
        // Persistent outputs get none: they can't be givens or solved for.
        if (isEditable && !isPersistentOutput) {
            const solveBtn = document.createElement('button');
            solveBtn.className = 'variable-solve-btn';
            solveBtn.textContent = '⟲';
            solveBtn.title = isOutput ? 'Solve from this value' : 'Clear and solve';
            if (isOutput) {
                // Shown while you type a value in the field, and for as long as the
                // field is a given (refreshGivenStyle, run on every keystroke);
                // hidden otherwise. A tap on it blurs the field first, and that
                // blur commits the typed value — making the field a given — so the
                // button is still there when the click arrives.
                solveBtn.classList.add('variable-solve-btn-hidden');
            }
            // "Enter a value, then ⟲" solves WITH the typed value instead of
            // blanking it (handy on touch, where ⟲ is easier than Enter).
            // Decided at pointerdown — before the press moves focus off the field —
            // as: this row's field is still focused and was typed in since it got
            // focus. Any other action in between (focusing elsewhere, Escape,
            // solving, ...) has already taken focus away, so nothing to reset.
            let keepTypedValue = false;
            solveBtn.addEventListener('pointerdown', () => {
                keepTypedValue = document.activeElement === valueElement &&
                    valueElement.dataset.typed === '1';
            });
            solveBtn.addEventListener('click', (e) => {
                e.preventDefault();
                const keepValue = keepTypedValue;
                keepTypedValue = false;
                // Get current info from declarations (may have been replaced after solve)
                const currentInfo = this.declarations.get(info.lineIndex) || info;
                // Clear the value if present, unless keeping a just-typed value.
                // The blank is applied only to the text handed to solve (startText)
                // — the editor's value and undo top keep the current value until
                // the solve writes its result. So a solve that restores the same
                // value produces no undo entry (setValue's own changed-check), and
                // one that changes it pushes exactly one. No separate clear edit.
                // An output's ⟲ shows only while typing or while it's a given. On
                // a given (not just typed) it works like an input's: the field
                // stops being a given, and the solve derives it from the rest.
                // No text change is needed — un-kept outputs are cleared anyway.
                // handleSolve drops the given (solveFor) once the solve really
                // starts; if that solve reports errors, the field stays a given
                // with its newly solved value, like the other givens of a failed
                // solve — you're still fixing the setup.
                let startText = null;
                let solveFor = null;
                if (isOutput) {
                    if (!keepValue) solveFor = info.name;
                } else if (this.formatValueForDisplay(currentInfo) && !keepValue) {
                    startText = this.buildClearedText(info.lineIndex);
                }
                // Trigger solve (always undoable — setValue suppresses the no-op
                // when the value is unchanged).
                // Ctrl+click enables the solve trace output;
                // Shift+click appends the "--- Table Outputs ---" text section
                if (this.solveCallback) {
                    this.solveCallback(true, !!e.ctrlKey, !!e.shiftKey, startText, solveFor);
                }
            });
            row.appendChild(solveBtn);
        } else {
            // Placeholder for alignment (read-only rows, persistent outputs)
            const placeholder = document.createElement('span');
            placeholder.className = 'variable-solve-btn-placeholder';
            row.appendChild(placeholder);
        }

        row.appendChild(nameLabel);
        row.appendChild(valueElement);

        // Add comment if present
        if (decl.comment) {
            const commentElement = document.createElement('span');
            commentElement.className = 'variable-comment';
            commentElement.style.whiteSpace = 'pre-wrap';
            commentElement.textContent = decl.comment;
            commentElement.title = decl.comment;
            row.appendChild(commentElement);
        }

        // Insert in order (by line number)
        this.insertRowInOrder(row, info.lineIndex);

        // Flash newly added/rebuilt rows if their value changed
        if (this.flashChanges && !info.isLabel) {
            const newValue = this.formatValueForDisplay(info);
            const oldValue = this._oldDisplayValues ? this._oldDisplayValues.get(info.name) : undefined;
            if (oldValue !== undefined ? newValue !== oldValue : !!newValue) {
                row.classList.add('value-changed');
            }
        }
    }

    /**
     * Show a declaration's marker on its row: the marker text (with any format
     * suffix), the type tooltip, and the value field's output styling (the given
     * output's styling is then set by refreshGivenStyle()).
     */
    applyMarkerToRow(nameLabel, valueElement, decl) {
        const formatSuffix = decl.format === 'money' ? '$' : decl.format === 'percent' ? '%' : decl.format === 'degrees' ? '°' : decl.format === 'date' ? '@d' : decl.format === 'duration' ? '@t' : decl.base && decl.base !== 10 ? `#${decl.base}` : '';
        const markerText = nameLabel.querySelector('.variable-name-marker');
        if (markerText) markerText.textContent = formatSuffix + (decl.marker || ':');
        if (decl.type !== VarType.OUTPUT) {
            nameLabel.title = decl.clearBehavior === ClearBehavior.ON_CLEAR
                ? 'Input variable (cleared on Clear)'
                : 'Input variable (persistent)';
        } else if (decl.clearBehavior === ClearBehavior.ON_SOLVE_ONLY) {
            nameLabel.title = 'Output variable (cleared on Solve, kept through Clear; enter a value to restart from it)';
        } else if (valueElement && valueElement.readOnly) {
            // Expression output, or an output displaying an input: not typeable
            nameLabel.title = 'Output (cleared on Solve or Clear)';
        } else {
            nameLabel.title = 'Output variable (cleared on Solve or Clear; enter a value to solve from it)';
        }
        // Outputs look like results (borderless until hover/focus)
        if (valueElement && valueElement.classList.contains('variable-value-input')) {
            valueElement.classList.toggle('variable-value-output', decl.type === VarType.OUTPUT);
        }
    }

    /**
     * Update an existing variable row
     */
    updateVariableRow(info) {
        const row = this.container.querySelector(`[data-line-index="${info.lineIndex}"]`);
        if (!row) return;

        const valueElement = row.querySelector('.variable-value-input, .variable-value-readonly');
        // Skip update if element has focus and the user has typed in it (to not
        // disrupt typing). A focused-but-untouched field (e.g. Tab landed on it
        // while the solve ran) is refreshed, so it doesn't show — and then
        // commit — a stale pre-solve value.
        const focused = valueElement && document.activeElement === valueElement;
        const untouched = focused && valueElement.dataset.originalValue === valueElement.value;
        if (valueElement && (!focused || untouched)) {
            const newValue = this.formatValueForDisplay(info);
            const isField = valueElement.tagName === 'INPUT' || valueElement.tagName === 'TEXTAREA';
            const oldValue = isField ? valueElement.value : valueElement.textContent;
            if (isField) {
                const allSelected = untouched && valueElement.selectionStart === 0 &&
                    valueElement.selectionEnd === valueElement.value.length;
                valueElement.value = newValue;
                this.autoSizeInput(valueElement);
                if (untouched) {
                    valueElement.dataset.originalValue = newValue;
                    if (allSelected) valueElement.select();
                }
            } else {
                valueElement.textContent = newValue;
            }
            if (this.flashChanges && newValue !== oldValue) {
                row.classList.remove('value-changed');
                void row.offsetWidth; // force reflow to restart animation
                row.classList.add('value-changed');
            }
        }
    }

    /**
     * Remove a variable row
     */
    removeVariableRow(lineIndex) {
        const row = this.container.querySelector(`[data-line-index="${lineIndex}"]`);
        if (row) row.remove();
        this.inputElements.delete(lineIndex);
    }

    /**
     * Build the formulas text with one declaration's value blanked, WITHOUT
     * committing it to the editor or undo stack. Used by the clear-and-solve
     * button: the solve runs against this blanked text (so the input is treated
     * as unknown and re-derived), while the editor's current value stays put
     * until the solve writes its result.
     */
    buildClearedText(lineIndex) {
        const info = this.declarations.get(lineIndex);
        const text = this.editor.getValue();
        if (!info) return text;
        const lines = text.split('\n');
        if (lineIndex >= 0 && lineIndex < lines.length) {
            lines[lineIndex] = buildOutputLine(lines[lineIndex], info.markerEndCol - 1, '');
            return lines.join('\n');
        }
        return text;
    }

    /**
     * Handle value change from input
     */
    handleValueChange(lineIndex, newValue) {
        this.changedSinceSolve = true;
        // Get the declaration info for this line
        const info = this.declarations.get(lineIndex);
        if (!info) return;

        // Clear solved/unsolved highlights since values changed. After a
        // successful solve that ends its givens (an entry starts a new set),
        // keeping the outputs entered since; after a failed one every given
        // stays — the entry is fixing the setup, not starting over. (A blanked
        // output is removed from the set below.)
        const keep = this.lastSolveFailed ? this.givenOutputNames() : this.enteredOutputs;
        this.clearErrors();
        this.enteredOutputs = keep;

        const varName = info.name;
        const decl = info.declaration;

        // Try to parse the new value as a number
        const parsedValue = this.parseInputValue(decl.format, newValue);

        // Format the value for display in formulas
        // If it's a number, format it; otherwise use the raw input (allows expressions)
        // Empty value clears the declaration
        let formattedValue;
        if (parsedValue !== null) {
            formattedValue = this.formatInputForFormulas(decl.format, newValue, parsedValue);
        } else {
            // Not a number - use the raw input (could be an expression like sqrt(3), or empty to clear)
            formattedValue = newValue.trim();
        }

        // Update cached declaration so diff works correctly after Solve
        info.valueText = formattedValue;

        // An output given a value becomes a given (clearErrors above ended the
        // last solve's): the next solve keeps it and derives the other outputs
        // from the givens. Blanking it makes it a plain output again.
        // (Persistent outputs never become givens — the entry is just the value
        // the next solve's x~ reads.)
        if (decl.type === VarType.OUTPUT && decl.clearBehavior !== ClearBehavior.ON_SOLVE_ONLY) {
            if (formattedValue) this.enteredOutputs.add(varName);
            else this.enteredOutputs.delete(varName);
        }
        this.refreshGivenStyle();

        // Get current text and update the specific line
        const oldText = this.editor.getValue();
        let text = oldText;
        const lines = text.split('\n');

        if (lineIndex >= 0 && lineIndex < lines.length) {
            const markerEndIndex = info.markerEndCol - 1;
            lines[lineIndex] = buildOutputLine(lines[lineIndex], markerEndIndex, formattedValue);

            text = lines.join('\n');
        }

        // Only notify listeners if text actually changed
        if (text !== oldText) {
            for (const listener of this.changeListeners) {
                listener(varName, parsedValue, text);
            }
        }

        // Update the input element to show the formatted value
        const inputElement = this.inputElements.get(lineIndex);
        if (inputElement) {
            inputElement.value = formattedValue;
        }
    }

    /**
     * Format user input for writing back to formulas, preserving precision
     * @param {string} varFormat - 'money', 'percent', or null
     */
    formatInputForFormulas(varFormat, inputText, parsedValue) {
        let text = inputText.trim();

        // Handle money variables
        if (varFormat === 'money' || /[$€£¥₹₩₱₺₴₫₡₽₸₼₾৳]/.test(text)) {
            const sym = this.record.currencySymbol || '$';
            let num = text.replace(/[$€£¥₹₩₱₺₴₫₡₽₸₼₾৳,]/g, '').trim();
            const negative = num.startsWith('-');
            if (negative) num = num.substring(1).trim();
            const isSuffix = suffixCurrencies.includes(sym);
            return (negative ? '-' : '') + (isSuffix ? addCommaGrouping(num) + sym : sym + addCommaGrouping(num));
        }

        // Handle percentage variables
        if (varFormat === 'percent' || text.endsWith('%')) {
            // If user included %, return as-is
            if (text.endsWith('%')) {
                return text;
            }
            // User typed just the number for a % variable, add the %
            return text + '%';
        }

        // Handle degrees variables
        if (varFormat === 'degrees' || text.endsWith('°')) {
            if (text.endsWith('°')) {
                return text;
            }
            return text + '°';
        }

        // Handle date variables — reformat to full locale date
        if (varFormat === 'date') {
            return formatDateValue(parsedValue, text.includes(':'));
        }

        // Handle duration variables — format as H:MM:SS
        if (varFormat === 'duration') {
            if (text.includes(':')) return text; // already colon format
            return formatDuration(parsedValue, false);
        }

        // For regular numbers, preserve the input exactly as typed
        return text;
    }

    /**
     * Auto-size an input element to fit its content when wider than default max-width
     */
    autoSizeInput(input) {
        if (!input.value) { input.style.maxWidth = ''; return; }
        // Measure text width using the shared hidden span
        const measureSpan = getMeasureSpan();
        const style = getComputedStyle(input);
        measureSpan.style.font = style.font;
        measureSpan.textContent = input.value;
        const textWidth = measureSpan.offsetWidth;
        const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) +
                         parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
        const needed = textWidth + padding + 4;
        input.style.maxWidth = needed > 140 ? needed + 'px' : '';
    }

    /**
     * Get display value for a variable
     * Simply returns the valueText from parsing - no re-formatting needed
     * since the formula pane already has the formatted text
     */
    formatValueForDisplay(info) {
        if (info.valueText != null) return info.valueText;
        if (info.valueTokens && info.valueTokens.length > 0) return tokensToText(info.valueTokens).trim();
        return '';
    }

    /**
     * Parse user input value (handling $, %, commas)
     * @param {string} varFormat - 'money', 'percent', or null
     */
    parseInputValue(varFormat, inputText) {
        let text = inputText.trim();
        if (!text) return null;

        let multiplier = 1;

        // Handle money format: $1,234.56 or -€1,234.56 etc.
        if (/[$€£¥₹₩₱₺₴₫₡₽₸₼₾৳,]/.test(text)) {
            text = text.replace(/[$€£¥₹₩₱₺₴₫₡₽₸₼₾৳,]/g, '');
        }

        // Handle percentage format: 7.5%
        // Also check if variable format is percent
        if (text.endsWith('%')) {
            text = text.slice(0, -1);
            multiplier = 0.01; // Convert percentage display to decimal
        } else if (varFormat === 'percent') {
            // Variable is percentage type but user didn't include %
            // Assume they entered as display value (e.g., 7.5 for 7.5%)
            multiplier = 0.01;
        }

        // Handle degrees format: strip ° suffix
        if (text.endsWith('°')) {
            text = text.slice(0, -1);
        }

        // Handle date format
        if (varFormat === 'date') {
            const dateVal = parseDateText(text);
            if (dateVal !== null) return dateVal;
        }

        // Handle duration format
        if (varFormat === 'duration') {
            const durVal = parseDurationText(text);
            if (durVal !== null) return durVal;
        }

        // Remove any remaining commas
        text = text.replace(/,/g, '');

        const value = Number(text);
        let result = isNaN(value) ? null : value * multiplier;
        if (result !== null && varFormat === 'degrees') {
            result = result - 360 * Math.floor(result / 360);
        }
        return result;
    }

    /**
     * Register a callback for value changes
     */
    onValueChange(callback) {
        this.changeListeners.push(callback);
    }

    /**
     * Register a callback for solve requests
     */
    onSolve(callback) {
        this.solveCallback = callback;
    }

    /**
     * Register a callback for input field blur (quick solve)
     */
    onBlur(callback) {
        this.blurCallback = callback;
    }

    /**
     * Check if a declaration has changed
     */
    declarationChanged(existing, newInfo) {
        return existing.value !== newInfo.value ||
               this.formatValueForDisplay(existing) !== this.formatValueForDisplay(newInfo) ||
               existing.declaration.type !== newInfo.declaration.type ||
               existing.name !== newInfo.name;
    }

    /**
     * Set errors and highlight affected variable rows
     * @param {Array} errors - Array of error strings like "Line 3: Variable 'x' ..."
     * @param {Map} equationVarStatus - Variable name → 'solved'|'unsolved' (first equation wins)
     * @param {Array<string>} [givens] - The outputs the solve kept as givens
     *   (default: none — plain outputs have status too, so it can't be inferred)
     */
    setErrors(errors, equationVarStatus, givens) {
        this._clearHighlights();
        this.solveGivens = new Set(givens || []);
        this.lastSolveFailed = !!(errors && errors.length > 0);
        // Given outputs are colored like inputs (the solve treated them as
        // inputs). Other outputs never get green (every solved output would
        // be green, which is noise); a blank one is red via its "no value to
        // output" error.
        const givenNames = this.givenOutputNames();

        // Apply green/orange highlighting from equationVarStatus. The data
        // layer drives the colors; hard errors (Too many unknowns, Could not
        // find a root, etc.) coexist with the equation-status layer rather
        // than suppressing it.
        if (equationVarStatus) {
            for (const decl of this.declarations.values()) {
                const status = equationVarStatus.get(decl.name);
                if (!status) continue;
                if (status === 'solved' && decl.declaration && decl.declaration.type === VarType.OUTPUT
                    && !givenNames.has(decl.name)) continue;
                const row = this.container.querySelector(`[data-line-index="${decl.lineIndex}"]`);
                if (!row) continue;
                if (status === 'unsolved') {
                    row.classList.add('has-unsolved');
                } else if (status === 'partial') {
                    // Var balanced in an earlier equation but also appears
                    // in the failing one — "passed earlier balance checks
                    // but not this one." Distinct from plain orange so the
                    // user can tell where to investigate.
                    row.classList.add('has-partial');
                } else {
                    row.classList.add('has-solved');
                }
            }
        }

        this.refreshGivenStyle();

        if (!errors || errors.length === 0) return;

        // Parse line numbers from errors
        for (const lineNum of findErrorLines(errors)) {
            this.errorLines.add(lineNum);
        }

        // Mark rows with errors
        for (const lineIndex of this.errorLines) {
            const row = this.container.querySelector(`[data-line-index="${lineIndex}"]`);
            if (row) {
                row.classList.add('has-error');
            }
        }
    }

    /**
     * Clear all error highlighting. This also ends the given outputs, whose
     * lifetime is the highlights' (see the constructor).
     */
    clearErrors() {
        this._clearHighlights();
        this.solveGivens = new Set();
        this.lastSolveFailed = false;
        this.enteredOutputs = new Set();
        this.refreshGivenStyle();
    }

    /**
     * Stop an output being a given, keeping the other givens (its ⟲). The rest are carried as entered outputs, so the state's undo
     * metadata records them.
     */
    dropGiven(name) {
        const keep = this.givenOutputNames();
        keep.delete(name);
        this._dropStatus(name);
        this.enteredOutputs = keep;
        this.refreshGivenStyle();
    }

    /**
     * Remove one variable's solve status and highlight (an output being blanked),
     * leaving the others'.
     */
    _dropStatus(name) {
        if (this.solveGivens.has(name)) {
            this.solveGivens = new Set(this.solveGivens);
            this.solveGivens.delete(name);
        }
        for (const [lineIndex, info] of this.declarations) {
            if (info.name !== name) continue;
            const row = this.container.querySelector(`[data-line-index="${lineIndex}"]`);
            row?.classList.remove('has-solved', 'has-unsolved', 'has-partial', 'has-error');
        }
    }

    _clearHighlights() {
        this.errorLines.clear();
        for (const row of this.container.querySelectorAll('.variable-row.has-error')) {
            row.classList.remove('has-error');
        }
        for (const row of this.container.querySelectorAll('.variable-row.has-solved')) {
            row.classList.remove('has-solved');
        }
        for (const row of this.container.querySelectorAll('.variable-row.has-unsolved')) {
            row.classList.remove('has-unsolved');
        }
        for (const row of this.container.querySelectorAll('.variable-row.has-partial')) {
            row.classList.remove('has-partial');
        }
    }

    /**
     * Reset the panel's edit tracking (cleared inputs, the entered outputs).
     * Called when a solve starts (after its inputs are gathered — the solve's
     * status then carries the given), on Clear, and on undo/redo.
     */
    clearLastEdited() {
        this.hasClearedInput = false;
        this.enteredOutputs = new Set();
        this.changedSinceSolve = false;
    }

    /**
     * Names of the outputs the last solve kept as givens (solveGivens) that are
     * still editable output rows (an output displaying an input of its name is
     * read-only, so it never is one).
     */
    solvedGivenNames() {
        const names = new Set();
        if (this.solveGivens.size === 0) return names;
        for (const info of this.declarations.values()) {
            if (info.declaration && info.declaration.type === VarType.OUTPUT && !info.isExpressionOutput &&
                info.declaration.clearBehavior !== ClearBehavior.ON_SOLVE_ONLY &&
                this.inputElements.has(info.lineIndex) && this.solveGivens.has(info.name)) {
                names.add(info.name);
            }
        }
        return names;
    }

    /**
     * Names of the given outputs: the last solve's, plus those entered since.
     */
    givenOutputNames() {
        const names = this.solvedGivenNames();
        for (const name of this.enteredOutputs) names.add(name);
        return names;
    }

    /**
     * Whether an output's field shows a value (after a solve wrote it back).
     */
    outputHasValue(name) {
        for (const [lineIndex, info] of this.declarations) {
            if (info.name !== name || !info.declaration || info.declaration.type !== VarType.OUTPUT) continue;
            const input = this.inputElements.get(lineIndex);
            return !!input && input.value.trim() !== '';
        }
        return false;
    }

    /**
     * Make outputs the givens (undo/redo back to the entry state that set them).
     */
    setEnteredOutputs(names) {
        this.enteredOutputs = new Set(names);
        this.refreshGivenStyle();
    }

    /**
     * 1-based lines of the given outputs' declarations, for the solve to keep
     * instead of clearing (keepOutputLines).
     */
    getGivenOutputLines() {
        const givens = this.givenOutputNames();
        const lines = [];
        for (const [lineIndex, info] of this.declarations) {
            if (givens.has(info.name) && info.declaration && info.declaration.type === VarType.OUTPUT &&
                this.inputElements.has(lineIndex)) {
                lines.push(lineIndex + 1);
            }
        }
        return lines;
    }

    /**
     * Style the given outputs' fields like inputs, with their ⟲ shown (and every
     * other editable output like a result, its ⟲ hidden unless you're typing in it).
     */
    refreshGivenStyle() {
        // While a field is being typed in after a solve, that solve's givens
        // (other than the field) are shown ending: styled as plain outputs, their
        // status color muted (given-ending) — committing the field ends them
        const givens = this.givenOutputNames();
        const ending = this._endingFor ? this.solvedGivenNames() : new Set();
        ending.delete(this._endingFor);
        for (const [lineIndex, info] of this.declarations) {
            if (!info.declaration || info.declaration.type !== VarType.OUTPUT) continue;
            const input = this.inputElements.get(lineIndex);
            if (!input) continue;
            // Persistent outputs (:> :>>) are never givens: always output styling
            if (info.declaration.clearBehavior === ClearBehavior.ON_SOLVE_ONLY) continue;
            const typedIn = document.activeElement === input && input.dataset.typed === '1';
            const blank = input.value.trim() === '';
            // A given being cleared is ending too: leaving it blank removes it
            const isEnding = givens.has(info.name) && (typedIn && blank ||
                ending.has(info.name) && !this.enteredOutputs.has(info.name));
            input.closest('.variable-row')?.classList.toggle('given-ending', isEnding);
            const isGiven = givens.has(info.name) && !isEnding;
            // Typing a value into an output: styled like an input (the given-to-be)
            // right away — but not while it's blank, which won't make it a given
            const typing = typedIn && !blank;
            input.classList.toggle('variable-value-output', !isGiven && !typing);
            // ...including the name's input color (green unless status overrides)
            input.closest('.variable-row')?.classList.toggle('as-input', isGiven || typing);
            const btn = input.closest('.variable-row')?.querySelector('.variable-solve-btn');
            if (btn) btn.classList.toggle('variable-solve-btn-hidden', !isGiven && !typing);
        }
    }

    /**
     * Insert row in correct order by line number
     */
    insertRowInOrder(row, lineIndex) {
        const rows = Array.from(this.container.children);
        let inserted = false;

        for (const existingRow of rows) {
            const existingLineIndex = parseInt(existingRow.dataset.lineIndex, 10);
            if (existingLineIndex > lineIndex) {
                this.container.insertBefore(row, existingRow);
                inserted = true;
                break;
            }
        }

        if (!inserted) {
            this.container.appendChild(row);
        }
    }

    /**
     * Create a collapsible table title element for a SOLVED table.
     * Title prefix is a 2-char form '[unsolved][solved]' (each 'v' or '>');
     * here we read/write the solved (2nd) char. See _parseTablePrefix.
     */
    _createTableTitle(table, wrapper) {
        if (!table.title) return null;

        const parsed = this._parseTablePrefix(table.title);
        const collapsed = parsed.solvedCollapsed;
        const displayTitle = parsed.displayTitle;

        const titleEl = document.createElement('div');
        titleEl.className = 'mathpad-table-title' + (collapsed ? ' collapsed' : '');
        titleEl.style.fontSize = (table.fontSize || 14) + 'px';

        // View-toggle button (placed BEFORE the title text so horizontal
        // scroll doesn't push it off-screen): swaps source keyword between
        // table↔tableGraph or grid↔gridGraph. Persisted in the source itself.
        const swapTarget = {
            'table': 'tableGraph',
            'tablegraph': 'table',
            'grid': 'gridGraph',
            'gridgraph': 'grid',
        }[(table.keyword || '').toLowerCase()];
        // Hide the swap-to-graph toggle when the data wouldn't make a useful
        // line graph (need ≥2 X-axis points). Always allow swap-to-data.
        let allowSwap = swapTarget && this.editor && table.startLine != null;
        if (allowSwap && swapTarget === 'tableGraph') {
            allowSwap = (table.rows && table.rows.length >= 2);
        } else if (allowSwap && swapTarget === 'gridGraph') {
            allowSwap = (table.rowValues && table.rowValues.length >= 2);
        }
        if (allowSwap) {
            const toggleBtn = document.createElement('span');
            toggleBtn.className = 'table-view-toggle';
            const targetLabel = swapTarget.endsWith('Graph')
                ? 'graph'
                : (swapTarget === 'grid' ? 'grid' : 'table');
            toggleBtn.textContent = `as ${targetLabel}`;
            toggleBtn.title = `Show as ${swapTarget}`;
            toggleBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                const text = this.editor.getValue();
                const lines = text.split('\n');
                const lineIdx = table.startLine - 1;
                const line = lines[lineIdx];
                if (!line) return;
                // Match keyword + opening paren + quoted title in one shot so
                // we can swap the keyword AND force the solved state to
                // expanded (so the user sees the result of the swap) in the
                // same edit. Preserve the unsolved state.
                const m = line.match(/^(\s*)(table|grid|tablegraph|gridgraph)(\s*\(\s*")(.*?)("\s*[;)])/i);
                if (!m) return;
                const parsedSwap = this._parseTablePrefix(m[4]);
                const newSrcTitle = this._buildTablePrefix(parsedSwap.unsolvedCollapsed, false) + parsedSwap.displayTitle;
                const newPrefix = m[1] + swapTarget + m[3] + newSrcTitle + m[5];
                lines[lineIdx] = newPrefix + line.substring(m[0].length);
                // Push the keyword change as a single undo entry, then ask
                // solve to mutate that same entry (undoable=false on solve)
                // so one Ctrl+Z reverts both keyword and re-solve at once.
                this.editor.setValue(lines.join('\n'), true);
                if (this.solveCallback) this.solveCallback(false, false);
            });
            titleEl.appendChild(toggleBtn);
        }

        const titleText = document.createElement('span');
        titleText.className = 'mathpad-table-title-text';
        titleText.textContent = displayTitle;
        titleEl.appendChild(titleText);

        if (table.solveInfo) {
            const indicator = document.createElement('span');
            indicator.className = 'table-solve-info';
            indicator.textContent = ` (${table.solveInfo.solved}/${table.solveInfo.total} solved)`;
            titleEl.appendChild(indicator);
        }

        // Hide table/graph if collapsed
        if (collapsed) {
            setTimeout(() => {
                const contentEl = wrapper.querySelector('.mathpad-table, .mathpad-graph');
                if (contentEl) contentEl.style.display = 'none';
            }, 0);
        }

        titleEl.addEventListener('click', () => {
            const isCollapsed = titleEl.classList.toggle('collapsed');
            const contentEl = wrapper.querySelector('.mathpad-table, .mathpad-graph');
            if (contentEl) contentEl.style.display = isCollapsed ? 'none' : '';

            // Persist the SOLVED state (2nd char of the 2-char prefix);
            // unsolved state (1st char) is preserved from the existing prefix.
            this._writeTablePrefix(table.startLine, isCollapsed, 'solved');
        });

        return titleEl;
    }

    /**
     * Set table data for display. Pass null to clear all tables.
     */
    setTableData(tables) {
        // Remove existing table containers
        for (const el of this.container.querySelectorAll('.variable-table-container')) {
            el.remove();
        }

        // No solved table data — fall back to title-only placeholders so
        // the user still sees the table's existence in the panel.
        if (!tables || tables.length === 0) {
            this._renderAllTablePlaceholders();
            return;
        }

        for (const table of tables) {
            if (table.type === 'graph' || table.type === 'gridGraph') {
                // gridGraph routes through tableGraph's _renderGraph too —
                // solve-engine emits a flat rawRows shape and forces col 1 as
                // the grouping column to preserve gridGraph's positional contract.
                this._renderGraph(table);
                continue;
            }
            if (table.type === 'vectorDraw') {
                this._renderVectorDraw(table);
                continue;
            }
            if (table.type === 'grid') {
                this._renderTable2(table);
                continue;
            }
            if (table.columns.length === 0 || table.rows.length === 0) continue;

            const wrapper = document.createElement('div');
            wrapper.className = 'variable-row variable-table-container';
            wrapper.dataset.lineIndex = table.startLine - 1;
            wrapper.dataset.type = 'table';

            // Title label
            const titleEl = this._createTableTitle(table, wrapper);
            if (titleEl) wrapper.appendChild(titleEl);

            const tableEl = document.createElement('table');
            tableEl.className = 'mathpad-table';
            if (table.fontSize) {
                tableEl.style.fontSize = table.fontSize + 'px';
            }

            // Header
            const thead = document.createElement('thead');
            const headerRow = document.createElement('tr');
            for (const col of table.columns) {
                const th = document.createElement('th');
                th.textContent = col.header || col.name;
                headerRow.appendChild(th);
            }
            thead.appendChild(headerRow);
            tableEl.appendChild(thead);

            // Body
            const tbody = document.createElement('tbody');
            for (const row of table.rows) {
                const tr = document.createElement('tr');
                for (const cell of row) {
                    const td = document.createElement('td');
                    td.textContent = cell;
                    tr.appendChild(td);
                }
                tbody.appendChild(tr);
            }
            tableEl.appendChild(tbody);

            wrapper.appendChild(tableEl);
            this.insertRowInOrder(wrapper, table.startLine - 1);
            this._setStickyHeaderOffsets(wrapper);
        }
    }

    /**
     * Set sticky top offsets for thead rows to stack below the sticky title.
     */
    _setStickyHeaderOffsets(wrapper) {
        requestAnimationFrame(() => {
            const titleEl = wrapper.querySelector('.mathpad-table-title');
            // Match title width to table width so it covers all columns
            if (titleEl) {
                const tableEl = wrapper.querySelector('.mathpad-table');
                if (tableEl) titleEl.style.minWidth = tableEl.offsetWidth + 'px';
            }
            // Title sticks at -4px, so its bottom is at titleHeight - 4
            const titleBottom = titleEl ? (titleEl.offsetHeight - 4) : 0;
            const isGrid = wrapper.querySelector('.mathpad-grid');
            if (isGrid) {
                // Grid: make thead sticky as a unit (individual th sticky fails for leftmost cells)
                const thead = wrapper.querySelector('thead');
                if (thead) thead.style.top = titleBottom + 'px';
                // Set sticky left offset for row values (after the row label column)
                const rowLabel = wrapper.querySelector('.mathpad-grid-row-label');
                if (rowLabel) {
                    const rowValueLeft = rowLabel.offsetWidth - 8;
                    wrapper.querySelectorAll('.grid-row-value').forEach(th => {
                        th.style.left = rowValueLeft + 'px';
                    });
                }
            } else {
                // Table: individual th sticky
                const headerRows = wrapper.querySelectorAll('thead tr');
                let offset = titleBottom;
                for (const row of headerRows) {
                    for (const th of row.querySelectorAll('th')) {
                        th.style.top = offset + 'px';
                    }
                    offset += row.offsetHeight;
                }
            }
        });
    }

    /**
     * Render an SVG line graph from tableGraph data
     */
    _renderGraph(table) {
        if (!table.rawRows || table.rawRows.length === 0 || table.columns.length < 2) return;

        const wrapper = document.createElement('div');
        wrapper.className = 'variable-row variable-table-container';
        wrapper.dataset.lineIndex = table.startLine - 1;
        wrapper.dataset.type = 'table';

        // Title
        const titleEl = this._createTableTitle(table, wrapper);
        if (titleEl) wrapper.appendChild(titleEl);

        // X from first column, Y from all remaining columns
        const xCol = 0;
        const yCols = [];
        for (let c = 1; c < table.columns.length; c++) yCols.push(c);
        if (yCols.length === 0) { this.insertRowInOrder(wrapper, table.startLine - 1); return; }

        // Color palette for multiple lines
        const colors = ['#4fc1ff', '#ff6b6b', '#51cf66', '#ffd43b', '#cc5de8', '#ff922b', '#20c997',
                         '#748ffc', '#f783ac', '#a9e34b', '#66d9e8', '#e599f7'];

        // Build the list of lines to draw. Each line: { label, yc, rowIndexes }.
        //
        // Grouping columns = output columns whose variable name matches an
        // iterator other than the X-axis variable (col 0). Their presence as
        // declared outputs is what enables grouping — without `y->`, an inner
        // iterator just sweeps silently and produces no separate lines.
        // Each grouping column contributes its header to the legend label
        // ("Y = 1.0" when the column is `Y y->`).
        //
        // Y-series columns = remaining output columns past col 0 (those not
        // claimed by grouping). Each (group × Y-series) pair becomes one line.
        const iteratorNames = new Set(table.iteratorNames || []);
        const xColName = table.columns[xCol].name;
        const groupingCols = [];
        for (let c = 1; c < table.columns.length; c++) {
            const col = table.columns[c];
            if (col.name !== xColName && iteratorNames.has(col.name)) {
                groupingCols.push({ colIdx: c, col });
            }
        }
        // Don't promote so many columns to grouping that nothing's left to plot.
        // Catches the 2-column "iterator on Y axis" case (col 0 = X, col 1 =
        // iterator output the user wants AS the Y series). Without this, all
        // yCols get classified as grouping, ySeriesCols ends up empty, yMin
        // stays Infinity, and _renderGraph silently early-returns with no SVG.
        if (groupingCols.length >= yCols.length) {
            groupingCols.pop();
        }
        const groupingIdxSet = new Set(groupingCols.map(g => g.colIdx));
        const ySeriesCols = yCols.filter(c => !groupingIdxSet.has(c));

        // Auto-promote a Y-series column to grouping when it cycles in lockstep
        // with an inner iterator that has no output of its own. Example:
        // `nHours: 1..4..0.25` (no `nHours->`) + `hours = nHours*3600` +
        // `Hours hours@t->` — `hours` isn't an iterator name, but its values
        // form the same regular grid as `nHours`, so it should drive grouping
        // instead of being plotted as a Y-series. Only triggers when no name-
        // based grouping was found, exactly one column qualifies, and at least
        // one Y-series remains.
        if (groupingCols.length === 0 && ySeriesCols.length >= 2 && table.rawRows.length > 0) {
            const xGroups = new Map();
            for (const row of table.rawRows) {
                const x = row[xCol];
                if (!xGroups.has(x)) xGroups.set(x, []);
                xGroups.get(x).push(row);
            }
            const xKeys = [...xGroups.keys()];
            if (xKeys.length > 1) {
                const candidates = [];
                for (const yc of ySeriesCols) {
                    const sets = xKeys.map(x =>
                        new Set(xGroups.get(x).map(r => r[yc]).filter(v => v != null && isFinite(v)))
                    );
                    if (sets[0].size < 2) continue;
                    const ref = sets[0];
                    const same = sets.every(s => s.size === ref.size && [...s].every(v => ref.has(v)));
                    if (same) candidates.push(yc);
                }
                if (candidates.length === 1) {
                    const yc = candidates[0];
                    groupingCols.push({ colIdx: yc, col: table.columns[yc] });
                    groupingIdxSet.add(yc);
                    ySeriesCols.splice(ySeriesCols.indexOf(yc), 1);
                }
            }
        }

        // Legend partitioned by Y series. Each first-in-series line carries
        // a bold rowPrefix; subsequent lines in the same series contribute
        // value-only items.
        //   single Y series  → prefix "y, z:" then items "0, 0", "0, 3", ...
        //   multi  Y series  → prefix "First (y, z):" / "Second (y, z):"
        //                       per series, items as value tuples
        // No grouping cols: one line per Y col, no prefix (label = Y name).
        const lines = [];
        if (groupingCols.length > 0 && ySeriesCols.length > 0) {
            const groups = new Map();
            for (let r = 0; r < table.rawRows.length; r++) {
                const vals = groupingCols.map(g => table.rawRows[r][g.colIdx]);
                const key = JSON.stringify(vals);
                if (!groups.has(key)) groups.set(key, { values: vals, rowIndexes: [] });
                groups.get(key).rowIndexes.push(r);
            }
            const fmt = table.formatOpts || {};
            const groupHeaders = groupingCols.map(g => g.col.header || g.col.name).join(', ');
            for (const yc of ySeriesCols) {
                const yColName = table.columns[yc].header || table.columns[yc].name;
                let firstInSeries = true;
                for (const group of groups.values()) {
                    const valueLabel = groupingCols.map((g, i) => {
                        const v = group.values[i];
                        return v != null && isFinite(v)
                            ? formatVariableValue(v, g.col.format, g.col.fullPrecision, fmt)
                            : String(v);
                    }).join(', ');
                    const rowPrefix = firstInSeries
                        ? (ySeriesCols.length > 1 ? `${yColName} (${groupHeaders}):` : `${groupHeaders}:`)
                        : null;
                    firstInSeries = false;
                    lines.push({ label: valueLabel, yc, rowIndexes: group.rowIndexes, rowPrefix });
                }
            }
        } else {
            // Fallback: one line per Y column over all rows (single-iter or
            // multi-iter with no grouping outputs declared).
            for (const yc of yCols) {
                lines.push({
                    label: table.columns[yc].header || table.columns[yc].name,
                    yc,
                    rowIndexes: table.rawRows.map((_, i) => i),
                    rowPrefix: null
                });
            }
        }
        const multiLine = lines.length > 1;

        // Tick formatters
        const xFmt = (v) => this._formatTickLabel(v, table.formatOpts || {}, table.columns[xCol].format);
        // Y-axis format comes from the first Y-series column, not the first
        // non-X column — when col 1 is a grouping column (e.g. gridGraph's
        // forced col-1 grouping), its format would mis-format the Y ticks.
        const yFmtCol = ySeriesCols.length > 0 ? table.columns[ySeriesCols[0]] : table.columns[yCols[0]];
        const yFmt = (v) => this._formatTickLabel(v, table.formatOpts || {}, yFmtCol.format);

        // Graph dimensions
        const width = 550;
        let height = multiLine ? 384 : 360;
        const legendHeight = multiLine ? 28 : 0;
        const margin = { top: legendHeight + (multiLine ? 5 : 20), right: 20, bottom: 45, left: 60 };
        let plotW = width - margin.left - margin.right;
        let plotH = height - margin.top - margin.bottom;

        // Data range across Y-series columns only — grouping columns hold
        // iterator values (one line per group), not points to plot, so their
        // range shouldn't stretch the y-axis.
        let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
        for (const row of table.rawRows) {
            const x = row[xCol];
            if (x != null && isFinite(x)) { if (x < xMin) xMin = x; if (x > xMax) xMax = x; }
            for (const yc of ySeriesCols) {
                const y = row[yc];
                if (y != null && isFinite(y)) { if (y < yMin) yMin = y; if (y > yMax) yMax = y; }
            }
        }
        if (!isFinite(xMin) || !isFinite(yMin)) { this.insertRowInOrder(wrapper, table.startLine - 1); return; }
        const yPad = (yMax - yMin) * 0.05 || 1;
        yMin -= yPad; yMax += yPad;

        const sx = (x) => margin.left + (x - xMin) / (xMax - xMin) * plotW;
        const sy = (y) => margin.top + (1 - (y - yMin) / (yMax - yMin)) * plotH;

        // Build SVG
        const svg = svgEl('svg', { class: 'mathpad-graph' });
        svg.style.width = '100%';
        svg.style.maxWidth = width + 'px';

        // Pre-compute y-axis margin from tick label width
        const yTicks = this._niceTicks(yMin, yMax, 8, yFmtCol.format);
        const maxYLabel = Math.max(...yTicks.map(t => yFmt(t).length));
        const neededLeft = maxYLabel * 7 + 15;
        if (neededLeft > margin.left) {
            margin.left = neededLeft;
            plotW = width - margin.left - margin.right;
        }

        // Legend for multi-line graphs
        if (multiLine) {
            let legendX = margin.left;
            let legendY = 20;
            const legendLineHeight = 16;
            const legendMaxX = width - margin.right;
            let rowIndent = margin.left;
            for (let i = 0; i < lines.length; i++) {
                const lineMeta = lines[i];
                if (lineMeta.rowPrefix) {
                    if (i > 0) { legendY += legendLineHeight; }
                    legendX = margin.left;
                    const text = svgEl('text', {
                        x: legendX,
                        y: legendY,
                        class: 'graph-text',
                        'font-size': '11',
                        'font-weight': 'bold'
                    }, lineMeta.rowPrefix);
                    svg.appendChild(text);
                    legendX += lineMeta.rowPrefix.length * 7 + 10;
                    rowIndent = legendX;
                }
                const label = lineMeta.label;
                const itemWidth = label.length * 6 + 25;
                if (legendX + itemWidth > legendMaxX && legendX > rowIndent) {
                    legendX = rowIndent;
                    legendY += legendLineHeight;
                }
                const color = colors[i % colors.length];
                const line = svgEl('line', {
                    x1: legendX,
                    x2: legendX + 12,
                    y1: legendY - 4,
                    y2: legendY - 4,
                    stroke: color,
                    'stroke-width': '2'
                });
                svg.appendChild(line);
                const text = svgEl('text', {
                    x: legendX + 16,
                    y: legendY,
                    class: 'graph-text',
                    'font-size': '10'
                }, label);
                svg.appendChild(text);
                legendX += itemWidth;
            }
            const legendRows = Math.ceil((legendY - 20) / legendLineHeight) + 1;
            if (legendRows > 1) {
                const extraHeight = (legendRows - 1) * legendLineHeight;
                margin.top += extraHeight;
                height += extraHeight;
                plotH = height - margin.top - margin.bottom;
            }
        }
        svg.setAttribute('viewBox', `0 0 ${width} ${height}`);

        const xTicks = this._niceTicks(xMin, xMax, 8, table.columns[xCol].format);
        this._drawGraphAxes({ svg, margin, plotW, plotH, xMin, xMax, yMin, yMax, sx, sy, xTicks, yTicks, xFmt, yFmt, showZeroLines: true });

        // Data lines — one per entry in `lines`
        for (let li = 0; li < lines.length; li++) {
            const { yc, rowIndexes } = lines[li];
            let pathD = '';
            let started = false;
            for (const r of rowIndexes) {
                const row = table.rawRows[r];
                const x = row[xCol], y = row[yc];
                if (x == null || y == null || !isFinite(x) || !isFinite(y)) { started = false; continue; }
                const px = sx(x), py = sy(y);
                pathD += (started ? 'L' : 'M') + px.toFixed(2) + ',' + py.toFixed(2);
                started = true;
            }
            if (pathD) {
                const path = svgEl('path', { d: pathD, fill: 'none' });
                if (multiLine) {
                    path.setAttribute('stroke', colors[li % colors.length]);
                } else {
                    path.setAttribute('class', 'graph-line');
                }
                path.setAttribute('stroke-width', '2');
                path.setAttribute('stroke-linejoin', 'round');
                svg.appendChild(path);
            }
        }

        // Axis labels — show Y label when all lines plot the same Y column.
        // Use ySeriesCols (excludes grouping cols) so a graph with
        // `X x->`, `Y y->`, `Z z->` still labels the Y axis as "Z".
        const xLabel = table.columns[xCol].header || table.columns[xCol].name;
        const yAxisCols = ySeriesCols.length > 0 ? ySeriesCols : yCols;
        const yLabel = yAxisCols.length === 1 ? (table.columns[yAxisCols[0]].header || table.columns[yAxisCols[0]].name) : '';
        if (xLabel) {
            const text = svgEl('text', {
                x: margin.left + plotW / 2,
                y: height - 5,
                'text-anchor': 'middle',
                class: 'graph-text',
                'font-size': '12'
            }, xLabel);
            svg.appendChild(text);
        }
        if (yLabel) {
            const text = svgEl('text', {
                x: 12,
                y: margin.top + plotH / 2,
                'text-anchor': 'middle',
                class: 'graph-text',
                'font-size': '12',
                transform: `rotate(-90, 12, ${margin.top + plotH / 2})`
            }, yLabel);
            svg.appendChild(text);
        }

        // Hover crosshair + coordinate readout. Map the pointer from screen to
        // viewBox coords (the SVG is CSS-scaled), then invert sx/sy to data
        // coords. Shown only inside the plot rectangle.
        const plotRight = margin.left + plotW, plotBottom = margin.top + plotH;
        const cross = svgEl('g', { class: 'graph-crosshair' });
        cross.style.display = 'none';
        const vLine = svgEl('line', { y1: margin.top, y2: plotBottom });
        const hLine = svgEl('line', { x1: margin.left, x2: plotRight });
        const readBg = svgEl('rect', { class: 'graph-crosshair-bg', rx: '2' });
        const readText = svgEl('text', { class: 'graph-crosshair-text' });
        cross.appendChild(vLine); cross.appendChild(hLine);
        cross.appendChild(readBg); cross.appendChild(readText);
        svg.appendChild(cross);

        // Format a hovered coordinate to ~3 significant figures (not the
        // record's fixed places): a graph spans a range and the pointer only
        // resolves ~1px, so fixed decimals are either empty or false precision.
        // Round the value to SIG sig figs (so large values read 524000, not
        // 523847), then choose the decimal count per number format: float by
        // magnitude, sci fixed (mantissa is always 1.xx), eng by the mantissa's
        // 1–3 digit magnitude. Routed through formatVariableValue so axis units
        // (%, °, $) and comma grouping still apply.
        const SIG = 3;
        const opts = table.formatOpts || {};
        const xColFmt = table.columns[xCol].format, yColFmt = yFmtCol.format;
        const coordFmt = (v, fmt) => {
            if (!isFinite(v)) return '—';
            const mag = v === 0 ? 0 : Math.floor(Math.log10(Math.abs(v)));
            // Round to SIG significant figures, scaling by a positive power of
            // ten either way (Math.pow(10, -n) is a bit off on ARM)
            const e = SIG - 1 - mag;
            const value = v === 0 ? 0 : e >= 0 ? Math.round(v * Math.pow(10, e)) / Math.pow(10, e)
                : Math.round(v / Math.pow(10, -e)) * Math.pow(10, -e);
            let places;
            if (opts.numberFormat === 'sci') places = SIG - 1;
            else if (opts.numberFormat === 'eng') places = Math.max(0, SIG - 1 - (((mag % 3) + 3) % 3));
            else places = Math.max(0, Math.min(SIG - 1 - mag, 12));
            return formatVariableValue(value, fmt, false, { ...opts, places, stripZeros: true });
        };

        svg.addEventListener('mousemove', (e) => {
            const ctm = svg.getScreenCTM();
            if (!ctm) return;
            const pt = svg.createSVGPoint();
            pt.x = e.clientX; pt.y = e.clientY;
            const p = pt.matrixTransform(ctm.inverse());
            if (p.x < margin.left || p.x > plotRight || p.y < margin.top || p.y > plotBottom) {
                cross.style.display = 'none';
                return;
            }
            cross.style.display = ''; // show before measuring text (getComputedTextLength needs layout)
            const dataX = xMin + (p.x - margin.left) / plotW * (xMax - xMin);
            const dataY = yMin + (1 - (p.y - margin.top) / plotH) * (yMax - yMin);
            vLine.setAttribute('x1', p.x); vLine.setAttribute('x2', p.x);
            hLine.setAttribute('y1', p.y); hLine.setAttribute('y2', p.y);
            readText.textContent = `(${coordFmt(dataX, xColFmt)}, ${coordFmt(dataY, yColFmt)})`;
            let tw;
            try { tw = readText.getComputedTextLength() + 8; }
            catch (_) { tw = readText.textContent.length * 6.5 + 8; }
            const boxH = 16, off = 8;
            let bx = p.x + off, by = p.y - off - boxH;
            if (bx + tw > plotRight) bx = p.x - off - tw;
            if (by < margin.top) by = p.y + off;
            bx = Math.max(margin.left, Math.min(bx, plotRight - tw));
            by = Math.max(margin.top, Math.min(by, plotBottom - boxH));
            readBg.setAttribute('x', bx); readBg.setAttribute('y', by);
            readBg.setAttribute('width', tw); readBg.setAttribute('height', boxH);
            readText.setAttribute('x', bx + 4); readText.setAttribute('y', by + boxH - 4);
        });
        svg.addEventListener('mouseleave', () => { cross.style.display = 'none'; });

        wrapper.appendChild(svg);
        this.insertRowInOrder(wrapper, table.startLine - 1);
        // (no _setStickyHeaderOffsets: SVG wrappers have no table/thead —
        // the call was a no-op that still cost a rAF per render)
    }

    /**
     * Render a vectorDraw block: SVG diagram of vectors with arrowheads.
     * Each vector has start and end. The pair semantics depend on table.vectorType:
     *   navigation — (dir, mag) bearing; 0° = up, +° clockwise
     *   polar      — (dir, mag) math; 0° = right, +° counter-clockwise
     *   cartesian  — (x, y) raw coordinates
     * Both halves of each pair are SVG y-down coordinates.
     */
    _renderVectorDraw(table) {
        if (!table.vectors || table.vectors.length === 0) return;

        const wrapper = document.createElement('div');
        wrapper.className = 'variable-row variable-table-container';
        wrapper.dataset.lineIndex = table.startLine - 1;
        wrapper.dataset.type = 'table';

        const titleEl = this._createTableTitle(table, wrapper);
        if (titleEl) wrapper.appendChild(titleEl);

        const colors = ['#4ade80', '#60a5fa', '#fb923c', '#f472b6', '#a78bfa', '#facc15', '#06b6d4', '#ef4444'];

        // Pick the (a, b) → (x, y) conversion based on vectorType. SVG's
        // y-axis points down, so we negate the up-direction component.
        const vectorType = table.vectorType || 'navigation';
        const degreesMode = table.formatOpts && table.formatOpts.degreesMode !== false;
        const toRad = (angle) => degreesMode ? angle * Math.PI / 180 : angle;
        const pairToXY = (a, b) => {
            if (a == null || b == null || !isFinite(a) || !isFinite(b)) return null;
            if (vectorType === 'cartesian') {
                return { x: a, y: -b };
            }
            const r = toRad(a);
            if (vectorType === 'polar') {
                // 0° = +x (right), 90° = +y (up). Standard math convention.
                return { x: Math.cos(r) * b, y: -Math.sin(r) * b };
            }
            // navigation (default): 0° = up (north), 90° = right (east). Bearing.
            return { x: Math.sin(r) * b, y: -Math.cos(r) * b };
        };

        // Each vector has a start point in absolute coords. The end pair's
        // semantics depend on type: navigation/polar give it as a relative
        // (direction, magnitude) displacement (added to start); cartesian
        // gives it as an absolute (end_x, end_y) destination.
        const segs = [];
        let minX = 0, maxX = 0, minY = 0, maxY = 0;
        for (let i = 0; i < table.vectors.length; i++) {
            const v = table.vectors[i];
            const start = pairToXY(v.startDir, v.startMag);
            const endPair = pairToXY(v.endDir, v.endMag);
            if (!start || !endPair) {
                segs.push(null);
                continue;
            }
            const end = vectorType === 'cartesian'
                ? endPair
                : { x: start.x + endPair.x, y: start.y + endPair.y };
            segs.push({ start, end, color: colors[i % colors.length], vector: v });
            for (const p of [start, end]) {
                if (p.x < minX) minX = p.x;
                if (p.x > maxX) maxX = p.x;
                if (p.y < minY) minY = p.y;
                if (p.y > maxY) maxY = p.y;
            }
        }
        // Always include origin in viewport
        minX = Math.min(minX, 0); maxX = Math.max(maxX, 0);
        minY = Math.min(minY, 0); maxY = Math.max(maxY, 0);

        // SVG layout
        const width = 550;
        const margin = { top: 30, right: 20, bottom: 20, left: 20 };
        // Legend
        const legendLineHeight = 18;
        const legendH = table.vectors.length * legendLineHeight + 16;
        const plotH = 360;
        const height = margin.top + plotH + legendH + margin.bottom;
        const plotW = width - margin.left - margin.right;

        const spanX = (maxX - minX) || 1;
        const spanY = (maxY - minY) || 1;
        const pad = 30;
        const scale = Math.min((plotW - 2 * pad) / spanX, (plotH - 2 * pad) / spanY);
        const offX = margin.left + pad + ((plotW - 2 * pad) - spanX * scale) / 2 - minX * scale;
        const offY = margin.top + pad + ((plotH - 2 * pad) - spanY * scale) / 2 - minY * scale;
        const tx = (x) => offX + x * scale;
        const ty = (y) => offY + y * scale;

        const svg = svgEl('svg', { class: 'mathpad-graph mathpad-vectordraw', viewBox: `0 0 ${width} ${height}` });
        svg.style.width = '100%';
        svg.style.maxWidth = width + 'px';

        // Arrowhead markers — unique IDs via global counter to avoid DOM collisions
        // across multiple vectorDraws (when switching records the old SVG stays in
        // a hidden editor container; identical marker IDs would clash).
        if (!VariablesPanel._vdArrowCounter) VariablesPanel._vdArrowCounter = 0;
        const markerPrefix = `vd-arrow-${++VariablesPanel._vdArrowCounter}`;
        const defs = svgEl('defs');
        for (let i = 0; i < segs.length; i++) {
            const seg = segs[i];
            if (!seg) continue;
            const marker = svgEl('marker', {
                id: `${markerPrefix}-${i}`,
                markerWidth: '7',
                markerHeight: '5',
                refX: '7',
                refY: '2.5',
                orient: 'auto'
            });
            const poly = svgEl('polygon', { points: '0 0, 7 2.5, 0 5', fill: seg.color });
            marker.appendChild(poly);
            defs.appendChild(marker);
        }
        svg.appendChild(defs);

        // Type-specific backdrop, drawn before vectors so they render on top.
        // All backdrops are intentionally faint (low opacity, thin strokes)
        // so the vectors stay the visual focus.
        const plotLeft = margin.left;
        const plotRight = margin.left + plotW;
        const plotTop = margin.top;
        const plotBottom = margin.top + plotH;
        const cx0 = tx(0), cy0 = ty(0);

        // Backdrop label (axis ticks, compass degrees, ring radii) — same
        // style as tableGraph tick labels (graph-text, 11px). Shared by all
        // three backdrop types.
        const addLabel = (x, y, anchor, text, size = '11') => {
            svg.appendChild(svgEl('text', {
                x: x,
                y: y,
                'text-anchor': anchor,
                class: 'graph-text',
                'font-size': size
            }, text));
        };

        if (vectorType === 'cartesian') {
            // Visible data range — invert tx/ty to get the data-coord values
            // at the plot rect's edges. Stored data Y is in SVG y-down (the
            // pairToXY conversion above flips user-space y), so smaller plot
            // svgY corresponds to smaller data y here.
            //   tx(x) = offX + x*scale  →  x = (svgX - offX) / scale
            //   ty(y) = offY + y*scale  →  y = (svgY - offY) / scale
            const xLeftData = (plotLeft - offX) / scale;
            const xRightData = (plotRight - offX) / scale;
            const yTopData = (plotTop - offY) / scale;
            const yBottomData = (plotBottom - offY) / scale;
            // Compute nice ticks per axis, then unify to a single step (the
            // larger of the two) so both axes use the same spacing — graph
            // paper, not independent scales.
            const xTicksRaw = this._niceTicks(xLeftData, xRightData, 8);
            const yTicksRaw = this._niceTicks(yTopData, yBottomData, 8);
            const stepOf = (ticks) => ticks.length >= 2 ? Math.abs(ticks[1] - ticks[0]) : 1;
            const step = Math.max(stepOf(xTicksRaw), stepOf(yTicksRaw));
            const xTicks = this._ticksFromStep(xLeftData, xRightData, step);
            const yTicks = this._ticksFromStep(yTopData, yBottomData, step);
            // Same three grid styles as _drawGraphAxes: minor midpoint
            // lines (graph-subgrid), major tick lines (graph-grid), and the
            // x=0 / y=0 axes (graph-zero). Drawn in that order so the axis
            // renders on top.
            const addLine = (x1, y1, x2, y2, cls, w) => {
                svg.appendChild(svgEl('line', {
                    x1: x1, y1: y1, x2: x2, y2: y2,
                    class: cls, 'stroke-width': w
                }));
            };
            for (let i = 0; i < xTicks.length - 1; i++) {
                const mid = tx((xTicks[i] + xTicks[i + 1]) / 2);
                addLine(mid, plotTop, mid, plotBottom, 'graph-subgrid', '0.5');
            }
            for (let i = 0; i < yTicks.length - 1; i++) {
                const mid = ty((yTicks[i] + yTicks[i + 1]) / 2);
                addLine(plotLeft, mid, plotRight, mid, 'graph-subgrid', '0.5');
            }
            for (const xv of xTicks) {
                if (xv !== 0) addLine(tx(xv), plotTop, tx(xv), plotBottom, 'graph-grid', '0.5');
            }
            for (const yv of yTicks) {
                if (yv !== 0) addLine(plotLeft, ty(yv), plotRight, ty(yv), 'graph-grid', '0.5');
            }
            if (xTicks.includes(0)) addLine(tx(0), plotTop, tx(0), plotBottom, 'graph-zero', '1');
            if (yTicks.includes(0)) addLine(plotLeft, ty(0), plotRight, ty(0), 'graph-zero', '1');
            // Tick value labels along the axes. Place X-axis labels just
            // below the y=0 line (clamped to plot bottom if y=0 isn't in
            // view); Y-axis labels just left of the x=0 line. The origin
            // label is skipped to avoid clutter at (0, 0). Y values are
            // negated to show user-space coordinates (the data store is in
            // SVG y-down — see pairToXY above).
            const xAxisSvgY = Math.max(plotTop + 6, Math.min(plotBottom - 12, ty(0)));
            const yAxisSvgX = Math.max(plotLeft + 18, Math.min(plotRight - 4, tx(0)));
            const fmtTick = (v) => this._formatTickLabel(v, table.formatOpts || {});
            // Skip labels that would crowd, same strategy as _drawGraphAxes:
            // estimate the widest X label (chars × 7px at 11px font) and only
            // label every Nth tick so neighbors keep a gap. Y labels stack
            // vertically, so their guard is the ~12px line height against the
            // tick pitch in pixels.
            const maxXLabelLen = xTicks.length > 0
                ? Math.max(...xTicks.map(t => fmtTick(t).length)) : 0;
            const xLabelSkip = Math.max(1, Math.ceil(maxXLabelLen * 7 * xTicks.length / (plotRight - plotLeft)));
            const yLabelSkip = Math.max(1, Math.ceil(12 / Math.max(1, step * scale)));
            for (let ti = 0; ti < xTicks.length; ti++) {
                const xv = xTicks[ti];
                if (xv === 0 || ti % xLabelSkip !== 0) continue;
                addLabel(tx(xv), xAxisSvgY + 11, 'middle', fmtTick(xv));
            }
            for (let ti = 0; ti < yTicks.length; ti++) {
                const yv = yTicks[ti];
                if (yv === 0 || ti % yLabelSkip !== 0) continue;
                // Negate yv → user-space (positive up).
                addLabel(yAxisSvgX - 4, ty(yv) + 3, 'end', fmtTick(-yv));
            }
        } else if (vectorType === 'polar') {
            // Concentric circles + radial spokes every 30°. Use the data
            // extent's max radius so rings reach the data; spokes extend to
            // the outermost ring.
            const rMax = Math.max(Math.abs(minX), Math.abs(maxX), Math.abs(minY), Math.abs(maxY));
            const rTicks = rMax > 0 ? this._niceTicks(0, rMax, 5).filter(r => r > 0) : [];
            const addRing = (r, cls, w) => {
                svg.appendChild(svgEl('circle', {
                    cx: cx0, cy: cy0, r: Math.abs(r * scale),
                    fill: 'none', class: cls, 'stroke-width': w
                }));
            };
            // Minor rings at midpoints between major rings (incl. center→first),
            // then major rings — same minor/major styles as _drawGraphAxes.
            const ringSteps = [0, ...rTicks];
            for (let i = 0; i < ringSteps.length - 1; i++) {
                addRing((ringSteps[i] + ringSteps[i + 1]) / 2, 'graph-subgrid', '0.5');
            }
            for (const r of rTicks) addRing(r, 'graph-grid', '0.8');
            const spokeR = (rTicks.length > 0 ? rTicks[rTicks.length - 1] : rMax) * scale;
            // Spokes every 10°: major at the labeled 30° positions
            // (graph-grid, 0.8), minor in between styled like tableGraph's
            // secondary grid (graph-subgrid, 0.5).
            for (let deg = 0; deg < 360; deg += 10) {
                const isMajor = deg % 30 === 0;
                const r = deg * Math.PI / 180;
                // Polar convention: 0° = +x, 90° = +y. SVG y-down → -sin.
                const ln = svgEl('line', {
                    x1: cx0,
                    y1: cy0,
                    x2: cx0 + Math.cos(r) * spokeR,
                    y2: cy0 - Math.sin(r) * spokeR,
                    class: isMajor ? 'graph-grid' : 'graph-subgrid',
                    'stroke-width': isMajor ? '0.8' : '0.5'
                });
                svg.appendChild(ln);
            }
            // Angle labels at each spoke (every 30°), just outside the
            // outermost ring. Always shown in degrees (with °) regardless of
            // the record's degrees/radians mode — the spokes are at fixed
            // 30° intervals so the labels are conceptual reference markers.
            const angleLabelR = spokeR + 12;
            for (let deg = 0; deg < 360; deg += 30) {
                const r = deg * Math.PI / 180;
                const lx = cx0 + Math.cos(r) * angleLabelR;
                const ly = cy0 - Math.sin(r) * angleLabelR;
                addLabel(lx, ly + 3, 'middle', deg + '°');
            }
            // Radius labels along whichever cardinal axis has the largest
            // data extent — ensures the labels land inside the visible plot.
            // (A vector going to 180° has maxX = 0, so labels on +x would
            // sit outside the viewport.) Placed just INSIDE each ring so
            // they don't collide with the angle label sitting OUTSIDE the
            // outermost ring on the same axis.
            //   axis dx, dy is the SVG-space unit vector pointing OUT along
            //   the chosen direction. Step inward by `pad` pixels.
            // Labels are nudged off their spoke so the spoke line stays
            // visible. Horizontal axes (+x/-x): label sits just ABOVE the
            // spoke (yOff -3 raises baseline above cy0). Vertical axes
            // (+y/-y): label sits just to the LEFT of the spoke (xOff -3,
            // anchor 'end' so text extends leftward).
            const extents = [
                { ext: maxX,  dx:  1, dy:  0, anchor: 'end',   xOff:  0, yOff: -3 }, // +x
                { ext: -minX, dx: -1, dy:  0, anchor: 'start', xOff:  0, yOff: -3 }, // -x
                { ext: -minY, dx:  0, dy: -1, anchor: 'end',   xOff: -3, yOff: 11 }, // +y user-up (SVG low y)
                { ext: maxY,  dx:  0, dy:  1, anchor: 'end',   xOff: -3, yOff: -3 }, // -y user-down
            ];
            const labelAxis = extents.reduce((a, b) => b.ext > a.ext ? b : a);
            const pad = 3;
            for (const r of rTicks) {
                const d = r * scale - pad;
                addLabel(cx0 + labelAxis.dx * d + labelAxis.xOff,
                    cy0 + labelAxis.dy * d + labelAxis.yOff,
                    labelAxis.anchor, this._formatTickLabel(r, table.formatOpts || {}), '10');
            }
        } else if (vectorType === 'navigation') {
            // Compass rose at a nice data radius:
            //   - single outer ring
            //   - degree labels every 10° just outside the ring (0..350)
            //   - radial tick marks pointing inward, every 5°
            //     (major at every-10° label positions, minor at intermediate 5°)
            // Navigation convention: 0° = up = N, +° clockwise.
            const rMax = Math.max(Math.abs(minX), Math.abs(maxX), Math.abs(minY), Math.abs(maxY));
            const rTicks = rMax > 0 ? this._niceTicks(0, rMax, 5).filter(r => r > 0) : [];
            const roseR = rTicks.length > 0 ? rTicks[rTicks.length - 1] * scale : 26;
            const navUnit = (deg) => {
                const r = deg * Math.PI / 180;
                return { dx: Math.sin(r), dy: -Math.cos(r) };
            };
            // Outer ring
            const ring = svgEl('circle', {
                cx: cx0,
                cy: cy0,
                r: roseR,
                fill: 'none',
                class: 'graph-border'
            });
            svg.appendChild(ring);
            // Radial tick marks pointing inward from the ring (every 5°)
            const tickBandLen = roseR * 0.10;
            for (let deg = 0; deg < 360; deg += 5) {
                const isMajor = deg % 10 === 0;
                const tickLen = tickBandLen * (isMajor ? 1.0 : 0.4);
                const u = navUnit(deg);
                const ln = svgEl('line', {
                    x1: cx0 + u.dx * (roseR - tickLen),
                    y1: cy0 + u.dy * (roseR - tickLen),
                    x2: cx0 + u.dx * roseR,
                    y2: cy0 + u.dy * roseR,
                    class: 'graph-grid',
                    'stroke-width': isMajor ? '0.8' : '0.5'
                });
                svg.appendChild(ln);
            }
            // Degree labels every 10° just outside the ring
            const labelR = roseR + 10;
            for (let deg = 0; deg < 360; deg += 10) {
                const u = navUnit(deg);
                addLabel(cx0 + u.dx * labelR, cy0 + u.dy * labelR + 3, 'middle', String(deg), '10');
            }
        }

        // Origin dot
        const originDot = svgEl('circle', {
            cx: cx0,
            cy: cy0,
            r: '3',
            class: 'graph-text',
            fill: 'currentColor'
        });
        svg.appendChild(originDot);

        for (let i = 0; i < segs.length; i++) {
            const seg = segs[i];
            if (!seg) continue;
            const x1 = tx(seg.start.x), y1 = ty(seg.start.y);
            const x2 = tx(seg.end.x), y2 = ty(seg.end.y);
            const line = svgEl('line', {
                x1: x1.toFixed(1),
                y1: y1.toFixed(1),
                x2: x2.toFixed(1),
                y2: y2.toFixed(1),
                stroke: seg.color,
                'stroke-width': '2.5',
                'marker-end': `url(#${markerPrefix}-${i})`
            });
            svg.appendChild(line);
        }

        // Legend below the plot
        const fmtOpts = table.formatOpts || {};
        const fmtVal = (val, col) => {
            if (val == null || !isFinite(val)) return '—';
            const fmt = col && col.format ? col.format : null;
            return formatVariableValue(val, fmt, false, fmtOpts);
        };
        // Opaque mask over the legend band. The compass rose is sized to the
        // data radius and centered on the origin, so when the origin sits low
        // in the plot (e.g. vectors heading mostly north) the rose ring/ticks/
        // labels spill past the plot bottom. Cover that band with the panel
        // background (the table container is always transparent over it, hover
        // included) so nothing shows through behind the legend. Drawn after the
        // rose + vectors, before the legend swatches/text.
        const legendMask = svgEl('rect', {
            x: 0,
            y: margin.top + plotH,
            width: width,
            height: height - (margin.top + plotH)
        });
        legendMask.style.fill = 'var(--bg-secondary)';
        svg.appendChild(legendMask);

        const legendTop = margin.top + plotH + 8;
        for (let i = 0; i < table.vectors.length; i++) {
            const v = table.vectors[i];
            const seg = segs[i];
            const color = colors[i % colors.length];
            const y = legendTop + i * legendLineHeight + 12;
            // Color swatch line
            const swatch = svgEl('line', {
                x1: margin.left + 4,
                x2: margin.left + 24,
                y1: y - 4,
                y2: y - 4,
                stroke: color,
                'stroke-width': '3'
            });
            svg.appendChild(swatch);
            // Label text — use column format info for proper places/degrees/money
            const dirLabel = v.dirLabel || v.dirName;
            const magLabel = v.magLabel || v.magName;
            const edCol = v.cols ? v.cols[2] : null;
            const emCol = v.cols ? v.cols[3] : null;
            const dirText = fmtVal(v.endDir, edCol);
            const magText = fmtVal(v.endMag, emCol);
            const text = svgEl('text', {
                x: margin.left + 30,
                y: y,
                class: 'graph-text',
                'font-size': '12',
                fill: color,
                'font-weight': 'bold'
            }, `${dirLabel} = ${dirText}, ${magLabel} = ${magText}`);
            svg.appendChild(text);
        }

        wrapper.appendChild(svg);
        this.insertRowInOrder(wrapper, table.startLine - 1);
        // (no _setStickyHeaderOffsets: SVG wrappers have no table/thead —
        // the call was a no-op that still cost a rAF per render)
    }

    /**
     * Generate nice tick values for an axis
     */
    /**
     * Draw axes, grid lines, tick labels, and border for a graph.
     * @param {object} opts - { svg, margin, plotW, plotH, xMin, xMax, yMin, yMax, sx, sy, xTicks, yTicks, xFmt, yFmt, showZeroLines }
     */
    _drawGraphAxes(opts) {
        const { svg, margin, plotW, plotH, xMin, xMax, yMin, yMax, sx, sy, xTicks, yTicks, xFmt, yFmt, showZeroLines } = opts;

        // Y-axis secondary grid
        for (let i = 0; i < yTicks.length - 1; i++) {
            const mid = sy((yTicks[i] + yTicks[i + 1]) / 2);
            const line = svgEl('line', {
                x1: margin.left,
                x2: margin.left + plotW,
                y1: mid,
                y2: mid,
                class: 'graph-subgrid',
                'stroke-width': '0.5'
            });
            svg.appendChild(line);
        }
        // Y-axis primary grid + labels
        for (const tick of yTicks) {
            const y = sy(tick);
            const line = svgEl('line', {
                x1: margin.left,
                x2: margin.left + plotW,
                y1: y,
                y2: y,
                class: 'graph-grid',
                'stroke-width': '0.5'
            });
            svg.appendChild(line);
            const label = svgEl('text', {
                x: margin.left - 5,
                y: y + 4,
                'text-anchor': 'end',
                class: 'graph-text',
                'font-size': '11'
            }, yFmt(tick));
            svg.appendChild(label);
        }

        // X-axis: skip labels if they'd overlap
        const maxXLabelLen = Math.max(...xTicks.map(t => xFmt(t).length));
        const xLabelWidth = maxXLabelLen * 7;
        const xLabelSkip = Math.max(1, Math.ceil(xLabelWidth * xTicks.length / plotW));
        // Secondary grid
        for (let i = 0; i < xTicks.length - 1; i++) {
            const mid = sx((xTicks[i] + xTicks[i + 1]) / 2);
            const line = svgEl('line', {
                x1: mid,
                x2: mid,
                y1: margin.top,
                y2: margin.top + plotH,
                class: 'graph-subgrid',
                'stroke-width': '0.5'
            });
            svg.appendChild(line);
        }
        // Primary grid + labels
        for (let ti = 0; ti < xTicks.length; ti++) {
            const x = sx(xTicks[ti]);
            const line = svgEl('line', {
                x1: x,
                x2: x,
                y1: margin.top,
                y2: margin.top + plotH,
                class: 'graph-grid',
                'stroke-width': '0.5'
            });
            svg.appendChild(line);
            if (ti % xLabelSkip === 0) {
                const label = svgEl('text', {
                    x: x,
                    y: margin.top + plotH + 15,
                    'text-anchor': 'middle',
                    class: 'graph-text',
                    'font-size': '11'
                }, xFmt(xTicks[ti]));
                svg.appendChild(label);
            }
        }

        // Zero lines
        if (showZeroLines) {
            if (yMin <= 0 && yMax >= 0) {
                const line = svgEl('line', {
                    x1: margin.left,
                    x2: margin.left + plotW,
                    y1: sy(0),
                    y2: sy(0),
                    class: 'graph-zero',
                    'stroke-width': '1'
                });
                svg.appendChild(line);
            }
            if (xMin <= 0 && xMax >= 0) {
                const line = svgEl('line', {
                    x1: sx(0),
                    x2: sx(0),
                    y1: margin.top,
                    y2: margin.top + plotH,
                    class: 'graph-zero',
                    'stroke-width': '1'
                });
                svg.appendChild(line);
            }
        }

        // Plot border
        const border = svgEl('rect', {
            x: margin.left,
            y: margin.top,
            width: plotW,
            height: plotH,
            fill: 'none',
            class: 'graph-border'
        });
        svg.appendChild(border);
    }

    _niceTicks(min, max, count, format) {
        const range = max - min;
        if (range === 0) return [min];

        let step;
        if (format === 'duration') {
            // Use time-friendly intervals
            const timeSteps = [1, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600,
                7200, 10800, 21600, 43200, 86400];
            const rough = range / count;
            step = timeSteps.find(s => s >= rough) || rough;
        } else {
            const rough = range / count;
            const magExp = Math.floor(Math.log10(rough));
            // 1 / 10^n, not Math.pow(10, -n), which is a bit off on ARM
            const mag = magExp < 0 ? 1 / Math.pow(10, -magExp) : Math.pow(10, magExp);
            const norm = rough / mag;
            step = norm < 1.5 ? mag : norm < 3 ? 2 * mag : norm < 7 ? 5 * mag : 10 * mag;
        }
        return this._ticksFromStep(min, max, step);
    }

    /**
     * Tick values from an explicit step: ceil-to-step start, with the
     * 0.01*step end guard and round-to-step against FP drift. Used by
     * _niceTicks and by the cartesian vectorDraw backdrop (which wants a
     * single shared step across both axes so the grid stays square).
     */
    _ticksFromStep(min, max, step) {
        const start = Math.ceil(min / step) * step;
        const ticks = [];
        for (let v = start; v <= max + step * 0.01; v += step) {
            ticks.push(Math.round(v / step) * step); // avoid FP drift
        }
        return ticks;
    }

    /**
     * Format an axis tick label, honoring the record's group-digits and
     * float/sci/eng settings via formatVariableValue. Trailing zeros are
     * ALWAYS stripped, regardless of the record's strip-zeros setting — padded
     * ticks ("0.10", "10.00%") clutter the axis. A high `places` preserves each
     * nice-tick's significant digits without padding (stripping removes the
     * excess), so distinct ticks stay distinct: in sci mode `places` is the
     * mantissa precision, and a small record places would round 1.5e6 to "2e+6".
     *
     * eng is capped at 6 places: it derives the mantissa via value/10^engExp,
     * which amplifies _niceTicks' FP noise (0.30000000000000004) into view as
     * "300.00000000000011e-3" at high places. eng mantissas are O(1..1000) with
     * ≤1 significant decimal for nice ticks, so 6 is ample and clear of the
     * ~13th-decimal noise. float (toFixed) and sci (toExponential) round
     * cleanly, so they keep 14 places for tiny ticks (1e-7).
     */
    _formatTickLabel(value, fmt = {}, varFormat = null) {
        const places = fmt.numberFormat === 'eng' ? 6 : 14;
        return formatVariableValue(value, varFormat, false, { ...fmt, places, stripZeros: true });
    }

    /**
     * Render a 2D grid with row/column iterator labels
     */
    _renderTable2(table) {
        if (table.grid.length === 0 || table.colValues.length === 0) return;

        const wrapper = document.createElement('div');
        wrapper.className = 'variable-row variable-table-container';
        wrapper.dataset.lineIndex = table.startLine - 1;
        wrapper.dataset.type = 'table';

        // Title label
        const titleEl = this._createTableTitle(table, wrapper);
        if (titleEl) wrapper.appendChild(titleEl);

        const tableEl = document.createElement('table');
        tableEl.className = 'mathpad-table mathpad-grid';
        if (table.fontSize) tableEl.style.fontSize = table.fontSize + 'px';

        const numRows = table.rowValues.length;
        const numCols = table.colValues.length;

        // Header row 1: empty + empty + iter2Label spanning columns
        const thead = document.createElement('thead');
        const headerRow1 = document.createElement('tr');
        headerRow1.appendChild(document.createElement('th')); // x label column
        headerRow1.appendChild(document.createElement('th')); // row values column
        const iter2Th = document.createElement('th');
        iter2Th.textContent = table.iter2Label;
        iter2Th.colSpan = numCols;
        iter2Th.className = 'mathpad-grid-label';
        headerRow1.appendChild(iter2Th);
        thead.appendChild(headerRow1);

        // Header row 2: cell header label (spanning 2 cols) + column values
        const headerRow2 = document.createElement('tr');
        const cellHeaderTh = document.createElement('th');
        cellHeaderTh.textContent = table.cellHeader || '';
        cellHeaderTh.colSpan = 2;
        cellHeaderTh.className = 'mathpad-grid-label';
        cellHeaderTh.style.textAlign = 'right';
        headerRow2.appendChild(cellHeaderTh);
        for (let c = 0; c < table.colValues.length; c++) {
            const th = document.createElement('th');
            th.textContent = table.colValues[c];
            th.dataset.col = c;
            th.className = 'grid-col-value';
            headerRow2.appendChild(th);
        }
        thead.appendChild(headerRow2);
        tableEl.appendChild(thead);

        // Body rows
        const tbody = document.createElement('tbody');

        for (let r = 0; r < numRows; r++) {
            const tr = document.createElement('tr');

            // iter1 label (only on first row, spanning all rows)
            if (r === 0) {
                const labelTh = document.createElement('th');
                const labelDiv = document.createElement('div');
                labelDiv.textContent = table.iter1Label;
                labelDiv.className = 'mathpad-grid-row-label-text';
                labelTh.appendChild(labelDiv);
                labelTh.rowSpan = numRows;
                labelTh.className = 'mathpad-grid-label mathpad-grid-row-label';
                tr.appendChild(labelTh);
            }

            // Row value
            const rowTh = document.createElement('th');
            rowTh.textContent = table.rowValues[r];
            rowTh.className = 'grid-row-value';
            tr.appendChild(rowTh);

            // Cell values
            for (let c = 0; c < numCols; c++) {
                const td = document.createElement('td');
                td.textContent = table.grid[r][c] || '';
                td.dataset.col = c;
                tr.appendChild(td);
            }
            tbody.appendChild(tr);
        }
        tableEl.appendChild(tbody);

        // Column + header hover highlighting. mouseenter/mouseleave pairs
        // are exact mirrors, so each is one toggle helper called with on/off.
        const setColCells = (col, on) => {
            for (const cell of tbody.querySelectorAll(`td[data-col="${col}"]`)) {
                cell.classList.toggle('col-hover', on);
            }
        };

        // Hovering a column header highlights that column
        for (const th of headerRow2.querySelectorAll('.grid-col-value')) {
            const setHover = (on) => {
                th.classList.toggle('col-hover', on);
                setColCells(th.dataset.col, on);
            };
            th.addEventListener('mouseenter', () => setHover(true));
            th.addEventListener('mouseleave', () => setHover(false));
        }

        // Hovering a cell highlights its column, column header, and row header
        const setCellHover = (e, on) => {
            const td = e.target.closest('td');
            if (!td || td.dataset.col == null) return;
            const col = td.dataset.col;
            setColCells(col, on);
            // Column header (offset by 1 for the merged corner cell)
            const colHeader = headerRow2.cells[parseInt(col) + 1];
            if (colHeader) colHeader.classList.toggle('col-hover', on);
            // Row header (the <th> in the same <tr>)
            const rowTh = td.parentElement.querySelector('.grid-row-value');
            if (rowTh) rowTh.classList.toggle('col-hover', on);
        };
        tableEl.addEventListener('mouseenter', (e) => setCellHover(e, true), true);
        tableEl.addEventListener('mouseleave', (e) => setCellHover(e, false), true);

        wrapper.appendChild(tableEl);
        this.insertRowInOrder(wrapper, table.startLine - 1);
        this._setStickyHeaderOffsets(wrapper);
    }
}

// Export for use in other modules
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { VariablesPanel };
}
