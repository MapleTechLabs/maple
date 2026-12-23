/** The Deployments page's pieces: the deploy list, a deploy's header, its changes and its wiring. */
import { DividedList } from "@maple/views/kit/Rule"
import { parseWarehouseDateTime } from "@maple/query-client"
import type { DeploymentDiff } from "@maple/domain/deployments"
import type { V2Deployment, V2DeploymentDetail } from "@maple/domain/http/v2"
import type { Html } from "effect/ui/html"
import { formatLatency } from "@maple/ui/lib/format"
import { TextLink } from "@maple/views/kit/TextLink"
import { Badge } from "@maple/views/kit/Display"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { ListRow } from "@maple/views/kit/ListRow"
import { Panel, PanelBody, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { emptyFrameClass } from "@maple/views/kit/empty.helpers"
import { Number as Num, Array as Arr, String as Str } from "effect"
import { runtimeEdges, WIRING_KIND_LABEL, wiringLabel } from "../../kit/deployment-wiring"
import { denialReason } from "../../kit/session-grants"
import { deploymentHref, releaseLabel } from "../../kit/deployment-links"
import { CodeBlock } from "../../kit/CodeBlock"
import { unboundResources } from "../../kit/deployment-topology"
import { ResourceKindLabel } from "../../kit/ResourceKindLabel"
import { resourceKind, resourceName } from "../../kit/deployment-resources"

import { DeploymentWiring } from "../../kit/DeploymentWiring"
import { ListEmpty } from "../../kit/ListEmpty"
import { RelativeTime } from "../../kit/RelativeTime"
import { apiPublicUrl } from "../../platform/api-base-url"
import { DEPLOYMENTS_LIST_LIMIT } from "../../queries/deployments"
import type { DeploymentsMessage } from "./messages"

type H = Html.H<DeploymentsMessage>

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`

/** The outcome icon, with its word for screen readers (colour and shape alone say nothing). */
const OutcomeDot = (h: H, outcome: V2Deployment["outcome"]) =>
	h.span.children(
		Icon(h, outcome === "failed" ? "CircleXmarkIcon" : "CircleCheckIcon", {
			size: 14,
			className: outcome === "failed" ? "text-destructive" : "text-success",
		}),
		h.span.class("sr-only").children(outcome === "failed" ? "Failed" : "Succeeded"),
	)

/** The list rail: newest first, the open deploy selected. */
export const DeploymentList = (
	h: H,
	options: Readonly<{
		deployments: ReadonlyArray<V2Deployment>
		selectedId: string | null
		nowMs: number
		timeZone: string
		/** A pick: below `xl` the list is a sheet over the deploy it opens. */
		onPick: DeploymentsMessage
	}>,
) =>
	h.div.class("w-full").children(
		VStack(h, { as: "ul", className: "w-full", gap: "0" }).children(
			...Arr.map(options.deployments, (d) =>
				h.li.children(
					ListRow(h, {
						href: deploymentHref(d.id),
						selected: d.id === options.selectedId,
						density: "compact",
						divided: true,
						leading: OutcomeDot(h, d.outcome),
						title: HStack(h, { gap: "1.5", shrink: true }).children(
							Typography(h, { size: "sm", weight: "medium", truncate: true }).children(
								`${d.stack}/${d.stage}`,
							),
							Typography(h, { size: "xs", tone: "muted", mono: true, truncate: true }).children(
								releaseLabel(d.release),
							),
						),
						meta: HStack(h, { gap: "1" }).children(
							RelativeTime(h, {
								value: d.finished_at,
								nowMs: options.nowMs,
								timeZone: options.timeZone,
								variant: "short",
							}),
							Typography(h, { size: "xs", tone: "muted" }).children(
								!(d.has_snapshot ?? d.resource_count > 0)
									? "· release only"
									: `· ${plural(d.resource_count, "resource")}`,
							),
						),
					}).on("click", options.onPick),
				),
			),
		),
		options.deployments.length >= DEPLOYMENTS_LIST_LIMIT &&
			Typography(h, { as: "p", size: "xs", tone: "muted", className: "px-3 py-3" }).children(
				`Showing the newest ${DEPLOYMENTS_LIST_LIMIT} deploys. The API has the older ones.`,
			),
	)

/** A deploy's title block: stack and stage, outcome, release, when. */
export const DeploymentHeader = (
	h: H,
	d: V2DeploymentDetail,
	options: Readonly<{ nowMs: number; timeZone: string }>,
) =>
	VStack(h, { gap: "1.5" }).children(
		HStack(h, { gap: "2", wrap: true }).children(
			Typography(h, { size: "lg", weight: "semibold" }).children(`${d.stack}/${d.stage}`),
			Badge(h, { variant: d.outcome === "failed" ? "destructive" : "ok" }).children(
				d.outcome === "failed" ? "Failed" : "Succeeded",
			),
		),
		HStack(h, { gap: "3", wrap: true }).children(
			d.release === null
				? Typography(h, { size: "xs", tone: "muted" }).children("No release recorded")
				: Typography(h, { size: "xs", tone: "muted" }).children(
						"Release ",
						Typography(h, { size: "xs", mono: true })
							.attr("title", d.release)
							.children(releaseLabel(d.release)),
					),
			Typography(h, { size: "xs", tone: "muted" }).children(
				RelativeTime(h, { value: d.finished_at, nowMs: options.nowMs, timeZone: options.timeZone }),
			),
			...(d.environment === null
				? []
				: [Typography(h, { size: "xs", tone: "muted" }).children(d.environment)]),
			...(d.started_at === null
				? []
				: [
						Typography(h, { size: "xs", tone: "muted" }).children(
							"Took " +
								formatLatency(
									Num.subtract(
										parseWarehouseDateTime(d.finished_at),
										parseWarehouseDateTime(d.started_at),
									),
								),
						),
					]),
			...(d.ci_url && /^https:\/\//i.test(d.ci_url)
				? [
						TextLink(h, { href: d.ci_url, size: "xs" })
							.attrs({ target: "_blank", rel: "noopener noreferrer" })
							.children("CI run ↗"),
					]
				: []),
			...(d.previous_id
				? [
						TextLink(h, { href: deploymentHref(d.previous_id), size: "xs" }).children(
							"Previous snapshot",
						),
					]
				: []),
			...(d.actor === null
				? []
				: [Typography(h, { size: "xs", tone: "muted" }).children(`by ${d.actor}`)]),
		),
	)

const changeRow = (
	h: H,
	symbol: "+" | "−" | "~" | "!",
	tone: "success" | "destructive" | "primary" | "warning",
	text: string,
	meta: string,
) =>
	HStack(h, { gap: "2", align: "baseline", as: "li" }).children(
		Typography(h, { size: "sm", mono: true, tone, className: "w-3 shrink-0 text-center" }).children(
			symbol,
		),
		Typography(h, { size: "sm" }).children(text),
		Typography(h, { size: "xs", tone: "muted" }).children(meta),
	)

/** The binding's kind, and the name the code uses for it when that says something more. */
const bindingMeta = (e: DeploymentDiff["edgesAdded"][number]) => {
	const kind = WIRING_KIND_LABEL[e.kind]
	return e.via === undefined || Str.includes(Str.toUpperCase(e.via))(Str.toUpperCase(kind))
		? kind
		: `${kind} ${e.via}`
}

const onlyVersion = (r: DeploymentDiff["changed"][number]) =>
	Arr.every(r.keys, (k) => k === "versionId" || k === "deploymentId" || k === "release")
const versionRows = (h: H, diff: DeploymentDiff) => {
	const versions = Arr.filter(diff.changed, onlyVersion)
	return versions.length === 0
		? []
		: [
				h.li.children(
					h.details.children(
						h.summary
							.class("cursor-pointer text-sm font-medium hover:underline active:underline")
							.children(plural(versions.length, "revision update")),
						h.ul
							.class("mt-2 space-y-1 pl-3")
							.children(
								...Arr.map(versions, (r) =>
									changeRow(h, "~", "primary", r.fqn, Arr.join(r.keys, ", ") + " changed"),
								),
							),
					),
				),
			]
}

const changeRows = (h: H, diff: DeploymentDiff) => [
	...Arr.map(diff.unsettled, (r) =>
		changeRow(h, "!", "warning", r.fqn, `left ${r.status} when the deploy stopped`),
	),
	...Arr.map(diff.added, (r) => changeRow(h, "+", "success", r.fqn, r.type)),
	...Arr.map(diff.removed, (r) => changeRow(h, "−", "destructive", r.fqn, r.type)),
	...Arr.map(
		Arr.filter(diff.changed, (r) => !onlyVersion(r)),
		(r) => changeRow(h, "~", "primary", r.fqn, `${Arr.join(r.keys, ", ")} changed`),
	),
	...versionRows(h, diff),
	...Arr.map(runtimeEdges(diff.edgesAdded), (e) =>
		changeRow(h, "+", "success", `${wiringLabel(e.from)} → ${wiringLabel(e.to)}`, bindingMeta(e)),
	),
	...Arr.map(runtimeEdges(diff.edgesRemoved), (e) =>
		changeRow(h, "−", "destructive", `${wiringLabel(e.from)} → ${wiringLabel(e.to)}`, bindingMeta(e)),
	),
]

/** What changed against the deploy before it; a first deploy says what it recorded. */
export const ChangesPanel = (h: H, d: V2DeploymentDetail) => {
	const snapshot = d.snapshot
	const diff = d.diff
	if (snapshot === null || diff === null)
		return Panel(h, { padded: true }).children(
			Typography(h, { size: "sm", tone: "muted" }).children(
				`Recorded as a release of ${d.services.length === 0 ? "this stack" : Arr.join(d.services, ", ")}, without infrastructure.`,
			),
		)
	const rows = changeRows(h, diff)
	// A first deploy lists only what it left unfinished; everything else in it is new.
	const unsettled = Arr.take(rows, diff.unsettled.length)
	return Panel(h).children(
		PanelHeader(h, {
			title: d.previous_id === null ? "First recorded deploy" : "What changed",
			description:
				d.previous_id === null
					? "The next deploy of this stack and stage shows its changes here."
					: "Against the deploy before it, from the resources each one declared.",
		}),
		PanelBody(h, "p-4").children(
			d.previous_id === null
				? VStack(h, { gap: "2" }).children(
						Typography(h, { size: "sm", tone: "muted" }).children(
							`${plural(snapshot.resources.length, "resource")} and ${plural(runtimeEdges(snapshot.edges).length, "binding")} recorded.`,
						),
						...(unsettled.length === 0
							? []
							: [VStack(h, { as: "ul", gap: "1" }).children(...unsettled)]),
					)
				: rows.length === 0
					? Typography(h, { size: "sm", tone: "muted" }).children(
							"No resource identity or runtime binding changes.",
						)
					: VStack(h, { as: "ul", gap: "1" }).children(...rows),
		),
	)
}

/** Which resources report as which `service.name`: how the deploy joins to telemetry. */
export const ServicesPanel = (h: H, d: V2DeploymentDetail) => {
	const unbound = unboundResources(d)
	const bindings = new Map<string, string[]>()
	for (const e of runtimeEdges(d.snapshot?.edges ?? [])) {
		const labels = bindings.get(e.from) ?? []
		const label = WIRING_KIND_LABEL[e.kind]
		if (!labels.includes(label)) labels.push(label)
		bindings.set(e.from, labels)
	}
	const declared = Arr.filter(d.snapshot?.resources ?? [], (r) => r.service !== undefined)
	return Panel(h).children(
		PanelHeader(h, {
			title: "Resources mapped to services",
			description: "Service names, provider resources and bindings from this snapshot.",
		}),
		PanelBody(h, "p-4").children(
			declared.length === 0
				? Typography(h, { size: "sm", tone: "muted" }).children("No resource declares a service yet.")
				: DividedList(h, { as: "ul", bordered: false }).children(
						...Arr.map(declared, (r) => {
							const name = resourceName(r)
							const labels = bindings.get(r.fqn) ?? []
							const updating = Arr.some(d.diff?.unsettled ?? [], (u) => u.fqn === r.fqn)
							return h.li
								.key(r.fqn)
								.class(
									"grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-3 first:pt-0 last:pb-0 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)_auto]",
								)
								.children(
									VStack(h, { gap: "0.5", className: "min-w-0" }).children(
										Typography(h, { weight: "medium", size: "ui", truncate: true })
											.attr("title", r.service ?? "")
											.children(r.service ?? ""),
										ResourceKindLabel(h, [resourceKind(r.type)], "xs"),
									),
									VStack(h, {
										gap: "0.5",
										className: "min-w-0 col-span-2 row-start-2 sm:col-auto sm:row-auto",
									}).children(
										Typography(h, { size: "xs", mono: true, truncate: true })
											.attr("title", name)
											.children(
												r.fqn,
												name !== r.fqn ? " → " + name : "",
												r.release ? " · " + releaseLabel(r.release) : "",
											),
										labels.length > 0
											? Typography(h, { size: "2xs", tone: "muted" }).children(
													Arr.join(labels, " · "),
												)
											: null,
									),
									h.div
										.class("col-start-2 row-start-1 sm:col-start-3")
										.children(
											Badge(h, { variant: updating ? "warn" : "muted" }).children(
												r.status,
											),
										),
								)
						}),
					),
			unbound.length > 0
				? h.details
						.class("mt-3 border-t pt-3 text-xs")
						.children(
							h.summary
								.class("cursor-pointer")
								.children(
									plural(unbound.length, "resource") + " with no recorded runtime binding",
								),
							h.p
								.class("my-2 text-muted-foreground")
								.children(
									"Check for external clients before retiring a resource. This snapshot only covers bindings in this stack.",
								),
							...Arr.map(unbound, (r) =>
								Typography(h, { as: "div", mono: true, className: "break-words" }).children(
									`${r.fqn} · ${resourceKind(r.type).label}`,
								),
							),
						)
				: null,
		),
	)
}

export const WiringPanel = (h: H, d: V2DeploymentDetail) =>
	Panel(h).children(
		PanelHeader(h, {
			title: "Runtime wiring",
			description: "From the bindings each resource declared, so idle ones show too.",
		}),
		PanelBody(h, "p-4").children(
			DeploymentWiring(h, { resources: d.snapshot?.resources ?? [], edges: d.snapshot?.edges ?? [] }),
		),
	)

const ALCHEMY_SNIPPET = Arr.join(
	[
		'export default Alchemy.Stack("my-app", {',
		"  providers: Cloudflare.providers(),",
		'  state: Maple.recordDeploys(Cloudflare.state(), { environment: "production", services: { api: "my-api" } }),',
		"}, program)",
	],
	"\n",
)

const RELEASE_SNIPPET = Arr.join(
	[
		"# MAPLE_API_TOKEN: an API key with the Deployments write scope, from Settings > Keys",
		`export MAPLE_API_URL=${apiPublicUrl}`,
		'maple deployments record --stack my-app --stage prd --service my-api --environment production --release "$GITHUB_SHA"',
	],
	"\n",
)

/** No deploy recorded yet: how to record one from CI. */
export const OnRamp = (h: H) =>
	ListEmpty(h, {
		icon: "RocketIcon",
		title: "No deployments recorded yet",
		description: [
			"An Alchemy stack records each deploy itself: its release, whether it succeeded, and the resources and bindings it left behind. Secrets and settings never leave the machine. Any other deploy can record its release from CI.",
		],
		content: [
			CodeBlock(h, {
				code: ALCHEMY_SNIPPET,
				language: "alchemy.run.ts",
				lang: "ts",
				className: "w-full max-w-2xl text-left",
			}),
			CodeBlock(h, {
				code: RELEASE_SNIPPET,
				language: "Any deploy, from CI",
				lang: "bash",
				className: "w-full max-w-2xl text-left",
			}),
		],
	})

/** A role without `deployments:read`: the page says which permission reads it. */
export const NotAllowed = (h: H) =>
	Empty(h, emptyFrameClass("dashed")).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "LockIcon")),
			EmptyTitle(h).children("Your role can't see deployments"),
			EmptyDescription(h).children(denialReason("deployments:read")),
		),
	)
