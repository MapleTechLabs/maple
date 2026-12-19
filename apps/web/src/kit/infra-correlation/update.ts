import { type InfraCorrelation } from "./correlations"
import type { TimeWindow } from "../../data/time-range"
import { type SeriesRequest } from "./command"
import { Array as Arr } from "effect"

/** Charts bucket at a minute: host and kubelet metrics are sampled coarsely. */
export const BUCKET_SECONDS = 60

/** A chart's slot and chart id, `<kind>-<metric>` (the linked-cursor id). */
export const chartIdOf = (correlation: InfraCorrelation, metric: string): string =>
	`${correlation.kind}-${metric}`

/** Every chart's read, in render order (Container, Pod, Node, Host; each group's charts in order). */
export const requestsOf = (correlations: ReadonlyArray<InfraCorrelation>, window: TimeWindow) =>
	Arr.flatMap(
		correlations,
		(correlation): ReadonlyArray<Readonly<{ chartId: string; request: SeriesRequest }>> => {
			const shared = { ...window, bucketSeconds: BUCKET_SECONDS }
			switch (correlation.kind) {
				case "container":
					return Arr.map(correlation.charts, ({ metric }) => ({
						chartId: chartIdOf(correlation, metric),
						request: {
							_tag: "container",
							containerName: correlation.identifier,
							hostName: correlation.hostName,
							metric,
							...shared,
						},
					}))
				case "pod":
					return Arr.map(correlation.charts, ({ metric }) => ({
						chartId: chartIdOf(correlation, metric),
						request: {
							_tag: "pod",
							podName: correlation.identifier,
							namespace: correlation.namespace,
							metric,
							...shared,
						},
					}))
				case "node":
					return Arr.map(correlation.charts, ({ metric }) => ({
						chartId: chartIdOf(correlation, metric),
						request: {
							_tag: "node",
							nodeName: correlation.identifier,
							clusterName: correlation.cluster,
							metric,
							...shared,
						},
					}))
				case "host":
					return Arr.map(correlation.charts, ({ metric }) => ({
						chartId: chartIdOf(correlation, metric),
						request: { _tag: "host", hostName: correlation.identifier, metric, ...shared },
					}))
			}
		},
	)
