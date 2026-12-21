import {
	CardAction,
	Card,
	CardHeader,
	CardTitle,
	CardDescription,
	CardPanel,
	CardFooter,
} from "@maple/views/kit/Card"
import { choice, type Example } from "../model"

export const controls = { Action: ["footer", "header", "none"] } as const

export const example: Example = (h, model) => {
	const action = choice(model, controls, "Action")
	const link = h.a
		.class(
			"rounded-sm text-primary text-ui underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-4",
		)
		.attr("href", "/design-system/components/chart/")
		.children("View chart")
	return Card(h, "w-full max-w-sm").children(
		CardHeader(h).children(
			CardTitle(h).children("Request duration"),
			action === "header" && CardAction(h).children(link),
			CardDescription(h).children("checkout-api · p95"),
		),
		CardPanel(h).children(h.span.class("text-figure tabular-nums").children("175 ms")),
		action === "footer" && CardFooter(h).children(link),
	)
}
