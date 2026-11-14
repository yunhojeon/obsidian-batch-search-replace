import { TFile } from "obsidian";

export interface SearchMatch {
	/** Unique within one search result set (offset based). */
	id: string;
	/**
	 * Survives edits elsewhere in the file; used to remember dismissed
	 * matches across refreshes.
	 */
	key: string;
	file: TFile;
	line: number;
	col: number;
	matchText: string;
	lineText: string;
	startOffset: number;
	endOffset: number;
	/** Regex capture groups ($1, $2, …); index 0 is unused. */
	groups: (string | undefined)[];
	namedGroups?: Record<string, string | undefined>;
}

export interface FileSearchResult {
	file: TFile;
	matches: SearchMatch[];
}

export interface SearchQuery {
	searchTerm: string;
	caseSensitive: boolean;
	wholeWord: boolean;
	useRegex: boolean;
}

export interface ReplaceOptions {
	replaceTerm: string;
	/** Expand $1, $&, $<name> … in the replacement. */
	useRegex: boolean;
	/** Rewrite the Korean particle after the match (은/는, 이/가 …). */
	adjustJosa: boolean;
}

export interface BatchSearchReplaceSettings {
	filesToInclude: string;
	filesToExclude: string;
	caseSensitive: boolean;
	wholeWord: boolean;
	useRegex: boolean;
	adjustJosa: boolean;
}

export const DEFAULT_SETTINGS: BatchSearchReplaceSettings = {
	filesToInclude: "",
	filesToExclude: "",
	caseSensitive: false,
	wholeWord: false,
	useRegex: false,
	adjustJosa: true,
};
