/** The pod detail's fixture summary, restarts and states, shared by its baselines, parity, stories and lab. */
import type { InfraKubernetesPodSearch } from "../../../../route/search"
import { type Answer, FAILURE, type SeriesData, seriesOf } from "../kit/k8s-fixture-data"
import { PEEK_SUMMARY, type PodSummary, RESTARTS, type RestartRow } from "../pods-list/fixture-data"

export { NOW, orgId, WINDOW } from "../hosts-list/fixture-data"

export type PodDetailSearch = typeof InfraKubernetesPodSearch.Type
export type PodMetric = "cpu_usage" | "cpu_limit" | "cpu_request" | "memory_limit" | "memory_request"

export const POD_NAME = PEEK_SUMMARY.podName
export const SUMMARY = PEEK_SUMMARY
export const SERIES: SeriesData = seriesOf(POD_NAME, "cores")

/** This pod's restarts: one container restarted and was OOM-killed, a sidecar never did. */
export const POD_RESTARTS: ReadonlyArray<RestartRow> = [
	...(RESTARTS[0] === undefined ? [] : [RESTARTS[0]]),
	{
		podName: POD_NAME,
		namespace: "default",
		containerName: "envoy",
		restarts: 0,
		totalRestarts: 0,
		lastTerminatedReason: "",
	},
]

export type PodDetailAnswers = Readonly<{
	search?: PodDetailSearch
	metric?: PodMetric
	/** `undefined` is still loading. */
	summary?: Answer<PodSummary>
	restarts?: Answer<ReadonlyArray<RestartRow>>
	series?: Answer<SeriesData>
}>

const LOADED = {
	summary: { ok: SUMMARY },
	restarts: { ok: POD_RESTARTS },
	series: { ok: SERIES },
	search: { namespace: "default" },
} satisfies PodDetailAnswers

const QUIET: ReadonlyArray<RestartRow> = [
	{
		podName: POD_NAME,
		namespace: "default",
		containerName: "api",
		restarts: 0,
		totalRestarts: 0,
		lastTerminatedReason: "",
	},
]

/** Every state the Foldkit view branched on. */
export const POD_DETAIL_STATES: ReadonlyArray<readonly [string, PodDetailAnswers]> = [
	["loading", {}],
	["loaded", LOADED],
	["no-namespace", { ...LOADED, search: {} }],
	["quiet-containers", { ...LOADED, restarts: { ok: QUIET } }],
	["restarts-unreported", { ...LOADED, restarts: { ok: [] } }],
	["restarts-failed", { ...LOADED, restarts: { failed: FAILURE } }],
	["restarts-loading", { summary: LOADED.summary, series: LOADED.series, search: LOADED.search }],
	[
		"no-data",
		{
			...LOADED,
			summary: { ok: null },
			restarts: { ok: [] },
			series: { ok: { rows: [], unit: "cores" } },
		},
	],
	["summary-failed", { ...LOADED, summary: { failed: FAILURE } }],
	["series-failed", { ...LOADED, series: { failed: FAILURE } }],
	["memory-limit", { ...LOADED, series: { ok: seriesOf(POD_NAME) }, metric: "memory_limit" }],
	[
		"custom-range",
		{
			...LOADED,
			search: {
				namespace: "default",
				startTime: "2026-10-01 00:00:00",
				endTime: "2026-10-01 12:00:00",
			},
		},
	],
]
