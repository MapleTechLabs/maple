// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { type ToolId, toolMark } from "../../page/kit/tool-marks"

/** How a setup is done (Helm, Terraform, CloudShell...), as `page/kit/method-picker`: one tool picked, each with its mark. */
export const MethodPicker = <T extends ToolId, M>(
	h: Html.H<M>,
	config: Readonly<{
		/** What the choice is, shown before it ("Install with"); without it, only `ariaLabel` names it. */
		label?: string | undefined
		ariaLabel?: string | undefined
		methods: ReadonlyArray<T>
		value: T
		onChange: (method: T) => M
	}>,
) => {
	const select = SegmentedSelect(h, {
		options: Arr.map(config.methods, (method) => {
			const mark = toolMark(method)
			return { value: method, label: mark.label, icon: Icon(h, mark.icon, { size: 14 }) }
		}),
		value: config.value,
		onChange: config.onChange,
		size: "sm",
		ariaLabel: config.label ?? config.ariaLabel ?? "Setup method",
	})
	return config.label === undefined
		? select
		: HStack(h, { gap: "3", align: "center", wrap: true }).children(
				Typography(h, { size: "sm", weight: "medium" }).children(config.label),
				select,
			)
}
