import { ceil, floor } from "@maple/math"
import { parseWarehouseDateTime } from "@maple/query-client"
import type { V2Deployment, V2DeploymentDetail } from "@maple/domain/http/v2"
import type { DeploymentTrafficRow } from "@maple/domain/http"
import { Number as Num, Array as Arr, Order } from "effect"
import type { Traffic } from "../../queries/deployments"
import { isComparable, isErrorRateUp, isP95Up } from "../service-detail/derive-deploys"

const WINDOW = Num.multiply(15, 60_000)
const second = (ms: number) => Num.multiply(floor(Num.divideUnsafe(ms, 1000)), 1000)

/** Only compare the portion already elapsed. Stop at an adjacent attempt of this stack,
 * including retries of the same commit, rather than judging its traffic as this release's. */
export function rolloutWindow(d: V2Deployment, list: readonly V2Deployment[], now: number) {
	const start = second(parseWarehouseDateTime(d.started_at ?? d.finished_at))
	const finish = Num.multiply(ceil(Num.divideUnsafe(parseWarehouseDateTime(d.finished_at), 1000)), 1000)
	let width = Num.ReducerMin.combine(WINDOW, Num.subtract(second(now), finish))
	for (const other of list) {
		if (other.stack !== d.stack || other.stage !== d.stage || other.id === d.id) continue
		const from = parseWarehouseDateTime(other.started_at ?? other.finished_at)
		const until = parseWarehouseDateTime(other.finished_at)
		width = Num.ReducerMin.combine(
			width,
			second(from >= start ? Num.subtract(from, finish) : Num.subtract(start, until)),
		)
	}
	return { start, finish, end: Num.sum(finish, Num.ReducerMax.combine(0, width)) }
}

export function rolloutTargets(d: V2DeploymentDetail) {
	const expected = new Map<string, string>()
	for (const r of d.snapshot?.resources ?? []) {
		if (!r.service) continue
		const sha = r.release ?? d.release ?? ""
		// If multiple resources report as one service but expect different builds, show health only.
		expected.set(r.service, expected.has(r.service) && expected.get(r.service) !== sha ? "" : sha)
	}
	for (const service of d.services) if (!expected.has(service)) expected.set(service, d.release ?? "")
	return Arr.map([...expected], ([service, release]) => ({ service, release }))
}

const side = (row: DeploymentTrafficRow | undefined) => ({
	spans: row?.spans ?? 0,
	p95Ms: row?.p95Ms ?? 0,
	errorRate: row && row.spans > 0 ? Num.divideUnsafe(row.errors, row.spans) : 0,
})

export function rolloutRows(d: V2DeploymentDetail, traffic: Traffic) {
	const previous = new Map(Arr.map(traffic.before, (r) => [r.service, r] as const))
	const current = new Map(Arr.map(traffic.after, (r) => [r.service, r] as const))
	const rows = Arr.map(rolloutTargets(d), ({ service, release }) => {
		const row = current.get(service)
		const prior = previous.get(service)
		const before = side(prior)
		const after = side(row)
		const comparable = isComparable({ before, after })
		const errorsUp = comparable && isErrorRateUp(before.errorRate, after.errorRate)
		const slower = comparable && isP95Up(before.p95Ms, after.p95Ms)
		const share =
			row && release && row.versioned > 0 ? Num.divideUnsafe(row.matched, row.versioned) : null
		const status =
			after.spans === 0
				? "No spans"
				: !release
					? "No target"
					: share === null
						? "Unversioned"
						: share === 0
							? "Other revision"
							: share < 1
								? "Mixed"
								: "Serving"
		const health = errorsUp ? "Errors up" : slower ? "Slower" : comparable ? "Stable" : "Low volume"
		const newlyServing =
			share !== null && share > 0 && prior !== undefined && prior.versioned > 0 && prior.matched === 0
		const newTypes =
			comparable && prior && prior.errorTypes.length <= 20
				? Arr.take(
						Arr.filter(row?.errorTypes ?? [], (t) => !prior.errorTypes.includes(t)),
						3,
					)
				: []
		return {
			service,
			release,
			before,
			after,
			newTypes,
			share,
			status,
			health,
			errorsUp,
			slower,
			newlyServing,
			revision: row && row.versioned > 0 ? row.lastRevision : "",
			versioned: row?.versioned ?? 0,
			priority: errorsUp ? 0 : slower ? 1 : share === 0 ? 2 : share === 1 ? 4 : 3,
		}
	})
	return Arr.sort(
		rows,
		Order.mapInput(Order.Number, (r: (typeof rows)[number]) => r.priority),
	)
}
