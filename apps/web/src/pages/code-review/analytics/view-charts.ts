/** The Analytics tab's chart cards (Effect UI): pull requests reviewed, and issues caught by severity. */
import type { CodeReviewAnalytics } from "@maple/domain/http"
import type * as Chart from "@maple/views/charts/chart"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { BarChart } from "@maple/views/kit/charts/BarChart"
import { Icon } from "@maple/views/kit/Icon"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Array as Arr, Order, Record as Rec } from "effect"
import { bucketIso } from "../model/kit/code-review-format"
import { AppRoute, hrefOf } from "../../../route"
import { AnalyticsPanel, ChartFrame } from "../kit/AnalyticsPanel"
import {
	AnalyticsMessage as Msg,
	type AnalyticsModel,
	type ChartName,
	FRAME_ID,
	type H,
	type Search,
	SEVERITY_LABELS,
	SEVERITY_SERIES,
	VOLUME_LABELS,
} from "./def"
import { RepositoryList } from "./view-lists"

const entries = (labels: Readonly<Record<string, string>>): ReadonlyArray<SelectEntry> =>
	Arr.map(Rec.toEntries(labels), ([value, label]) => ({ _tag: "Item", item: { value, label } }))

const PanelSelect = (
	h: H,
	id: string,
	value: string,
	labels: Readonly<Record<string, string>>,
	ariaLabel: string,
	onPick: (value: string) => Msg,
) =>
	Select(h, {
		key: id,
		props: { id, value, entries: entries(labels) },
		onEmit: { ChangedValue: ({ value: picked }) => onPick(picked) },
		view: (select) =>
			h.div.class("contents").children(
				SelectView(h, select, {
					entries: entries(labels),
					size: "sm",
					ariaLabel,
					className: "w-36",
				}),
			),
	})

type Rows = ReadonlyArray<Readonly<Record<string, string | number>>>

const CHART_TITLES = {
	volume: "Pull requests reviewed",
	issues: "Issues caught",
} as const satisfies Record<ChartName, string>

/** What both charts draw with: the theme, the clock and the zone. */
export type ChartEnv = Readonly<{ theme: ThemeColors; nowMs: number; timeZone: string }>

const Bars = (h: H, chart: ChartName, state: Chart.Model, data: Rows, env: ChartEnv, stacked: boolean) =>
	BarChart(h, {
		model: state,
		onMessage: (message) => Msg.GotChartMessage({ chart, message }),
		chartId: `code-review-${chart}`,
		ariaLabel: CHART_TITLES[chart],
		data,
		theme: env.theme,
		nowMs: env.nowMs,
		stacked,
		timeZone: env.timeZone,
		className: "h-full w-full",
	})

const isVolumeMetric = (value: string): value is keyof typeof VOLUME_LABELS => value in VOLUME_LABELS
const isSeverity = (value: string): value is keyof typeof SEVERITY_SERIES => value in SEVERITY_SERIES

const topRepositories = (analytics: CodeReviewAnalytics, by: "reviews" | "findings") =>
	Arr.map(
		Arr.sort(
			Arr.filter(analytics.repositories, (repo) => repo[by] > 0),
			Order.flip(
				Order.mapInput(Order.Number, (repo: CodeReviewAnalytics["repositories"][number]) => repo[by]),
			),
		).slice(0, 5),
		(repo) => ({ key: repo.repositoryId, name: repo.fullName, value: repo[by] }),
	)

export const VolumeCard = (
	h: H,
	model: AnalyticsModel,
	search: Search,
	analytics: CodeReviewAnalytics,
	env: ChartEnv,
) => {
	const metric = isVolumeMetric(model.volumeMetric) ? model.volumeMetric : "pullRequests"
	const label = VOLUME_LABELS[metric]
	const rows = Arr.map(analytics.series, (point) => ({
		bucket: bucketIso(point.bucket),
		[label]: point[metric],
	}))
	return AnalyticsPanel(
		h,
		{
			title: CHART_TITLES.volume,
			control: PanelSelect(
				h,
				`${FRAME_ID}-volume`,
				model.volumeMetric,
				VOLUME_LABELS,
				"Volume metric",
				(value) => Msg.PickedVolumeMetric({ value }),
			),
			footer: RepositoryList(
				h,
				"Top repositories by reviews",
				topRepositories(analytics, "reviews"),
				search,
			),
		},
		[
			ChartFrame(h, analytics.current.reviews === 0, () =>
				Bars(h, "volume", model.volumeChart, rows, env, false),
			),
		],
	)
}

const severityRows = (analytics: CodeReviewAnalytics, severity: string) =>
	Arr.map(analytics.series, (point) =>
		isSeverity(severity)
			? { bucket: bucketIso(point.bucket), [SEVERITY_SERIES[severity]]: point[severity] }
			: {
					bucket: bucketIso(point.bucket),
					[SEVERITY_SERIES.critical]: point.critical,
					[SEVERITY_SERIES.warn]: point.warn,
					[SEVERITY_SERIES.info]: point.info,
				},
	)

export const IssuesCard = (
	h: H,
	model: AnalyticsModel,
	search: Search,
	analytics: CodeReviewAnalytics,
	env: ChartEnv,
) => {
	const href = hrefOf(
		AppRoute.CodeReviewIssues({
			search: {
				startTime: search.startTime,
				endTime: search.endTime,
				timePreset: search.timePreset,
				repo: search.repo,
				author: search.author,
			},
		}),
	)
	const footer = VStack(h, { gap: "3" }).children(
		RepositoryList(
			h,
			"Repositories with the most issues",
			topRepositories(analytics, "findings"),
			search,
		),
		TextLink(h, {
			href,
			tone: "muted",
			size: "sm",
			className: "self-center underline-offset-4",
		}).children("See all issues caught", Icon(h, "ArrowRightIcon", { size: 14 })),
	)
	return AnalyticsPanel(
		h,
		{
			title: CHART_TITLES.issues,
			control: PanelSelect(
				h,
				`${FRAME_ID}-severity`,
				model.severity,
				SEVERITY_LABELS,
				"Severity",
				(value) => Msg.PickedSeverity({ value }),
			),
			footer,
		},
		[
			ChartFrame(h, analytics.current.findings === 0, () =>
				Bars(h, "issues", model.issuesChart, severityRows(analytics, model.severity), env, true),
			),
		],
	)
}
