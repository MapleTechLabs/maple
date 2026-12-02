// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `VercelProjectRail` (Effect UI): the project's facts, its slowest functions, the hosts it calls and
 * its recent build times, on every tab.
 */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type {
	VercelDeploymentSummary,
	VercelInfraDependency,
	VercelInfraFunction,
	VercelIntegrationStatus,
} from "@maple/domain/http"
import { formatErrorRate, formatLatency, formatPercent } from "@maple/ui/lib/format"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { DetailRailGroup, DetailRailMetaRow } from "@maple/views/kit/DetailRail"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { type ToneBar, ToneBars } from "@maple/views/kit/ToneBars"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { deployLabel } from "../../../../page/infra-integrations/vercel/deploy-signals"
import { percentOf } from "../../../../page/infra-integrations/vercel/integration/vercel-model"
import {
	type BuildOutcome,
	buildTimes,
	slowestFunctions,
	topDependencies,
} from "../../../../page/infra-integrations/vercel/project-rail"
import type { Clock } from "../../../../page/infra-integrations/vercel/view-parts"
import { RelativeTime } from "../../../kit/RelativeTime"
import { failureOf, valueOf } from "../../infra/kit/results"

type H<M> = Html.H<M>
type Read<A> = AsyncResult.AsyncResult<A, LoadFailure>

const Note = <M>(h: H<M>, text: string) =>
	Typography(h, { size: "2xs", tone: "muted", as: "p", className: "leading-relaxed" }).children(text)

const RailLoading = <M>(h: H<M>) => [
	Skeleton(h, { className: "h-4 w-full" }),
	Skeleton(h, { className: "h-4 w-2/3" }),
]

/**
 * A group over one read: a skeleton while it loads, nothing when it failed (the tab that owns the
 * read says so), its drain is off or it is not read.
 */
const ReadGroup = <A, M>(
	h: H<M>,
	label: string,
	read: Read<A>,
	body: (value: A) => ReadonlyArray<View.Content<M> | null>,
) => {
	const value = valueOf(read)
	if (value !== null) return DetailRailGroup(h, label).children(...body(value))
	return AsyncResult.isInitial(read) && read.waiting
		? DetailRailGroup(h, label).children(...RailLoading(h))
		: null
}

/** A route or host, then its figures: the rail's three-column row. */
const FigureRow = <M>(h: H<M>, key: string, figures: ReadonlyArray<View.Content<M>>) =>
	HStack(h, { gap: "3", align: "baseline", className: "py-1" })
		.key(key)
		.children(
			Typography(h, {
				size: "2xs",
				tone: "foreground",
				mono: true,
				truncate: true,
				className: "min-w-0 flex-1",
			})
				.attrs({ title: key })
				.children(key),
			...figures,
		)

const Figure = <M>(h: H<M>, text: string, tone: "soft" | "muted" | "warning" = "soft") =>
	Typography(h, { size: "2xs", tone, numeric: true, className: "shrink-0" }).children(text)

const forwarding = (status: VercelIntegrationStatus): string => {
	const drains = Arr.filter(
		[
			["logs", status.logsEnabled],
			["traces", status.tracesEnabled],
			["AI Gateway", status.aiGatewayEnabled],
			["vitals", status.speedInsightsEnabled],
			["analytics", status.webAnalyticsEnabled],
		] as const,
		([, on]) => on,
	)
	return drains.length === 0
		? "nothing"
		: Arr.join(
				Arr.map(drains, ([name]) => name),
				", ",
			)
}

const ProjectGroup = <M>(
	h: H<M>,
	options: Readonly<{
		status: Read<VercelIntegrationStatus>
		projectId: string
		clock: Clock
		onRetryStatus: M
	}>,
) => {
	const failure = failureOf(options.status)
	if (failure !== null)
		return DetailRailGroup(h, "Project").children(
			ErrorState(h, {
				failure,
				title: "Couldn't load the Vercel connection",
				variant: "quiet",
				onRetry: options.onRetryStatus,
			}),
		)
	const status = valueOf(options.status)
	if (status === null) return DetailRailGroup(h, "Project").children(...RailLoading(h))
	const project = Arr.findFirst(status.projects, (p) => p.id === options.projectId)
	const framework = project._tag === "Some" ? project.value.framework : null
	const production = project._tag === "Some" ? project.value.productionDeployment : null
	return DetailRailGroup(h, "Project").children(
		DetailRailMetaRow(h, { label: "framework", value: framework }),
		DetailRailMetaRow(h, {
			label: "production",
			value: production?.url,
			display:
				production === null
					? undefined
					: TextLink(h, { href: `https://${production.url}`, tone: "inherit" })
							.attrs({ target: "_blank", rel: "noopener noreferrer" })
							.children(production.url),
		}),
		DetailRailMetaRow(h, {
			label: "deployed",
			value: production === null ? null : deployLabel(production),
			display:
				production === null
					? undefined
					: RelativeTime(h, { value: production.createdAt, ...options.clock, variant: "short" }),
		}),
		DetailRailMetaRow(h, { label: "forwarding", value: forwarding(status) }),
	)
}

const BAR_TONE = { ready: "ok", failed: "crit", canceled: "neutral" } as const satisfies Record<
	BuildOutcome,
	ToneBar["tone"]
>

const BuildGroup = <M>(h: H<M>, deployments: Read<ReadonlyArray<VercelDeploymentSummary>>) =>
	ReadGroup(h, "Build time", deployments, (rows) => {
		const times = buildTimes(rows)
		if (times.bars.length === 0) return [Note(h, "No finished builds yet")]
		const caption = [
			times.medianMs === null ? null : `median ${formatLatency(times.medianMs)}`,
			times.failed === 0 ? null : `${times.failed} failed`,
			times.canceled === 0 ? null : `${times.canceled} canceled`,
		]
		return [
			ToneBars(h, {
				label: `Build times of the last ${times.bars.length} builds`,
				bars: Arr.map(times.bars, (bar) => ({
					key: bar.deployment.id,
					value: bar.durationMs ?? 0,
					tone: BAR_TONE[bar.outcome],
					title: `${deployLabel(bar.deployment)} · ${bar.outcome} · ${bar.durationMs === null ? "no time" : formatLatency(bar.durationMs)}`,
				})),
			}),
			Typography(h, { size: "3xs", tone: "muted", mono: true }).children(
				Arr.join(
					Arr.filter(caption, (part): part is string => part !== null),
					" · ",
				),
			),
		]
	})

const FunctionsGroup = <M>(h: H<M>, functions: Read<ReadonlyArray<VercelInfraFunction>>) =>
	ReadGroup(h, "Slowest functions", functions, (rows) =>
		rows.length === 0
			? [Note(h, "No function invocations in this window")]
			: Arr.map(slowestFunctions(rows), (fn) => {
					const cold = percentOf(fn.coldStarts, fn.invocations)
					return FigureRow(h, fn.route === "" ? "(no route)" : fn.route, [
						Figure(h, formatLatency(fn.p95DurationMs)),
						Figure(h, cold === null ? "0%" : formatPercent(cold / 100), "muted"),
					])
				}),
	)

const DependenciesGroup = <M>(
	h: H<M>,
	dependencies: Read<ReadonlyArray<VercelInfraDependency>>,
	serviceMapHref: string,
) =>
	ReadGroup(h, "Calls out to", dependencies, (rows) => [
		...(rows.length === 0
			? [Note(h, "No outbound calls in this window")]
			: Arr.map(topDependencies(rows), (dependency) => {
					const rate = dependency.calls > 0 ? dependency.errors / dependency.calls : 0
					return FigureRow(h, dependency.host, [
						Figure(h, formatLatency(dependency.p95DurationMs)),
						Figure(h, formatErrorRate(rate), rate >= 0.01 ? "warning" : "muted"),
					])
				})),
		Typography(h, { size: "2xs", className: "pt-1" }).children(
			TextLink(h, { href: serviceMapHref, tone: "muted" }).children("Service map"),
		),
	])

export type ProjectRailOptions<M> = Readonly<{
	projectId: string
	status: Read<VercelIntegrationStatus>
	functions: Read<ReadonlyArray<VercelInfraFunction>>
	dependencies: Read<ReadonlyArray<VercelInfraDependency>>
	deployments: Read<ReadonlyArray<VercelDeploymentSummary>>
	clock: Clock
	serviceMapHref: string
	onRetryStatus: M
}>

/** `VercelProjectRail`. */
export const ProjectRail = <M>(h: H<M>, options: ProjectRailOptions<M>) => {
	const tracesOff = valueOf(options.status)?.tracesEnabled === false
	return VStack(h).children(
		ProjectGroup(h, options),
		tracesOff ? null : FunctionsGroup(h, options.functions),
		tracesOff ? null : DependenciesGroup(h, options.dependencies, options.serviceMapHref),
		BuildGroup(h, options.deployments),
	)
}
