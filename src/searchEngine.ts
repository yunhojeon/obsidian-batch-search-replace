import { TFile, Vault, Notice } from "obsidian";
import picomatch from "picomatch";
import {
	SearchMatch,
	FileSearchResult,
	SearchQuery,
} from "./types";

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
				pattern = `\\b${pattern}\\b`;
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
		let filtered = files;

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
		let offset = 0;

		for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
			const lineText = lines[lineIdx];
			regex.lastIndex = 0;
			let match: RegExpExecArray | null;

			while ((match = regex.exec(lineText)) !== null) {
				matches.push({
					id: `${file.path}:${offset + match.index}`,
					file,
					line: lineIdx,
					col: match.index,
					matchText: match[0],
					lineText,
					startOffset: offset + match.index,
					endOffset: offset + match.index + match[0].length,
				});

				if (match[0].length === 0) {
					regex.lastIndex++;
				}
			}

			offset += lineText.length + 1;
		}

		return matches;
	}

	async search(
		query: SearchQuery,
		includePattern: string,
		excludePattern: string,
	): Promise<FileSearchResult[]> {
		const regex = this.buildRegex(query);
		if (!regex) return [];

		const allFiles = this.vault.getMarkdownFiles();
		const files = this.filterFiles(allFiles, includePattern, excludePattern);
		const results: FileSearchResult[] = [];

		for (let i = 0; i < files.length; i++) {
			try {
				const matches = await this.searchFile(files[i], regex);
				if (matches.length > 0) {
					results.push({ file: files[i], matches });
				}
			} catch (e) {
				console.error(
					`Batch Search & Replace: Failed to read ${files[i].path}`,
					e
				);
			}
		}

		results.sort((a, b) => a.file.path.localeCompare(b.file.path));
		return results;
	}

	async replaceSingle(
		match: SearchMatch,
		replaceTerm: string
	): Promise<boolean> {
		try {
			const content = await this.vault.read(match.file);

			const actual = content.substring(
				match.startOffset,
				match.endOffset
			);
			if (actual !== match.matchText) {
				new Notice(
					`Match is stale in ${match.file.name}. Please re-search.`
				);
				return false;
			}

			const newContent =
				content.substring(0, match.startOffset) +
				replaceTerm +
				content.substring(match.endOffset);
			await this.vault.modify(match.file, newContent);
			return true;
		} catch (e) {
			new Notice(`Failed to replace in ${match.file.name}: ${e}`);
			return false;
		}
	}

	async replaceInFile(
		file: TFile,
		matches: SearchMatch[],
		replaceTerm: string
	): Promise<number> {
		try {
			let content = await this.vault.read(file);

			const sorted = [...matches].sort(
				(a, b) => b.startOffset - a.startOffset
			);

			let replacedCount = 0;
			for (const match of sorted) {
				const actual = content.substring(
					match.startOffset,
					match.endOffset
				);
				if (actual !== match.matchText) {
					continue;
				}

				content =
					content.substring(0, match.startOffset) +
					replaceTerm +
					content.substring(match.endOffset);
				replacedCount++;
			}

			if (replacedCount > 0) {
				await this.vault.modify(file, content);
			}
			return replacedCount;
		} catch (e) {
			new Notice(`Failed to replace in ${file.name}: ${e}`);
			return 0;
		}
	}

	async replaceAll(
		results: FileSearchResult[],
		replaceTerm: string,
		ignoredIds: Set<string>
	): Promise<{ files: number; matches: number }> {
		let totalFiles = 0;
		let totalMatches = 0;

		for (const result of results) {
			const activeMatches = result.matches.filter(
				(m) => !ignoredIds.has(m.id)
			);
			if (activeMatches.length === 0) continue;

			const count = await this.replaceInFile(
				result.file,
				activeMatches,
				replaceTerm
			);
			if (count > 0) {
				totalFiles++;
				totalMatches += count;
			}
		}

		return { files: totalFiles, matches: totalMatches };
	}
}
