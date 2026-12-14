// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Vercel project page's sections (Effect UI), as `page/infra-integrations/vercel/sections`:
 * each draws its own failed, loading, empty and drain-off state, so the page composes them without
 * checking first. Builds and functions here; dependencies and real users in `UserSections`.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { VercelDeploymentSummary, VercelInfraFunction } from "@maple/domain/http"
import { formatWarehouseDateTime } from "@maple/query-client"
import { ERROR_RATE_TEXT, errorRateLevel } from "@maple/ui/lib/error-rate"
import { EMPTY_VALUE, formatLatency, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, String as Str, Option } from "effect"
import { deploymentStateLabel, deploymentTone, percentOf } from "../model/vercel/integration/vercel-model"
import { buildDurationMs, isFailedBuild, vercelBuildLogAttrs } from "../model/vercel/list-model"
import { type Clock, LEAD_COLUMN, ROW_CLASS } from "../model/vercel/view-parts"
import { AppRoute, hrefOf } from "../../../route"
import { ColumnHead, DataTable, DataTableEmpty, SkeletonRows } from "../../../kit/DataTable"
import { RelativeTime } from "../../../kit/RelativeTime"
import { SectionHeading } from "../../../kit/SectionHeading"
import { DrainNotice } from "./Parts"
import { PickableRow } from "./Rows"

type H<M> = Html.H<M>
type Content<M> = View.Content<M> | null

/** One read behind a section, and the message that asks for it again. */
export type SectionRead<A, M> = Readonly<{ value: A | null; failure: LoadFailure | null; onRetry: M }>

/** A drain the connection does not forward: what turning it on adds. */
export type DrainOff = Readonly<{ lead: string; text: string }>

export const NUM = typographyClass({ size: "xs", tone: "soft", numeric: true, className: "text-right" })

export type SectionOptions<A, M> = Readonly<{
	title: string
	hint?: string | undefined
	actions?: View.Content<M> | undefined
	read: SectionRead<A, M>
	/** Set when the drain feeding the section is off: the notice replaces the read. */
	off?: DrainOff | null | undefined
	failure: string
	loading: () => ReadonlyArray<Content<M>>
	body: (data: A) => ReadonlyArray<Content<M>>
}>

/** A titled section over one read: the drain-off notice, the failure, a skeleton, or the body. */
export const ReadSection = <A, M>(h: H<M>, options: SectionOptions<A, M>) => {
	const heading = SectionHeading(h, { title: options.title, hint: options.hint, actions: options.actions })
	const off = options.off ?? null
	if (off !== null)
		return h.section
			.class("space-y-3")
			.children(heading, DrainNotice(h, { ...off, actionLabel: "Turn on in settings" }))
	const { failure, value } = options.read
	return h.section.class("space-y-3").children(
		heading,
		...(failure !== null
			? [
					ErrorState(h, {
						failure,
						title: options.failure,
						onRetry: options.read.onRetry,
						variant: "row",
					}),
				]
			: value === null
				? options.loading()
				: options.body(value)),
	)
}

export const TableLoading = <M>(h: H<M>, label: string, rows = 3): ReadonlyArray<Content<M>> => [
	DataTable(
		h,
		{ ariaLabel: label },
		[],
		SkeletonRows(h, rows, () => [Skeleton(h, { className: "h-3 w-full" })]),
	),
]

const durationText = (ms: number | null) => (ms === null ? EMPTY_VALUE : formatLatency(ms))

// Builds

const MINUTE = 60_000

/** The logs explorer at one deployment's build output, over the build's own window. */
export const buildLogsHref = (deployment: VercelDeploymentSummary, nowMs: number): string =>
	hrefOf(
		AppRoute.Logs({
			search: {
				attrs: [...vercelBuildLogAttrs(deployment.id)],
				startTime: formatWarehouseDateTime(Num.subtract(deployment.createdAt, MINUTE)),
				endTime: formatWarehouseDateTime(
					Num.sum(deployment.readyAt ?? nowMs, Num.multiply(5, MINUTE)),
				),
			},
		}),
	)

const BuildCommit = <M>(h: H<M>, deployment: VercelDeploymentSummary, failed: boolean) => {
	const reason = Arr.join(
		Arr.filter([deployment.errorCode ?? "", deployment.errorMessage ?? ""], Str.isNonEmpty),
		": ",
	)
	return VStack(h, { gap: "0.5", grow: true, className: "w-0 min-w-[220px]" }).children(
		HStack(h, { as: "span", align: "baseline", gap: "2" }).children(
			deployment.branch === null || deployment.branch === ""
				? null
				: Typography(h, {
						size: "2xs",
						tone: "soft",
						mono: true,
						className: "max-w-[40%] shrink-0",
						truncate: true,
					}).children(deployment.branch),
			Typography(h, { size: "xs", tone: "foreground", truncate: true })
				.attrs({ title: deployment.commitMessage ?? undefined })
				.children(
					deployment.commitMessage === null
						? deployment.url
						: (Str.split(deployment.commitMessage, "\n")[0] ?? deployment.url),
				),
			deployment.commitSha === null || deployment.commitSha === ""
				? null
				: Typography(h, { size: "3xs", tone: "muted", mono: true, className: "shrink-0" }).children(
						Str.slice(0, 7)(deployment.commitSha),
					),
		),
		failed && reason !== ""
			? Typography(h, { size: "2xs", mono: true, truncate: true, className: TONE_TEXT.crit })
					.attrs({ title: reason })
					.children(reason)
			: null,
	)
}

const BuildRow = <M>(
	h: H<M>,
	deployment: VercelDeploymentSummary,
	clock: Clock,
	projectName: ((projectId: string) => string) | null,
) =>
	HStack(h, { gap: "4", className: ROW_CLASS })
		.key(deployment.id)
		.children(
			HStack(h, { as: "span", gap: "1.5", className: "w-[104px] shrink-0 text-xs" }).children(
				StatusDot(h, { tone: deploymentTone(deployment.state), size: "lg" }),
				deploymentStateLabel(deployment.state),
			),
			projectName === null
				? null
				: Typography(h, {
						size: "xs",
						tone: "foreground",
						mono: true,
						truncate: true,
						className: "w-[140px] shrink-0",
					}).children(projectName(deployment.projectId)),
			BuildCommit(h, deployment, isFailedBuild(deployment)),
			Typography(h, {
				size: "2xs",
				tone: "muted",
				className: "hidden w-[88px] shrink-0 md:block",
			}).children(deployment.target ?? "preview"),
			h.span.class(cn(NUM, "w-[72px] shrink-0")).children(durationText(buildDurationMs(deployment))),
			h.span.class("w-[72px] shrink-0 text-right").children(
				RelativeTime(h, {
					value: deployment.createdAt,
					...clock,
					variant: "short",
					mono: true,
					className: typographyClass({ size: "2xs", tone: "muted" }),
				}),
			),
			HStack(h, { as: "span", gap: "2", justify: "end", className: "w-[96px] shrink-0" }).children(
				Typography(h, { size: "2xs" }).children(
					TextLink(h, { href: buildLogsHref(deployment, clock.nowMs), tone: "muted" }).children(
						"Build logs",
					),
				),
				deployment.inspectorUrl === null
					? null
					: TextLink(h, { href: deployment.inspectorUrl, tone: "muted" })
							.attrs({
								target: "_blank",
								rel: "noopener noreferrer",
								"aria-label": "Open in Vercel",
								title: "Open in Vercel",
							})
							.children(Icon(h, "ExternalLinkIcon", { size: 12 })),
			),
		)

/** Recent deployments with their build time, state and why a failed one stopped. */
export const BuildsSection = <M>(
	h: H<M>,
	options: Readonly<{
		read: SectionRead<ReadonlyArray<VercelDeploymentSummary>, M>
		clock: Clock
		/** Names each row's project: the team-wide list. Null on one project's page. */
		projectName: ((projectId: string) => string) | null
	}>,
) => {
	const rows = options.read.value
	const failedCount = rows === null ? 0 : Arr.filter(rows, isFailedBuild).length
	return ReadSection(h, {
		title: "Builds",
		hint:
			rows === null || rows.length === 0
				? "newest first, from Vercel's API"
				: failedCount === 0
					? "newest first, none failed"
					: `newest first, ${failedCount} failed`,
		read: options.read,
		failure: "Couldn't load builds",
		loading: () => TableLoading(h, "Builds"),
		body: (deployments) => [
			DataTable(
				h,
				{ ariaLabel: "Builds" },
				[
					ColumnHead<M>(h, { label: "State", width: "w-[104px]" }),
					...(options.projectName === null
						? []
						: [ColumnHead<M>(h, { label: "Project", width: "w-[140px]" })]),
					ColumnHead<M>(h, { label: "Commit", width: "w-0 flex-1 min-w-[220px]" }),
					ColumnHead<M>(h, { label: "Target", width: "w-[88px]", hidden: "hidden md:flex" }),
					ColumnHead<M>(h, { label: "Build", width: "w-[72px]", align: "right" }),
					ColumnHead<M>(h, { label: "Created", width: "w-[72px]", align: "right" }),
					ColumnHead<M>(h, { label: "", width: "w-[96px]" }),
				],
				deployments.length === 0
					? [
							DataTableEmpty(h, [
								"No builds recorded yet. Maple reads them from Vercel every few minutes.",
							]),
						]
					: Arr.map(deployments, (deployment) =>
							BuildRow(h, deployment, options.clock, options.projectName),
						),
			),
		],
	})
}

// Functions

export const TRACES_OFF: DrainOff = {
	lead: "Traces are off.",
	text: "Function invocations, cold starts and outbound calls come from Vercel's trace drain.",
}

const coldStartTone = (percent: number | null): string =>
	ERROR_RATE_TEXT[errorRateLevel(percent === null ? 0 : Num.divideUnsafe(percent, 100))]

const FunctionRow = <M>(
	h: H<M>,
	fn: VercelInfraFunction,
	pick: Readonly<{ isSelected: boolean; onClick: M }> | undefined,
) => {
	const percent = percentOf(fn.coldStarts, fn.invocations)
	return PickableRow(h, { key: fn.route, pick }, [
		Typography(h, {
			size: "xs",
			tone: fn.route === "" ? "muted" : "foreground",
			mono: true,
			truncate: true,
			className: LEAD_COLUMN,
		})
			.attrs({ title: fn.route })
			.children(fn.route === "" ? "(no route)" : fn.route),
		h.span.class(cn(NUM, "w-[96px]")).children(formatNumber(fn.invocations)),
		h.span
			.class(cn(NUM, "w-[120px]", coldStartTone(percent)))
			.children(
				percent === null
					? EMPTY_VALUE
					: `${formatPercent(Num.divideUnsafe(percent, 100))} · ${formatNumber(fn.coldStarts)}`,
			),
		h.span
			.class(cn(NUM, "hidden w-[80px] md:block"))
			.children(fn.initP50Ms === null ? EMPTY_VALUE : formatLatency(fn.initP50Ms)),
		h.span
			.class(cn(NUM, "w-[80px]"))
			.children(fn.initP95Ms === null ? EMPTY_VALUE : formatLatency(fn.initP95Ms)),
		h.span.class(cn(NUM, "w-[80px]")).children(formatLatency(fn.p95DurationMs)),
	])
}

/** Per route: invocations, the share that started cold and what a cold start cost. */
export const FunctionsSection = <M>(
	h: H<M>,
	options: Readonly<{
		read: SectionRead<ReadonlyArray<VercelInfraFunction>, M>
		tracesEnabled: boolean
		/** Rows narrow the charts above to their route: the picked route, and the Message a row sends. */
		select?: Readonly<{ route: string | undefined; onSelect: (route: string) => M }> | undefined
	}>,
) =>
	ReadSection(h, {
		title: "Functions",
		hint:
			options.select === undefined
				? "by route, most invoked first"
				: "by route, most invoked first · click a route to chart it alone",
		read: options.read,
		off: options.tracesEnabled ? null : TRACES_OFF,
		failure: "Couldn't load functions",
		loading: () => TableLoading(h, "Functions"),
		body: (functions) => [
			DataTable(
				h,
				{ ariaLabel: "Functions" },
				[
					ColumnHead<M>(h, { label: "Route", width: LEAD_COLUMN }),
					ColumnHead<M>(h, { label: "Invocations", width: "w-[96px]", align: "right" }),
					ColumnHead<M>(h, { label: "Cold starts", width: "w-[120px]", align: "right" }),
					ColumnHead<M>(h, {
						label: "Init p50",
						width: "w-[80px]",
						align: "right",
						hidden: "hidden md:flex",
					}),
					ColumnHead<M>(h, { label: "Init p95", width: "w-[80px]", align: "right" }),
					ColumnHead<M>(h, { label: "p95", width: "w-[80px]", align: "right" }),
				],
				functions.length === 0
					? [DataTableEmpty(h, ["No function invocations in this window"])]
					: Arr.map(functions, (fn) => {
							const select = options.select
							return FunctionRow(
								h,
								fn,
								Option.getOrUndefined(
									Option.map(Option.fromUndefinedOr(select), (select) => ({
										isSelected: select.route === fn.route,
										onClick: select.onSelect(fn.route),
									})),
								),
							)
						}),
			),
		],
	})
