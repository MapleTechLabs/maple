/** The menu's items, by value. A view's item is `view:<id>`. */
export const ITEM = {
	save: "save",
	saveAsNew: "save-as-new",
	update: "update",
	discard: "discard",
	rename: "rename",
	share: "share",
	delete: "delete",
	retry: "retry",
} as const

const VIEW_PREFIX = "view:"

export const viewItem = (id: string): string => `${VIEW_PREFIX}${id}`
