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
import { SearchEngine } from "./searchEngine";
import {
	FileSearchResult,
	ReplaceOptions,
	SearchMatch,
	SearchQuery,
} from "./types";

export const VIEW_TYPE_BATCH_SEARCH = "batch-search-view";

/** Delay before re-searching files that changed on disk. */
const REFRESH_DELAY_MS = 500;

interface ActiveSearch {
	query: SearchQuery;
	include: string;
	exclude: string;
}

class ConfirmModal extends Modal {
	private confirmed = false;

	constructor(
		app: App,
		private message: string,
		private confirmText: string,
		private onDone: (confirmed: boolean) => void
	) {
		super(app);
	}

	onOpen() {
		this.contentEl.createEl("p", { text: this.message });
		const buttons = this.contentEl.createDiv("bsr-confirm-buttons");

		const cancel = buttons.createEl("button", { text: "Cancel" });
		cancel.addEventListener("click", () => this.close());

		const ok = buttons.createEl("button", {
			text: this.confirmText,
			cls: "mod-warning",
		});
		ok.addEventListener("click", () => this.confirm());

		this.scope.register([], "Enter", (e) => {
			e.preventDefault();
			this.confirm();
		});
		ok.focus();
	}

	private confirm() {
		this.confirmed = true;
		this.close();
	}

	onClose() {
		this.contentEl.empty();
		this.onDone(this.confirmed);
	}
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
		this.replaceInput.addEventListener("keydown", (e: KeyboardEvent) => {
			if (e.key === "Enter" && !e.isComposing) {
				this.onReplaceAll();
			}
		});

		const replaceActions = this.replaceRow.createDiv("bsr-input-actions");
		const josaBtn = this.createToggleBtn(
			replaceActions,
			"조사",
			"Adjust Korean particles (은/는, 이/가, 을/를 …) to fit the replacement",
			settings.adjustJosa,
			(active) => {
				settings.adjustJosa = active;
				this.plugin.saveSettings();
			}
		);
		josaBtn.addClass("bsr-toggle-wide");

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

	private replaceOptions(): ReplaceOptions {
		return {
			replaceTerm: this.replaceInput.value,
			useRegex: this.activeSearch?.query.useRegex ?? false,
			adjustJosa: this.plugin.settings.adjustJosa,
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
		for (const r of this.results) {
			const n = this.activeMatches(r).length;
			totalMatches += n;
			if (n > 0) totalFiles++;
		}

		if (totalMatches === 0 && this.searchInput?.value) {
			this.setStatus("No results found");
		} else if (totalMatches > 0) {
			this.setStatus(
				`${totalMatches} result${totalMatches !== 1 ? "s" : ""} in ${totalFiles} file${totalFiles !== 1 ? "s" : ""}`
			);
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

		for (const fileResult of this.results) {
			const activeMatches = this.activeMatches(fileResult);
			if (activeMatches.length === 0) continue;

			this.renderFileGroup(fileResult, activeMatches);
		}

		this.resultsContainer.scrollTop = scrollTop;
		this.updateStatus();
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
		context.createSpan({
			text: match.matchText,
			cls: "bsr-match-highlight",
		});
		context.createSpan({ text: after });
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

		let matchCount = 0;
		let fileCount = 0;
		for (const r of this.results) {
			const n = this.activeMatches(r).length;
			matchCount += n;
			if (n > 0) fileCount++;
		}
		if (matchCount === 0) {
			new Notice("No matches to replace");
			return;
		}

		const opts = this.replaceOptions();
		const target = opts.replaceTerm
			? `"${opts.replaceTerm}"`
			: "nothing (delete)";
		new ConfirmModal(
			this.app,
			`Replace ${matchCount} match${matchCount !== 1 ? "es" : ""} in ` +
				`${fileCount} file${fileCount !== 1 ? "s" : ""} with ${target}?`,
			"Replace All",
			(confirmed) => {
				if (confirmed) this.doReplaceAll(opts);
				else this.replaceInput.focus();
			}
		).open();
	}

	private async doReplaceAll(opts: ReplaceOptions) {
		this.isReplacing = true;
		try {
			const { files, matches } = await this.searchEngine.replaceAll(
				this.results,
				opts,
				this.ignoredKeys
			);

			new Notice(
				`Replaced ${matches} match${matches !== 1 ? "es" : ""} in ${files} file${files !== 1 ? "s" : ""}`
			);
		} finally {
			this.isReplacing = false;
		}
		// Show whatever is left (dismissed matches stay hidden).
		await this.executeSearch(true);
	}
}
