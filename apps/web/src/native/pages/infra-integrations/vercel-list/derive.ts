/**
 * What the Vercel overview's parts share, as the Foldkit list's `derive`: the window in ms, the
 * joined project rows, the filled request series and the deploys on it, from the page's query values.
 */
import type {
	VercelDeploymentSummary,
	VercelInfraLatencyBucket,
	VercelInfraProject,
	VercelInfraRequestBucket,
	VercelIntegrationStatus,
} from "@maple/domain/http"
import { toEpochMs } from "@maple/ui/lib/time-format"
import type { ChartEventMarker } from "@maple/views/charts/event-marker-spec"
import { Array as Arr } from "effect"
import type { TimeWindow } from "../../../../data/time-range"
import { seriesInput } from "../../../../page/infra-integrations/vercel/data"
import type { DeployRegression } from "../../../../page/infra-integrations/vercel/deploy-signals"
import {
	fillBuckets,
	type VercelProjectRow,
	vercelProjectRows,
	zeroRequestBucket,
} from "../../../../page/infra-integrations/vercel/list-model"
import { teamDeploySignals, type Window } from "../../../../page/infra-integrations/vercel/overview-model"
import type { CommitMarker } from "../../../../page/kit/service-metrics/marker-layout"

export type Overview = Readonly<{
	status: VercelIntegrationStatus
	window: Window
	/** Null while the projects load or after their read failed. */
	rows: ReadonlyArray<VercelProjectRow> | null
	buckets: ReadonlyArray<VercelInfraRequestBucket>
	/** Null while it loads, after its read failed, or with the traces drain off. */
	latency: ReadonlyArray<VercelInfraLatencyBucket> | null
	/** The regressions' bands, drawn in the charts. */
	markers: ReadonlyArray<ChartEventMarker>
	/** Every production deploy in the window, as commit markers over the strips. */
	commits: ReadonlyArray<CommitMarker>
	regressions: ReadonlyArray<DeployRegression>
	projectName: (projectId: string) => string
}>

export type OverviewInputs = Readonly<{
	status: VercelIntegrationStatus
	window: TimeWindow | null
	nowMs: number
	projects: ReadonlyArray<VercelInfraProject> | null
	buckets: ReadonlyArray<VercelInfraRequestBucket> | null
	latency: ReadonlyArray<VercelInfraLatencyBucket> | null
	deployments: ReadonlyArray<VercelDeploymentSummary> | null
}>

/** A bucket without invocations has no latency: its gap stays a gap. */
const zeroLatencyBucket = (bucket: string): VercelInfraLatencyBucket => ({
	bucket,
	edgeP50Ms: null,
	edgeP95Ms: null,
	invocations: 0,
	coldStarts: 0,
	invokeP50Ms: null,
	invokeP95Ms: null,
})

export const overviewOf = (inputs: OverviewInputs): Overview => {
	const { status } = inputs
	const names = new Map(Arr.map(status.projects, (project) => [project.id, project.name] as const))
	const projectName = (projectId: string) => names.get(projectId) ?? projectId
	const series = inputs.window === null ? null : seriesInput(inputs.window)
	const window =
		series === null
			? { startMs: inputs.nowMs, endMs: inputs.nowMs }
			: { startMs: toEpochMs(series.startTime), endMs: toEpochMs(series.endTime) }
	const buckets = series === null ? [] : fillBuckets(inputs.buckets ?? [], series, zeroRequestBucket)
	const latency = inputs.latency
	const signals = teamDeploySignals({
		deployments: inputs.deployments ?? [],
		buckets,
		window,
		bucketMs: (series?.bucketSeconds ?? 0) * 1000,
		projectName,
	})
	return {
		status,
		window,
		rows: inputs.projects === null ? null : vercelProjectRows(status.projects, inputs.projects),
		buckets,
		latency:
			latency === null || series === null || !status.tracesEnabled
				? null
				: fillBuckets(latency, series, zeroLatencyBucket),
		markers: signals.markers,
		commits: signals.commits,
		regressions: signals.regressions,
		projectName,
	}
}
