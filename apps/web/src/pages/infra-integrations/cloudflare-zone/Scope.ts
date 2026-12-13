// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** A panel's scope chips (Effect UI), as the Foldkit `cloudflare/zone/view-scope`. */
import type { Html } from "effect/ui/html"
import { HStack } from "@maple/views/kit/Stack"
import { Number as Num, Array as Arr, String as Str } from "effect"
import {
	activeFilterChips,
	type CloudflareFilterKey,
	type CloudflareFilters,
	FILTER_SECTION_LABEL,
	filterKeysFromServer,
} from "../model/cloudflare/filters"
import { ScopeChip } from "../../../kit/ScopeChip"

const listNames = (keys: ReadonlyArray<CloudflareFilterKey>): string => {
	const names = Arr.map(keys, (key) => Str.toLowerCase(FILTER_SECTION_LABEL[key]))
	if (names.length <= 1) return names[0] ?? ""
	return `${Arr.join(names.slice(0, -1), ", ")} and ${names[Num.decrement(names.length)]}`
}

export type PanelScopeOptions = Readonly<{
	filters: CloudflareFilters
	ignoredFilters: ReadonlyArray<string> | undefined
	reason?: string
	/** The explanation tooltip's trigger id. */
	id: string
}>

/** The tooltip text behind `zone-wide` and `partial`. */
export const panelScopeExplanation = (options: Omit<PanelScopeOptions, "filters" | "id">): string => {
	const ignored = filterKeysFromServer(options.ignoredFilters)
	return Arr.join(
		[
			options.reason === undefined || options.reason === "" ? "" : `${options.reason}. `,
			listNames(ignored),
			" ",
			ignored.length === 1 ? "does" : "do",
			" not apply here.",
		],
		"",
	)
}

/** Nothing without active filters; `zone-wide` when the panel honours none of them. */
export const PanelScope = <M>(h: Html.H<M>, options: PanelScopeOptions) => {
	const active = activeFilterChips(options.filters)
	if (active.length === 0) return undefined
	const ignored = filterKeysFromServer(options.ignoredFilters)
	const honored = Arr.filter(active, (chip) => !ignored.includes(chip.key))
	const explanation = { id: options.id, text: panelScopeExplanation(options) }
	if (honored.length === 0) return ScopeChip(h, { tone: "muted", explanation }).children("zone-wide")
	const shown = honored.slice(0, 2)
	const extra = Num.subtract(honored.length, shown.length)
	return HStack(h, { gap: "1", inline: true, as: "span" }).children(
		...Arr.map(shown, (chip) =>
			ScopeChip(h, { className: "max-w-[20ch] truncate" }).children(chip.label),
		),
		extra > 0 ? ScopeChip(h, { tone: "muted" }).children("+", String(extra)) : null,
		ignored.length > 0 ? ScopeChip(h, { tone: "muted", explanation }).children("partial") : null,
	)
}
