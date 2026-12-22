import { countLabel } from "@maple/ui/lib/format"
import type { Html } from "effect/ui/html"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Alert, AlertAction, AlertDescription } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogDescription,
	DialogHeader,
	DialogPanel,
	DialogPortal,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import { Badge, BadgeLink } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { TextLink } from "@maple/views/kit/TextLink"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { deploymentHref, releaseLabel } from "../../kit/deployment-links"
import { DeploymentWiring } from "../../kit/DeploymentWiring"
import { indexWiring, MAX_IDLE_EDGES, type Wiring } from "./wiring"
import type { MapBundle } from "./data"
import { deploymentEnvOf, selectedEnvironment } from "./derive"
import { heldOf, windowsOf } from "./reads"
import type { ServiceMapProps, ServiceMapQueries } from "./ServiceMapPage"
import { ServiceMapMessage } from "./messages"

const ID = "service-map-wiring"

const cardLink = (wiring: Wiring) => (h: Html.H<ServiceMapMessage>, service: string) => {
	const match = wiring.services.get(service)
	if (!match) return null
	const { deployment, confirmed, declaredOnly, unverified, observedOnly } = match
	const stack = `${deployment.stack}/${deployment.stage}`
	const release = deployment.release ? releaseLabel(deployment.release) : null
	const title = release ? `${stack} · ${release}` : stack
	const failed = deployment.outcome === "failed"
	const icon = failed ? "CircleXmarkIcon" : "RocketIcon"
	return (
		TextLink(h, {
			href: deploymentHref(deployment.id),
			size: "2xs",
			tone: failed ? "error" : "muted",
			isPrimaryOnHover: !failed,
			isMono: release !== null,
			className: "nodrag nopan ml-auto -my-1 min-w-4 max-w-18 flex-1 justify-end py-1",
		})
			.attrs({
				"aria-label": `View deployment for ${service}, ${title}, ${deployment.outcome}`,
				...tooltipTrigger("View deployment", {
					title,
					icon,
					tone: failed ? "crit" : "neutral",
					rows: [
						{
							label: "Deployment",
							value: failed ? "Failed" : "Succeeded",
							tone: failed ? "crit" : "ok",
						},
						{ label: "Confirmed", value: String(confirmed) },
						unverified > 0
							? { label: "Unverified bindings", value: String(unverified) }
							: { label: "Declared only", value: String(declaredOnly) },
						{
							label: wiring.hasMore ? "Unverified calls" : "Observed only",
							value: String(observedOnly),
						},
					],
					footer: "View deployment",
				}),
			})
			// Claim the card click while leaving native link navigation and modifier keys intact.
			.on("click", () => undefined)
			.children(
				Icon(h, icon, { size: 12, className: "shrink-0" }),
				Typography(h, { truncate: true }).children(release ?? "Deploy"),
			)
	)
}

type MapWiring = Wiring & { readonly serviceAction: ReturnType<typeof cardLink> }

// Keep the lazy node layer stable across pans and reload animations.
const byBundle = new WeakMap<MapBundle, MapWiring>()

type WiringQueries = Pick<ServiceMapQueries, "topology" | "bundle" | "windows" | "facets">

/** Distinguish an unavailable read from a complete graph without declarations.
 * A retained bundle must never acquire links from another environment or window. */
export const wiringState = (
	props: ServiceMapProps,
	queries: WiringQueries,
): MapWiring | "unavailable" | null => {
	if (props.context.pinnedNamespace !== null || !props.context.canReadDeployments) return null
	const environment = deploymentEnvOf(selectedEnvironment(props.search, heldOf(queries.facets)))
	if (!environment) return null
	if (!AsyncResult.isSuccess(queries.topology) || !AsyncResult.isSuccess(queries.bundle))
		return "unavailable"
	const { input, value: data } = queries.bundle.value
	const window = windowsOf(queries.windows)?.window
	const { deployments, hasMore } = queries.topology.value
	if (
		input.deploymentEnv !== environment ||
		input.startTime !== window?.startTime ||
		input.endTime !== window.endTime
	)
		return "unavailable"
	if (deployments.length === 0) return null
	const previous = byBundle.get(data)
	if (previous?.deployments === deployments && previous.hasMore === hasMore) return previous
	const index = indexWiring(deployments, data, hasMore)
	const wiring = { ...index, serviceAction: cardLink(index) }
	byBundle.set(data, wiring)
	return wiring
}

export const currentWiring = (props: ServiceMapProps, queries: WiringQueries) => {
	const state = wiringState(props, queries)
	return state === "unavailable" ? null : state
}

const wiringPanel = (h: Html.H<ServiceMapMessage>, { deployments, comparison, hasMore }: Wiring) => {
	const { both, idle, unverified, observedOnly, quiet } = comparison
	const group = (label: string, pairs: typeof observedOnly) =>
		h.div.class("min-w-0 space-y-1.5").children(
			HStack(h, { gap: "1.5" }).children(
				Typography(h, { weight: "medium" }).children(label),
				Typography(h, { tone: "muted", numeric: true }).children(String(pairs.length)),
			),
			Arr.map(pairs, (c) =>
				Typography(h, { as: "div", className: "break-words", tone: "muted" }).children(
					c.sourceService,
					" → ",
					c.targetService,
				),
			),
		)
	return DialogPanel(h, "dialog", ID, { className: "space-y-4 text-xs" }).children(
		h.div
			.class("grid gap-4 sm:grid-cols-3")
			.children(
				group("Confirmed", both),
				unverified.length > 0
					? group("Unverified bindings", unverified)
					: group("Declared only", idle),
				group(hasMore ? "Unverified calls" : "Observed only", observedOnly),
			),
		hasMore
			? Typography(h, { as: "div", tone: "muted" }).children(
					`Showing ${deployments.length} deployment snapshots. Other snapshots may declare the unverified calls.`,
				)
			: null,
		unverified.length > 0
			? Typography(h, { as: "div", tone: "muted" }).children(
					"The map reached its connection limit. Unverified bindings may have calls outside the busiest pairs shown.",
				)
			: null,
		idle.length > MAX_IDLE_EDGES
			? Typography(h, { as: "div", tone: "muted" }).children(
					`The 2D map shows up to ${MAX_IDLE_EDGES} declared-only connections with at least one traced service. This list includes all ${idle.length} declared-only pairs.`,
				)
			: null,
		quiet.length > 0
			? HStack(h, { gap: "1.5", wrap: true }).children(
					"No spans in this window",
					Arr.map(quiet, (s) => Badge(h, { variant: "muted" }).children(s)),
				)
			: null,
		h.div.class("divide-y border-t").children(
			Arr.map(deployments, (d) =>
				h.details
					.key(d.id)
					.class("group")
					.children(
						h.summary
							.class(
								"flex cursor-pointer list-none items-center gap-2 py-3 [&::-webkit-details-marker]:hidden",
							)
							.children(
								Icon(h, "ChevronRightIcon", {
									size: 14,
									className: "shrink-0 text-muted-foreground group-open:rotate-90",
								}),
								Typography(h, { weight: "medium", truncate: true }).children(
									`${d.stack}/${d.stage}`,
								),
								Badge(h, { variant: "muted" }).children(d.outcome),
								Typography(h, {
									tone: "muted",
									numeric: true,
									className: "ml-auto shrink-0",
								}).children(countLabel(d.resource_count, "resource")),
							),
						d.snapshot ? DeploymentWiring(h, d.snapshot) : null,
						BadgeLink(h, {
							variant: "outline",
							href: deploymentHref(d.id),
							className: "my-2",
						}).children("View deploy ↗"),
					),
			),
		),
	)
}

export const WiringFailure = (h: Html.H<ServiceMapMessage>, queries: ServiceMapQueries) =>
	AsyncResult.isFailure(queries.topology) && !queries.topology.waiting
		? Alert(h, { variant: "warn", size: "sm", className: "mx-4 my-1 w-auto" }).children(
				AlertDescription(h).children("Couldn't load deployment wiring."),
				AlertAction(h).children(
					Button(h, { size: "xs", variant: "outline" }, ["Try again"]).on(
						"click",
						ServiceMapMessage.ClickedReload(),
					),
				),
			)
		: null

export function DeclaredBindings(
	h: Html.H<ServiceMapMessage>,
	wiring: Wiring | null,
	queries: ServiceMapQueries,
	open: boolean,
) {
	if (!wiring) return null
	const refreshing = queries.topology.waiting || queries.bundle.waiting
	return Dialog(h, {
		key: ID,
		props: { id: ID, kind: "dialog", open },
		onEmit: (event) => ServiceMapMessage.ChangedWiringOpen({ open: event._tag === "RequestedOpen" }),
		view: (dialog) =>
			h.div.class("contents").children(
				dialog
					.trigger(
						Button(
							h,
							{
								variant: "ghost-muted",
								size: "sm",
								className: "@max-md/page:size-8 @max-md/page:px-0",
							},
							[
								Icon(h, "ConnectionIcon"),
								h.span.class("@max-md/page:sr-only").children("Deployment wiring"),
							],
						),
					)
					.attr("title", "Deployment wiring"),
				DialogPortal(h, dialog, { className: "max-w-3xl", hasDescription: true })?.children(
					DialogHeader(h, "dialog").children(
						DialogTitle(h, "dialog", ID).children("Deployment wiring"),
						DialogDescription(h, "dialog", ID).children(
							"A confirmed call matches a declared service pair in this environment. Traces do not identify which binding carried the call.",
							refreshing ? " Refreshing…" : null,
						),
					),
					wiringPanel(h, wiring),
				) ?? null,
			),
	})
}
