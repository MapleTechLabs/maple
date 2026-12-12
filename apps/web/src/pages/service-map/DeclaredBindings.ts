// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Alert, AlertAction, AlertDescription } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Typography } from "@maple/views/kit/Typography"
import { Badge, BadgeLink } from "@maple/views/kit/Display"
import { compareTopology } from "../../kit/deployment-topology"
import { DeploymentWiring } from "../../kit/DeploymentWiring"
import { AppRoute, hrefOf } from "../../route"
import type { ServiceMapQueries } from "./ServiceMapPage"
import { ServiceMapMessage } from "./messages"

export function DeclaredBindings(h: Html.H<ServiceMapMessage>, queries: ServiceMapQueries) {
	if (AsyncResult.isFailure(queries.topology) && !queries.topology.waiting)
		return Alert(h, { variant: "warn", size: "sm", className: "mb-3" }).children(
			AlertDescription(h).children("Couldn't load deployment wiring."),
			AlertAction(h).children(
				Button(h, { size: "xs", variant: "outline" }, ["Try again"]).on(
					"click",
					ServiceMapMessage.ClickedReload(),
				),
			),
		)
	if (
		!AsyncResult.isSuccess(queries.topology) ||
		!AsyncResult.isSuccess(queries.bundle) ||
		queries.topology.waiting ||
		queries.bundle.waiting
	)
		return null
	const deployments = queries.topology.value
	if (deployments.length === 0) return null
	const data = queries.bundle.value.value
	const { both, idle, observedOnly, quiet } = compareTopology(
		deployments,
		data.edges,
		Arr.map(data.overview, (r) => r.serviceName),
	)
	const group = (label: string, pairs: typeof both) =>
		h.div
			.class("space-y-1.5")
			.children(
				Typography(h, { as: "div", weight: "medium" }).children(label),
				pairs.length === 0
					? "—"
					: Arr.map(pairs, (c) =>
							Typography(h, { as: "div", className: "break-words", tone: "muted" }).children(
								c.sourceService,
								" → ",
								c.targetService,
							),
						),
			)
	return h.details.class("rounded-lg border text-xs").children(
		h.summary
			.class("cursor-pointer px-3 py-2 hover:bg-surface-faint active:bg-surface-faint")
			.children(
				"Deployment wiring · ",
				both.length +
					" confirmed · " +
					idle.length +
					" declared only · " +
					observedOnly.length +
					" observed only",
			),
		h.div.class("space-y-3 border-t p-3 max-h-96 overflow-auto").children(
			Typography(h, { as: "p", tone: "muted" }).children(
				"Direct calls between mapped services in this environment, compared with the latest recorded snapshots. Quiet services may be idle or missing instrumentation.",
			),
			h.div
				.class("grid gap-3 sm:grid-cols-3")
				.children(
					group("Declared and observed", both),
					group("Declared only", idle),
					group("Observed only", observedOnly),
				),
			quiet.length > 0
				? h.div.children(
						"No spans in this window ",
						...Arr.map(quiet, (s) =>
							Badge(h, { variant: "muted", className: "mr-1" }).children(s),
						),
					)
				: null,
			...Arr.map(deployments, (d) =>
				h.details.class("border-t pt-2").children(
					h.summary
						.class("cursor-pointer")
						.children(
							d.stack +
								"/" +
								d.stage +
								" · " +
								d.outcome +
								" · " +
								d.resource_count +
								" resources",
						),
					BadgeLink(h, {
						variant: "outline",
						href: hrefOf(AppRoute.Deployments({ search: { id: d.id } })),
						className: "my-2",
					}).children("View deploy ↗"),
					d.snapshot ? DeploymentWiring(h, d.snapshot) : null,
				),
			),
		),
	)
}
