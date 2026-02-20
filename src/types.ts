import { TFile } from "obsidian";

export interface SearchMatch {
	id: string;
	file: TFile;
	line: number;
	col: number;
	matchText: string;
	lineText: string;
	startOffset: number;
	endOffset: number;
}

export interface FileSearchResult {
	file: TFile;
	matches: SearchMatch[];
}

export interface SearchQuery {
	searchTerm: string;
	replaceTerm: string;
	caseSensitive: boolean;
	wholeWord: boolean;
	useRegex: boolean;
}

export interface BatchSearchReplaceSettings {
	filesToInclude: string;
	filesToExclude: string;
	caseSensitive: boolean;
	wholeWord: boolean;
	useRegex: boolean;
}

export const DEFAULT_SETTINGS: BatchSearchReplaceSettings = {
	filesToInclude: "",
	filesToExclude: "",
	caseSensitive: false,
	wholeWord: false,
	useRegex: false,
};
