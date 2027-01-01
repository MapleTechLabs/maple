/**
 * Runtime renderer for the weekly digest email.
 *
 * The markup lives in `templates/` and is compiled to
 * `src/generated/weekly-digest.ts` (`bun run --cwd packages/email build`).
 * This module only splices those strings together, so it is safe to import
 * from a Cloudflare Worker's request path.
 */
import { FRAGMENTS, PAGE } from "./generated/weekly-digest"
import { escapeHtml } from "@maple/strings"
import { fill, preheaderPadding, truncate } from "./template"
import { brandValues } from "./brand"
import { C, deltaPalette, deltaParts, rowBorder, trendColor } from "./delta-render"
import {
	deriveDigestStatus,
	fmtBytes,
	fmtErrRate,
	fmtLatency,
	fmtNum,
	fmtScopeLabel,
	fmtScopeValue,
	fmtSilentServices,
	type Delta,
	type DigestBreakdownRow,
	type DigestEnvironmentGroup,
	type DigestSeriesPoint,
	type DigestService,
	type DigestStatusLevel,
	type DigestTopError,
	type WeeklyDigestProps,
} from "./weekly-digest-core"
import { Number as Num, Array as Arr, Schema } from "effect"

// Re-export the markup-free core so existing importers keep working. New code
// that only needs types/derivation should import "./weekly-digest-core"
// directly and leave the compiled markup out of its module graph.
export {
	computeDelta,
	deriveDigestStatus,
	type Delta,
	type DigestBreakdownRow,
	type DigestEnvironmentGroup,
	type DigestScope,
	type DigestSeriesPoint,
	type DigestService,
	type DigestStatus,
	type DigestStatusLevel,
	type DigestTopError,
	type WeeklyDigestProps,
} from "./weekly-digest-core"

const STATUS_THEME: Record<
	DigestStatusLevel,
	{ accent: string; bannerBg: string; pillBg: string; pillFg: string }
> = {
	healthy: {
		accent: C.green,
		bannerBg: "rgba(74,168,101,0.09)",
		pillBg: "#2d6b3d",
		pillFg: "#d6f0de",
	},
	watch: {
		accent: C.amber,
		bannerBg: "rgba(232,160,42,0.09)",
		pillBg: "#7a5410",
		pillFg: "#f7e6c4",
	},
	critical: {
		accent: C.red,
		bannerBg: "rgba(232,93,74,0.10)",
		pillBg: "#8b3530",
		pillFg: "#f8d8d2",
	},
} satisfies Record<DigestStatusLevel, { accent: string; bannerBg: string; pillBg: string; pillFg: string }>

function deltaPill(delta: Delta, invertColor = false): string {
	const { arrow, value } = deltaParts(delta, invertColor)
	const palette = deltaPalette(delta, invertColor)

	return fill(FRAGMENTS.deltaPill, {
		bg: palette.bg,
		color: palette.color,
		arrow,
		value,
	})
}

/** Bare arrow + magnitude line, used under service and breakdown request counts. */
function trendLine(fragment: string, delta: Delta): string {
	const { arrow, value } = deltaParts(delta, false)
	return fill(fragment, { color: trendColor(delta), arrow, value })
}

function errRateColor(rate: number): string {
	if (rate >= 5) return C.red
	if (rate >= 1) return C.amber
	return C.fgMuted
}

function statusDotColor(rate: number): string {
	if (rate >= 5) return C.red
	if (rate >= 1) return C.amber
	return C.green
}

const MAX_BAR = 52

function sparkline(series: ReadonlyArray<DigestSeriesPoint>): {
	bars: string
	labels: string
} {
	const maxReq = Num.ReducerMax.combineAll([1, ...Arr.map(series, (point) => point.requests)])
	const bars = Arr.map(series, (point) => {
		const reqH =
			point.requests > 0
				? Num.ReducerMax.combine(
						2,
						Num.round(Num.multiply(Num.divideUnsafe(point.requests, maxReq), MAX_BAR), 0),
					)
				: 0
		let errH =
			point.requests > 0
				? Num.round(Num.multiply(Num.divideUnsafe(point.errors, point.requests), reqH), 0)
				: 0
		if (point.errors > 0) errH = Num.ReducerMax.combine(2, errH)
		errH = Num.ReducerMin.combine(errH, reqH)
		const okH = Num.ReducerMax.combine(0, Num.subtract(reqH, errH))
		return fill(
			FRAGMENTS.sparkBar,
			{},
			{
				barOk:
					okH > 0
						? fill(FRAGMENTS.barOk, {
								h: String(okH),
								radiusBottom: errH > 0 ? "0" : "3px",
							})
						: "",
				barErr:
					errH > 0
						? fill(FRAGMENTS.barErr, {
								h: String(errH),
								radiusTop: okH > 0 ? "0" : "3px",
							})
						: "",
			},
		)
	})
	const labels = Arr.map(series, (point) => fill(FRAGMENTS.sparkLabel, { label: point.label }))
	return { bars: Arr.join(bars, ""), labels: Arr.join(labels, "") }
}

function summaryCard(label: string, value: string, delta: Delta, invertColor = false): string {
	return fill(FRAGMENTS.summaryCard, { label, value }, { deltaPill: deltaPill(delta, invertColor) })
}

function errorRow(error: DigestTopError, index: number, total: number): string {
	const affected = error.affectedServices
	return fill(
		FRAGMENTS.errorRow,
		{
			rowBorder: rowBorder(index, total),
			index: String(Num.increment(index)),
			message: truncate(error.message, 64),
			count: fmtNum(error.count),
		},
		{
			newBadge: error.isNew === true ? FRAGMENTS.newBadge : "",
			affectedServices:
				affected != null && affected > 0
					? fill(FRAGMENTS.affectedServices, {
							text: `${affected} service${affected === 1 ? "" : "s"} affected`,
						})
					: "",
		},
	)
}

const encodeList = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)))

/**
 * A service row's deep link, carrying the environment so the page opens on the
 * same slice the row describes rather than the service's org-wide totals.
 *
 * Namespace is deliberately not in the URL: `/services/$serviceName` has no
 * `namespaces` search field (`ServiceSearch` in `apps/web/src/route/search.ts`),
 * so the parameter would be silently dropped and the link would read as scoped
 * while showing cross-namespace totals. Namespace scoping on that page is the
 * global namespace pin, not a URL param.
 */
function serviceUrl(baseUrl: string, window: WeeklyDigestProps["window"], service: DigestService): string {
	const params = new URLSearchParams(window)
	// The page reads a JSON list: a bare name fails to decode and opens "Page not found".
	if (service.environment !== "") params.set("environments", encodeList([service.environment]))
	return `${baseUrl}/services/${encodeURIComponent(service.name)}?${params.toString()}`
}

/** The Errors page on the digest's environment: it filters by one, so a digest over several opens unfiltered. */
function errorsUrl(props: WeeklyDigestProps): string {
	const [environment, ...others] = props.scope.environments
	if (environment === undefined || others.length > 0) return `${props.baseUrl}/errors`
	return `${props.baseUrl}/errors?${new URLSearchParams({ env: environment || "unknown" }).toString()}`
}

/**
 * A service row. The namespace always earns a chip when set; the environment
 * only does when the table is not already grouped by it (`showEnvChip`), so a
 * grouped table does not repeat "prod" on every row under the "PROD" header.
 */
function serviceRow(
	service: DigestService,
	index: number,
	total: number,
	baseUrl: string,
	window: WeeklyDigestProps["window"],
	showEnvChip: boolean,
): string {
	const chips = Arr.filter(
		[
			showEnvChip && service.environment !== "" ? service.environment : null,
			service.namespace !== "" ? service.namespace : null,
		],
		(label): label is string => label !== null,
	)

	return fill(
		FRAGMENTS.serviceRow,
		{
			rowBorder: rowBorder(index, total),
			url: serviceUrl(baseUrl, window, service),
			dotColor: statusDotColor(service.errorRate),
			name: truncate(service.name, 24),
			requests: fmtNum(service.requests),
			errRate: fmtErrRate(service.errorRate),
			errRateColor: errRateColor(service.errorRate),
			p95: fmtLatency(service.p95Ms),
		},
		{
			serviceRequestsDelta: trendLine(FRAGMENTS.serviceRequestsDelta, service.requestsDelta),
			serviceScope: Arr.join(
				Arr.map(chips, (label) => fill(FRAGMENTS.scopeChip, { label })),
				"",
			),
		},
	)
}

/**
 * Service health, split into one block per environment.
 *
 * A single-environment org gets no headers at all — the block would carry no
 * information the summary cards do not already have. The row borders are
 * computed against the flattened row sequence so the last row of the table (not
 * of each group) is the one without a separator.
 */
function servicesSection(
	groups: ReadonlyArray<DigestEnvironmentGroup>,
	baseUrl: string,
	window: WeeklyDigestProps["window"],
): string {
	const totalRows = Arr.reduce(groups, 0, (sum, group) => Num.sum(sum, group.services.length))
	if (totalRows === 0) return ""

	const showHeaders = groups.length > 1
	const rows: string[] = []
	let rendered = 0

	for (const group of groups) {
		if (showHeaders) {
			rows.push(
				fill(
					FRAGMENTS.envGroupHeader,
					{
						environment: fmtScopeValue(group.environment),
						requests: fmtNum(group.requests),
					},
					{ groupDelta: trendLine(FRAGMENTS.serviceRequestsDelta, group.requestsDelta) },
				),
			)
		}
		for (const service of group.services) {
			rows.push(serviceRow(service, rendered, totalRows, baseUrl, window, !showHeaders))
			rendered = Num.increment(rendered)
		}
	}

	return fill(FRAGMENTS.servicesSection, {}, { serviceRows: Arr.join(rows, "\n") })
}

function breakdownTable(heading: string, rows: ReadonlyArray<DigestBreakdownRow>): string {
	if (rows.length < 2) return ""
	return fill(
		FRAGMENTS.breakdownTable,
		{ heading },
		{
			breakdownRows: Arr.join(
				Arr.map(rows, (row, index) =>
					fill(
						FRAGMENTS.breakdownRow,
						{
							rowBorder: rowBorder(index, rows.length),
							label: truncate(fmtScopeValue(row.label), 28),
							requests: fmtNum(row.requests),
							errRate: fmtErrRate(row.errorRate),
							errRateColor: errRateColor(row.errorRate),
						},
						{ breakdownDelta: trendLine(FRAGMENTS.serviceRequestsDelta, row.requestsDelta) },
					),
				),
				"\n",
			),
		},
	)
}

export function renderWeeklyDigest(props: WeeklyDigestProps): string {
	const { orgName, dateRange, summary, series, topErrors, ingestion, environmentGroups, breakdown } = props
	const status = deriveDigestStatus(props)
	const theme = STATUS_THEME[status.level]

	const previewText = `${status.label === "HEALTHY" ? "" : `${status.label} · `}${fmtNum(summary.requests.value)} reqs, ${fmtNum(summary.errors.value)} errors — ${orgName} weekly digest`

	const statusBanner = fill(
		FRAGMENTS.statusBanner,
		{
			accent: theme.accent,
			bannerBg: theme.bannerBg,
			pillBg: theme.pillBg,
			pillFg: theme.pillFg,
			label: status.label,
			headline: status.headline,
		},
		{
			biggestMover: Arr.join(
				Arr.map(
					Arr.filter(
						[status.biggestMover, fmtSilentServices(props.silentServices ?? [])],
						(text): text is string => text !== null,
					),
					(text) => fill(FRAGMENTS.biggestMover, { text }),
				),
				"",
			),
		},
	)

	let sparklineSection = ""
	if (series.length > 0) {
		const { bars, labels } = sparkline(series)
		sparklineSection = fill(
			FRAGMENTS.sparklineSection,
			{ totalRequests: fmtNum(summary.requests.value) },
			{ deltaPill: deltaPill(summary.requests.delta), sparkBars: bars, sparkLabels: labels },
		)
	}

	const errorsSection =
		topErrors.length === 0
			? ""
			: fill(
					FRAGMENTS.errorsSection,
					{ errorsUrl: errorsUrl(props) },
					{
						errorRows: Arr.join(
							Arr.map(topErrors, (error, index) => errorRow(error, index, topErrors.length)),
							"\n",
						),
					},
				)

	const ingestionCells = Arr.join(
		Arr.map(
			[
				{ label: "Logs", value: fmtNum(ingestion.logs), delta: null },
				{ label: "Traces", value: fmtNum(ingestion.traces), delta: null },
				{ label: "Metrics", value: fmtNum(ingestion.metrics), delta: null },
				{
					label: "Total",
					value: fmtBytes(ingestion.totalBytes),
					delta: summary.dataVolume.delta,
				},
			],
			({ label, value, delta }) =>
				fill(
					FRAGMENTS.ingestionCell,
					{ label, value },
					{ ingestionDelta: delta === null ? "" : trendLine(FRAGMENTS.ingestionDelta, delta) },
				),
		),
		"",
	)

	const scopeLabel = fmtScopeLabel(props.scope)

	return fill(
		PAGE,
		{
			previewText,
			orgName: truncate(orgName, 32),
			dateStart: dateRange.start,
			dateEnd: dateRange.end,
			// `service_usage` has no environment or namespace column, so a scoped
			// digest narrows ingestion by service membership instead. Say so rather
			// than presenting an approximation as exact.
			ingestionHeading: ingestion.approximate ? "Ingestion (by service, approx.)" : "Ingestion",
			dashboardUrl: props.dashboardUrl,
			baseUrl: props.baseUrl,
			unsubscribeUrl: props.unsubscribeUrl,
			...brandValues(props.brand, props.baseUrl),
		},
		{
			preheaderPad: escapeHtml(preheaderPadding(previewText)),
			scopeLine: scopeLabel === null ? "" : fill(FRAGMENTS.scopeLine, { text: scopeLabel }),
			statusBanner,
			sparklineSection,
			summaryRowOne: `${summaryCard("Requests", fmtNum(summary.requests.value), summary.requests.delta)}${summaryCard("Errors", fmtNum(summary.errors.value), summary.errors.delta, true)}`,
			summaryRowTwo: `${summaryCard(
				"P95 Latency",
				summary.requests.value === 0 ? "—" : fmtLatency(summary.p95Latency.valueMs),
				summary.requests.value === 0 ? { kind: "none" } : summary.p95Latency.delta,
				true,
			)}${summaryCard("Data Volume", fmtBytes(summary.dataVolume.valueBytes), summary.dataVolume.delta)}`,
			breakdownSections: `${breakdownTable("By environment", breakdown.environments)}${breakdownTable("By namespace", breakdown.namespaces)}`,
			servicesSection: servicesSection(environmentGroups, props.baseUrl, props.window),
			errorsSection,
			ingestionCells,
		},
	)
}
