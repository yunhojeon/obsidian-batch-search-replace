import { Plugin } from "obsidian";
import { BatchSearchReplaceSettings, DEFAULT_SETTINGS } from "./types";
import { SearchView, VIEW_TYPE_BATCH_SEARCH } from "./searchView";

export default class BatchSearchReplacePlugin extends Plugin {
	settings: BatchSearchReplaceSettings = DEFAULT_SETTINGS;

	async onload() {
		await this.loadSettings();

		this.registerView(
			VIEW_TYPE_BATCH_SEARCH,
			(leaf) => new SearchView(leaf, this)
		);

		this.addRibbonIcon("search-check", "Batch Search & Replace", () => {
			this.activateView();
		});

		this.addCommand({
			id: "open-batch-search",
			name: "Open Batch Search & Replace",
			callback: () => {
				this.activateView();
			},
		});
	}

	onunload() { }

	async activateView() {
		const existing =
			this.app.workspace.getLeavesOfType(VIEW_TYPE_BATCH_SEARCH);
		if (existing.length > 0) {
			this.app.workspace.revealLeaf(existing[0]);
			(existing[0].view as SearchView).focusInput();
			return;
		}

		const leaf = this.app.workspace.getLeftLeaf(false);
		if (leaf) {
			await leaf.setViewState({
				type: VIEW_TYPE_BATCH_SEARCH,
				active: true,
			});
			this.app.workspace.revealLeaf(leaf);
			(leaf.view as SearchView).focusInput();
		}
	}

	async loadSettings() {
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			await this.loadData()
		);
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
}
