import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { REDACTED_KEYS_ATTRIBUTE, removedKeysOf } from "@maple/domain/attribute-redaction"
import { splitGenAiAttributes, type GenAiGroup } from "@maple/ui/lib/gen-ai"
import { groupAttributesByNamespace } from "@maple/ui/lib/log-attributes"
import { Array as Arr, Record as Rec, String as Str } from "effect"
import { Badge } from "../Display"
import { Icon } from "../Icon"
import { SearchInput } from "../SearchInput"
import { CollapsibleTrigger } from "../Collapsible"
import { collapsiblePanelStyles } from "../collapsible.styles"
import { styleText } from "../style-text"
import { AttributeRow, type RowContext } from "./AttributeRow"
import {
	type AttributeSource,
	AttributesPanelMessage,
	type AttributesPanelModel,
	isOpen,
} from "./AttributesPanelMessage"

// The attributes table, the attribute and resource-attribute sections, and the log attributes
// panel (Effect UI), as `../../ui/attributes/attributes-view` draws them.

type H = Html.H<AttributesPanelMessage>

const PANEL_STYLE = styleText({
	"--collapsible-panel-height": "auto",
	"--collapsible-panel-width": "auto",
	"animation-name": "none",
})

/** Base UI `Collapsible`: open renders the panel (with Base UI's settled style), closed drops it. */
const Collapsible = <const C extends View.Children<AttributesPanelMessage>>(
	h: H,
	model: AttributesPanelModel,
	options: Readonly<{
		key: string
		defaultOpen: boolean
		triggerClassName: string
		trigger: C
		panelClassName?: string | undefined
		panel: () => View.Content<AttributesPanelMessage>
	}>,
) => {
	const open = isOpen(model, options.key, options.defaultOpen)
	const panelId = `${model.id}-${options.key}-panel`
	return h.div
		.key(options.key)
		.attrs({
			"data-open": open ? "" : undefined,
			"data-closed": open ? undefined : "",
			"data-slot": "collapsible",
		})
		.children(
			CollapsibleTrigger(h, { isOpen: open, panelId, className: options.triggerClassName })
				.on(
					"click",
					AttributesPanelMessage.ToggledCollapsible({
						key: options.key,
						defaultOpen: options.defaultOpen,
					}),
				)
				.children(options.trigger),
			open &&
				h.div
					.attrs({
						class: collapsiblePanelStyles,
						"data-open": "",
						"data-slot": "collapsible-panel",
						id: panelId,
						style: PANEL_STYLE,
					})
					.children(h.div.attr("class", options.panelClassName).children(options.panel())),
		)
}

/** Drops the namespace prefix inside its group (`k8s.pod.name` reads `pod.name` under `k8s`). */
const stripNamespace = (key: string, namespace: string): string => {
	if (namespace === "Other") return key
	const prefix = `${namespace}.`
	return Str.startsWith(prefix)(key) ? Str.slice(prefix.length)(key) : key
}

const filterEntries = (
	entries: ReadonlyArray<readonly [string, string]>,
	query: string,
): ReadonlyArray<readonly [string, string]> => {
	if (query === "") return entries
	const q = Str.toLowerCase(query)
	return Arr.filter(
		entries,
		([key, value]) => Str.includes(q)(Str.toLowerCase(key)) || Str.includes(q)(Str.toLowerCase(value)),
	)
}

const Title4 = (h: H, title: string) => h.h4.class("text-xs font-medium text-foreground-soft").children(title)

const NoMatches = (h: H, title: string, query: string) =>
	h.div
		.class("space-y-1.5")
		.children(
			Title4(h, title),
			h.div
				.class("text-xs text-muted-foreground py-2")
				.children("No ", Str.toLowerCase(title), ' match "', query, '"'),
		)

type TableOptions = Readonly<{
	attributes: Readonly<Record<string, string>>
	title: string
	/** Collapsible keys and copy ids are scoped by it (`log`, `resource`, `log-internal`). */
	section: string
	isGrouped: boolean
}>

const GROUP_TRIGGER_CLASS =
	"group flex w-full items-center gap-1.5 px-1.5 py-1.5 text-2xs text-muted-foreground hover:bg-surface-sunken active:bg-surface-sunken hover:text-foreground active:text-foreground"

const AttributesTable = (h: H, context: RowContext, options: TableOptions) => {
	const { model } = context
	const query = model.search
	const entries = Rec.toEntries(options.attributes)
	if (entries.length === 0)
		return h.div
			.class("text-xs text-muted-foreground py-2")
			.children("No ", Str.toLowerCase(options.title), " available")
	const rowContext = { ...context, idPrefix: options.section }
	if (options.isGrouped) {
		const groups = Arr.filter(
			Arr.map(groupAttributesByNamespace({ ...options.attributes }), (group) => ({
				...group,
				entries: filterEntries(group.entries, query),
			})),
			(group) => group.entries.length > 0,
		)
		if (groups.length === 0) return NoMatches(h, options.title, query)
		return h.div.class("space-y-1.5").children(
			Title4(h, options.title),
			h.div.class("divide-y divide-border-subtle overflow-hidden rounded-md border").children(
				Arr.map(groups, (group) =>
					Collapsible(h, model, {
						key: `${options.section}:${group.namespace}`,
						defaultOpen: group.entries.length <= 8 || query !== "",
						triggerClassName: GROUP_TRIGGER_CLASS,
						trigger: [
							Icon(h, "ChevronRightIcon", {
								size: 12,
								className: "transition-transform group-data-[panel-open]:rotate-90",
							}),
							h.span
								.class("font-mono font-semibold text-foreground-soft")
								.children(group.namespace),
							Badge(h, {
								variant: "muted",
								size: "xs",
								mono: true,
								className: "ml-auto",
							}).children(String(group.entries.length)),
						],
						panel: () =>
							h.div
								.class(
									"divide-y divide-border-subtle border-t border-border-subtle bg-surface-faint",
								)
								.children(
									Arr.map(group.entries, ([key, value]) =>
										AttributeRow(
											h,
											rowContext,
											key,
											value,
											stripNamespace(key, group.namespace),
										),
									),
								),
					}),
				),
			),
		)
	}
	const filtered = filterEntries(entries, query)
	if (filtered.length === 0) return NoMatches(h, options.title, query)
	return h.div
		.class("space-y-1.5")
		.children(
			Title4(h, options.title),
			h.div
				.class("divide-y divide-border-subtle overflow-hidden rounded-md border")
				.children(Arr.map(filtered, ([key, value]) => AttributeRow(h, rowContext, key, value))),
		)
}

const filterGenAiGroups = (groups: ReadonlyArray<GenAiGroup>, query: string): ReadonlyArray<GenAiGroup> => {
	if (query === "") return groups
	const q = Str.toLowerCase(query)
	return Arr.filter(
		Arr.map(groups, (group) => ({
			...group,
			fields: Arr.filter(
				group.fields,
				(field) =>
					Str.includes(q)(Str.toLowerCase(field.key)) ||
					Str.includes(q)(Str.toLowerCase(field.label)) ||
					Str.includes(q)(Str.toLowerCase(field.rawValue)) ||
					Str.includes(q)(Str.toLowerCase(field.value)),
			),
		})),
		(group) => group.fields.length > 0,
	)
}

/** The `gen_ai.*` fields under plain-language labels, filtered by the panel search. */
const GenAiSection = (h: H, context: RowContext, section: string, groups: ReadonlyArray<GenAiGroup>) => {
	const rowContext = { ...context, idPrefix: `${section}-gen-ai` }
	return (
		groups.length > 0 &&
		h.div.class("space-y-1.5").children(
			Title4(h, "AI attributes"),
			h.div.class("divide-y divide-border-subtle overflow-hidden rounded-md border").children(
				Arr.map(groups, (group) =>
					h.div.key(group.label).children(
						h.div
							.class("px-1.5 py-1.5 text-2xs font-semibold text-foreground-soft")
							.children(group.label),
						h.div
							.class(
								"divide-y divide-border-subtle border-t border-border-subtle bg-surface-faint",
							)
							.children(
								Arr.map(group.fields, (field) =>
									AttributeRow(h, rowContext, field.key, field.rawValue, field.label, {
										displayValue: field.value,
										plainKey: true,
									}),
								),
							),
					),
				),
			),
		)
	)
}

/**
 * The AI attributes block, the raw table, and `maple_*` keys lifted into a collapsed "Maple internal" table.
 */
export const AttributesSection = (h: H, context: RowContext, options: TableOptions) => {
	const { groups, rest } = splitGenAiAttributes({ ...options.attributes })
	const matchedGenAi = filterGenAiGroups(groups, context.model.search)
	// `maple.redacted.keys` is drawn as the rows it names, each key not sent with a value.
	const removed = removedKeysOf(options.attributes)
	const entries = [
		...Arr.filter(
			Rec.toEntries(rest),
			([key]) => key !== REDACTED_KEYS_ATTRIBUTE && !removed.includes(key),
		),
		...Arr.map(removed, (key) => [key, ""] as const),
	]
	const removedContext = { ...context, removedKeys: new Set(removed) }
	const standard = Rec.fromEntries(Arr.filter(entries, ([key]) => !Str.startsWith("maple_")(key)))
	const internal = Rec.fromEntries(Arr.filter(entries, ([key]) => Str.startsWith("maple_")(key)))
	const internalCount = Rec.keys(internal).length
	const hasStandard = Rec.keys(standard).length > 0
	const showRawTable = hasStandard || groups.length === 0
	const showGenAiNoMatches = !hasStandard && groups.length > 0 && matchedGenAi.length === 0
	return h.div.class("space-y-2").children(
		GenAiSection(h, removedContext, options.section, matchedGenAi),
		showGenAiNoMatches && NoMatches(h, options.title, context.model.search),
		showRawTable && AttributesTable(h, removedContext, { ...options, attributes: standard }),
		internalCount > 0 &&
			Collapsible(h, context.model, {
				key: `${options.section}:internal`,
				defaultOpen: false,
				triggerClassName:
					"flex items-center gap-1 text-3xs text-muted-foreground hover:text-foreground active:text-foreground group",
				trigger: [
					Icon(h, "ChevronRightIcon", {
						size: 10,
						className: "transition-transform group-data-[panel-open]:rotate-90",
					}),
					"Maple internal (",
					String(internalCount),
					")",
				],
				panel: () =>
					h.div.class("mt-1").children(
						AttributesTable(h, removedContext, {
							attributes: internal,
							title: "Maple internal",
							section: `${options.section}-internal`,
							isGrouped: false,
						}),
					),
			}),
	)
}

export type PanelInputs = Readonly<{
	logAttributes: Readonly<Record<string, string>>
	resourceAttributes: Readonly<Record<string, string>>
	/** Every attribute row grows "Filter" / "Exclude" hover actions. */
	canFilter: boolean
	/** The log section's heading (apps/local-ui says "Log attributes"). */
	logTitle?: string | undefined
	/** The dashboard renders commit SHAs as commit links; apps/local-ui shows them as text. */
	hasCommitShaValues?: boolean | undefined
}>

const SectionOf = (
	h: H,
	model: AttributesPanelModel,
	inputs: PanelInputs,
	source: AttributeSource,
	title: string,
) =>
	AttributesSection(
		h,
		{
			model,
			source,
			canFilter: inputs.canFilter,
			idPrefix: source,
			hasCommitShaValues: inputs.hasCommitShaValues,
		},
		{
			attributes: source === "log" ? inputs.logAttributes : inputs.resourceAttributes,
			title,
			section: source,
			isGrouped: true,
		},
	)

/** The log attributes panel: the search box, then the log and resource attribute sections. */
export const AttributesPanelView = (h: H, model: AttributesPanelModel, inputs: PanelInputs) =>
	h.div.class("space-y-3").children(
		(Rec.keys(inputs.logAttributes).length > 0 || Rec.keys(inputs.resourceAttributes).length > 0) &&
			SearchInput(h, {
				id: `${model.id}-search`,
				size: "sm",
				placeholder: "Search attributes…",
				value: model.search,
				onInput: (text) => AttributesPanelMessage.ChangedSearch({ text }),
				onClear: AttributesPanelMessage.ChangedSearch({ text: "" }),
			}),
		SectionOf(h, model, inputs, "log", inputs.logTitle ?? "Log Attributes"),
		SectionOf(h, model, inputs, "resource", "Resource attributes"),
	)
