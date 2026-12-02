// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The thresholds: a colour, a value and a remove button per line, then "+ Add threshold". */
import { Button } from "@maple/views/kit/Button"
import { ColorPicker } from "@maple/views/kit/ColorPicker"
import { Field, FieldGroupLabel } from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Input } from "@maple/views/kit/Input"
import { HStack, VStack } from "@maple/views/kit/Stack"
import type { FieldState } from "@maple/views/ui/field"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr, String as Str } from "effect"
import type { EditorState } from "../../../../page/dashboards/widget/editor-state"
import type { EditorH } from "./editor"
import { WidgetEditorMessage as Msg } from "./messages"
import { DEFAULT_THRESHOLD_COLOR } from "./update-edits"

const IDLE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
}

export const thresholds = (h: EditorH, state: EditorState) =>
	Field(h, { className: "items-stretch gap-1.5", state: IDLE }).children(
		FieldGroupLabel(h, { isEyebrow: true }).children("Thresholds"),
		VStack(h, { gap: "1.5" }).children(
			...Arr.map(state.thresholds, (threshold, index) =>
				HStack(h, { gap: "1.5" }).children(
					ColorPicker(h, {
						id: `widget-editor-threshold-${index}-color`,
						value: Str.startsWith("#")(threshold.color)
							? threshold.color
							: DEFAULT_THRESHOLD_COLOR,
						label: "Threshold color",
						onInput: (color) => Msg.ChangedThresholdColor({ index, color }),
					}),
					Input(h, { id: `widget-editor-threshold-${index}`, type: "number", className: "h-8" })
						.value(String(threshold.value))
						.on("input", ({ value }) => Msg.ChangedThresholdValue({ index, value })),
					IconButton(
						h,
						{
							variant: "outline",
							size: "icon",
							label: "Remove threshold",
							className: typographyClass({ tone: "muted", hoverTone: "foreground" }),
						},
						[Icon(h, "XmarkIcon")],
					).on("click", Msg.ClickedRemoveThreshold({ index })),
				),
			),
			Button(h, { variant: "dashed" }, ["+ Add threshold"]).on("click", Msg.ClickedAddThreshold()),
		),
	)
