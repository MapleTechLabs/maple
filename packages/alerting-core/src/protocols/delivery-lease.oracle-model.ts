import type { Oracle } from "@maple/oracle"
import { Number as Num, Array as Arr } from "effect"
import type { Scenario } from "./scenario"

// One alert_delivery_events row and two workers in AlertsService. One clock
// tick is the renewal interval (TTL/3). The send budget runs from claim through
// checks, transport, resolveLatePage and the final success write.
type Bounds = {
	leaseTicks: number
	maxSendTicks: number
	maxTime: number
	renew: boolean
	maxRenewFailures: number
	guard: boolean
	finalizeStalls: boolean
	requeueOnFinalizeError: boolean
}
type Worker = {
	pc: "idle" | "sending" | "finalize" | "done"
	started: number
	renewTried: boolean
	confirmed: number
}
type State = {
	now: number
	status: "queued" | "processing" | "success"
	claimedBy: string
	expires: number
	sends: number
	retries: number
	renewFails: number
	workers: readonly Worker[]
}

const idle: Worker = { pc: "idle", started: 0, renewTried: false, confirmed: 0 }
const working = (w: Worker) => w.pc === "sending" || w.pc === "finalize"

const lease = (b: Bounds): Oracle.Model<State> => ({
	initial: {
		now: 0,
		status: "queued",
		claimedBy: "none",
		expires: 0,
		sends: 0,
		retries: 0,
		renewFails: 0,
		workers: [idle, idle],
	},
	// Only the clock bound may stop the run; any other dead end is a missing transition.
	terminal: (s) => s.now === b.maxTime,
	*next(s) {
		const nextTime = Num.increment(s.now)
		const mayAdvance = (w: Worker) => {
			if (!working(w)) return true
			if (Num.subtract(nextTime, w.started) > b.maxSendTicks || (b.renew && !w.renewTried)) return false
			// A guarded send must land or stop before expiry. The success write
			// normally lands within the stop margin, except in StalledFinalize.
			return !b.guard || (w.pc === "finalize" && b.finalizeStalls) || nextTime < w.confirmed
		}
		if (nextTime <= b.maxTime && Arr.every(s.workers, mayAdvance))
			yield [
				"Tick",
				{ ...s, now: nextTime, workers: Arr.map(s.workers, (w) => ({ ...w, renewTried: false })) },
			]

		for (const [index, w] of s.workers.entries()) {
			const id = `w${Num.increment(index)}`
			const owns = s.status === "processing" && s.claimedBy === id
			const update = (patch: Partial<Worker>, row: Partial<State> = {}): State => ({
				...s,
				...row,
				workers: Arr.map(s.workers, (worker, i) => (i === index ? { ...w, ...patch } : worker)),
			})
			const expires = Num.sum(s.now, b.leaseTicks)
			if (
				w.pc === "idle" &&
				(s.status === "queued" || (s.status === "processing" && s.expires <= s.now))
			)
				yield [
					`Claim(${id})`,
					update(
						{ pc: "sending", started: s.now, renewTried: true, confirmed: expires },
						{ status: "processing", claimedBy: id, expires },
					),
				]

			// keepDeliveryLease can miss the row after another worker has claimed it.
			if (b.renew && working(w) && !w.renewTried) {
				yield [
					`RenewOk(${id})`,
					update(
						{ renewTried: true, confirmed: owns ? expires : w.confirmed },
						{ renewFails: 0, expires: owns ? expires : s.expires },
					),
				]
				if (s.renewFails < b.maxRenewFailures)
					yield [
						`RenewFail(${id})`,
						update({ renewTried: true }, { renewFails: Num.increment(s.renewFails) }),
					]
			}

			if (w.pc === "sending") {
				if (!b.guard || s.now < w.confirmed)
					yield [`SendLands(${id})`, update({ pc: "finalize" }, { sends: Num.increment(s.sends) })]
				if (b.guard && nextTime >= w.confirmed) yield [`StopSend(${id})`, update({ pc: "done" })]
			}
			if (w.pc === "finalize") {
				yield [
					`FinalizeOk(${id})`,
					update({ pc: "done" }, owns ? { status: "success", claimedBy: "none" } : {}),
				]
				if (b.requeueOnFinalizeError && s.retries === 0 && owns)
					yield [
						`FinalizeError(${id})`,
						update({ pc: "idle" }, { status: "queued", claimedBy: "none", retries: 1 }),
					]
			}
		}
	},
})

const shipped: Bounds = {
	leaseTicks: 3,
	maxSendTicks: 6,
	maxTime: 9,
	renew: true,
	maxRenewFailures: 3,
	guard: true,
	finalizeStalls: false,
	requeueOnFinalizeError: false,
}
const fixedLease = {
	...shipped,
	maxSendTicks: 3,
	maxTime: 8,
	renew: false,
	maxRenewFailures: 0,
	guard: false,
}

const safety = (b: Bounds) => ({
	model: lease(b),
	invariants: {
		TypeOK: (s: State) =>
			Number.isInteger(s.sends) &&
			s.sends >= 0 &&
			Number.isInteger(s.renewFails) &&
			s.renewFails >= 0 &&
			s.renewFails <= b.maxRenewFailures &&
			Arr.contains(["queued", "processing", "success"], s.status) &&
			s.workers.length === 2 &&
			Arr.every(s.workers, (w) => Arr.contains(["idle", "sending", "finalize", "done"], w.pc)),
		NoDoubleSend: (s: State) => s.sends <= 1,
	},
})
const doubleSend = (actions: string) => ({ invariant: "NoDoubleSend", actions })

export const leaseCases = {
	Shipped: { ...safety(shipped), expected: { states: 8118, transitions: 11409 } },
	LongLease: { ...safety({ ...fixedLease, leaseTicks: 4 }), expected: { states: 219, transitions: 302 } },
	// These three regressions are replayed against AlertsService in delivery-races.test.ts.
	Buggy: {
		...safety({ ...fixedLease, leaseTicks: 2 }),
		expected: doubleSend("Claim(w1) Tick Tick SendLands(w1) Claim(w2) SendLands(w2)"),
	},
	BuggyRenewalLapse: {
		...safety({ ...shipped, guard: false, maxRenewFailures: 2 }),
		expected: doubleSend(
			"Claim(w1) Tick RenewFail(w1) Tick RenewFail(w1) Tick SendLands(w1) Claim(w2) SendLands(w2)",
		),
	},
	BuggyRequeue: {
		...safety({ ...shipped, guard: false, maxRenewFailures: 0, requeueOnFinalizeError: true }),
		expected: doubleSend("Claim(w1) SendLands(w1) FinalizeError(w1) Claim(w1) SendLands(w1)"),
	},
	// Open risk. A success write that stalls past the lease needs provider idempotency.
	StalledFinalize: {
		...safety({ ...shipped, finalizeStalls: true }),
		expected: doubleSend(
			"Claim(w1) Tick RenewFail(w1) Tick RenewFail(w1) SendLands(w1) Tick Claim(w2) SendLands(w2)",
		),
	},
	Vacuity: {
		model: lease(shipped),
		invariants: { SomeSendReachable: (s) => s.sends === 0 },
		expected: { invariant: "SomeSendReachable", actions: "Claim(w1) SendLands(w1)" },
	},
} satisfies Record<string, Scenario<State>>
