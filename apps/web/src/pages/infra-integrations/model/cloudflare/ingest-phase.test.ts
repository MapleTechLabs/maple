import { CloudflareAnalyticsWorkersStatus, CloudflareIntegrationStatus } from "@maple/domain/http"
import { Array as Arr, Number as Num } from "effect"
import { expect, test } from "vitest"
import { CF_LIVE, CF_USAGE_EMPTY } from "../../../integrations/providers/cloudflare-fixtures-data"
import { cloudflareIngestPhase } from "./ingest-phase"

const LATER = Num.sum(CF_LIVE.connectedAt ?? 0, 86_400_000)

test("a connection whose zones are all switched off is not reported as stalled", () => {
	const zones = Arr.map(CF_LIVE.zones, (zone) => ({ ...zone, enabled: false }))
	const off = new CloudflareIntegrationStatus({ ...CF_LIVE, zones })
	const withoutWorkers = new CloudflareIntegrationStatus({ ...CF_LIVE, zones, workers: null })
	expect(cloudflareIngestPhase(CF_LIVE, CF_USAGE_EMPTY, LATER).kind).toBe("stalled")
	expect(cloudflareIngestPhase(off, CF_USAGE_EMPTY, LATER).kind).toBe("live")
	expect(cloudflareIngestPhase(withoutWorkers, CF_USAGE_EMPTY, LATER).kind).toBe("live")
})

test("zones a failed connection switched off are reported as stalled, unless nobody watches them", () => {
	const failedWith = (watched: boolean) =>
		new CloudflareIntegrationStatus({
			...CF_LIVE,
			zones: Arr.map(CF_LIVE.zones, (zone) => ({
				...zone,
				enabled: false,
				watched,
				lastError: "Authentication error",
			})),
			workers: null,
		})
	expect(cloudflareIngestPhase(failedWith(true), CF_USAGE_EMPTY, LATER).kind).toBe("stalled")
	expect(cloudflareIngestPhase(failedWith(false), CF_USAGE_EMPTY, LATER).kind).toBe("live")
})

test("a Workers error in any connected account is reported as stalled", () => {
	const zones = Arr.map(CF_LIVE.zones, (zone) => ({ ...zone, enabled: false }))
	const withSecond = (lastError: string | null) =>
		new CloudflareIntegrationStatus({
			...CF_LIVE,
			zones,
			accounts: Arr.flatMap(CF_LIVE.accounts ?? [], (account) => [
				{ ...account, zones },
				{
					...account,
					accountId: "acc_second",
					zones: [],
					workers:
						account.workers === null
							? null
							: new CloudflareAnalyticsWorkersStatus({ ...account.workers, lastError }),
				},
			]),
		})
	expect(cloudflareIngestPhase(withSecond("Authentication error"), CF_USAGE_EMPTY, LATER).kind).toBe(
		"stalled",
	)
	expect(cloudflareIngestPhase(withSecond(null), CF_USAGE_EMPTY, LATER).kind).toBe("live")
})
