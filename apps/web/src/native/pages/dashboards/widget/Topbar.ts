// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The editor's top bar actions, Cancel and Apply, once the widget is open. */
import * as Policy from "@maple/domain/policy"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { HStack } from "@maple/views/kit/Stack"
import { Schema } from "effect"
import { GatedControl } from "../../../kit/GatedControl"

export const WidgetTopbarProps = Schema.Struct({
	grants: Schema.Array(Policy.PermissionName),
	/** What Apply needs: `dashboards:edit`, or `query:sql` once the Raw SQL changed. */
	permission: Policy.PermissionName,
	isSaving: Schema.Boolean,
	canApply: Schema.Boolean,
})
export type WidgetTopbarProps = typeof WidgetTopbarProps.Type

export const WidgetTopbarEvents = UiSchema.TaggedEnum({ ClickedCancel: {}, ClickedApply: {} })
export type WidgetTopbarEvents = typeof WidgetTopbarEvents.Type

const Msg = WidgetTopbarEvents

const WidgetTopbarDef = Html.component({
	name: "DashboardWidgetTopbar",
	props: WidgetTopbarProps,
	model: Schema.Struct({}),
	message: WidgetTopbarEvents,
	events: WidgetTopbarEvents,
})

export const WidgetTopbar = WidgetTopbarDef.make({
	init: ($) => $.set({}),
	update: {
		ClickedCancel: ($) => $.emit(Msg.ClickedCancel()),
		ClickedApply: ($) => $.emit(Msg.ClickedApply()),
	},
	view: (h) => {
		const props = h.props
		return HStack(h, { gap: "2" }).children(
			Button(h, { variant: "outline", size: "sm", isDisabled: props.isSaving }, ["Cancel"]).on(
				"click",
				Msg.ClickedCancel(),
			),
			GatedControl(h, props, props.permission, (isLocked) =>
				Button(
					h,
					{ size: "sm", isLoading: props.isSaving, isDisabled: !props.canApply || isLocked },
					["Apply"],
				).on("click", Msg.ClickedApply()),
			),
		)
	},
})
