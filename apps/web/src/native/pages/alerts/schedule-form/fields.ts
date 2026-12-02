// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The schedule form's sections: its name, its zone and its layers. */
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Combobox } from "@maple/views/kit/Combobox"
import { ComboboxView } from "@maple/views/kit/ComboboxView"
import { Icon } from "@maple/views/kit/Icon"
import { Label } from "@maple/views/kit/Label"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Textarea } from "@maple/views/kit/Textarea"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"
import {
	descriptionError,
	type Form,
	MAX_ONCALL_LAYERS,
	nameError,
	zoneError,
} from "../../../../page/alerts/shared/schedule-draft"
import { FormSection } from "../../../kit/FormSection"
import { ZONE_PICKER_ID } from "./def"
import { type LayerContext, LayerBlock } from "./layer"
import { FieldLabel, Shown, TextInput } from "./inputs"
import { ScheduleFormMessage as Msg } from "./messages"

type H = Html.H<Msg>

export const NameSection = (h: H, form: Form, isShowingErrors: boolean) =>
	FormSection(h, { title: "Name" }, [
		TextInput(h, {
			id: "schedule-name",
			label: "Name",
			isLabelHidden: true,
			value: form.name,
			placeholder: "Checkout primary",
			onInput: (value) => Msg.ChangedName({ value }),
		}),
		Shown(h, isShowingErrors, nameError(form.name)),
		VStack(h, { gap: "1.5" }).children(
			FieldLabel(h, "schedule-description", "Description (optional)"),
			Textarea(h, { id: "schedule-description" })
				.attrs({ rows: "2", placeholder: "Who is on this rotation and how to swap a shift" })
				.value(form.description)
				.on("input", ({ value }) => Msg.ChangedDescription({ value })),
		),
		Shown(h, isShowingErrors, descriptionError(form.description)),
	])

/** The schedule's zone: a searchable list of every IANA zone, the viewer's own first by default. */
export const ZoneSection = (
	h: H,
	options: Readonly<{ timeZone: string; items: ReadonlyArray<string>; isShowingErrors: boolean }>,
) =>
	FormSection(h, { title: "Time zone", hint: "Handoffs and restrictions read in it" }, [
		VStack(h, { gap: "1.5", className: "max-w-sm" }).children(
			Label(h, { className: "sr-only" }).attr("for", `${ZONE_PICKER_ID}-input`).children("Time zone"),
			Combobox(h, {
				key: ZONE_PICKER_ID,
				props: {
					id: ZONE_PICKER_ID,
					mode: "single",
					items: options.items,
					selected: [options.timeZone],
					highlightsSelected: true,
				},
				onEmit: (event) =>
					event._tag === "ChangedValue" ? Msg.PickedZone({ zone: event.value }) : undefined,
				view: (combobox) => {
					const parts = ComboboxView(h, combobox, {
						items: options.items,
						ariaLabel: "Time zone",
						placeholder: "Search time zones…",
						emptyText: "No time zones match",
						startAddon: Icon(h, "GlobeIcon"),
						className: "w-full",
					})
					return h.div.class("contents").children(parts.field, parts.rest)
				},
			}),
		),
		Shown(h, options.isShowingErrors, zoneError(options.timeZone)),
	])

export const LayersSection = (h: H, form: Form, ctx: LayerContext) =>
	FormSection(h, { title: "Layers", hint: "Later layers sit on top where they have someone on call" }, [
		// Top layer first, so "up" reads as "wins over the layer below".
		...Arr.reverse(Arr.map(form.layers, (layer, index) => LayerBlock(h, ctx, layer, index))),
		Shown(
			h,
			ctx.isShowingErrors,
			form.layers.length === 0 ? Option.some("Add at least one layer") : Option.none(),
		),
		HStack(h, { gap: "3" }).children(
			Button(
				h,
				{ variant: "outline", size: "sm", isDisabled: form.layers.length >= MAX_ONCALL_LAYERS },
				[Icon(h, "PlusIcon"), "Add layer"],
			).on("click", Msg.ClickedAddLayer()),
			Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
				`${form.layers.length} of ${MAX_ONCALL_LAYERS}`,
			),
		),
	])
