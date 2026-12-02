// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * A push source's rules (Effect UI), as `page/sources/kit/rules-view`: signals, rate limit, expiry
 * and resource attributes. The caller holds the draft (`page/sources/kit/rules`' `Model`) and folds
 * its edits with the helpers below.
 */
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { CheckboxCard } from "@maple/views/kit/ControlCard"
import { Field, FieldDescription, FieldLabel } from "@maple/views/kit/Field"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Input } from "@maple/views/kit/Input"
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@maple/views/kit/InputGroup"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { ToggleGroup } from "@maple/views/kit/ToggleGroup"
import { Typography } from "@maple/views/kit/Typography"
import type { FieldIds, FieldState } from "@maple/views/ui/field.helpers"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import type { SourceSignal } from "@maple/primitives"
import { Array as Arr } from "effect"
import {
	type AttributeDraft,
	expiryChoicesOf,
	MAX_ATTRIBUTES,
	MAX_RATE_LIMIT_RPS,
	type Model as RulesModel,
	modeGroupLabel,
	rulesOutcome,
} from "../../../page/sources/kit/rules"
import { MODE_LABELS, SIGNALS } from "../../../page/sources/kit/shared"
import { RelativeTime } from "../../kit/RelativeTime"

export type RulesEditorOptions<M> = Readonly<{
	model: RulesModel
	/** Prefix for control ids, unique on the page. */
	idPrefix: string
	/** The page clock for an existing source's "Expires in" hint; `null` when there is none. */
	clock: Readonly<{ nowMs: number; timeZone: string }> | null
	onToggleSignal: (signal: SourceSignal) => M
	onRateLimit: (value: string) => M
	onAttribute: (rowId: string, field: "key" | "value", value: string) => M
	onMode: (rowId: string, value: string) => M
	onRemoveAttribute: (rowId: string) => M
	onAddAttribute: M
	onExpiry: (value: string) => M
	/** An arrow key in a toggle group: the caller focuses item `index` of the group `label`. */
	onArrow: (label: string, index: number) => M
}>

/** A field outside a form: never dirty, touched or focused in a capture. */
const STATIC: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
}

const idsOf = (prefix: string, name: string): FieldIds => ({
	control: `${prefix}-${name}`,
	label: `${prefix}-${name}-label`,
	error: `${prefix}-${name}-error`,
	description: `${prefix}-${name}-description`,
})

/** A single-pick toggle group whose pressed value comes from the draft. */
const Pick = <M>(
	h: Html.H<M>,
	options: RulesEditorOptions<M>,
	group: Readonly<{
		label: string
		values: ReadonlyArray<string>
		selected: string
		onPick: (value: string) => M
		items: ReadonlyArray<Readonly<{ value: string; label: string; className?: string }>>
		className?: string
	}>,
) =>
	ToggleGroup(h, {
		label: group.label,
		values: [group.selected],
		highlightedIndex: Math.max(0, group.values.indexOf(group.selected)),
		onClick: (value) => group.onPick(value),
		onArrow: (index) => options.onArrow(group.label, index),
		variant: "outline",
		size: "sm",
		className: group.className,
		items: group.items,
	})

const SignalCard = <M>(h: Html.H<M>, options: RulesEditorOptions<M>, signal: (typeof SIGNALS)[number]) => {
	const isChecked = options.model.signals.includes(signal.value)
	const inputId = `${options.idPrefix}-signal-${signal.value}`
	return CheckboxCard(
		h,
		{
			checkbox: {
				id: `${inputId}-root`,
				inputId,
				isChecked,
				onToggle: options.onToggleSignal(signal.value),
			},
			tone: "primary",
		},
		[
			VStack(h, { gap: "0.5", as: "span" }).children(
				h.span.class(cn("text-sm", !isChecked && "text-muted-foreground")).children(signal.label),
				Typography(h, { size: "2xs", tone: "muted", mono: true }).children(signal.hint),
			),
		],
	)
}

const AttributeRow = <M>(h: Html.H<M>, options: RulesEditorOptions<M>, attribute: AttributeDraft) => {
	const rowId = attribute.rowId
	const control = (field: "key" | "value", label: string, placeholder: string) =>
		Input(h, {
			id: `${options.idPrefix}-attr-${rowId}-${field}`,
			className: "w-full min-w-0 font-mono text-xs sm:w-auto sm:flex-1",
		})
			.attrs({ "aria-label": label, placeholder })
			.value(attribute[field])
			.on("input", ({ value }) => options.onAttribute(rowId, field, value))
	return HStack(h, { gap: "2", align: "center", wrap: true, className: "sm:flex-nowrap" })
		.key(rowId)
		.children(
			control("key", "Attribute key", "service.name"),
			control("value", "Attribute value", "value"),
			Pick(h, options, {
				label: modeGroupLabel(attribute),
				values: ["set", "default"],
				selected: attribute.mode,
				onPick: (value) => options.onMode(rowId, value),
				className: "w-44 shrink-0",
				items: [
					{ value: "set", label: MODE_LABELS.set, className: "flex-1" },
					{ value: "default", label: MODE_LABELS.default, className: "flex-1" },
				],
			}),
			IconButton(
				h,
				{
					label: "Remove attribute",
					className: typographyClass({
						tone: "muted",
						hoverTone: "foreground",
						className: "shrink-0",
					}),
				},
				[Icon(h, "XmarkIcon")],
			).on("click", options.onRemoveAttribute(rowId)),
		)
}

/** Editable key, value and mode rows, with the first validation problem inline. */
const AttributeRows = <M>(h: Html.H<M>, options: RulesEditorOptions<M>) => {
	const { attributeProblem } = rulesOutcome(options.model)
	return VStack(h, { gap: "2" }).children(
		...Arr.map(options.model.attributes, (attribute) => AttributeRow(h, options, attribute)),
		HStack(h, { gap: "3" }).children(
			Button(
				h,
				{
					variant: "ghost-primary",
					size: "sm",
					className: "-ml-2",
					isDisabled: options.model.attributes.length >= MAX_ATTRIBUTES,
				},
				[Icon(h, "PlusIcon").attr("data-icon", "inline-start"), "Add attribute"],
			).on("click", options.onAddAttribute),
			attributeProblem === null
				? null
				: Typography(h, { size: "xs", tone: "destructive" })
						.attr("role", "alert")
						.children(attributeProblem),
		),
	)
}

/** Signals, rate limit, expiry and resource attributes for a push source. */
export const RulesEditor = <M>(h: Html.H<M>, options: RulesEditorOptions<M>) => {
	const { model, idPrefix } = options
	const { rateLimitValid } = rulesOutcome(model)
	const existing = model.existing
	const choices = expiryChoicesOf(model)
	const signalsIds = idsOf(idPrefix, "signals")
	const rateIds = idsOf(idPrefix, "rate-limit")
	const expiryIds = idsOf(idPrefix, "expires")
	const attributeIds = idsOf(idPrefix, "attributes")
	return h.fieldset.class("flex min-w-0 flex-col gap-6").children(
		Field(h, { state: STATIC }).children(
			FieldLabel(h, { ids: signalsIds, state: STATIC }).children("Signals"),
			Grid(h, { sm: 2, gap: "2" }).children(
				...Arr.map(
					model.showsProfiles
						? SIGNALS
						: Arr.filter(SIGNALS, (signal) => signal.value !== "profiles"),
					(signal) => SignalCard(h, options, signal),
				),
			),
			FieldDescription(h, { ids: signalsIds, state: STATIC }).children(
				model.signals.length === 0
					? "Allow at least one signal."
					: "Anything else is rejected with a 403.",
			),
		),
		Field(h, { state: STATIC }).children(
			FieldLabel(h, { ids: rateIds, state: STATIC }).children("Rate limit"),
			InputGroup(h, { className: "w-44" }).children(
				InputGroupInput(h, {
					id: rateIds.control,
					controlClassName: typographyClass({ numeric: true }),
				})
					.attrs({ inputmode: "numeric", placeholder: "No limit" })
					.value(model.rateLimitText)
					.on("input", ({ value }) => options.onRateLimit(value)),
				InputGroupAddon(h, { align: "inline-end" }).children(InputGroupText(h).children("req/s")),
			),
			FieldDescription(h, { ids: rateIds, state: STATIC }).children(
				rateLimitValid
					? "Leave empty for no limit. Requests over the limit get a 429."
					: `Enter a whole number between 1 and ${MAX_RATE_LIMIT_RPS}, or leave it empty.`,
			),
		),
		Field(h, { state: STATIC }).children(
			FieldLabel(h, { ids: expiryIds, state: STATIC }).children("Expires"),
			Pick(h, options, {
				label: "Expires",
				values: Arr.map(choices, (choice) => choice.value),
				selected: model.expiry,
				onPick: options.onExpiry,
				items: Arr.map(choices, (choice) => ({ value: choice.value, label: choice.label })),
			}),
			existing !== null &&
				existing.expires_at !== null &&
				options.clock !== null &&
				model.expiry === "keep"
				? FieldDescription(h, { ids: expiryIds, state: STATIC }).children(
						existing.status === "expired" ? "Expired" : "Expires",
						" ",
						RelativeTime(h, { value: existing.expires_at, ...options.clock }),
						".",
					)
				: null,
		),
		Field(h, { state: STATIC }).children(
			FieldLabel(h, { ids: attributeIds, state: STATIC }).children("Resource attributes"),
			FieldDescription(h, { ids: attributeIds, state: STATIC }).children(
				"Written on everything this source sends.",
			),
			AttributeRows(h, options),
		),
	)
}
