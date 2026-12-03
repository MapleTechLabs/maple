import { Schema } from "effect"

/** Which fixture a shell lab draws: the demo data or the worst case it can meet. */
export const LabData = Schema.Literals(["demo", "worst"])
export type LabData = typeof LabData.Type

export interface ShellLabState<Item extends string> {
	/** The lab's path, for the state bar's links. */
	readonly path: string
	readonly items: ReadonlyArray<Item>
	readonly item: Item
	readonly data: LabData
}

/** The state bar's link to another item or data mode; a full load, so each state boots fresh. */
export const shellLabHref = <Item extends string>(
	state: ShellLabState<Item>,
	change: Partial<{ item: Item; data: LabData }>,
): string => {
	const item = change.item ?? state.item
	const data = change.data ?? state.data
	return `${state.path}?item=${item}${data === "worst" ? "&data=worst" : ""}`
}
