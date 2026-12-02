/** The Cloudflare Worker page's fixture reads and states, shared by its baselines, parity, stories and lab. */
import { CloudflareConnectedAccountStatus } from "@maple/domain/http"
import { Array as Arr } from "effect"
import type {
	PlatformResources,
	Release,
	Status,
	WorkerDetail,
	WorkerRow,
} from "../../../../page/infra-integrations/cloudflare/data"
import type { InfraCloudflareWorkerSearch } from "../../../../route/search"
import {
	MAKI_DURABLE_OBJECTS,
	MAKI_QUEUES,
	MAKI_WORKERS,
	MAPLE_API_DETAIL,
	MAPLE_API_RELEASES,
} from "../../../../lab/cloudflare-fixture"
import { type Answer, FAILURE, NOW, orgId, status } from "../cloudflare-list/fixture-data"

export { type Answer, FAILURE, NOW, orgId }

export type WorkerSearch = typeof InfraCloudflareWorkerSearch.Type

export const SCRIPT = "maple-api"

export const RELEASES: ReadonlyArray<Release> = Arr.map(MAPLE_API_RELEASES, (release) => ({
	...release,
	serviceName: SCRIPT,
}))

const PLATFORM: PlatformResources = { queues: MAKI_QUEUES, durableObjects: MAKI_DURABLE_OBJECTS }

/** maple-api with Durable Object calls, so the DO strips draw. */
const DO_DETAIL: WorkerDetail = {
	...MAPLE_API_DETAIL,
	durableObjectBuckets: Arr.map(MAPLE_API_DETAIL.latencyBuckets, (bucket, index) => ({
		bucket: bucket.bucket,
		requests: 40 + index,
		errors: index % 5 === 0 ? 2 : 0,
	})),
}

const account = (accountId: string, accountName: string) =>
	new CloudflareConnectedAccountStatus({
		accountId,
		accountName,
		connectedByUserId: null,
		scope: "analytics",
		analyticsCapable: true,
		revoked: false,
		zones: [],
		workers: null,
	})

export type WorkerAnswers = Readonly<{
	scriptName?: string
	search?: WorkerSearch
	/** Unset: the read never answers (loading). */
	status?: Answer<Status>
	detail?: Answer<WorkerDetail>
	workers?: Answer<ReadonlyArray<WorkerRow>>
	platform?: Answer<PlatformResources>
	releases?: Answer<ReadonlyArray<Release>>
	/** False holds the chart library unloaded. */
	charts?: boolean
}>

const LOADED = {
	status: { ok: status() },
	detail: { ok: MAPLE_API_DETAIL },
	workers: { ok: MAKI_WORKERS },
	platform: { ok: PLATFORM },
	releases: { ok: RELEASES },
} satisfies WorkerAnswers

/** Every state the Foldkit view branched on. */
export const WORKER_STATES: ReadonlyArray<readonly [string, WorkerAnswers]> = [
	["loading", {}],
	["loaded", LOADED],
	["charts-loading", { ...LOADED, charts: false }],
	["detail-failed", { ...LOADED, detail: { failed: FAILURE } }],
	["no-traces", { ...LOADED, releases: { ok: [] } }],
	[
		"releases-loading",
		{ status: LOADED.status, detail: LOADED.detail, workers: LOADED.workers, platform: LOADED.platform },
	],
	["durable-objects", { ...LOADED, detail: { ok: DO_DETAIL } }],
	["unknown-worker", { ...LOADED, scriptName: "gone-worker", releases: { ok: [] } }],
	[
		"multi-account",
		{
			...LOADED,
			status: {
				ok: status({
					accounts: [account("maki-account", "Maki Production"), account("acct-b", "Beta")],
				}),
			},
		},
	],
	[
		"custom-range",
		{ ...LOADED, search: { startTime: "2026-10-14 06:00:00", endTime: "2026-10-14 12:00:00" } },
	],
]
