import { Option } from "effect"
import { Label } from "@maple/views/kit/Label"
import { RadioGroup, Radio, labelId, type RadioItem } from "@maple/views/kit/RadioGroup"
import { choice, Msg, type Example } from "../model"

export const controls = { Availability: ["all", "p99 unavailable"] } as const

export const example: Example = (h, model) => {
	const limited = choice(model, controls, "Availability") === "p99 unavailable"
	const items = ["p50", "p95", "p99"].map((value) => ({
		value,
		isDisabled: value === "p99" && limited,
		id: value,
		inputId: `input-${value}`,
	}))
	const config = {
		items,
		value: Option.some(limited && model.value === "p99" ? "p95" : model.value || "p95"),
		onSelect: (value: string) => Msg.Change({ value }),
		onMove: ({ value, id }: RadioItem) => Msg.Move({ value, id }),
	}
	return RadioGroup(h, { label: "Latency percentile", className: "pointer-coarse:gap-0" }).children(
		h.span.class("text-ui text-muted-foreground").children("Latency percentile"),
		items.map((item) =>
			Label(h, { className: "pointer-coarse:min-h-11" })
				.id(labelId(item.inputId))
				.children(...Radio(h, config, item.value), item.value),
		),
	)
}
