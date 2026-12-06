// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Deployments page's pieces: the deploy list, a deploy's header, its changes and its wiring. */
import type { DeploymentDiff } from "@maple/domain/deployments"
import type { V2Deployment, V2DeploymentDetail } from "@maple/domain/http/v2"
import type { Html } from "effect/ui/html"
import { shortId } from "@maple/ui/lib/ids"
import { Badge } from "@maple/views/kit/Display"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { ListRow } from "@maple/views/kit/ListRow"
import { Panel, PanelBody, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { emptyFrameClass } from "@maple/views/ui/empty.helpers"
import { Array as Arr, String as Str } from "effect"
import { runtimeEdges, WIRING_KIND_LABEL, wiringLabel } from "../../model/kit/deployment-wiring"
import { denialReason } from "../../model/kit/session-grants"
import { AppRoute, hrefOf } from "../../../route"
import { CodeBlock } from "../../kit/CodeBlock"
import { DeploymentWiring } from "../../kit/DeploymentWiring"
import { ListEmpty } from "../../kit/ListEmpty"
import { RelativeTime } from "../../kit/RelativeTime"
import type { DeploymentsMessage } from "./messages"

type H = Html.H<DeploymentsMessage>

/** A commit as the short sha; any other release string as written. */
export const releaseLabel = (release: string | null): string =>
	release === null ? "no release" : /^[0-9a-f]{12,64}$/.test(release) ? shortId(release, "sha") : release

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`

export const deploymentHref = (id: string) => hrefOf(AppRoute.Deployments({ search: { id } }))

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
	}>,
) =>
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
							value: d.created_at,
							nowMs: options.nowMs,
							timeZone: options.timeZone,
							variant: "short",
						}),
						Typography(h, { size: "xs", tone: "muted" }).children(
							d.resource_count === 0
								? "· release only"
								: `· ${plural(d.resource_count, "resource")}`,
						),
					),
				}),
			),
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
				RelativeTime(h, { value: d.created_at, nowMs: options.nowMs, timeZone: options.timeZone }),
			),
			...(d.environment === null
				? []
				: [Typography(h, { size: "xs", tone: "muted" }).children(d.environment)]),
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

const changeRows = (h: H, diff: DeploymentDiff) => [
	...Arr.map(diff.unsettled, (r) =>
		changeRow(h, "!", "warning", r.fqn, `left ${r.status} when the deploy stopped`),
	),
	...Arr.map(diff.added, (r) => changeRow(h, "+", "success", r.fqn, r.type)),
	...Arr.map(diff.removed, (r) => changeRow(h, "−", "destructive", r.fqn, r.type)),
	...Arr.map(diff.changed, (r) => changeRow(h, "~", "primary", r.fqn, `${Arr.join(r.keys, ", ")} changed`)),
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
					? Typography(h, { size: "sm", tone: "muted" }).children("No infrastructure changes.")
					: VStack(h, { as: "ul", gap: "1" }).children(...rows),
		),
	)
}

/** Which resources report as which `service.name`: how the deploy joins to telemetry. */
export const ServicesPanel = (h: H, d: V2DeploymentDetail) => {
	const declared = Arr.filter(d.snapshot?.resources ?? [], (r) => r.service !== undefined)
	return Panel(h).children(
		PanelHeader(h, {
			title: "Resources mapped to services",
			description: "Declared by Maple.Telemetry, or by the services option on recordDeploys.",
		}),
		PanelBody(h, "p-4").children(
			declared.length === 0
				? Typography(h, { size: "sm", tone: "muted" }).children("No resource declares a service yet.")
				: HStack(h, { gap: "1.5", wrap: true }).children(
						...Arr.map(declared, (r) =>
							Badge(h, { variant: "outline" }).children(`${r.fqn} → ${r.service ?? ""}`),
						),
					),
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
		'  state: Maple.recordDeploys(Cloudflare.state(), { environment: "production" }),',
		"}, program)",
	],
	"\n",
)

const RELEASE_COMMAND =
	'maple deployments record --stack my-app --stage prd --service my-api --release "$GITHUB_SHA"'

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
				code: RELEASE_COMMAND,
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
