// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Vercel overview's header, fleet band and states (Effect UI), as the Foldkit list's `view`. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { VercelIntegrationStatus } from "@maple/domain/http"
import { TONE_FILL } from "@maple/ui/lib/tone"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Array as Arr, String as Str } from "effect"
import {
	drainState,
	VERCEL_DRAINS,
} from "../../../../page/infra-integrations/vercel/integration/vercel-model"
import {
	inScope,
	type ProjectHealth,
	problemsFirst,
	projectHealth,
} from "../../../../page/infra-integrations/vercel/overview-model"
import type { Clock } from "../../../../page/infra-integrations/vercel/view-parts"
import type { TimeSearch } from "../../../../page/kit/view-tabs"
import type { VercelProjectScope } from "../../../../route/search"
import { HeroChip, PageHeroParts } from "../../../kit/InfraDetailParts"
import { IntegrationNotConnected } from "../../../kit/InfraIntegrationParts"
import { FLEET_BAND_BOXED, FleetBand } from "../../../kit/InfraListParts"
import { DrainNotice } from "../vercel-kit/Parts"
import type { Overview } from "./derive"
import { ProjectTable } from "./ProjectTable"

type H<M> = Html.H<M>

const VERCEL_DESCRIPTION = "Traffic, errors, cache and deploys for every project on your Vercel team."

const VercelIcon = <M>(h: H<M>) => Icon(h, "VercelIcon", { size: 16, className: "text-foreground" })

/** Nothing in the window: either nothing is forwarded yet, or the drains have not delivered. */
export const NoDataYet = <M>(h: H<M>, status: VercelIntegrationStatus) => {
	const { title, description } = status.logsEnabled
		? {
				title: "Waiting for Vercel's first logs",
				description:
					"The logs drain delivers within a minute of a request reaching a forwarded project. This page updates on its own; a quiet project needs one request.",
			}
		: status.tracesEnabled
			? {
					title: "No deployment traces in this window",
					description:
						"Only traces are forwarded, so projects appear here once they send deployment traces. Turn logs on for the connection to count requests, cache hits and errors.",
				}
			: {
					title: "Nothing is forwarded",
					description: "Turn logs or traces on for the connection to fill this page.",
				}
	return IntegrationNotConnected(h, {
		icon: VercelIcon(h),
		title,
		description,
		integration: "vercel",
		actionLabel: "Check the connection",
		actionVariant: "outline",
		docsPage: "vercel",
	})
}

/** A traces-only connection counts no requests: say why the request numbers read zero. */
export const TracesOnlyNotice = <M>(h: H<M>) =>
	DrainNotice(h, {
		lead: "Only traces are forwarded.",
		text: "Requests, cache hits and error logs come from the logs drain; latency and cold starts still show.",
		actionLabel: "Forward logs",
	})

export const NotConnected = <M>(h: H<M>) =>
	IntegrationNotConnected(h, {
		icon: VercelIcon(h),
		title: "Connect Vercel to see requests, builds and AI Gateway spend",
		description:
			"Paste a Vercel token and Maple adds drains to your team. Requests, cache hits, cold starts, builds and AI Gateway usage then show here, per project.",
		integration: "vercel",
		actionLabel: "Connect Vercel",
		docsPage: "vercel",
	})

const count = (healths: ReadonlyArray<ProjectHealth>, health: ProjectHealth) =>
	Arr.filter(healths, (h) => h === health).length

/** `VercelFleetBand`: counts over every project, whatever the table is filtered to. */
export const Band = <M>(
	h: H<M>,
	o: Overview,
	rows: NonNullable<Overview["rows"]>,
	active: VercelProjectScope | undefined,
	onScope: (scope: VercelProjectScope | undefined) => M,
) => {
	const healths = Arr.map(rows, (row) => projectHealth(row, o.window))
	const scoped = (scope: VercelProjectScope) =>
		Arr.filter(rows, (row) => inScope(row, scope, o.window)).length
	const erroring = count(healths, "erroring")
	const failed = count(healths, "failedDeploy")
	const idle = count(healths, "idle")
	const degraded = count(healths, "slow") + count(healths, "coldStarts")
	const healthy = rows.length - erroring - failed - degraded - idle
	return FleetBand<VercelProjectScope, M>(h, {
		total: rows.length,
		noun: "project",
		caption: `${healthy} healthy · ${degraded} slow · ${failed} build failing · ${erroring} erroring · ${idle} idle`,
		segments: [
			{ key: "healthy", count: healthy, className: TONE_FILL.ok },
			{ key: "slow", count: degraded, className: TONE_FILL.warn },
			{ key: "failed deploy", count: failed, className: TONE_FILL.warn },
			{ key: "erroring", count: erroring, className: TONE_FILL.crit },
			{ key: "idle", count: idle, className: TONE_FILL.neutral },
		],
		cells: [
			{
				scope: "erroring",
				label: "Serving 5xx",
				hint: "≥ 1% of requests",
				value: scoped("erroring"),
				tone: "crit",
			},
			{
				scope: "failedDeploys",
				label: "Failed deploys",
				hint: "latest deploy failed",
				value: scoped("failedDeploys"),
				tone: "warn",
			},
			{ scope: "slow", label: "Slow", hint: "p95 ≥ 1s", value: scoped("slow"), tone: "warn" },
			{
				scope: "coldStarts",
				label: "Cold-start heavy",
				hint: "≥ 10% cold",
				value: scoped("coldStarts"),
				tone: "neutral",
			},
		],
		activeScope: active,
		onScopeChange: onScope,
		className: FLEET_BAND_BOXED,
	})
}

export type TableOptions<M> = Readonly<{
	search: Readonly<{ q?: string | undefined; scope?: VercelProjectScope | undefined }>
	status: VercelIntegrationStatus
	time: TimeSearch
	clock: Clock
	onSearch: (value: string) => M
	onClearSearch: M
	onClearFilters: M
}>

export const Table = <M>(
	h: H<M>,
	o: Overview,
	rows: NonNullable<Overview["rows"]>,
	options: TableOptions<M>,
) => {
	const query = options.search.q ?? ""
	const q = Str.toLowerCase(Str.trim(query))
	const scope = options.search.scope
	const shown = Arr.filter(
		problemsFirst(rows, o.window),
		(row) =>
			(scope === undefined || inScope(row, scope, o.window)) &&
			(q === "" ||
				Str.includes(q)(Str.toLowerCase(`${row.name} ${row.framework ?? ""} ${row.projectId}`))),
	)
	return ProjectTable(h, {
		rows: Arr.map(shown, (row) => ({ row, health: projectHealth(row, o.window) })),
		total: rows.length,
		query,
		isFiltered: shown.length !== rows.length,
		notForwarded: Arr.map(
			Arr.filter(options.status.projects, (project) => !project.forwarded),
			(project) => project.name,
		),
		time: options.time,
		clock: options.clock,
		onSearch: options.onSearch,
		onClearSearch: options.onClearSearch,
		onClearFilters: options.onClearFilters,
	})
}

/** The page title with the team chip and how many of its drains are live. */
export const Header = <M>(h: H<M>, status: VercelIntegrationStatus | null) => {
	const team = status?.team ?? null
	const drains =
		status === null || !status.connected
			? []
			: Arr.flatMap(VERCEL_DRAINS, (drain) =>
					status[drain.flag] ? [drainState(true, status.drains[drain.key])] : [],
				)
	const live = Arr.filter(drains, (state) => state.tone === "ok").length
	const trailing: Array<View.Content<M>> = [
		...(team === null
			? []
			: [
					HeroChip(h, [
						team.name,
						...(team.plan === undefined || team.plan === null ? [] : [` · ${team.plan}`]),
					]),
				]),
		...(drains.length === 0
			? []
			: [
					HeroChip(h, [
						HStack(h, { as: "span", gap: "1.5" }).children(
							StatusDot(h, { tone: live === drains.length ? "ok" : "warn" }),
							`${live} of ${drains.length} drains live`,
						),
					]),
				]),
	]
	return PageHeroParts(h, { title: "Vercel", description: VERCEL_DESCRIPTION, trailing })
}
