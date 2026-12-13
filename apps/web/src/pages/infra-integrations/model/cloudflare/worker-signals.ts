import type {
	CloudflareWorkerDurableObjectBucket,
	CloudflareWorkerLatencyBucket,
	CloudflareWorkerOutcomeBucket,
} from "@maple/web-data/warehouse/cloudflare-infra"
import { shortId } from "@maple/ui/lib/ids"
import type { ChartEventMarker } from "./chart-event-marker"
import { Number as Num, DateTime, Option, Array as Arr, Order, Record as Rec, String as Str } from "effect"

type StripRow = { bucket: string; attributeValue: string; value: number }

/** Cloudflare's `worker.status` values, in plain words. Unknown statuses pass through. */
const OUTCOME_LABEL = new Map([
	["success", "Success"],
	["scriptThrewException", "Script threw an exception"],
	["exceededResources", "Exceeded resources"],
	["internalError", "Cloudflare internal error"],
	["clientDisconnected", "Client disconnected"],
	["responseStreamDisconnected", "Response stream disconnected"],
])

export const outcomeLabel = (status: string) => OUTCOME_LABEL.get(status) ?? status

/** Your bug in red, Cloudflare's limits in amber, a client that left in grey. */
const FAILURE_COLOR_BY_STATUS = [
	["scriptThrewException", "var(--severity-error)"],
	["internalError", "var(--severity-fatal)"],
	["exceededResources", "var(--severity-warn)"],
	["clientDisconnected", "var(--muted-foreground)"],
	["responseStreamDisconnected", "var(--muted-foreground)"],
] as const

/** The same colours keyed by the label the strip's series carry. */
export const FAILURE_COLORS: Readonly<Record<string, string>> = Rec.fromEntries(
	Arr.map(FAILURE_COLOR_BY_STATUS, ([status, color]) => [outcomeLabel(status), color]),
)

export const DURABLE_OBJECT_COLORS = {
	calls: "var(--chart-2)",
	errors: "var(--severity-error)",
} satisfies Record<string, string>

export interface WorkerOutcomeTotals {
	invocations: number
	/** Invocations per status, largest first. */
	byStatus: ReadonlyArray<{ status: string; count: number }>
	/** Invocations that did not end in success. */
	failures: number
	exceptions: number
}

export function workerOutcomeTotals(
	buckets: ReadonlyArray<CloudflareWorkerOutcomeBucket>,
): WorkerOutcomeTotals {
	const counts = new Map<string, number>()
	for (const b of buckets) counts.set(b.status, Num.sum(counts.get(b.status) ?? 0, b.requests))
	const byStatus = Arr.sort(
		Arr.map([...counts], ([status, count]) => ({ status, count })),
		Order.flip(Order.mapInput(Order.Number, (row: { readonly count: number }) => row.count)),
	)
	const invocations = Arr.reduce(byStatus, 0, (acc, row) => Num.sum(acc, row.count))
	return {
		invocations,
		byStatus,
		failures: Num.subtract(invocations, counts.get("success") ?? 0),
		exceptions: counts.get("scriptThrewException") ?? 0,
	}
}

/** All invocations per bucket, one line. */
export function invocationRows(buckets: ReadonlyArray<CloudflareWorkerOutcomeBucket>): StripRow[] {
	const totals = new Map<string, number>()
	for (const b of buckets) totals.set(b.bucket, Num.sum(totals.get(b.bucket) ?? 0, b.requests))
	return Arr.map([...totals], ([bucket, value]) => ({ bucket, attributeValue: "", value }))
}

/**
 * Non-success invocations per bucket, one line per way of failing. Buckets where a status didn't
 * occur are zero, not missing: the poller only writes rows for outcomes that happened, and a line
 * that stops after its last failure reads as "no data" rather than "no failures".
 */
export function failureRows(buckets: ReadonlyArray<CloudflareWorkerOutcomeBucket>): StripRow[] {
	const allBuckets = Arr.sort([...new Set(Arr.map(buckets, (b) => b.bucket))], Order.String)
	const failing = [
		...new Set(
			Arr.map(
				Arr.filter(buckets, (b) => b.status !== "success"),
				(b) => b.status,
			),
		),
	]
	const counts = new Map(Arr.map(buckets, (b) => [`${b.bucket}|${b.status}`, b.requests]))
	return Arr.flatMap(failing, (status) =>
		Arr.map(allBuckets, (bucket) => ({
			bucket,
			attributeValue: outcomeLabel(status),
			value: counts.get(`${bucket}|${status}`) ?? 0,
		})),
	)
}

/** p99 and p50 lines; the series names pick up the shared percentile colours. */
export function percentileRows(
	buckets: ReadonlyArray<CloudflareWorkerLatencyBucket>,
	pick: (b: CloudflareWorkerLatencyBucket) => readonly [p50: number, p99: number],
): StripRow[] {
	return Arr.flatMap(buckets, (b) => {
		const [p50, p99] = pick(b)
		return p99 > 0
			? [
					{ bucket: b.bucket, attributeValue: "p99", value: p99 },
					{ bucket: b.bucket, attributeValue: "p50", value: p50 },
				]
			: []
	})
}

export function durableObjectRows(buckets: ReadonlyArray<CloudflareWorkerDurableObjectBucket>): StripRow[] {
	return Arr.flatMap(buckets, (b) => [
		{ bucket: b.bucket, attributeValue: "calls", value: b.requests },
		{ bucket: b.bucket, attributeValue: "errors", value: b.errors },
	])
}

/**
 * One marker per version first seen inside the window. A version already running when the window
 * opened reports the window start as its first span, which is not a deploy.
 */
export function deployMarkers(
	releases: ReadonlyArray<{ commitSha: string; firstSeen: string }>,
	windowStartIso: string,
	bucketSeconds: number,
): ChartEventMarker[] {
	const openedAt = Num.sum(
		Option.getOrUndefined(DateTime.make(windowStartIso))?.epochMilliseconds ?? Number.NaN,
		Num.multiply(bucketSeconds, 1000),
	)
	return Arr.map(
		Arr.sort(
			Arr.filter(
				releases,
				(release) =>
					(Option.getOrUndefined(DateTime.make(release.firstSeen))?.epochMilliseconds ??
						Number.NaN) > openedAt,
			),
			Order.mapInput(
				Order.make<string>((a, b) => Str.localeCompare(b)(a)),
				(release: (typeof releases)[number]) => release.firstSeen,
			),
		),
		(release) => ({
			id: release.commitSha,
			at: release.firstSeen,
			label: shortId(release.commitSha, "sha"),
			tone: "neutral",
		}),
	)
}

/**
 * Exceptions Cloudflare counted that the Worker's own spans never recorded. Worth a callout only
 * when it is most of them: a few spans lost to sampling is not the same as failures tracing can't see.
 */
export function untracedExceptions(exceptions: number, tracedErrors: number | null): number | null {
	if (tracedErrors === null || exceptions === 0) return null
	return tracedErrors < Num.divideUnsafe(exceptions, 2) ? Num.subtract(exceptions, tracedErrors) : null
}
