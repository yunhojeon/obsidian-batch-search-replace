import { TFile, Vault, Notice } from "obsidian";
import picomatch from "picomatch";
import {
	SearchMatch,
	FileSearchResult,
	SearchQuery,
	ReplaceOptions,
} from "./types";
import { JosaChange, adjustJosa, wholeWordPattern } from "./korean";

/** What a match (plus any particle after it) will become. */
export interface ReplacePreview {
	/** Text that will be replaced: the match plus the old particle. */
	oldText: string;
	/** Text it becomes: the replacement plus the new particle. */
	newText: string;
	/** The replacement alone ($1 etc. expanded). */
	replacement: string;
	josa: JosaChange | null;
}

/** Groups particle changes for Replace All, e.g. "홍길동은→철수는". */
export function josaGroupKey(p: ReplacePreview): string {
	return `${p.oldText}→${p.newText}${p.josa?.guess ? "?" : ""}`;
}

interface Edit {
	start: number;
	end: number;
	text: string;
}

export class SearchEngine {
	constructor(private vault: Vault) {}

	buildRegex(query: SearchQuery): RegExp | null {
		if (!query.searchTerm) return null;

		try {
			let pattern: string;
			if (query.useRegex) {
				pattern = query.searchTerm;
			} else {
				pattern = query.searchTerm.replace(
					/[.*+?^${}()|[\]\\]/g,
					"\\$&"
				);
			}

			if (query.wholeWord) {
				pattern = wholeWordPattern(pattern);
			}

			const flags = query.caseSensitive ? "g" : "gi";
			return new RegExp(pattern, flags);
		} catch {
			return null;
		}
	}

	private buildGlobFilter(
		rawPatterns: string[]
	): (filePath: string) => boolean {
		// Normalize backslashes to forward slashes for Windows compatibility
		const patterns = rawPatterns.map((p) => p.replace(/\\/g, "/"));
		// Patterns without slashes (e.g. "*.md") → match against basename
		const basePatterns = patterns.filter((p) => !p.includes("/"));
		// Patterns with slashes (e.g. "chapters/**") → match against full path
		const pathPatterns = patterns.filter((p) => p.includes("/"));

		const baseMatcher =
			basePatterns.length > 0
				? picomatch(basePatterns, { dot: true })
				: null;
		const pathMatcher =
			pathPatterns.length > 0
				? picomatch(pathPatterns, { dot: true })
				: null;

		return (filePath: string) => {
			if (baseMatcher) {
				const basename = filePath.split("/").pop() || filePath;
				if (baseMatcher(basename)) return true;
			}
			if (pathMatcher && pathMatcher(filePath)) return true;
			return false;
		};
	}

	filterFiles(
		files: TFile[],
		includePattern: string,
		excludePattern: string
	): TFile[] {
		let filtered = files.filter((f) => f.extension === "md");

		if (includePattern.trim()) {
			const patterns = includePattern
				.split(",")
				.map((p) => p.trim())
				.filter(Boolean);
			const isIncluded = this.buildGlobFilter(patterns);
			filtered = filtered.filter((f) => isIncluded(f.path));
		}

		if (excludePattern.trim()) {
			const patterns = excludePattern
				.split(",")
				.map((p) => p.trim())
				.filter(Boolean);
			const isExcluded = this.buildGlobFilter(patterns);
			filtered = filtered.filter((f) => !isExcluded(f.path));
		}

		return filtered;
	}

	private async searchFile(
		file: TFile,
		regex: RegExp
	): Promise<SearchMatch[]> {
		const content = await this.vault.cachedRead(file);
		const lines = content.split("\n");
		const matches: SearchMatch[] = [];
		const keyCounts = new Map<string, number>();
		let offset = 0;

		for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
			const lineText = lines[lineIdx];
			regex.lastIndex = 0;
			let match: RegExpExecArray | null;

			while ((match = regex.exec(lineText)) !== null) {
				const baseKey = [
					file.path,
					lineText,
					match.index,
					match[0],
				].join("\u0000");
				const n = keyCounts.get(baseKey) ?? 0;
				keyCounts.set(baseKey, n + 1);

				matches.push({
					id: `${file.path}:${offset + match.index}`,
					key: `${baseKey}\u0000${n}`,
					file,
					line: lineIdx,
					col: match.index,
					matchText: match[0],
					lineText,
					startOffset: offset + match.index,
					endOffset: offset + match.index + match[0].length,
					groups: Array.from(match),
					namedGroups: match.groups
						? { ...match.groups }
						: undefined,
				});

				if (match[0].length === 0) {
					regex.lastIndex++;
				}
			}

			offset += lineText.length + 1;
		}

		return matches;
	}

	/** Search the given files (already filtered). Returns sorted results. */
	async searchFiles(
		query: SearchQuery,
		files: TFile[]
	): Promise<FileSearchResult[]> {
		const regex = this.buildRegex(query);
		if (!regex) return [];

		const results: FileSearchResult[] = [];
		for (const file of files) {
			try {
				const matches = await this.searchFile(file, regex);
				if (matches.length > 0) {
					results.push({ file, matches });
				}
			} catch (e) {
				console.error(
					`Batch Search & Replace: Failed to read ${file.path}`,
					e
				);
			}
		}

		results.sort((a, b) => a.file.path.localeCompare(b.file.path));
		return results;
	}

	async search(
		query: SearchQuery,
		includePattern: string,
		excludePattern: string
	): Promise<FileSearchResult[]> {
		const files = this.filterFiles(
			this.vault.getMarkdownFiles(),
			includePattern,
			excludePattern
		);
		return this.searchFiles(query, files);
	}

	// ── Replacement ─────────────────────────────────────────────

	/** Expand $$, $&, $`, $', $1…$99 and $<name> like String.replace. */
	private expandTemplate(template: string, match: SearchMatch): string {
		const groupCount = match.groups.length - 1;
		return template.replace(
			/\$(\$|&|`|'|<([^>]*)>|\d{1,2})/g,
			(whole, token: string, name?: string) => {
				if (token === "$") return "$";
				if (token === "&") return match.matchText;
				if (token === "`")
					return match.lineText.substring(0, match.col);
				if (token === "'")
					return match.lineText.substring(
						match.col + match.matchText.length
					);
				if (name !== undefined) {
					if (!match.namedGroups) return whole;
					return match.namedGroups[name] ?? "";
				}
				// Prefer a two-digit group if it exists, else one digit.
				let idx = parseInt(token, 10);
				let rest = "";
				if (token.length === 2 && idx > groupCount) {
					idx = parseInt(token[0], 10);
					rest = token[1];
				}
				if (idx < 1 || idx > groupCount) return whole;
				return (match.groups[idx] ?? "") + rest;
			}
		);
	}

	/** The replacement text for a match (with $1 etc. expanded). */
	replacementFor(match: SearchMatch, opts: ReplaceOptions): string {
		return opts.useRegex
			? this.expandTemplate(opts.replaceTerm, match)
			: opts.replaceTerm;
	}

	/** Preview the replacement of one match, judged from search-time text. */
	preview(match: SearchMatch, opts: ReplaceOptions): ReplacePreview {
		const replacement = this.replacementFor(match, opts);
		const josa = this.josaChange(match, opts);
		return {
			oldText: match.matchText + (josa?.from ?? ""),
			newText: replacement + (josa?.to ?? ""),
			replacement,
			josa,
		};
	}

	/**
	 * How the particle after `match` would change, judged from the text
	 * recorded at search time. `afterText` defaults to the rest of the line.
	 */
	josaChange(
		match: SearchMatch,
		opts: ReplaceOptions,
		afterText?: string
	): JosaChange | null {
		if (!opts.adjustJosa) return null;
		const after =
			afterText ??
			match.lineText.substring(match.col + match.matchText.length);
		return adjustJosa(
			match.matchText,
			this.replacementFor(match, opts),
			after
		);
	}

	/**
	 * Work out the edit for one match against the current file content, or
	 * null if the match no longer exists at its recorded offset.
	 */
	private buildEdit(
		content: string,
		match: SearchMatch,
		opts: ReplaceOptions
	): Edit | null {
		const actual = content.substring(match.startOffset, match.endOffset);
		if (actual !== match.matchText) return null;

		const edit: Edit = {
			start: match.startOffset,
			end: match.endOffset,
			text: this.replacementFor(match, opts),
		};

		if (opts.adjustJosa) {
			// Only the rest of the current line can hold the particle.
			const lineEnd = content.indexOf("\n", match.endOffset);
			const after = content.substring(
				match.endOffset,
				lineEnd < 0 ? content.length : lineEnd
			);
			const josa = this.josaChange(match, opts, after);
			if (josa) {
				edit.end += josa.from.length;
				edit.text += josa.to;
			}
		}
		return edit;
	}

	/** Apply replacements for the given matches of one file. */
	async replaceInFile(
		file: TFile,
		matches: SearchMatch[],
		opts: ReplaceOptions
	): Promise<number> {
		try {
			const content = await this.vault.read(file);

			const edits = matches
				.map((m) => this.buildEdit(content, m, opts))
				.filter((e): e is Edit => e !== null)
				.sort((a, b) => b.start - a.start);

			let result = content;
			let limit = Infinity;
			let replacedCount = 0;
			for (const edit of edits) {
				// Skip edits that would overlap one already applied.
				if (edit.end > limit) continue;
				result =
					result.substring(0, edit.start) +
					edit.text +
					result.substring(edit.end);
				limit = edit.start;
				replacedCount++;
			}

			if (replacedCount > 0 && result !== content) {
				await this.vault.modify(file, result);
			}
			return replacedCount;
		} catch (e) {
			new Notice(`Failed to replace in ${file.name}: ${e}`);
			return 0;
		}
	}

	async replaceSingle(
		match: SearchMatch,
		opts: ReplaceOptions
	): Promise<boolean> {
		const count = await this.replaceInFile(match.file, [match], opts);
		if (count === 0) {
			new Notice(
				`Match is stale in ${match.file.name}. Please re-search.`
			);
		}
		return count > 0;
	}

	async replaceAll(
		results: FileSearchResult[],
		opts: ReplaceOptions,
		ignoredKeys: Set<string>,
		/** Skip matches whose particle change falls in one of these groups. */
		excludedJosaGroups: Set<string> = new Set()
	): Promise<{ files: number; matches: number }> {
		let totalFiles = 0;
		let totalMatches = 0;

		for (const result of results) {
			const activeMatches = result.matches.filter((m) => {
				if (ignoredKeys.has(m.key)) return false;
				if (excludedJosaGroups.size === 0) return true;
				const p = this.preview(m, opts);
				return !(p.josa && excludedJosaGroups.has(josaGroupKey(p)));
			});
			if (activeMatches.length === 0) continue;

			const count = await this.replaceInFile(
				result.file,
				activeMatches,
				opts
			);
			if (count > 0) {
				totalFiles++;
				totalMatches += count;
			}
		}

		return { files: totalFiles, matches: totalMatches };
	}
}
