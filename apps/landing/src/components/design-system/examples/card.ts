import {
	CardAction,
	CardFrame,
	CardFrameHeader,
	CardFramePanel,
	Card,
	CardHeader,
	CardTitle,
	CardDescription,
	CardPanel,
	CardFooter,
} from "@maple/views/kit/Card"
import { LinkButton } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { choice, type Example } from "../model"

export const controls = { Surface: ["framed", "plain"], Action: ["footer", "header", "none"] } as const

export const example: Example = (h, model) => {
	const action = choice(model, controls, "Action")
	const framed = choice(model, controls, "Surface") === "framed"
	const header = framed ? CardFrameHeader : CardHeader
	const surface = framed ? CardFrame : Card
	const panel = framed ? CardFramePanel : CardPanel
	const link = LinkButton(h, { href: "/design-system/components/chart/", size: "xs", variant: "outline" }, [
		"View chart",
	])
	return surface(h, "w-full max-w-sm").children(
		header(h).children(
			CardTitle(h).children("Request duration"),
			action === "header" && CardAction(h).children(link),
			CardDescription(h).children("checkout-api · p95"),
		),
		panel(h, framed ? "p-4" : undefined).children(
			h.div
				.class("flex flex-wrap items-center justify-between gap-2")
				.children(
					h.span.class("text-figure tabular-nums").children("175 ms"),
					Badge(h, { variant: "ok" }).children("Within target"),
				),
			h.p.class("mt-1 text-xs text-muted-foreground").children("Target under 250 ms"),
		),
		action === "footer" &&
			CardFooter(h, "flex-wrap justify-between gap-2 text-xs text-muted-foreground px-3 py-2").children(
				"Last 30 minutes",
				link,
			),
	)
}
