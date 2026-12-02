// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The sidebar org switcher's namespace submenu, drawn as `shell/clerk-org-switcher-view`'s `namespaceSubmenu`. */
import type { Html } from "@effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
import { Input } from "@maple/views/kit/Input"
import type { MenuItemEntry, MenuSubmenuEntry } from "@maple/views/kit/MenuView"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { ALL_NAMESPACES, NAMESPACE_PREFIX, NAMESPACE_SUBMENU } from "../../shell/clerk-org-switcher"
import { hasNamespaceSearch, namespaceRows } from "../../shell/namespace-search"
import { OrgSwitcherMessage } from "./org-switcher-messages"

/** The namespace submenu's data: the pin, the namespaces seen lately, and whether they are still read. */
export const NamespaceScope = Schema.Struct({
	pinned: Schema.NullOr(Schema.String),
	observed: Schema.Array(Schema.String),
	isLoading: Schema.Boolean,
})
export type NamespaceScope = typeof NamespaceScope.Type

type H = Html.H<OrgSwitcherMessage>
type Item = MenuItemEntry<OrgSwitcherMessage>

const CheckIcon = (h: H) => Icon(h, "CheckIcon", { className: "ml-auto" })

const namespaceItem = (h: H, value: string, label: string, isPinned: boolean): Item => ({
	_tag: "Item",
	value,
	label,
	content: [Typography(h, { truncate: true }).children(label), isPinned && CheckIcon(h)],
})

/** The value a picked namespace row carries back: `null` for "All namespaces". */
export const namespaceOfValue = (value: string): string | null =>
	value === ALL_NAMESPACES ? null : Str.slice(NAMESPACE_PREFIX.length)(value)

/** The pin on the trigger, the observed namespaces inside; the search row from eight of them. */
export const namespaceSubmenu = (
	h: H,
	menuId: string,
	scope: NamespaceScope,
	query: string,
): MenuSubmenuEntry<OrgSwitcherMessage> => {
	const pinned = Option.fromNullishOr(scope.pinned)
	const { observed } = scope
	const rows = namespaceRows(observed, pinned, query)
	const entries: ReadonlyArray<Item> = [
		...(rows.isFiltered
			? []
			: [namespaceItem(h, ALL_NAMESPACES, "All namespaces", Option.isNone(pinned))]),
		...Arr.map(rows.matches, (name) =>
			namespaceItem(h, `${NAMESPACE_PREFIX}${name}`, name, Option.contains(pinned, name)),
		),
		...Option.match(rows.unseenPin, {
			onNone: (): ReadonlyArray<Item> => [],
			onSome: (name): ReadonlyArray<Item> => [
				{
					_tag: "Item",
					value: `${NAMESPACE_PREFIX}${name}`,
					label: name,
					content: [
						Typography(h, { truncate: true }).children(name),
						Typography(h, { size: "xs", tone: "muted", className: "ml-2" }).children(
							"no recent data",
						),
						CheckIcon(h),
					],
				},
			],
		}),
	]
	const isLoadingEmpty = scope.isLoading && observed.length === 0
	const isEmpty = observed.length === 0 && Option.isNone(pinned)
	const header = hasNamespaceSearch(observed)
		? [
				h.div.class("p-1 pb-1.5").children(
					Input(h, { id: `${menuId}-namespace-search`, size: "sm" })
						.attr("placeholder", "Search namespaces…")
						.value(query)
						.on("input", (event) =>
							OrgSwitcherMessage.ChangedNamespaceQuery({ value: event.value }),
						),
				),
			]
		: []
	return {
		_tag: "Submenu",
		value: NAMESPACE_SUBMENU,
		label: "Namespace",
		className: "min-w-52",
		content: [
			Icon(h, "LayersIcon"),
			"Namespace",
			h.span
				.class("ml-auto max-w-32 truncate pl-4 text-xs text-muted-foreground")
				.children(scope.pinned ?? "All"),
		],
		entries: isLoadingEmpty || isEmpty ? [] : entries,
		itemsClassName: "max-h-72 overflow-y-auto",
		header: isLoadingEmpty || isEmpty ? [] : header,
		placeholder: rows.isNoMatch
			? [
					Typography(h, {
						size: "xs",
						tone: "muted",
						as: "div",
						className: "px-2 py-1.5",
					}).children("No namespaces match"),
				]
			: isLoadingEmpty
				? [
						HStack(h, {
							gap: "1.5",
							align: "center",
							className: "px-2 py-1.5 text-xs text-muted-foreground",
						}).children(Spinner(h, "size-3.5", undefined, true), " Loading namespaces…"),
					]
				: [],
	}
}
