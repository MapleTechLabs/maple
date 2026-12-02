// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `VercelOverviewRail` (Effect UI): the team, its drains, the deploys in the window and where its audit events are. */
import type { Html } from "@effect/ui/html"
import type { VercelDeploymentSummary } from "@maple/domain/http"
import { formatLatency, formatPercent } from "@maple/ui/lib/format"
import { DetailRailGroup, DetailRailRow } from "@maple/views/kit/DetailRail"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Order, String as Str } from "effect"
import { deployLabel } from "../../../../page/infra-integrations/vercel/deploy-signals"
import {
	drainState,
	VERCEL_DRAINS,
} from "../../../../page/infra-integrations/vercel/integration/vercel-model"
import { buildDurationMs } from "../../../../page/infra-integrations/vercel/list-model"
import type { Clock } from "../../../../page/infra-integrations/vercel/view-parts"
import { AppRoute, hrefOf } from "../../../../route"
import { RelativeTime } from "../../../kit/RelativeTime"
import type { Overview } from "./derive"

type H<M> = Html.H<M>

const RAIL_DEPLOYS = 5

const settingsHref = () => hrefOf(AppRoute.Integrations({ search: { integration: "vercel" } }))
const auditLogHref = () => hrefOf(AppRoute.SecurityAuditLog({ search: { provider: "vercel" } }))

const Value = <M>(h: H<M>, text: string) =>
	Typography(h, { size: "xs", tone: "foreground", mono: true, truncate: true }).children(text)

const TeamGroup = <M>(h: H<M>, o: Overview, clock: Clock) => {
	const { status } = o
	const forwarded = Arr.filter(status.projects, (project) => project.forwarded).length
	const plan = status.team?.plan
	return DetailRailGroup(h, "Team").children(
		DetailRailRow(h, { label: "Team" }).children(Value(h, status.team?.name ?? "")),
		plan === undefined || plan === null
			? null
			: DetailRailRow(h, { label: "Plan" }).children(Value(h, Str.capitalize(plan))),
		DetailRailRow(h, { label: "Scope" }).children(
			Value(h, `${forwarded} of ${status.projects.length} projects`),
		),
		DetailRailRow(h, { label: "Sampling" }).children(Value(h, formatPercent(status.samplingRate))),
		status.lastSuccessAt === null
			? null
			: DetailRailRow(h, { label: "Last sync" }).children(
					RelativeTime(h, {
						value: status.lastSuccessAt,
						...clock,
						mono: true,
						className: "text-xs",
					}),
				),
	)
}

const DrainsGroup = <M>(h: H<M>, o: Overview) =>
	DetailRailGroup(h, "Drains").children(
		...Arr.map(VERCEL_DRAINS, (drain) => {
			const state = drainState(o.status[drain.flag], o.status.drains[drain.key])
			return HStack(h, { gap: "2", justify: "between", className: "py-1" }).children(
				HStack(h, { gap: "2", className: "shrink-0" }).children(
					StatusDot(h, { tone: state.tone }),
					Typography(h, { size: "xs", tone: "foreground" }).children(Str.capitalize(drain.name)),
				),
				Typography(h, {
					size: "2xs",
					tone: state.tone === "crit" ? "error" : state.tone === "warn" ? "warning" : "muted",
					mono: true,
					truncate: true,
				})
					.attrs({ title: state.label })
					.children(state.label),
			)
		}),
		Typography(h, { size: "2xs", className: "self-start" }).children(
			TextLink(h, { href: settingsHref() }).children("Edit drains"),
		),
	)

const deployMeta = (
	deployment: VercelDeploymentSummary,
	regressed: boolean,
): Readonly<{ text: string; warn: boolean }> => {
	const state = Str.toUpperCase(deployment.state)
	if (state === "ERROR")
		return {
			text: `build error · ${deployment.errorMessage ?? deployment.errorCode ?? "no reason given"}`,
			warn: true,
		}
	const build = buildDurationMs(deployment)
	const parts = [
		Str.toLowerCase(deployment.state),
		...(build === null ? [] : [`${formatLatency(build)} build`]),
		...(regressed ? ["5xx after deploy"] : []),
	]
	return { text: Arr.join(parts, " · "), warn: regressed }
}

const DeployItem = <M>(
	h: H<M>,
	o: Overview,
	deployment: VercelDeploymentSummary,
	regressed: boolean,
	clock: Clock,
) => {
	const meta = deployMeta(deployment, regressed)
	return VStack(h, { gap: "0.5", className: "py-1" }).children(
		HStack(h, { gap: "2" }).children(
			StatusDot(h, { tone: meta.warn ? "warn" : "ok" }),
			Typography(h, { size: "xs", tone: "foreground", weight: "medium", truncate: true }).children(
				o.projectName(deployment.projectId),
			),
			Typography(h, { size: "3xs", tone: "muted", mono: true, className: "shrink-0" }).children(
				deployLabel(deployment),
			),
		),
		deployment.commitMessage === null
			? null
			: Typography(h, {
					size: "2xs",
					tone: "soft",
					truncate: true,
					as: "p",
					className: "pl-3.5",
				}).children(deployment.commitMessage),
		HStack(h, { gap: "1", className: "pl-3.5" }).children(
			Typography(h, {
				size: "3xs",
				tone: meta.warn ? "warning" : "muted",
				mono: true,
				truncate: true,
			}).children(`${meta.text} ·`),
			RelativeTime(h, {
				value: deployment.createdAt,
				...clock,
				variant: "short",
				mono: true,
				className: "shrink-0 text-3xs text-muted-foreground",
			}),
		),
	)
}

const DeploysGroup = <M>(
	h: H<M>,
	deployments: ReadonlyArray<VercelDeploymentSummary> | null,
	o: Overview,
	clock: Clock,
) => {
	if (deployments === null) return null
	const regressed = new Set(Arr.map(o.regressions, (r) => r.deployment.id))
	const inWindow = Arr.take(
		Arr.sort(
			Arr.filter(deployments, (d) => d.createdAt >= o.window.startMs && d.createdAt <= o.window.endMs),
			Order.mapInput(Order.flip(Order.Number), (d: VercelDeploymentSummary) => d.createdAt),
		),
		RAIL_DEPLOYS,
	)
	return DetailRailGroup(h, "Deploys in this window").children(
		...(inWindow.length === 0
			? [Typography(h, { size: "2xs", tone: "muted", as: "p" }).children("No deploys in this window")]
			: Arr.map(inWindow, (deployment) =>
					DeployItem(h, o, deployment, regressed.has(deployment.id), clock),
				)),
	)
}

// Audit events are admin-only, so they live in the Security audit log: the rail points there.
const ActivityGroup = <M>(h: H<M>, o: Overview) =>
	o.status.auditLogEnabled
		? DetailRailGroup(h, "Team activity").children(
				Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
					"Audit events from this team are in the Security audit log.",
				),
				Typography(h, { size: "2xs", className: "self-start" }).children(
					TextLink(h, { href: auditLogHref() }).children("Open the audit log"),
				),
			)
		: null

export const OverviewRail = <M>(
	h: H<M>,
	o: Overview,
	deployments: ReadonlyArray<VercelDeploymentSummary> | null,
	clock: Clock,
) =>
	VStack(h).children(
		TeamGroup(h, o, clock),
		DrainsGroup(h, o),
		DeploysGroup(h, deployments, o, clock),
		ActivityGroup(h, o),
	)
