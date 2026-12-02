import {
	keyValueListGridStyles,
	keyValueListInlineStyles,
	keyValueListSplitStyles,
	keyValueListStackedStyles,
} from "./key-value.styles"

// The framework-free part of `./key-value`: what Effect UI code takes from it.

export type KeyValueLayout = "split" | "grid" | "stacked" | "inline"

export const KEY_VALUE_LIST_LAYOUT_STYLES = {
	split: keyValueListSplitStyles,
	grid: keyValueListGridStyles,
	stacked: keyValueListStackedStyles,
	inline: keyValueListInlineStyles,
} as const satisfies Record<KeyValueLayout, string>
