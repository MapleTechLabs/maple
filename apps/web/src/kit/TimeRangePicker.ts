import { Command, Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { resolveRelativeRangeToWarehouse } from "@maple/query-client"
import { parseWarehouseDateTime, relativeRangeSeconds } from "@maple/query-client/datetime"
import { presetLabel } from "@maple/ui/lib/time-preset"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Combobox, ComboboxEvents } from "@maple/views/kit/Combobox"
import { ComboboxChipsInput, ComboboxListPopup } from "@maple/views/kit/ComboboxView"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { Popover, PopoverEvents, PopoverPortal, PopoverWithTrigger } from "@maple/views/kit/Popover"
import { isPopupMounted } from "@maple/views/kit/presence"
import { badgeVariants } from "@maple/views/kit/badge.styles"
import { kbdStyles } from "@maple/views/kit/kbd.styles"
import { Number as Num, Array as Arr, Clock, Effect, Option, Schema, String as Str } from "effect"
import {
	readEffectiveTimeZone,
	readSelectedTimeZone,
	SYSTEM_VALUE,
	writeSelectedTimeZone,
} from "../platform/time-zone"
import { LONG_RANGE_MAX_SECONDS } from "../route/session-time-range"
import { readToday } from "./custom-range"
import { LONG_RANGE_PRESET_VALUES } from "./time-controls"
import { isActivePreset, quickSelectOf } from "./time-range-picker"
import { formatUtcOffset, matchesZoneQuery, readZoneRows, ZoneRow } from "./timezone-zones"
import { CustomRange, CustomRangeEvents, CustomRangeSeed } from "./CustomRange"

// The header's time range popover (Effect UI), as `page/kit/time-range-picker`: the preset rail,
// quick select, a typed duration, the custom range tab and the timezone footer. It owns its open
// state; a picked range is its `PickedRange` event, which the page writes to its URL.

export const TimeRangePickerProps = Schema.Struct({
	/** The popover's id; the timezone list's is `<id>-timezone`. */
	id: Schema.String,
	label: Schema.String,
	selectedPreset: Schema.optional(Schema.String),
	presets: Schema.Array(Schema.String),
	/** The effective timezone for the footer (default UTC). */
	timeZone: Schema.optional(Schema.String),
	/** Only the page-level picker answers "D" and titles itself with it (default true). */
	hasHotkey: Schema.optional(Schema.Boolean),
	/** The window the custom tab opens on. */
	startTime: Schema.optional(Schema.String),
	endTime: Schema.optional(Schema.String),
	/** A wider pick is refused (`RejectedRange`). */
	maxRangeSeconds: Schema.optional(Schema.Number),
	/** Quick-select ranges shorter than this are not offered. */
	minRangeSeconds: Schema.optional(Schema.Number),
	/** False where only presets apply: no "Custom range…" (default true). */
	hasCustomRange: Schema.optional(Schema.Boolean),
	/** Opens at mount (Base UI's `defaultOpen`): read once. */
	initialOpen: Schema.optional(Schema.Boolean),
})
export type TimeRangePickerProps = typeof TimeRangePickerProps.Type

const UtcOffset = Schema.Struct({
	timeZone: Schema.String,
	label: Schema.String,
	isSystem: Schema.Boolean,
})

const TimeRangePickerModel = Schema.Struct({
	open: Schema.Boolean,
	/** The custom tab's seed while it is shown; `null` is the relative tab. */
	custom: Schema.NullOr(CustomRangeSeed),
	/** The shorthand input: the typed duration and whether Enter rejected it. */
	shorthand: Schema.String,
	isShorthandInvalid: Schema.Boolean,
	/** The footer's timezone preference, read each time it mounts (each open) and after a pick. */
	utcOffset: Schema.NullOr(UtcOffset),
	/** The timezone list's rows, their clocks frozen when the footer mounted. */
	zoneRows: Schema.Array(ZoneRow),
	zoneQuery: Schema.String,
})
type TimeRangePickerModel = typeof TimeRangePickerModel.Type

const TimeRangePickerMessage = UiSchema.TaggedEnum({
	ChangedOpen: { open: Schema.Boolean },
	ClickedPreset: { value: Schema.String },
	ChangedShorthand: { value: Schema.String },
	PressedShorthandEnter: {},
	ReadFooter: { utcOffset: UtcOffset, rows: Schema.Array(ZoneRow) },
	ResolvedUtcOffset: { utcOffset: UtcOffset },
	ChangedZoneQuery: { value: Schema.String },
	PickedZone: { value: Schema.String },
	ClickedCustomRange: {},
	ResolvedCustomToday: { seed: CustomRangeSeed },
	AppliedCustomRange: { startTime: Schema.String, endTime: Schema.String },
	CancelledCustomRange: {},
})
type TimeRangePickerMessage = typeof TimeRangePickerMessage.Type

/** The URL time fields a picked range writes: a preset clears the bounds, a custom range the preset. */
export const TimeSearchPatch = Schema.Struct({
	startTime: Schema.UndefinedOr(Schema.String),
	endTime: Schema.UndefinedOr(Schema.String),
	timePreset: Schema.UndefinedOr(Schema.String),
})
export type TimeSearchPatch = typeof TimeSearchPatch.Type

export const TimeRangePickerEvents = UiSchema.TaggedEnum({
	PickedRange: { patch: TimeSearchPatch },
	/** Wider than the page allows: the page shows the error toast. */
	RejectedRange: { maxRangeSeconds: Schema.Number },
})

/** The refused range's toast title: "This page supports a maximum range of N days". */
export const rejectedRangeTitle = (maxRangeSeconds: number): string =>
	`This page supports a maximum range of ${Num.round(Num.divideUnsafe(maxRangeSeconds, 86400), 0)} days`

/** The timezone preference now: the effective zone, its offset, and whether it is the system's. */
const readPreference = Effect.map(
	Effect.all([readEffectiveTimeZone, readSelectedTimeZone, Clock.currentTimeMillis]),
	([timeZone, selected, nowMs]) => ({
		timeZone,
		label: formatUtcOffset(timeZone, nowMs),
		isSystem: Option.isNone(selected),
	}),
)

/**
 * The footer mounted (the popover opened): the stored zone preference and its offset now, and the
 * zone list's rows, so every picker shows the app's zone whatever its page passed.
 */
export const MountTimeZoneFooter = Mount.make(
	"MountTimeZoneFooter",
	{ args: { timeZone: Schema.String } },
	() =>
		Effect.map(Effect.all([readPreference, readZoneRows]), ([utcOffset, rows]) =>
			TimeRangePickerMessage.ReadFooter({ utcOffset, rows }),
		),
)

/** A picked zone (System clears the preference): stored, then read back for the footer. */
export const SelectTimeZone = Command.make(
	"SelectTimeZone",
	{ args: { value: Schema.String } },
	({ value }) =>
		writeSelectedTimeZone(value === SYSTEM_VALUE ? Option.none() : Option.some(value)).pipe(
			Effect.andThen(readPreference),
			Effect.map((utcOffset) => TimeRangePickerMessage.ResolvedUtcOffset({ utcOffset })),
		),
)

/** "Custom range…": the tab opens on the shown window once the clock gave today. */
export const ResolveCustomToday = Command.make(
	"ResolveCustomRangeToday",
	{
		args: {
			startTime: Schema.NullOr(Schema.String),
			endTime: Schema.NullOr(Schema.String),
			timeZone: Schema.String,
		},
	},
	(seed) =>
		Effect.map(readToday(seed.timeZone), (days) =>
			TimeRangePickerMessage.ResolvedCustomToday({ seed: { ...seed, ...days } }),
		),
)

/** A duration (`2h`, `4d`, `2mo`) or `today`. */
const isValidShorthand = (value: string): boolean => resolveRelativeRangeToWarehouse(value, 0, "UTC") !== null

/** Whether the range fits; a relative value is sized by `relativeRangeSeconds` (a month is 30 days). */
const isWithin = (seconds: number | null, maxRangeSeconds: number | undefined): boolean =>
	maxRangeSeconds === undefined ||
	(seconds !== null && Number.isFinite(seconds) && seconds >= 0 && seconds <= maxRangeSeconds)

/** The page's maximum; every page on the long-range presets also caps at a year. */
const maxRangeOf = (props: TimeRangePickerProps): number | undefined =>
	props.maxRangeSeconds ??
	(Arr.makeEquivalence(Str.Equivalence)(props.presets, LONG_RANGE_PRESET_VALUES)
		? LONG_RANGE_MAX_SECONDS
		: undefined)

const LONG_LABELS = new Map([
	["3mo", "Last 3 months"],
	["6mo", "Last 6 months"],
])

/** Marks the page-level picker's trigger, the one "D" opens (the root's hotkey Subscription finds it). */
const HOTKEY_ATTRIBUTE = "data-time-range-hotkey"

const TimeRangePickerDef = Html.component({
	name: "TimeRangePicker",
	props: TimeRangePickerProps,
	model: TimeRangePickerModel,
	message: TimeRangePickerMessage,
	events: TimeRangePickerEvents,
})

type H = Html.H<TimeRangePickerMessage>

const PresetList = (h: H, props: TimeRangePickerProps) =>
	h.div.class("flex h-full flex-col py-2").children(
		Eyebrow(h, { as: "div", className: "px-3 pb-2" }, ["Presets"]),
		h.div.class("flex flex-col").children(
			Arr.map(props.presets, (value) => {
				const isActive = isActivePreset(props.selectedPreset, value)
				return h.button
					.key(value)
					.attrs({
						type: "button",
						class: cn(
							"relative flex h-7 items-center pl-3 pr-2 text-left text-xs outline-hidden focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
							"before:absolute before:inset-y-1 before:left-0 before:w-[2px] before:rounded-r-sm before:bg-transparent",
							"hover:bg-surface-sunken active:bg-surface-sunken",
							isActive && "text-foreground before:bg-primary",
							!isActive && "text-foreground-soft",
						),
					})
					.on("click", TimeRangePickerMessage.ClickedPreset({ value }))
					.children(
						h.span
							.class(cn("tabular-nums", isActive && "font-medium"))
							.children(LONG_LABELS.get(value) ?? presetLabel(value)),
					)
			}),
		),
		props.hasCustomRange === false
			? []
			: [
					h.div.class("mx-3 mt-1 h-px bg-border-subtle"),
					h.button
						.attrs({
							type: "button",
							class: "mt-1 flex h-7 items-center gap-2 pl-3 pr-2 text-left text-xs text-foreground-soft outline-hidden hover:bg-surface-sunken active:bg-surface-sunken hover:text-foreground active:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
						})
						.on("click", TimeRangePickerMessage.ClickedCustomRange())
						.children(
							Icon(h, "CalendarIcon", {
								size: 12,
								className: "shrink-0 text-muted-foreground",
							}),
							"Custom range…",
						),
				],
	)

const QuickSelect = (h: H, props: TimeRangePickerProps) =>
	h.div.class("space-y-2").children(
		Eyebrow(h, { as: "div" }, ["Quick select"]),
		h.div.class("grid grid-cols-4 gap-1.5").children(
			Arr.map(quickSelectOf(props), (value) =>
				h.button
					.key(value)
					.attrs({
						type: "button",
						class: "flex h-7 items-center justify-center rounded-md border border-border-subtle bg-surface-well font-mono text-2xs text-foreground-soft hover:border-border active:border-border hover:bg-surface-strong active:bg-surface-strong hover:text-foreground active:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
					})
					.on("click", TimeRangePickerMessage.ClickedPreset({ value }))
					.children(value),
			),
		),
	)

/** Type a duration, Enter applies it. */
const ShorthandInput = (h: H, model: TimeRangePickerModel) =>
	h.div.class("space-y-1.5").children(
		h.div
			.class(
				cn(
					"group flex h-9 items-center gap-2 rounded-md border bg-surface-well pl-3 pr-1.5",
					"focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/24",
					model.isShorthandInvalid
						? "border-destructive-a4"
						: "border-border-subtle hover:border-border active:border-border",
				),
			)
			.children(
				h.span.class("font-mono text-2xs text-foreground-subtle select-none").children("›"),
				h.input
					.attrs({
						placeholder: "Any duration, e.g. 90m",
						class: "flex-1 bg-transparent font-mono text-base sm:text-sm tracking-tight text-foreground placeholder:text-foreground-subtle outline-none",
						spellcheck: "false",
						autocomplete: "off",
					})
					.value(model.shorthand)
					.on("input", ({ value }) => TimeRangePickerMessage.ChangedShorthand({ value }))
					.on(
						"keydown",
						({ key }) =>
							key === "Enter" ? TimeRangePickerMessage.PressedShorthandEnter() : undefined,
						{
							preventDefault: true,
						},
					),
				h.kbd
					.attrs({
						class: cn(kbdStyles, model.shorthand.length === 0 && "hidden"),
						"data-slot": "kbd",
					})
					.children("↵"),
			),
		h.p
			.class(
				cn(
					"px-1 font-prose text-xs",
					model.isShorthandInvalid ? TONE_TEXT.crit : "text-muted-foreground",
				),
			)
			.children(
				model.isShorthandInvalid ? "Try 5m, 2h, 4d, 1w, 2mo, or today" : "Press Enter to apply",
			),
	)

const ZoneRowText = (h: H, row: ZoneRow) =>
	h.span
		.class("flex items-center gap-3")
		.children(
			h.span
				.class("min-w-0 flex-1 truncate")
				.children(
					row.value === SYSTEM_VALUE
						? [
								h.span.children("System"),
								h.span.class("text-foreground-subtle").children(` · ${row.zone}`),
							]
						: row.isPinned
							? [h.span.children(row.zone)]
							: [
									h.span.children(row.city),
									h.span.class("text-foreground-faint").children(` · ${row.region}`),
								],
				),
			h.span.class("shrink-0 text-2xs tabular-nums text-foreground-soft").children(row.clock),
			h.span
				.class("w-14 shrink-0 text-right text-3xs tabular-nums text-foreground-subtle")
				.children(row.offset),
		)

/**
 * The `zone · UTC±n` trigger and its searchable zone list. `fallbackZone` is what the page passed,
 * shown until the footer's mount read the stored preference.
 */
const TimezoneFooter = (h: H, model: TimeRangePickerModel, id: string, fallbackZone: string) => {
	const zonesId = `${id}-timezone`
	const triggerId = `${zonesId}-trigger`
	const anchorId = `${zonesId}-anchor`
	const timeZone = model.utcOffset?.timeZone ?? fallbackZone
	const matches = Arr.filter(model.zoneRows, (row) => matchesZoneQuery(row, model.zoneQuery))
	const byValue = new Map(Arr.map(matches, (row) => [row.value, row]))
	const items = Arr.map(matches, (row) => row.value)
	const selected = model.utcOffset?.isSystem === false ? model.utcOffset.timeZone : SYSTEM_VALUE
	return Combobox(h, {
		props: { id: zonesId, mode: "single", items, selected: [selected], isUnfiltered: true },
		onEmit: (event) =>
			ComboboxEvents.match(event, {
				ChangedValue: ({ value }) =>
					value === "" ? undefined : TimeRangePickerMessage.PickedZone({ value }),
				ChangedInput: ({ value }) => TimeRangePickerMessage.ChangedZoneQuery({ value }),
				ChangedSelection: () => undefined,
			}),
		view: (combobox) =>
			h.div
				.attrs({
					id: anchorId,
					class: "flex items-center justify-between gap-3 border-t border-border-subtle bg-surface-faint px-4 py-2",
				})
				.children(
					Eyebrow(h, {}, ["Timezone"]),
					combobox
						.pickerTrigger(h.button)
						.attrs({
							"aria-label": "Timezone",
							class: cn(
								"-mr-1.5 inline-flex h-6 min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5",
								"text-2xs tracking-tight outline-none",
								"hover:bg-surface-strong active:bg-surface-strong focus-visible:ring-2 focus-visible:ring-ring data-popup-open:bg-surface-strong",
							),
							"data-slot": "combobox-trigger",
							tabindex: "0",
							type: "button",
						})
						.children(
							Icon(h, "GlobeIcon", { className: "size-3 shrink-0 text-foreground-subtle" }),
							h.span.class("truncate font-mono text-foreground-soft").children(timeZone),
							h.span
								.key(`utc-offset-${fallbackZone}`)
								.class("shrink-0 font-mono text-foreground-subtle")
								.onMount(MountTimeZoneFooter({ timeZone: fallbackZone }))
								.children(model.utcOffset?.label ?? ""),
							model.utcOffset?.isSystem !== false &&
								h.span
									.attrs({
										class: cn(badgeVariants({ variant: "tag", className: "shrink-0" })),
										"data-slot": "badge",
									})
									.children("System"),
							Icon(h, "ChevronDownIcon", {
								size: 12,
								className: "shrink-0 text-muted-foreground",
							}),
						),
					isPopupMounted(combobox.phase)
						? ComboboxListPopup(h, combobox, {
								slot: "combobox",
								items,
								isPrefiltered: true,
								emptyText: "No time zones match",
								anchorSelector: `#${triggerId}`,
								positionSelector: `#${anchorId}`,
								className: "w-(--anchor-width)",
								nestedIn: id,
								listClassName: "max-h-80 overflow-y-auto p-1.5 scroll-py-1.5",
								// The zones group follows the pinned one: its first row draws a top rule.
								itemClassName: (value) =>
									cn(
										"min-h-7 text-xs",
										byValue.get(value)?.startsGroup === true &&
											"mt-1 border-t border-border-subtle pt-1",
									),
								renderItem: (value) => {
									const row = byValue.get(value)
									return row === undefined ? [value] : [ZoneRowText(h, row)]
								},
								trigger: {
									returnFocusId: triggerId,
									header: h.div
										.class("flex items-center gap-2 border-b border-border-subtle px-3")
										.children(
											Icon(h, "GlobeIcon", {
												className: "size-3.5 shrink-0 text-foreground-subtle",
											}),
											combobox
												.input(
													ComboboxChipsInput(h, {
														size: "sm",
														className: "h-9 w-full ps-0 text-base sm:text-xs",
													}),
													{
														slot: "combobox-chips-input",
														placeholder: "City, offset, or the time there now…",
														showsQuery: true,
													},
												)
												.attrs({ autofocus: "" }),
										),
								},
							})
						: null,
				),
	})
}

/** A picked preset or typed shorthand: refused past the page's maximum (its seconds), else `null`. */
const refusedMaximum = (props: TimeRangePickerProps, value: string): number | null => {
	const maxRangeSeconds = maxRangeOf(props)
	return maxRangeSeconds !== undefined && !isWithin(relativeRangeSeconds(value), maxRangeSeconds)
		? maxRangeSeconds
		: null
}

const presetPatch = (value: string): TimeSearchPatch => ({
	startTime: undefined,
	endTime: undefined,
	timePreset: value,
})

export const TimeRangePicker = TimeRangePickerDef.make({
	init: ($) => ({
		open: $.props.initialOpen === true,
		custom: null,
		shorthand: "",
		isShorthandInvalid: false,
		utcOffset: null,
		zoneRows: [],
		zoneQuery: "",
	}),
	update: {
		// Closing drops the custom tab and the typed search, as the popover's content unmounts.
		ChangedOpen: ($, { open }) =>
			open ? $.evolve({ open }) : $.evolve({ open, custom: null, zoneQuery: "" }),
		ClickedPreset: ($, { value }) => {
			const refused = refusedMaximum($.props, value)
			return refused === null
				? $.evolve({ open: false }).emit(
						TimeRangePickerEvents.PickedRange({ patch: presetPatch(value) }),
					)
				: $.emit(TimeRangePickerEvents.RejectedRange({ maxRangeSeconds: refused }))
		},
		ChangedShorthand: ($, { value }) => $.evolve({ shorthand: value, isShorthandInvalid: false }),
		PressedShorthandEnter: ($) => {
			if (!isValidShorthand($.model.shorthand)) return $.evolve({ isShorthandInvalid: true })
			const value = Str.toLowerCase($.model.shorthand)
			const refused = refusedMaximum($.props, value)
			const cleared = { shorthand: "", isShorthandInvalid: false }
			return refused === null
				? $.evolve({ ...cleared, open: false }).emit(
						TimeRangePickerEvents.PickedRange({ patch: presetPatch(value) }),
					)
				: $.evolve(cleared).emit(TimeRangePickerEvents.RejectedRange({ maxRangeSeconds: refused }))
		},
		ReadFooter: ($, { utcOffset, rows }) => $.evolve({ utcOffset, zoneRows: rows }),
		ResolvedUtcOffset: ($, { utcOffset }) => $.evolve({ utcOffset }),
		ChangedZoneQuery: ($, { value }) => $.evolve({ zoneQuery: value }),
		PickedZone: ($, { value }) => $.evolve({ zoneQuery: "" }).run(SelectTimeZone.make({ value })),
		ClickedCustomRange: ($) =>
			$.run(
				ResolveCustomToday.make({
					startTime: $.props.startTime ?? null,
					endTime: $.props.endTime ?? null,
					timeZone: $.props.timeZone ?? "UTC",
				}),
			),
		ResolvedCustomToday: ($, { seed }) => $.evolve({ custom: seed }),
		AppliedCustomRange: ($, { startTime, endTime }) => {
			const maxRangeSeconds = maxRangeOf($.props)
			return isWithin(
				Num.divideUnsafe(
					Num.subtract(parseWarehouseDateTime(endTime), parseWarehouseDateTime(startTime)),
					1000,
				),
				maxRangeSeconds,
			)
				? $.evolve({ open: false, custom: null }).emit(
						TimeRangePickerEvents.PickedRange({
							patch: { startTime, endTime, timePreset: undefined },
						}),
					)
				: $.emit(TimeRangePickerEvents.RejectedRange({ maxRangeSeconds: maxRangeSeconds ?? 0 }))
		},
		CancelledCustomRange: ($) => $.evolve({ custom: null }),
	},
	view: (h, model) => {
		const props = h.props
		const custom = model.custom
		return Popover(h, {
			props: { id: props.id, open: model.open, align: "end" },
			onEmit: (event) =>
				PopoverEvents.match(event, {
					RequestedOpen: () => TimeRangePickerMessage.ChangedOpen({ open: true }),
					RequestedClose: () => TimeRangePickerMessage.ChangedOpen({ open: false }),
				}),
			view: (popover) =>
				h.div.class("contents").children(
					PopoverWithTrigger(
						h,
						popover,
						popover
							.trigger(
								Button(
									h,
									{
										variant: "outline",
										size: "sm",
										className: "gap-2",
										slot: "popover-trigger",
									},
									[Icon(h, "ClockIcon"), h.span.children(props.label)],
								),
							)
							.attrs(
								props.hasHotkey === false
									? {}
									: { title: "Time range (D)", [HOTKEY_ATTRIBUTE]: "" },
							),
						PopoverPortal(h, popover, {
							className:
								custom !== null
									? "w-auto max-w-[calc(100vw-1.5rem)] p-4"
									: "w-[520px] max-w-[calc(100vw-1.5rem)] p-0",
						}).children(
							custom !== null
								? CustomRange(h, {
										key: `${custom.startTime ?? ""}|${custom.endTime ?? ""}|${custom.timeZone}`,
										props: { initialSeed: custom },
										onEmit: (event) =>
											CustomRangeEvents.match(event, {
												AppliedRange: (range) =>
													TimeRangePickerMessage.AppliedCustomRange(range),
												CancelledRange: () =>
													TimeRangePickerMessage.CancelledCustomRange(),
											}),
									})
								: h.div
										.class("flex flex-col")
										.children(
											h.div
												.class("flex flex-col sm:flex-row sm:items-stretch")
												.children(
													h.div
														.class(
															"w-full shrink-0 border-b border-border-subtle sm:w-44 sm:border-r sm:border-b-0",
														)
														.children(PresetList(h, props)),
													h.div
														.class("min-w-0 flex-1 space-y-5 p-4")
														.children(
															ShorthandInput(h, model),
															QuickSelect(h, props),
														),
												),
											TimezoneFooter(h, model, props.id, props.timeZone ?? "UTC"),
										),
						),
					),
				),
		})
	},
})
