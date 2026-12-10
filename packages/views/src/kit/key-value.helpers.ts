import {
	keyValueListGridStyles,
	keyValueListInlineStyles,
	keyValueListSplitStyles,
	keyValueListStackedStyles,
} from "./key-value.styles"

// Framework-free state, ids and helpers the Effect UI kit reads.

export type KeyValueLayout = "split" | "grid" | "stacked" | "inline"

export const KEY_VALUE_LIST_LAYOUT_STYLES = {
	split: keyValueListSplitStyles,
	grid: keyValueListGridStyles,
	stacked: keyValueListStackedStyles,
	inline: keyValueListInlineStyles,
} as const satisfies Record<KeyValueLayout, string>
