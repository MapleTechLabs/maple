import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { hasRedaction, wholeRedaction } from "@maple/domain/attribute-redaction"
import { Option, String as Str } from "effect"
import { prettyJson, tryParseJson } from "../../lib/display-text"
import { badgeVariants } from "../badge.styles"
import { CopyButtonView } from "../CopyButton"
import { Icon } from "../Icon"
import { CappedCode } from "../logs/LogMessage"
import { RedactedChip, RedactedText, RemovedChip } from "../RedactedValue"
import {
	type AttributeSource,
	AttributesPanelMessage,
	type AttributesPanelModel,
	copyStatusOf,
	isOpen,
} from "./AttributesPanelMessage"

// An attribute row (Effect UI), as `../../ui/attributes/attribute-row` draws it: a copyable or
// selectable value and collapsible JSON, against an AttributesPanel Model.

type H = Html.H<AttributesPanelMessage>

/** Inline text that copies itself, tinted by the copy's outcome; the caller adds the text. */
export const CopyableValue = (
	h: H,
	model: AttributesPanelModel,
	options: Readonly<{
		id: string
		value: string
		label?: string | undefined
		className?: string | undefined
	}>,
) => {
	const status = copyStatusOf(model, options.id)
	return h.button
		.attrs({
			type: "button",
			"aria-label": `Copy ${options.label ?? "value"}`,
			class: cn(
				"-mx-0.5 cursor-pointer rounded-sm px-0.5 text-left",
				status === "idle" && "hover:bg-surface-sunken active:bg-surface-sunken",
				status === "copied" && "bg-severity-info-a3",
				status === "error" && "bg-severity-error-a3",
				options.className,
			),
			title: "Click to copy",
		})
		.on("click", AttributesPanelMessage.ClickedCopy({ copyId: options.id, text: options.value }))
}

const SELECTABLE_COPY_CLASS =
	"-my-1 ml-1 size-5 shrink-0 align-middle opacity-0 transition-opacity group-hover/sel:opacity-100 group-hover/attr:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100 sm:size-5"

/** Selectable text with a trailing copy button for the whole value. */
const SelectableValue = <const C extends View.Children<AttributesPanelMessage>>(
	h: H,
	model: AttributesPanelModel,
	options: Readonly<{ id: string; value: string; label: string; textClassName?: string | undefined }>,
	children: C,
) =>
	h.span.class("group/sel").children(
		h.span.class(cn("select-text", options.textClassName)).children(children),
		CopyButtonView(h, {
			status: copyStatusOf(model, options.id),
			label: options.label,
			iconSize: 10,
			className: SELECTABLE_COPY_CLASS,
		}).on("click", AttributesPanelMessage.ClickedCopy({ copyId: options.id, text: options.value })),
	)

const JSON_COPY_CLASS =
	"absolute top-1 right-1 border-border-subtle bg-surface-float opacity-0 backdrop-blur-sm transition-opacity focus-visible:opacity-100 group-hover/json:opacity-100 pointer-coarse:opacity-100"

/** `CollapsibleJsonValue`: an 80-char preview that expands into highlighted, copyable JSON. */
const JsonValue = (h: H, model: AttributesPanelModel, id: string, value: string) => {
	const isExpanded = isOpen(model, `json:${id}`, false)
	const preview = value.length > 80 ? Str.slice(0, 80)(value) + "…" : value
	return h.div.class("min-w-0").children(
		h.button
			.attrs({
				type: "button",
				class: "flex items-start gap-1 w-full text-left font-mono text-xs break-all cursor-pointer hover:bg-surface-sunken active:bg-surface-sunken rounded-sm px-0.5 -mx-0.5",
				title: isExpanded ? "Collapse" : "Expand JSON",
			})
			.on("click", AttributesPanelMessage.ToggledCollapsible({ key: `json:${id}`, defaultOpen: false }))
			.children(
				Icon(h, "ChevronRightIcon", {
					size: 12,
					className: cn("shrink-0 mt-0.5 transition-transform", isExpanded && "rotate-90"),
				}),
				isExpanded
					? h.span.class("text-muted-foreground").children("JSON")
					: h.span.children(preview),
			),
		isExpanded &&
			h.div
				.class("group/json relative mt-1 overflow-hidden rounded-md border bg-surface-sunken")
				.children(
					h.div.class("max-h-64 overflow-auto p-2").children(
						// Re-indented only once expanded: a collapsed row shows an 80-character preview.
						CappedCode(
							h,
							Option.getOrElse(prettyJson(value), () => value),
							"text-xs leading-relaxed",
						),
					),
					CopyButtonView(h, {
						status: copyStatusOf(model, `json:${id}`),
						label: "JSON",
						iconSize: 10,
						className: JSON_COPY_CLASS,
					}).on("click", AttributesPanelMessage.ClickedCopy({ copyId: `json:${id}`, text: value })),
				),
	)
}

const COMMIT_SHA_KEYS = new Set(["vcs.ref.head.revision"])
const FULL_SHA = /^[0-9a-f]{40}$/i
const COMMIT_SHA_CLASS =
	"-mx-0.5 cursor-pointer break-all rounded-sm px-0.5 hover:bg-surface-sunken active:bg-surface-sunken"

/** A commit SHA value as a commit link. TODO(commit-card): the hover card itself. */
const CommitShaValue = (h: H, id: string, value: string) =>
	h.button
		.attrs(
			FULL_SHA.test(value)
				? {
						type: "button",
						class: COMMIT_SHA_CLASS,
						"data-slot": "hover-card-trigger",
						id: `${id}-sha`,
					}
				: { type: "button", class: cn("cursor-pointer", COMMIT_SHA_CLASS) },
		)
		.on("click", AttributesPanelMessage.ClickedCopy({ copyId: `sha:${id}`, text: value }))
		.children(value)

/** The per-row hover verb: the `tag` badge as a button; chain `.on("click", message)`. */
export const AttributeFilterAction = <M>(h: Html.H<M>, options: Readonly<{ label: string; text: string }>) =>
	h.button
		.attrs({
			type: "button",
			"aria-label": options.label,
			title: options.label,
			class: cn(badgeVariants({ variant: "tag", className: "bg-transparent font-sans" })),
			"data-slot": "badge",
		})
		.children(options.text)

export type RowContext = Readonly<{
	model: AttributesPanelModel
	source: AttributeSource
	canFilter: boolean
	idPrefix: string
	/** Renders commit SHAs as commit links; apps/local-ui has none (default true). */
	hasCommitShaValues?: boolean | undefined
	/** Keys `maple.redacted.keys` names: they arrived without a value. */
	removedKeys?: ReadonlySet<string> | undefined
}>

const FILTER_ACTIONS_CLASS =
	"ml-2 inline-flex items-center gap-1 align-middle opacity-0 transition-opacity group-hover/attr:opacity-100 group-focus-within/attr:opacity-100 pointer-coarse:opacity-100"

export type AttributeRowOptions = Readonly<{
	displayValue?: string | undefined
	plainKey?: boolean | undefined
}>

/** The key (copyable) and its value (JSON, commit SHA or selectable text), plus filters. */
export const AttributeRow = (
	h: H,
	context: RowContext,
	attrKey: string,
	value: string,
	displayKey?: string,
	options?: AttributeRowOptions,
) => {
	const { model, source } = context
	const id = `${context.idPrefix}:${attrKey}`
	const parsed = tryParseJson(value)
	const isRemoved = context.removedKeys?.has(attrKey) === true
	// A hidden value is a chip, never text to filter by; a URL keeps its visible parts.
	const hidden = isRemoved ? Option.none() : wholeRedaction(value)
	const isFilterable = context.canFilter && Option.isNone(parsed) && !isRemoved && Option.isNone(hidden)
	const filter = (negated: boolean) =>
		AttributeFilterAction(h, {
			label: `${negated ? "Exclude" : "Filter by"} ${attrKey} = ${value}`,
			text: negated ? "Exclude" : "Filter",
		}).on("click", AttributesPanelMessage.ClickedFilter({ source, key: attrKey, value, negated }))
	const visibleValue = options?.displayValue ?? value
	const valueView = isRemoved
		? RemovedChip(h)
		: Option.isSome(hidden)
			? RedactedChip(h, hidden.value.kind)
			: Option.isSome(parsed)
				? JsonValue(h, model, id, value)
				: COMMIT_SHA_KEYS.has(attrKey) && context.hasCommitShaValues !== false && !hasRedaction(value)
					? CommitShaValue(h, id, value)
					: SelectableValue(
							h,
							model,
							{
								id: `value:${id}`,
								value,
								label: attrKey,
								// A 4KB db.statement scrolls in place instead of pushing every other attribute away.
								textClassName:
									visibleValue.length > 400 ? "block max-h-48 overflow-y-auto" : undefined,
							},
							visibleValue === ""
								? [h.span.class("text-muted-foreground").children('""')]
								: hasRedaction(visibleValue)
									? RedactedText(h, visibleValue)
									: [visibleValue],
						)
	return h.div
		.key(attrKey)
		.class(
			"group/attr grid grid-cols-[minmax(7rem,38%)_1fr] items-start gap-x-3 px-2 py-1 hover:bg-surface-sunken active:bg-surface-sunken",
		)
		.children(
			CopyableValue(h, model, {
				id: `key:${id}`,
				value: attrKey,
				label: "attribute key",
				className: cn(
					"text-2xs leading-relaxed text-muted-foreground break-words",
					options?.plainKey === true ? "font-sans" : "font-mono",
				),
			}).children(displayKey ?? attrKey),
			h.div
				.class("min-w-0 font-mono text-2xs leading-relaxed text-foreground break-all")
				.children(
					valueView,
					isFilterable && h.span.class(FILTER_ACTIONS_CLASS).children(filter(false), filter(true)),
				),
		)
}
