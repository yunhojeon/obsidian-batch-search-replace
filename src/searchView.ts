import {
	App,
	ItemView,
	MarkdownView,
	Modal,
	Notice,
	TAbstractFile,
	TFile,
	WorkspaceLeaf,
	setIcon,
} from "obsidian";
import type BatchSearchReplacePlugin from "./main";
import {
	ReplacePreview,
	SearchEngine,
	josaGroupKey,
} from "./searchEngine";
import {
	FileSearchResult,
	ReplaceOptions,
	SearchMatch,
	SearchQuery,
} from "./types";

export const VIEW_TYPE_BATCH_SEARCH = "batch-search-view";

/** Korean text in the search or replace term enables 조사 adjustment. */
const HANGUL = /[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7A3]/;

/** Delay before re-searching files that changed on disk. */
const REFRESH_DELAY_MS = 500;

interface ActiveSearch {
	query: SearchQuery;
	include: string;
	exclude: string;
}

interface JosaGroup {
	key: string;
	preview: ReplacePreview;
	guess: boolean;
	matches: SearchMatch[];
}

/**
 * Render a replacement preview. Inline style (result rows) strikes through
 * the old text with the new text right after it; arrow style (Replace All
 * dialog) shows "old → new". The new particle, if any, gets its own color.
 */
function renderPreview(
	parent: HTMLElement,
	p: ReplacePreview,
	style: "inline" | "arrow"
) {
	const wrap = parent.createSpan(`bsr-preview bsr-preview-${style}`);
	wrap.createSpan({ text: p.oldText, cls: "bsr-replace-old" });
	if (style === "arrow") {
		wrap.createSpan({ text: " → ", cls: "bsr-text-muted" });
	}
	const neu = wrap.createSpan("bsr-replace-new");
	neu.createSpan({ text: p.replacement });

	const josa = p.josa;
	if (!josa) return;
	const cls = josa.guess ? "bsr-josa bsr-josa-guess" : "bsr-josa";
	if (josa.to) {
		neu.createSpan({ text: josa.to, cls });
	} else if (josa.guess) {
		// The particle was dropped; mark the whole replacement instead.
		neu.addClass("bsr-josa-guess");
	}
	wrap.setAttribute(
		"aria-label",
		`조사: ${josa.from} → ${josa.to || "(삭제)"}` +
			(josa.guess ? " (추정, 확인 필요)" : "")
	);
}

const MODAL_EXAMPLES = 5;

class ReplaceAllModal extends Modal {
	private confirmed = false;
	private excluded: Set<string> = new Set();
	private okBtn: HTMLButtonElement;

	constructor(
		app: App,
		private replaceTerm: string,
		private matchCount: number,
		private fileCount: number,
		private groups: JosaGroup[],
		private onDone: (confirmed: boolean, excluded: Set<string>) => void
	) {
		super(app);
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.addClass("bsr-modal");
		const target = this.replaceTerm
			? `"${this.replaceTerm}"`
			: "nothing (delete)";
		contentEl.createEl("p", {
			text:
				`Replace ${plural(this.matchCount, "match", "matches")} in ` +
				`${plural(this.fileCount, "file", "files")} with ${target}?`,
		});

		if (this.groups.length > 0) this.renderGroups(contentEl);

		const buttons = contentEl.createDiv("bsr-confirm-buttons");
		const cancel = buttons.createEl("button", { text: "Cancel" });
		cancel.addEventListener("click", () => this.close());

		this.okBtn = buttons.createEl("button", { cls: "mod-warning" });
		this.okBtn.addEventListener("click", () => this.confirm());
		this.updateOkButton();

		this.scope.register([], "Enter", (e) => {
			e.preventDefault();
			this.confirm();
		});
		this.okBtn.focus();
	}

	private renderGroups(contentEl: HTMLElement) {
		const total = this.groups.reduce((n, g) => n + g.matches.length, 0);
		const guesses = this.groups
			.filter((g) => g.guess)
			.reduce((n, g) => n + g.matches.length, 0);

		const intro = contentEl.createDiv("bsr-josa-intro");
		intro.createEl("strong", {
			text:
				`조사가 바뀌는 매치 ${total}건` +
				(guesses > 0 ? ` (추정 ${guesses}건 — 확인 필요)` : ""),
		});
		intro.createDiv({
			text: "체크를 해제한 묶음은 치환하지 않고 결과 목록에 남겨 둡니다.",
			cls: "bsr-text-muted",
		});

		const list = contentEl.createDiv("bsr-josa-groups");
		for (const group of this.groups) {
			const details = list.createEl("details", {
				cls: "bsr-josa-group",
			});
			if (group.guess) {
				details.open = true;
				details.addClass("is-guess");
			}
			const summary = details.createEl("summary");

			const checkbox = summary.createEl("input", { type: "checkbox" });
			checkbox.checked = true;
			checkbox.addEventListener("change", () => {
				if (checkbox.checked) this.excluded.delete(group.key);
				else this.excluded.add(group.key);
				details.toggleClass("is-excluded", !checkbox.checked);
				this.updateOkButton();
			});

			const label = summary.createSpan("bsr-josa-label");
			renderPreview(label, group.preview, "arrow");
			summary.createSpan({
				text: `${group.matches.length}건`,
				cls: "bsr-match-count",
			});
			if (group.guess) {
				summary.createSpan({ text: "추정", cls: "bsr-josa-badge" });
			}

			const examples = details.createDiv("bsr-josa-examples");
			for (const m of group.matches.slice(0, MODAL_EXAMPLES)) {
				const row = examples.createDiv("bsr-josa-example");
				row.createSpan({
					text: `${m.file.basename}:${m.line + 1}`,
					cls: "bsr-josa-example-loc",
				});
				const ctx = row.createSpan("bsr-josa-example-text");
				const end = m.col + group.preview.oldText.length;
				const start = Math.max(0, m.col - 12);
				if (start > 0) ctx.createSpan({ text: "…", cls: "bsr-text-muted" });
				ctx.createSpan({ text: m.lineText.substring(start, m.col) });
				renderPreview(ctx, group.preview, "inline");
				ctx.createSpan({ text: m.lineText.substring(end, end + 12) });
			}
			if (group.matches.length > MODAL_EXAMPLES) {
				examples.createDiv({
					text: `… 외 ${group.matches.length - MODAL_EXAMPLES}건`,
					cls: "bsr-text-muted",
				});
			}
		}
	}

	private remaining(): number {
		let n = this.matchCount;
		for (const g of this.groups) {
			if (this.excluded.has(g.key)) n -= g.matches.length;
		}
		return n;
	}

	private updateOkButton() {
		const n = this.remaining();
		this.okBtn.setText(
			this.groups.length > 0 ? `Replace ${n}` : "Replace All"
		);
		this.okBtn.disabled = n === 0;
	}

	private confirm() {
		if (this.remaining() === 0) return;
		this.confirmed = true;
		this.close();
	}

	onClose() {
		this.contentEl.empty();
		this.onDone(this.confirmed, this.excluded);
	}
}

function plural(n: number, one: string, many: string): string {
	return `${n} ${n === 1 ? one : many}`;
}

export class SearchView extends ItemView {
	private plugin: BatchSearchReplacePlugin;
	private searchEngine: SearchEngine;

	private searchInput: HTMLInputElement;
	private replaceInput: HTMLInputElement;
	private includeInput: HTMLInputElement;
	private excludeInput: HTMLInputElement;
	private resultsContainer: HTMLElement;
	private statusEl: HTMLElement;
	private statusTextEl: HTMLElement;
	private replaceRow: HTMLElement;
	private replaceToggle: HTMLElement;
	private josaBtn: HTMLElement;
	private errorEl: HTMLElement;

	private results: FileSearchResult[] = [];
	/** Dismissed matches, by SearchMatch.key. */
	private ignoredKeys: Set<string> = new Set();
	private showReplace = false;
	private isSearching = false;
	private isReplacing = false;
	private searchGeneration = 0;
	private activeSearch: ActiveSearch | null = null;
	private collapsedFiles: Set<string> = new Set();
	private debounceTimer: ReturnType<typeof setTimeout> | null = null;
	private refreshTimer: ReturnType<typeof setTimeout> | null = null;
	private pendingRefresh: Set<string> = new Set();
	private contextOverlay: HTMLElement | null = null;
	private hoverToken = 0;
	private rerenderTimer: ReturnType<typeof setTimeout> | null = null;
	/** Replace options used while rendering; null when replace is hidden. */
	private previewOpts: ReplaceOptions | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: BatchSearchReplacePlugin) {
		super(leaf);
		this.plugin = plugin;
		this.searchEngine = new SearchEngine(this.app.vault);
	}

	getViewType(): string {
		return VIEW_TYPE_BATCH_SEARCH;
	}

	getDisplayText(): string {
		return "Batch Search & Replace";
	}

	getIcon(): string {
		return "search-check";
	}

	async onOpen() {
		const container = this.containerEl.children[1] as HTMLElement;
		container.empty();
		container.addClass("bsr-container");

		this.buildInputArea(container);
		this.buildStatusBar(container);
		this.buildResultsArea(container);

		this.registerEvent(
			this.app.workspace.on("active-leaf-change", (leaf) => {
				// Don't steal focus from another field in this view (e.g. the
				// replace input the user just clicked).
				if (
					leaf === this.leaf &&
					!this.containerEl.contains(document.activeElement)
				) {
					this.focusInput();
				}
			})
		);

		this.registerVaultEvents();
		this.focusInput();
	}

	async onClose() {
		if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
		if (this.refreshTimer !== null) clearTimeout(this.refreshTimer);
		if (this.rerenderTimer !== null) clearTimeout(this.rerenderTimer);
	}

	/** Focus the search field with its text selected, ready to retype. */
	focusInput() {
		this.searchInput.focus();
		this.searchInput.select();
	}

	// ── Input area ──────────────────────────────────────────────

	private buildInputArea(container: HTMLElement) {
		const inputArea = container.createDiv("bsr-inputs");

		// Search row
		const searchRow = inputArea.createDiv("bsr-search-row");

		// Replace toggle chevron
		this.replaceToggle = searchRow.createDiv("bsr-replace-chevron");
		setIcon(this.replaceToggle, "chevron-right");
		this.replaceToggle.addEventListener("click", () => {
			this.showReplace = !this.showReplace;
			this.updateReplaceVisibility();
			this.rerender();
		});

		const searchCol = searchRow.createDiv("bsr-search-col");

		// Search input + actions
		const searchInputRow = searchCol.createDiv("bsr-input-row");
		this.searchInput = searchInputRow.createEl("input", {
			type: "text",
			placeholder: "Search",
			cls: "bsr-field",
		});
		this.searchInput.addEventListener("input", () => {
			this.updateJosaVisibility();
			this.scheduleSearch();
		});

		const searchActions = searchInputRow.createDiv("bsr-input-actions");
		const settings = this.plugin.settings;
		this.createToggleBtn(
			searchActions,
			"Aa",
			"Match Case",
			settings.caseSensitive,
			(active) => {
				settings.caseSensitive = active;
				this.plugin.saveSettings();
				if (this.searchInput.value) this.executeSearch();
			}
		);
		this.createToggleBtn(
			searchActions,
			"ab",
			"Match Whole Word (Korean particles allowed after the word)",
			settings.wholeWord,
			(active) => {
				settings.wholeWord = active;
				this.plugin.saveSettings();
				if (this.searchInput.value) this.executeSearch();
			}
		);
		this.createToggleBtn(
			searchActions,
			".*",
			"Use Regular Expression",
			settings.useRegex,
			(active) => {
				settings.useRegex = active;
				this.plugin.saveSettings();
				if (this.searchInput.value) this.executeSearch();
			}
		);

		// Replace input + actions
		this.replaceRow = searchCol.createDiv("bsr-input-row bsr-replace-row");
		this.replaceInput = this.replaceRow.createEl("input", {
			type: "text",
			placeholder: "Replace",
			cls: "bsr-field",
		});
		this.replaceInput.addEventListener("input", () => {
			this.updateJosaVisibility();
			// Particle highlights depend on the replacement text.
			if (this.rerenderTimer !== null) clearTimeout(this.rerenderTimer);
			this.rerenderTimer = setTimeout(() => {
				this.rerenderTimer = null;
				this.rerender();
			}, 150);
		});
		this.replaceInput.addEventListener("keydown", (e: KeyboardEvent) => {
			if (e.key === "Enter" && !e.isComposing) {
				this.onReplaceAll();
			}
		});

		const replaceActions = this.replaceRow.createDiv("bsr-input-actions");
		this.josaBtn = this.createToggleBtn(
			replaceActions,
			"조사",
			"Adjust Korean particles (은/는, 이/가, 을/를 …) to fit the replacement",
			settings.adjustJosa,
			(active) => {
				settings.adjustJosa = active;
				this.plugin.saveSettings();
				this.rerender();
			}
		);
		this.josaBtn.addClass("bsr-toggle-wide");
		this.updateJosaVisibility();

		const replaceAllBtn = replaceActions.createDiv(
			"bsr-action-btn clickable-icon"
		);
		replaceAllBtn.setAttribute("aria-label", "Replace All");
		setIcon(replaceAllBtn, "check-check");
		replaceAllBtn.addEventListener("click", () => this.onReplaceAll());

		this.updateReplaceVisibility();

		// Error message
		this.errorEl = inputArea.createDiv("bsr-error");
		this.errorEl.style.display = "none";

		// File filters
		const filterSection = inputArea.createEl("details", {
			cls: "bsr-filter-section",
		});
		filterSection.createEl("summary", { text: "files to include/exclude" });

		this.includeInput = filterSection.createEl("input", {
			type: "text",
			placeholder: "files to include (e.g. notes/**, *.md)",
			cls: "bsr-field bsr-filter-field",
		});
		this.includeInput.value = settings.filesToInclude;
		this.includeInput.addEventListener("input", () => {
			settings.filesToInclude = this.includeInput.value;
			this.plugin.saveSettings();
			this.scheduleSearch();
		});

		this.excludeInput = filterSection.createEl("input", {
			type: "text",
			placeholder: "files to exclude (e.g. templates/**, .trash/**)",
			cls: "bsr-field bsr-filter-field",
		});
		this.excludeInput.value = settings.filesToExclude;
		this.excludeInput.addEventListener("input", () => {
			settings.filesToExclude = this.excludeInput.value;
			this.plugin.saveSettings();
			this.scheduleSearch();
		});
	}

	private createToggleBtn(
		parent: HTMLElement,
		label: string,
		tooltip: string,
		initialState: boolean,
		onToggle: (active: boolean) => void
	): HTMLElement {
		const btn = parent.createDiv("bsr-toggle-btn clickable-icon");
		btn.setText(label);
		btn.setAttribute("aria-label", tooltip);
		if (initialState) btn.addClass("is-active");

		btn.addEventListener("click", () => {
			btn.toggleClass("is-active", !btn.hasClass("is-active"));
			onToggle(btn.hasClass("is-active"));
		});

		return btn;
	}

	private updateReplaceVisibility() {
		this.replaceRow.style.display = this.showReplace ? "" : "none";
		setIcon(
			this.replaceToggle,
			this.showReplace ? "chevron-down" : "chevron-right"
		);

		// Update replace buttons in results
		this.resultsContainer
			?.querySelectorAll(".bsr-replace-single")
			.forEach((el) => {
				(el as HTMLElement).style.display = this.showReplace
					? ""
					: "none";
			});
	}

	/** 조사 adjustment only applies (and is only shown) for Korean text. */
	private josaApplicable(): boolean {
		return (
			HANGUL.test(this.searchInput.value) ||
			HANGUL.test(this.replaceInput.value)
		);
	}

	private updateJosaVisibility() {
		this.josaBtn.style.display = this.josaApplicable() ? "" : "none";
	}

	private replaceOptions(): ReplaceOptions {
		return {
			replaceTerm: this.replaceInput.value,
			useRegex: this.activeSearch?.query.useRegex ?? false,
			adjustJosa:
				this.plugin.settings.adjustJosa && this.josaApplicable(),
		};
	}

	// ── Status bar ──────────────────────────────────────────────

	private buildStatusBar(container: HTMLElement) {
		this.statusEl = container.createDiv("bsr-status");
		this.statusTextEl = this.statusEl.createSpan("bsr-status-text");

		const refreshBtn = this.statusEl.createDiv(
			"bsr-refresh-btn clickable-icon"
		);
		refreshBtn.setAttribute("aria-label", "Refresh results");
		setIcon(refreshBtn, "refresh-cw");
		refreshBtn.addEventListener("click", () => {
			if (this.searchInput.value) this.executeSearch(true);
		});
	}

	private setStatus(text: string) {
		this.statusTextEl.setText(text);
	}

	private updateStatus() {
		if (this.isSearching) return;

		let totalMatches = 0;
		let totalFiles = 0;
		let josaChanges = 0;
		let josaGuesses = 0;
		for (const r of this.results) {
			const active = this.activeMatches(r);
			totalMatches += active.length;
			if (active.length > 0) totalFiles++;
			if (this.previewOpts) {
				for (const m of active) {
					const change = this.searchEngine.josaChange(
						m,
						this.previewOpts
					);
					if (!change) continue;
					josaChanges++;
					if (change.guess) josaGuesses++;
				}
			}
		}

		if (totalMatches === 0 && this.searchInput?.value) {
			this.setStatus("No results found");
		} else if (totalMatches > 0) {
			let text =
				`${plural(totalMatches, "result", "results")} in ` +
				plural(totalFiles, "file", "files");
			if (josaChanges > 0) {
				text += ` · 조사 변경 ${josaChanges}`;
				if (josaGuesses > 0) text += ` (추정 ${josaGuesses})`;
			}
			this.setStatus(text);
		} else {
			this.setStatus("");
		}
	}

	private activeMatches(result: FileSearchResult): SearchMatch[] {
		return result.matches.filter((m) => !this.ignoredKeys.has(m.key));
	}

	// ── Results area ────────────────────────────────────────────

	private buildResultsArea(container: HTMLElement) {
		this.resultsContainer = container.createDiv("bsr-results");
		this.contextOverlay = this.resultsContainer.createDiv("bsr-context-overlay");
		this.contextOverlay.style.display = "none";
	}

	private clearResultsArea() {
		this.hoverToken++;
		this.resultsContainer.empty();

		// Recreate overlay (destroyed by empty())
		this.contextOverlay = this.resultsContainer.createDiv("bsr-context-overlay");
		this.contextOverlay.style.display = "none";
	}

	private renderResults() {
		// Keep the scroll position when re-rendering after edits.
		const scrollTop = this.resultsContainer.scrollTop;
		this.clearResultsArea();
		// Preview replacements while the replace field is open and filled.
		this.previewOpts =
			this.showReplace && this.replaceInput.value
				? this.replaceOptions()
				: null;

		for (const fileResult of this.results) {
			const activeMatches = this.activeMatches(fileResult);
			if (activeMatches.length === 0) continue;

			this.renderFileGroup(fileResult, activeMatches);
		}

		this.resultsContainer.scrollTop = scrollTop;
		this.updateStatus();
	}

	/** Re-render current results (e.g. after the replace text changed). */
	private rerender() {
		if (this.activeSearch && !this.isSearching) this.renderResults();
	}

	private renderFileGroup(
		fileResult: FileSearchResult,
		activeMatches: SearchMatch[]
	) {
		const group = this.resultsContainer.createDiv("bsr-file-group");

		// File header
		const header = group.createDiv("bsr-file-header");

		const chevron = header.createSpan("bsr-file-chevron");
		const isCollapsed = this.collapsedFiles.has(fileResult.file.path);
		setIcon(chevron, isCollapsed ? "chevron-right" : "chevron-down");

		const fileIcon = header.createSpan("bsr-file-icon");
		setIcon(fileIcon, "file-text");

		const name = fileResult.file.name;
		const parentPath = fileResult.file.parent?.path ?? "";
		const folder = parentPath === "/" ? "" : parentPath;

		header.createSpan({ text: name, cls: "bsr-file-name" });
		if (folder) {
			header.createSpan({ text: folder, cls: "bsr-file-path" });
		}
		header.createSpan({
			text: String(activeMatches.length),
			cls: "bsr-match-count",
		});

		const matchesContainer = group.createDiv("bsr-file-matches");
		if (isCollapsed) {
			matchesContainer.style.display = "none";
		}

		header.addEventListener("click", () => {
			const collapsed = this.collapsedFiles.has(fileResult.file.path);
			if (collapsed) {
				this.collapsedFiles.delete(fileResult.file.path);
				matchesContainer.style.display = "";
				setIcon(chevron, "chevron-down");
			} else {
				this.collapsedFiles.add(fileResult.file.path);
				matchesContainer.style.display = "none";
				setIcon(chevron, "chevron-right");
			}
		});

		// Match rows
		for (const match of activeMatches) {
			this.renderMatchRow(matchesContainer, match, fileResult);
		}
	}

	private renderMatchRow(
		parent: HTMLElement,
		match: SearchMatch,
		fileResult: FileSearchResult
	) {
		const row = parent.createDiv("bsr-match-row");

		// Hover for broader context overlay
		row.addEventListener("mouseenter", () => {
			this.showContextOverlay(row, match);
		});
		row.addEventListener("mouseleave", () => {
			this.hideContextOverlay();
		});

		// Line number
		row.createSpan({
			text: String(match.line + 1),
			cls: "bsr-match-line-num",
		});

		// Context with highlighted match
		// Keep before-context short so the highlight is always visible
		// (CSS text-overflow: ellipsis truncates from the right)
		const BEFORE_CHARS = 10;
		const AFTER_CHARS = 20;
		const context = row.createSpan("bsr-match-context");
		const beforeStart = Math.max(0, match.col - BEFORE_CHARS);
		const before = match.lineText.substring(beforeStart, match.col);
		const afterEnd = Math.min(
			match.lineText.length,
			match.col + match.matchText.length + AFTER_CHARS
		);
		const after = match.lineText.substring(
			match.col + match.matchText.length,
			afterEnd
		);

		if (beforeStart > 0) {
			context.createSpan({ text: "...", cls: "bsr-text-muted" });
		}
		context.createSpan({ text: before });
		if (this.previewOpts) {
			const preview = this.searchEngine.preview(match, this.previewOpts);
			renderPreview(context, preview, "inline");
			context.createSpan({
				text: after.substring(preview.josa?.from.length ?? 0),
			});
		} else {
			context.createSpan({
				text: match.matchText,
				cls: "bsr-match-highlight",
			});
			context.createSpan({ text: after });
		}
		if (afterEnd < match.lineText.length) {
			context.createSpan({ text: "...", cls: "bsr-text-muted" });
		}

		// Click to open file at line
		context.addEventListener("click", async () => {
			const leaf = this.app.workspace.getLeaf(false);
			await leaf.openFile(fileResult.file, { active: true });

			const view = leaf.view;
			if (view instanceof MarkdownView) {
				const editor = view.editor;
				const place = () => {
					editor.setSelection(
						{ line: match.line, ch: match.col },
						{ line: match.line, ch: match.col + match.matchText.length }
					);
					editor.scrollIntoView(
						{
							from: { line: match.line, ch: match.col },
							to: {
								line: match.line,
								ch: match.col + match.matchText.length,
							},
						},
						true
					);
					editor.focus();
				};
				// First attempt after paint, second after CodeMirror
				// finishes its async viewport measure.
				requestAnimationFrame(() => {
					place();
					setTimeout(place, 100);
				});
			}
		});

		// Action buttons
		const actions = row.createDiv("bsr-match-actions");

		// Replace single
		const replaceBtn = actions.createDiv(
			"bsr-replace-single clickable-icon"
		);
		replaceBtn.setAttribute("aria-label", "Replace");
		setIcon(replaceBtn, "check");
		replaceBtn.style.display = this.showReplace ? "" : "none";
		replaceBtn.addEventListener("click", async (e) => {
			e.stopPropagation();
			await this.onReplaceSingle(match);
		});

		// Dismiss
		const dismissBtn = actions.createDiv(
			"bsr-dismiss-match clickable-icon"
		);
		dismissBtn.setAttribute("aria-label", "Dismiss");
		setIcon(dismissBtn, "x");
		dismissBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			this.ignoredKeys.add(match.key);
			this.renderResults();
		});
	}

	// ── Context overlay ────────────────────────────────────────

	private async showContextOverlay(row: HTMLElement, match: SearchMatch) {
		const token = ++this.hoverToken;

		const BEFORE = 100;
		const AFTER = 100;

		let content: string;
		try {
			content = await this.app.vault.cachedRead(match.file);
		} catch {
			return;
		}
		// The mouse left (or results re-rendered) while reading.
		if (token !== this.hoverToken || !this.contextOverlay) return;

		const start = Math.max(0, match.startOffset - BEFORE);
		const end = Math.min(
			content.length,
			match.endOffset + AFTER
		);

		const before = content.substring(start, match.startOffset);
		const matchText = content.substring(
			match.startOffset,
			match.endOffset
		);
		const after = content.substring(match.endOffset, end);

		this.contextOverlay.empty();
		const textEl = this.contextOverlay.createDiv("bsr-overlay-text");

		if (start > 0) {
			textEl.createSpan({ text: "...", cls: "bsr-text-muted" });
		}
		textEl.createSpan({ text: before });
		textEl.createSpan({
			text: matchText,
			cls: "bsr-match-highlight",
		});
		textEl.createSpan({ text: after });
		if (end < content.length) {
			textEl.createSpan({ text: "...", cls: "bsr-text-muted" });
		}

		// Position below or above the row depending on available space
		const rowRect = row.getBoundingClientRect();
		const containerRect =
			this.resultsContainer.getBoundingClientRect();
		const spaceBelow = containerRect.bottom - rowRect.bottom;

		this.contextOverlay.style.display = "";
		// Measure overlay height after content is set
		const overlayHeight = this.contextOverlay.offsetHeight;

		const scrollTop = this.resultsContainer.scrollTop;
		if (spaceBelow < overlayHeight + 4) {
			// Show above the row
			const top =
				rowRect.top -
				containerRect.top +
				scrollTop -
				overlayHeight;
			this.contextOverlay.style.top = `${top}px`;
		} else {
			// Show below the row
			const top =
				rowRect.bottom - containerRect.top + scrollTop;
			this.contextOverlay.style.top = `${top}px`;
		}
	}

	private hideContextOverlay() {
		this.hoverToken++;
		if (this.contextOverlay) {
			this.contextOverlay.style.display = "none";
		}
	}

	// ── Search execution ────────────────────────────────────────

	private scheduleSearch() {
		if (this.debounceTimer !== null) {
			clearTimeout(this.debounceTimer);
		}
		this.debounceTimer = setTimeout(() => {
			this.debounceTimer = null;
			this.executeSearch();
		}, 300);
	}

	/**
	 * Run a full search. With `keepState`, dismissed matches and collapsed
	 * files are kept (used by refresh and after Replace All).
	 */
	private async executeSearch(keepState = false) {
		// Invalidate any search or refresh still in flight.
		const generation = ++this.searchGeneration;
		this.pendingRefresh.clear();

		const searchTerm = this.searchInput.value;
		if (!searchTerm) {
			this.isSearching = false;
			this.activeSearch = null;
			this.results = [];
			this.ignoredKeys.clear();
			this.clearResultsArea();
			this.setStatus("");
			this.errorEl.style.display = "none";
			this.searchInput.removeClass("has-error");
			return;
		}

		const settings = this.plugin.settings;
		const query: SearchQuery = {
			searchTerm,
			caseSensitive: settings.caseSensitive,
			wholeWord: settings.wholeWord,
			useRegex: settings.useRegex,
		};

		// Validate regex
		if (!this.searchEngine.buildRegex(query)) {
			this.isSearching = false;
			this.activeSearch = null;
			this.results = [];
			this.clearResultsArea();
			this.setStatus("");
			this.errorEl.setText("Invalid regular expression");
			this.errorEl.style.display = "";
			this.searchInput.addClass("has-error");
			return;
		}
		this.errorEl.style.display = "none";
		this.searchInput.removeClass("has-error");

		const search: ActiveSearch = {
			query,
			include: settings.filesToInclude,
			exclude: settings.filesToExclude,
		};

		this.isSearching = true;
		if (!keepState) {
			this.ignoredKeys.clear();
			this.collapsedFiles.clear();
			this.clearResultsArea();
		}
		this.setStatus("Searching...");

		const results = await this.searchEngine.search(
			query,
			search.include,
			search.exclude
		);

		// A newer search was started while this one was running; discard.
		if (generation !== this.searchGeneration) return;

		this.activeSearch = search;
		this.results = results;
		this.isSearching = false;
		this.renderResults();
	}

	// ── Live refresh ────────────────────────────────────────────

	private registerVaultEvents() {
		const vault = this.app.vault;
		this.registerEvent(
			vault.on("modify", (file) => this.queueRefresh(file.path))
		);
		this.registerEvent(
			vault.on("create", (file) => this.queueRefresh(file.path))
		);
		this.registerEvent(
			vault.on("delete", (file) => this.removeResults([file.path]))
		);
		this.registerEvent(
			vault.on("rename", (file: TAbstractFile, oldPath: string) => {
				this.removeResults([oldPath]);
				this.queueRefresh(file.path);
			})
		);
	}

	private queueRefresh(path: string) {
		if (!this.activeSearch) return;
		this.pendingRefresh.add(path);
		if (this.refreshTimer !== null) clearTimeout(this.refreshTimer);
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = null;
			const paths = [...this.pendingRefresh];
			this.pendingRefresh.clear();
			this.refreshFiles(paths);
		}, REFRESH_DELAY_MS);
	}

	private removeResults(paths: string[]) {
		const set = new Set(paths);
		const before = this.results.length;
		this.results = this.results.filter((r) => !set.has(r.file.path));
		if (this.results.length !== before) this.renderResults();
	}

	/** Re-search only the given files and merge them into the results. */
	private async refreshFiles(paths: string[]) {
		const search = this.activeSearch;
		if (!search || this.isSearching) return;
		const generation = this.searchGeneration;

		const files: TFile[] = [];
		for (const path of paths) {
			const file = this.app.vault.getAbstractFileByPath(path);
			if (file instanceof TFile) files.push(file);
		}
		const eligible = this.searchEngine.filterFiles(
			files,
			search.include,
			search.exclude
		);
		const fresh = await this.searchEngine.searchFiles(
			search.query,
			eligible
		);

		if (generation !== this.searchGeneration) return;

		const pathSet = new Set(paths);
		this.results = this.results
			.filter((r) => !pathSet.has(r.file.path))
			.concat(fresh)
			.sort((a, b) => a.file.path.localeCompare(b.file.path));
		this.renderResults();
	}

	// ── Replace operations ──────────────────────────────────────

	private async onReplaceSingle(match: SearchMatch) {
		if (this.isReplacing) return;
		this.isReplacing = true;
		try {
			const success = await this.searchEngine.replaceSingle(
				match,
				this.replaceOptions()
			);
			// Re-search the file right away: offsets of the remaining
			// matches have shifted.
			await this.refreshFiles([match.file.path]);
			if (success) new Notice("Replaced 1 match");
		} finally {
			this.isReplacing = false;
		}
	}

	private onReplaceAll() {
		if (this.isReplacing || this.isSearching) return;

		const opts = this.replaceOptions();
		let matchCount = 0;
		let fileCount = 0;
		const groups = new Map<string, JosaGroup>();
		for (const r of this.results) {
			const active = this.activeMatches(r);
			matchCount += active.length;
			if (active.length > 0) fileCount++;
			for (const m of active) {
				const preview = this.searchEngine.preview(m, opts);
				if (!preview.josa) continue;
				const key = josaGroupKey(preview);
				let group = groups.get(key);
				if (!group) {
					group = {
						key,
						preview,
						guess: preview.josa.guess,
						matches: [],
					};
					groups.set(key, group);
				}
				group.matches.push(m);
			}
		}
		if (matchCount === 0) {
			new Notice("No matches to replace");
			return;
		}

		// Guesses first, then the most frequent changes.
		const sorted = [...groups.values()].sort(
			(a, b) =>
				Number(b.guess) - Number(a.guess) ||
				b.matches.length - a.matches.length
		);

		new ReplaceAllModal(
			this.app,
			opts.replaceTerm,
			matchCount,
			fileCount,
			sorted,
			(confirmed, excluded) => {
				if (confirmed) this.doReplaceAll(opts, excluded);
				else this.replaceInput.focus();
			}
		).open();
	}

	private async doReplaceAll(
		opts: ReplaceOptions,
		excludedJosaGroups: Set<string>
	) {
		this.isReplacing = true;
		try {
			const { files, matches } = await this.searchEngine.replaceAll(
				this.results,
				opts,
				this.ignoredKeys,
				excludedJosaGroups
			);

			new Notice(
				`Replaced ${plural(matches, "match", "matches")} in ` +
					plural(files, "file", "files")
			);
		} finally {
			this.isReplacing = false;
		}
		// Show whatever is left (dismissed matches stay hidden).
		await this.executeSearch(true);
	}
}
