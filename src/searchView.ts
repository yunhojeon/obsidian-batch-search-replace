import { ItemView, MarkdownView, WorkspaceLeaf, Notice, setIcon } from "obsidian";
import type BatchSearchReplacePlugin from "./main";
import { SearchEngine } from "./searchEngine";
import { FileSearchResult, SearchQuery } from "./types";

export const VIEW_TYPE_BATCH_SEARCH = "batch-search-view";

export class SearchView extends ItemView {
	private plugin: BatchSearchReplacePlugin;
	private searchEngine: SearchEngine;

	private searchInput: HTMLInputElement;
	private replaceInput: HTMLInputElement;
	private includeInput: HTMLInputElement;
	private excludeInput: HTMLInputElement;
	private resultsContainer: HTMLElement;
	private statusEl: HTMLElement;
	private replaceRow: HTMLElement;
	private replaceToggle: HTMLElement;
	private errorEl: HTMLElement;

	private caseSensitiveBtn: HTMLElement;
	private wholeWordBtn: HTMLElement;
	private regexBtn: HTMLElement;

	private results: FileSearchResult[] = [];
	private ignoredIds: Set<string> = new Set();
	private showReplace = false;
	private isSearching = false;
	private searchGeneration = 0;
	private collapsedFiles: Set<string> = new Set();
	private debounceTimer: ReturnType<typeof setTimeout> | null = null;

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
				if (leaf === this.leaf) {
					this.searchInput.focus();
				}
			})
		);

		this.searchInput.focus();
	}

	async onClose() {}

	focusInput() {
		this.searchInput.focus();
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
		this.caseSensitiveBtn = this.createToggleBtn(
			searchActions,
			"Aa",
			"Match Case",
			this.plugin.settings.caseSensitive,
			(active) => {
				this.plugin.settings.caseSensitive = active;
				this.plugin.saveSettings();
				if (this.searchInput.value) this.executeSearch();
			}
		);
		this.wholeWordBtn = this.createToggleBtn(
			searchActions,
			"ab",
			"Match Whole Word",
			this.plugin.settings.wholeWord,
			(active) => {
				this.plugin.settings.wholeWord = active;
				this.plugin.saveSettings();
				if (this.searchInput.value) this.executeSearch();
			}
		);
		this.regexBtn = this.createToggleBtn(
			searchActions,
			".*",
			"Use Regular Expression",
			this.plugin.settings.useRegex,
			(active) => {
				this.plugin.settings.useRegex = active;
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
			if (e.key === "Enter") {
				this.onReplaceAll();
			}
		});

		const replaceActions = this.replaceRow.createDiv("bsr-input-actions");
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
		this.includeInput.value = this.plugin.settings.filesToInclude;
		this.includeInput.addEventListener("input", () => {
			this.plugin.settings.filesToInclude = this.includeInput.value;
			this.plugin.saveSettings();
			this.scheduleSearch();
		});

		this.excludeInput = filterSection.createEl("input", {
			type: "text",
			placeholder: "files to exclude (e.g. templates/**, .trash/**)",
			cls: "bsr-field bsr-filter-field",
		});
		this.excludeInput.value = this.plugin.settings.filesToExclude;
		this.excludeInput.addEventListener("input", () => {
			this.plugin.settings.filesToExclude = this.excludeInput.value;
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

	// ── Status bar ──────────────────────────────────────────────

	private buildStatusBar(container: HTMLElement) {
		this.statusEl = container.createDiv("bsr-status");
	}

	private updateStatus() {
		if (this.isSearching) return;

		const totalMatches = this.results.reduce(
			(sum, r) =>
				sum +
				r.matches.filter((m) => !this.ignoredIds.has(m.id)).length,
			0
		);
		const totalFiles = this.results.filter((r) =>
			r.matches.some((m) => !this.ignoredIds.has(m.id))
		).length;

		if (totalMatches === 0 && this.searchInput?.value) {
			this.statusEl.setText("No results found");
		} else if (totalMatches > 0) {
			this.statusEl.setText(
				`${totalMatches} result${totalMatches !== 1 ? "s" : ""} in ${totalFiles} file${totalFiles !== 1 ? "s" : ""}`
			);
		} else {
			this.statusEl.setText("");
		}
	}

	// ── Results area ────────────────────────────────────────────

	private buildResultsArea(container: HTMLElement) {
		this.resultsContainer = container.createDiv("bsr-results");
	}

	private renderResults() {
		this.resultsContainer.empty();

		for (const fileResult of this.results) {
			const activeMatches = fileResult.matches.filter(
				(m) => !this.ignoredIds.has(m.id)
			);
			if (activeMatches.length === 0) continue;

			this.renderFileGroup(fileResult, activeMatches);
		}

		this.updateStatus();
	}

	private renderFileGroup(
		fileResult: FileSearchResult,
		activeMatches: typeof fileResult.matches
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
		const folder = fileResult.file.path.replace(name, "").replace(/\/$/, "");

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
		match: (typeof this.results)[0]["matches"][0],
		fileResult: FileSearchResult
	) {
		const row = parent.createDiv("bsr-match-row");

		// Line number
		row.createSpan({
			text: String(match.line + 1),
			cls: "bsr-match-line-num",
		});

		// Context with highlighted match
		// Keep before-context short so the highlight is always visible
		// (CSS text-overflow: ellipsis truncates from the right)
		const BEFORE_CHARS = 20;
		const AFTER_CHARS = 80;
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
			await leaf.openFile(fileResult.file);
			const view = this.app.workspace.getActiveViewOfType(MarkdownView);
			if (view) {
				const editor = view.editor;
				editor.setCursor({ line: match.line, ch: match.col });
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
			await this.onReplaceSingle(match, fileResult);
		});

		// Dismiss
		const dismissBtn = actions.createDiv(
			"bsr-dismiss-match clickable-icon"
		);
		dismissBtn.setAttribute("aria-label", "Dismiss");
		setIcon(dismissBtn, "x");
		dismissBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			this.ignoredIds.add(match.id);
			this.renderResults();
		});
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

	private async executeSearch() {
		const searchTerm = this.searchInput.value;
		if (!searchTerm) {
			this.results = [];
			this.ignoredIds.clear();
			this.resultsContainer.empty();
			this.statusEl.setText("");
			this.errorEl.style.display = "none";
			return;
		}

		const query: SearchQuery = {
			searchTerm,
			replaceTerm: this.replaceInput?.value || "",
			caseSensitive: this.plugin.settings.caseSensitive,
			wholeWord: this.plugin.settings.wholeWord,
			useRegex: this.plugin.settings.useRegex,
		};

		// Validate regex
		const regex = this.searchEngine.buildRegex(query);
		if (!regex) {
			this.errorEl.setText("Invalid regular expression");
			this.errorEl.style.display = "";
			this.searchInput.addClass("has-error");
			return;
		}
		this.errorEl.style.display = "none";
		this.searchInput.removeClass("has-error");

		this.isSearching = true;
		this.ignoredIds.clear();
		this.collapsedFiles.clear();
		this.statusEl.setText("Searching...");
		this.resultsContainer.empty();

		const generation = ++this.searchGeneration;

		this.results = await this.searchEngine.search(
			query,
			this.plugin.settings.filesToInclude,
			this.plugin.settings.filesToExclude,
		);

		// A newer search was started while this one was running; discard.
		if (generation !== this.searchGeneration) return;

		this.isSearching = false;
		this.renderResults();
	}

	// ── Replace operations ──────────────────────────────────────

	private async onReplaceSingle(
		match: (typeof this.results)[0]["matches"][0],
		fileResult: FileSearchResult
	) {
		const replaceTerm = this.replaceInput.value;
		const success = await this.searchEngine.replaceSingle(
			match,
			replaceTerm
		);

		if (success) {
			// Remove match and re-render
			fileResult.matches = fileResult.matches.filter(
				(m) => m.id !== match.id
			);
			this.results = this.results.filter(
				(r) => r.matches.length > 0
			);
			this.renderResults();
			new Notice("Replaced 1 match");
		}
	}

	private async onReplaceAll() {
		const replaceTerm = this.replaceInput.value;
		const activeResults = this.results.filter((r) =>
			r.matches.some((m) => !this.ignoredIds.has(m.id))
		);

		if (activeResults.length === 0) {
			new Notice("No matches to replace");
			return;
		}

		const { files, matches } = await this.searchEngine.replaceAll(
			this.results,
			replaceTerm,
			this.ignoredIds
		);

		new Notice(
			`Replaced ${matches} match${matches !== 1 ? "es" : ""} in ${files} file${files !== 1 ? "s" : ""}`
		);

		this.results = [];
		this.ignoredIds.clear();
		this.renderResults();
	}
}
