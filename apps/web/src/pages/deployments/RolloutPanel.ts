// @effect-diagnostics experimentalApiUsage:off
import type { V2DeploymentDetail } from "@maple/domain/http/v2"
import { formatWarehouseDateTime } from "@maple/query-client"
import { formatErrorRate, formatLatency, formatNumber } from "@maple/ui/lib/format"
import { Table, TableHeader, TableBody, TableHead, TableCell, TableRow } from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { HStack } from "@maple/views/kit/Stack"
import { Badge } from "@maple/views/kit/Display"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { Button } from "@maple/views/kit/Button"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { Html } from "effect/ui/html"
import type { Traffic } from "../../queries/deployments"
import { serviceKinds, serviceKey, type ResourceKind } from "../../kit/deployment-resources"
import { ResourceKindLabel } from "../../kit/ResourceKindLabel"
import { AppRoute, hrefOf } from "../../route"
import { DeploymentsMessage as Msg } from "./messages"
import { rolloutRows, rolloutTargets, type rolloutWindow } from "./rollout"
import { releaseLabel } from "./view"

type H = Html.H<Msg>
type Window = ReturnType<typeof rolloutWindow>
type Row = ReturnType<typeof rolloutRows>[number]
const bar = (h: H, row: Row) => {
	const pct = Num.round(Num.multiply(row.share ?? 0, 100), 0)
	return HStack(h, { gap: "2" })
		.attr(
			"title",
			`${formatNumber(row.versioned)} versioned spans of ${formatNumber(row.after.spans)} total`,
		)
		.children(
			h.svg.attrs({ viewBox: "0 0 64 6", class: "w-16 h-1.5", "aria-hidden": "true" }).children(
				h.rect.attrs({ width: "64", height: "6", rx: "3", class: "fill-muted" }),
				h.rect.attrs({
					width: String(Num.multiply(64, row.share ?? 0)),
					height: "6",
					rx: "3",
					class: row.share === 1 ? "fill-success" : "fill-primary",
				}),
			),
			row.share === null
				? "—"
				: pct === 100 && row.share < 1
					? ">99%"
					: pct === 0 && row.share > 0
						? "<1%"
						: pct + "%",
		)
}
const delta = (h: H, before: string, after: string, up: boolean) =>
	h.span.children(
		Typography(h, { tone: "muted" }).children(before, " → "),
		Typography(h, { weight: "medium", tone: up ? "destructive" : "foreground" }).children(after),
	)

function serviceRow(
	h: H,
	d: V2DeploymentDetail,
	w: Window,
	r: Row,
	kinds: readonly ResourceKind[],
	compact: boolean,
) {
	const region = d.snapshot?.region
	const service = hrefOf(
		AppRoute.Service({
			serviceName: r.service,
			search: {
				startTime: formatWarehouseDateTime(Num.subtract(w.start, Num.subtract(w.end, w.finish))),
				endTime: formatWarehouseDateTime(w.end),
				environments: d.environment ? [d.environment] : undefined,
			},
		}),
	)
	const traces = (errorType?: string) =>
		hrefOf(
			AppRoute.Traces({
				search: {
					startTime: formatWarehouseDateTime(w.finish),
					endTime: formatWarehouseDateTime(w.end),
					services: [r.service],
					deploymentEnvs: d.environment ? [d.environment] : undefined,
					rootOnly: false,
					attributeFilters: errorType ? [{ key: "error.type", value: errorType }] : undefined,
					resourceAttributeFilters: region ? [{ key: "maple.region", value: region }] : undefined,
				},
			}),
		)
	const metric = (s: Row["before"], format: (s: Row["before"]) => string) => (s.spans > 0 ? format(s) : "—")
	const errors = (s: Row["before"]) => formatErrorRate(s.errorRate)
	const latency = (s: Row["before"]) => formatLatency(s.p95Ms)
	const identity = h.div.class("min-w-0").children(
		TextLink(h, { href: service, tone: "foreground", weight: "medium", className: "block truncate" })
			.attr("title", r.service)
			.children(r.service),
		kinds.length > 0 ? h.div.class("max-w-44").children(ResourceKindLabel(h, kinds)) : null,
		Typography(h, { as: "div", size: "2xs", tone: "muted", mono: true })
			.attr("title", r.revision)
			.children(
				r.revision ? releaseLabel(r.revision) : "—",
				r.release && r.release !== r.revision ? " → " + releaseLabel(r.release) : "",
			),
	)
	const share = h.div.children(
		bar(h, r),
		Typography(h, { as: "div", size: "2xs", tone: r.share === 0 ? "warning" : "muted" }).children(
			r.status,
		),
	)
	const health = h.div.children(
		Badge(h, {
			variant: r.errorsUp ? "crit" : r.slower ? "warn" : r.health === "Stable" ? "ok" : "muted",
		}).children(r.health),
		...Arr.map(r.newTypes, (t) =>
			TextLink(h, {
				href: traces(t),
				tone: "foreground",
				weight: "medium",
				size: "2xs",
				className: "mt-1 block max-w-36 truncate",
			})
				.attr("title", t + " was absent from the baseline")
				.children("New · " + t + " ↗"),
		),
	)
	const rate = delta(h, metric(r.before, errors), metric(r.after, errors), r.errorsUp)
	const p95 = delta(h, metric(r.before, latency), metric(r.after, latency), r.slower)
	const spanCount = formatNumber(r.after.spans)
	const spans = TextLink(h, { href: traces(), tone: "foreground", weight: "medium" })
		.attr("aria-label", `${spanCount} spans · View traces for ${r.service}`)
		.children(spanCount, compact ? " spans ↗" : " ↗")
	if (compact)
		return h.li
			.key(r.service)
			.class("grid grid-cols-2 items-center gap-x-3 gap-y-2 px-4 py-3")
			.children(
				identity,
				h.div.class("justify-self-end text-right").attr("aria-label", "Target share").children(share),
				h.div.children(
					Typography(h, { as: "div", size: "2xs", tone: "muted" }).children("Error rate"),
					rate,
				),
				h.div
					.class("text-right")
					.children(Typography(h, { as: "div", size: "2xs", tone: "muted" }).children("P95"), p95),
				health,
				h.div.class("text-right").children(spans),
			)
	return TableRow(h)
		.key(r.service)
		.children(
			TableCell(h, "py-3 pl-4 pr-3").children(identity),
			TableCell(h, "p-3").children(share),
			TableCell(h, "p-3").children(rate),
			TableCell(h, "p-3").children(p95),
			TableCell(h, "p-3").children(health),
			TableCell(h, "py-3 pl-3 pr-4 text-right").children(spans),
		)
}

export function RolloutPanel(
	h: H,
	d: V2DeploymentDetail,
	w: Window,
	result: AsyncResult.AsyncResult<Traffic, LoadFailure>,
	canRead: boolean,
	compact: boolean,
) {
	const message = (text: string) =>
		Panel(h, { padded: true }).children(
			Typography(h, { as: "p", size: "sm", tone: "muted" }).children(text),
		)
	if (!canRead) return null
	const targets = rolloutTargets(d)
	if (targets.length === 0)
		return message("Map resources to service names in recordDeploys to verify this rollout.")
	if (!d.environment)
		return message("Set the deployment environment to compare traffic for these services.")
	if (targets.length > 200) return message("This snapshot exceeds the 200-service verification limit.")
	const width = Num.subtract(w.end, w.finish)
	if (
		AsyncResult.isFailure(result) &&
		!result.waiting &&
		Option.getOrNull(AsyncResult.error(result))?.code === "insufficient_permissions"
	)
		return message("Your role can't see deployment traffic.")
	const refresh = Button(h, { variant: "outline", size: "sm" }, ["Refresh"]).on("click", Msg.ClickedRetry())
	if (width <= 0 || !AsyncResult.isSuccess(result) || result.waiting)
		return Panel(h).children(
			PanelHeader(h, {
				title: "Service health",
				action: refresh,
				description:
					width <= 0
						? "No separate comparison window is available yet."
						: AsyncResult.isFailure(result)
							? "Couldn't load traffic. Deployment details are still available."
							: "Checking traffic on each service…",
			}),
		)
	const index = serviceKinds([d])
	const rows = rolloutRows(d, result.value)
	const items = Arr.map(rows, (r) =>
		serviceRow(h, d, w, r, index.get(serviceKey(r.service, d.environment)) ?? [], compact),
	)
	const total = Arr.filter(rows, (r) => r.share !== null && r.share > 0).length
	const known = Arr.filter(rows, (r) => r.share !== null).length
	const unknown = Arr.filter(rows, (r) => r.release.length > 0 && r.share === null).length
	const summary =
		known > 0
			? `${total} of ${known} ${known === 1 ? "service" : "services"} with versioned traffic reported the target revision${unknown > 0 ? " · " + unknown + " unknown" : ""}`
			: unknown > 0
				? `No versioned traffic for ${unknown} targeted ${unknown === 1 ? "service" : "services"}`
				: "No target revision recorded"
	const partial = d.outcome === "failed" && Arr.some(rows, (r) => r.newlyServing)
	// A retry may target an already live revision. Surface the traffic without
	// attributing it to this attempt when the baseline cannot establish a change.
	const observed = d.outcome === "failed" && total > 0 && !partial
	const duration = formatLatency(width)
	const region = d.snapshot?.region
	return Panel(h).children(
		PanelHeader(h, {
			title: partial
				? "Partial rollout"
				: observed
					? "Failed deploy · target revision observed"
					: "Service health",
			description: `${duration} before ${d.started_at ? "start" : "finish"} → ${duration} after finish · ${d.environment}${region ? " / " + region : ""}`,
			action: refresh,
		}),
		HStack(h, { gap: "2", wrap: true, className: "px-4 py-3 text-xs border-t" }).children(
			h.strong.children(summary),
			...Arr.map(d.diff?.unsettled ?? [], (r) =>
				Badge(h, { variant: "warn" }).children(`${r.fqn} · ${r.status}`),
			),
		),
		compact
			? DividedList(h, { as: "ul", bordered: false, className: "text-xs tabular-nums border-t" })
					.attr("aria-label", "Deployment traffic by service")
					.children(...items)
			: Table(h, {
					className: "text-xs whitespace-nowrap tabular-nums",
					ariaLabel: "Deployment traffic by service",
				}).children(
					TableHeader(h, { className: "bg-surface-faint border-t" }).children(
						TableRow(h).children(
							...Arr.map(
								[
									"Service / last revision",
									"Target share",
									"Error rate",
									"P95",
									"Health",
									"Spans after",
								],
								(label) => TableHead(h, [label], "last:text-right", "xs"),
							),
						),
					),
					TableBody(h).children(...items),
				),
		h.p
			.class("border-t px-4 py-2 text-2xs text-muted-foreground")
			.children(
				observed ? "Traffic alone cannot confirm this attempt introduced the target revision. " : "",
				"Share uses versioned spans. Health compares all spans and needs 50 on each side. New error types were absent from the baseline. Open a span count to inspect traces.",
			),
	)
}
