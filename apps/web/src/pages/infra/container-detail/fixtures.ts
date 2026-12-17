// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The container detail on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer, Stream } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	ReadContainerSeries,
	ReadContainerSummary,
	RefreshInfra,
	RetryContainerSummary,
} from "../../../queries/infra"
import { answerEffect } from "../containers-list/fixtures"
import { fixtureInfraWindow, fixtureIngestKey } from "../hosts-list/fixtures"
import {
	CONTAINER_NAME,
	type ContainerDetailAnswers,
	type ContainerDetailSearch,
	type ContainerMetric,
} from "./fixture-data"
import { seriesOf } from "../kit/k8s-fixture-data"
import { themeColorsStream } from "@maple/views/charts/theme-colors"

const containerSeriesFor = (metric: ContainerMetric) => {
	switch (metric) {
		case "cpu":
			return seriesOf("", "percent", { base: 0.58, amp: 0.16, phase: 0.2, spike: 0.3 })
		case "memory_percent":
			return seriesOf("", "percent", { base: 0.62, amp: 0.05, phase: 1.3, spike: 0.07 })
		case "memory_bytes":
			return seriesOf("", "bytes", { base: 6.7e8, amp: 5.2e7, phase: 1.3, spike: 7.5e7 })
		case "network": {
			const rx = seriesOf("receive", "bytes_per_second", {
				base: 8.5e6,
				amp: 2.8e6,
				phase: 0.4,
				spike: 9e6,
			})
			const tx = seriesOf("transmit", "bytes_per_second", {
				base: 5.2e6,
				amp: 1.9e6,
				phase: 1.2,
				spike: 6e6,
			})
			return { unit: "bytes_per_second", rows: [...rx.rows, ...tx.rows] }
		}
		case "disk_io": {
			const read = seriesOf("read", "bytes_per_second", {
				base: 4.1e6,
				amp: 1.5e6,
				phase: 0.7,
				spike: 5e6,
			})
			const write = seriesOf("write", "bytes_per_second", {
				base: 2.3e6,
				amp: 1.1e6,
				phase: 2.0,
				spike: 3.5e6,
			})
			return { unit: "bytes_per_second", rows: [...read.rows, ...write.rows] }
		}
	}
}

/** The chart library and theme answered at once (reads real theme CSS tokens in the browser lab). */
export const fixtureChartEnv = Layer.mergeAll(
	LoadChartRuntime.toLayer(() => Effect.succeed({})),
	ReadThemeColors.toLayer(({ tokens }) =>
		typeof document === "undefined"
			? Stream.make({})
			: Stream.map(themeColorsStream(document.documentElement, tokens), (message) => message.colors),
	),
)

const detailData = (answers: ContainerDetailAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(),
		ReadContainerSummary.toLayer(() => answerEffect(answers.summary)),
		ReadContainerSeries.toLayer(({ metric }) =>
			answers.series !== undefined && "ok" in answers.series && answers.series.ok.rows.length > 0
				? Effect.succeed(containerSeriesFor(metric))
				: answerEffect(answers.series),
		),
		fixtureChartEnv,
		fixtureIngestKey,
		RefreshInfra.toLayer(() => Effect.void),
		RetryContainerSummary.toLayer(() => Effect.void),
	)

/** The reads with the real app requests, for the shell lab's island. */
export const containerDetailIslandLayers = (answers: ContainerDetailAnswers) =>
	[detailData(answers), ...appRequestsLayer] as const

/** The page's props for the fixture container on `search`, in UTC, on a desktop viewport. */
export const containerDetailFixtureProps = (orgId: string, search: ContainerDetailSearch) => ({
	containerName: CONTAINER_NAME,
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})
