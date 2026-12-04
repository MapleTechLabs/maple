// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The rule pages' word on alert flows: "Routed by <flow>", or that the flows could not be read. */
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { HStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { flowHref } from "../../../model/alerts/flows/data"
import type { FlowRef } from "../../../model/alerts/flows/routed-by"

/** Said where "Routed by" would be when the flows could not be read. */
export const RoutingUnknownLine = <M>(h: Html.H<M>, onRetry: M) =>
	HStack(h, { gap: "2", wrap: true }).children(
		Typography(h, { size: "xs", tone: "warning", as: "p" }).children(
			"Couldn't load alert flows, so whether one routes this rule is unknown.",
		),
		Button(h, { size: "sm", variant: "outline" }, ["Try again"]).on("click", onRetry),
	)

/** The flow's name as a link to it. */
export const FlowLink = <M>(h: Html.H<M>, flow: FlowRef) =>
	TextLink(h, { href: flowHref(flow.id) }).children(flow.name)

/** "Routed by <flow>", the flow a link. */
export const RoutedByLine = <M>(h: Html.H<M>, flow: FlowRef) =>
	Typography(h, { size: "sm", as: "p" })
		.attrs({ "data-slot": "routed-by" })
		.children("Routed by ", FlowLink(h, flow))
