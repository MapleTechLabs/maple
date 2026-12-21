import { Option } from "effect"
import { RadioCard } from "@maple/views/kit/ControlCard"
import { Label } from "@maple/views/kit/Label"
import { RadioGroup, Radio, labelId, type RadioItem } from "@maple/views/kit/RadioGroup"
import { choice, Msg, type Example } from "../model"

export const controls = { Layout: ["inline", "card"], Availability: ["all", "p99 unavailable"] } as const

export const example: Example = (h, model) => {
	const card = choice(model, controls, "Layout") === "card"
	const limited = choice(model, controls, "Availability") === "p99 unavailable"
	const items = [
		["p50", "Median request time"],
		["p95", "95% of requests finish within this time"],
		["p99", "99% of requests finish within this time"],
	].map(([value, description]) => ({
		description,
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
	return RadioGroup(h, {
		label: "Latency percentile",
		className: card ? "w-full max-w-sm" : "pointer-coarse:gap-0",
	}).children(
		h.span.class("text-ui text-muted-foreground").children("Latency percentile"),
		items.flatMap((item) =>
			card
				? RadioCard(h, { config, value: item.value, tone: "primary" }, [
						h.span
							.class("grid gap-1")
							.children(
								h.span.class("font-medium leading-snug").children(item.value),
								h.span
									.class("text-xs leading-relaxed text-muted-foreground")
									.children(
										item.isDisabled ? "Unavailable for this service" : item.description,
									),
							),
					])
				: Label(h, { className: "pointer-coarse:min-h-11" })
						.id(labelId(item.inputId))
						.children(...Radio(h, config, item.value), item.value),
		),
	)
}
