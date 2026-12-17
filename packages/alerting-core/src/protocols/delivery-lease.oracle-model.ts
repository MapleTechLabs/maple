import type { Oracle } from "@maple/oracle"
import { Array as Arr, Number as Num } from "effect"
import type { Scenario } from "./scenario"

// One alert_delivery_events row and two workers in AlertsService. One clock
// tick is the renewal interval (TTL/3). The send budget runs from claim through
// checks, transport, resolveLatePage and the final success write. `providerKey` is what the
// provider dedupes a landed send by: the delivery's idempotency key, a key that changes with each
// claim (a regression), or nothing (chat posts, email and other providers without one).
// `ledger` is when the send ledger is written: right after the send lands (shipped), never, or
// as a reservation before the send. A claim reads it and records a marked delivery without
// sending. `markStalls` lets that write outlast the lease; `crashes` lets a worker die in the gap
// the ledger leaves open (after the send, before the marker; or after a reservation, before the send).
type Bounds = {
	leaseTicks: number
	maxSendTicks: number
	maxTime: number
	renew: boolean
	maxRenewFailures: number
	guard: boolean
	finalizeStalls: boolean
	requeueOnFinalizeError: boolean
	providerKey: "delivery" | "claim" | "none"
	ledger: "afterSend" | "beforeSend" | "none"
	markStalls: boolean
	crashes: boolean
}
type Worker = {
	pc: "idle" | "sending" | "marking" | "finalize" | "done"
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
	/** Notifications the provider shows: a landed send whose key it has already seen adds none. */
	effects: number
	keys: readonly string[]
	/** The send ledger holds this delivery's key. */
	marked: boolean
	/** Claims that found the key in the ledger and recorded the send instead of making it. */
	skips: number
	retries: number
	renewFails: number
	workers: readonly Worker[]
}

const idle: Worker = { pc: "idle", started: 0, renewTried: false, confirmed: 0 }
const working = (w: Worker) => w.pc === "sending" || w.pc === "marking" || w.pc === "finalize"

const lease = (b: Bounds): Oracle.Model<State> => ({
	initial: {
		now: 0,
		status: "queued",
		claimedBy: "none",
		expires: 0,
		sends: 0,
		effects: 0,
		keys: [],
		marked: false,
		skips: 0,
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
			// A guarded send must land or stop before expiry. The ledger and success writes
			// normally land within the stop margin, except in StalledMark and StalledFinalize.
			if (!b.guard || nextTime < w.confirmed) return true
			return w.pc === "finalize" ? b.finalizeStalls : w.pc === "marking" && b.markStalls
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
			// The ledger read is folded into the claim: a marker can only land after it when the
			// marker write outlasts the lease, which resends either way (StalledMark).
			const skip = b.ledger !== "none" && s.marked
			if (
				w.pc === "idle" &&
				(s.status === "queued" || (s.status === "processing" && s.expires <= s.now))
			)
				yield [
					`Claim(${id})`,
					update(
						{
							pc: skip ? "finalize" : b.ledger === "beforeSend" ? "marking" : "sending",
							started: s.now,
							renewTried: true,
							confirmed: expires,
						},
						{
							status: "processing",
							claimedBy: id,
							expires,
							skips: skip ? Num.increment(s.skips) : s.skips,
						},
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
				const key =
					b.providerKey === "delivery"
						? "delivery"
						: b.providerKey === "claim"
							? `${id}@${w.started}`
							: ""
				const deduped = key !== "" && Arr.contains(s.keys, key)
				if (!b.guard || s.now < w.confirmed)
					yield [
						`SendLands(${id})`,
						update(
							{ pc: b.ledger === "afterSend" ? "marking" : "finalize" },
							{
								sends: Num.increment(s.sends),
								effects: deduped ? s.effects : Num.increment(s.effects),
								keys: key === "" || deduped ? s.keys : [...s.keys, key],
							},
						),
					]
				// A stop spends no attempt: the row stays claimed and the next claim after its lease sends it.
				if (b.guard && nextTime >= w.confirmed) yield [`StopSend(${id})`, update({ pc: "done" })]
			}
			if (w.pc === "marking")
				yield [
					`MarkSent(${id})`,
					update({ pc: b.ledger === "beforeSend" ? "sending" : "finalize" }, { marked: true }),
				]
			if (b.crashes && w.pc === (b.ledger === "beforeSend" ? "sending" : "marking"))
				yield [`Crash(${id})`, update({ pc: "done" })]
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
	// No provider key: the lease, and past it the send ledger, keep one send.
	providerKey: "none",
	ledger: "afterSend",
	markStalls: false,
	crashes: false,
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
			Number.isInteger(s.effects) &&
			s.effects >= 0 &&
			s.effects <= s.sends &&
			Number.isInteger(s.renewFails) &&
			s.renewFails >= 0 &&
			s.renewFails <= b.maxRenewFailures &&
			Arr.contains(["queued", "processing", "success"], s.status) &&
			Number.isInteger(s.skips) &&
			s.skips >= 0 &&
			s.workers.length === 2 &&
			Arr.every(s.workers, (w) =>
				Arr.contains(["idle", "sending", "marking", "finalize", "done"], w.pc),
			),
		// Judged on what the provider shows, so a resend it dedupes by key is not a second alert.
		NoDoubleSend: (s: State) => s.effects <= 1,
		// A delivery recorded as sent reached someone: the ledger never stands in for a lost send.
		NoLostAlert: (s: State) => s.status !== "success" || s.effects >= 1,
	},
})
const doubleSend = (actions: string) => ({ invariant: "NoDoubleSend", actions })
// The lease regressions are checked without the ledger, whose marker would hide some of them.
const noLedger = { ledger: "none" } as const

/** The shortest path where the success write stalls and a second worker reclaims and resends. */
export const STALLED_TRACE =
	"Claim(w1) Tick RenewFail(w1) Tick RenewFail(w1) SendLands(w1) Tick Claim(w2) SendLands(w2)"
/** The same stall with the send ledger: the second worker finds the marker and records the send. */
const STALLED_RECLAIM =
	"Claim(w1) Tick RenewFail(w1) Tick RenewFail(w1) SendLands(w1) MarkSent(w1) Tick Claim(w2)"
export const STALLED_LEDGER_TRACE = `${STALLED_RECLAIM} FinalizeOk(w2)`

export const leaseCases = {
	Shipped: { ...safety(shipped), expected: { states: 10132, transitions: 15477 } },
	LongLease: { ...safety({ ...fixedLease, leaseTicks: 4 }), expected: { states: 279, transitions: 404 } },
	// These three regressions are replayed against AlertsService in delivery-races.test.ts.
	Buggy: {
		...safety({ ...fixedLease, ...noLedger, leaseTicks: 2 }),
		expected: doubleSend("Claim(w1) Tick Tick SendLands(w1) Claim(w2) SendLands(w2)"),
	},
	BuggyRenewalLapse: {
		...safety({ ...shipped, ...noLedger, guard: false, maxRenewFailures: 2 }),
		expected: doubleSend(
			"Claim(w1) Tick RenewFail(w1) Tick RenewFail(w1) Tick SendLands(w1) Claim(w2) SendLands(w2)",
		),
	},
	BuggyRequeue: {
		...safety({
			...shipped,
			...noLedger,
			guard: false,
			maxRenewFailures: 0,
			requeueOnFinalizeError: true,
		}),
		expected: doubleSend("Claim(w1) SendLands(w1) FinalizeError(w1) Claim(w1) SendLands(w1)"),
	},
	// A success write that stalls past the lease lets a second worker claim the row. It finds the
	// ledger marker written right after the send and records the send, with or without a key.
	StalledFinalize: {
		...safety({ ...shipped, finalizeStalls: true, providerKey: "delivery" }),
		expected: { states: 20254, transitions: 34661 },
	},
	StalledFinalizeNoKey: {
		...safety({ ...shipped, finalizeStalls: true }),
		expected: { states: 20254, transitions: 34661 },
	},
	// Witness that the reclaim does reach the ledger and skip the send.
	StalledFinalizeSkips: {
		model: lease({ ...shipped, finalizeStalls: true }),
		invariants: { NeverSkips: (s) => s.skips === 0 },
		expected: { invariant: "NeverSkips", actions: STALLED_RECLAIM },
	},
	// Calibration: without the ledger check, a provider without a key shows the alert twice.
	StalledFinalizeNoLedger: {
		...safety({ ...shipped, ...noLedger, finalizeStalls: true }),
		expected: doubleSend(STALLED_TRACE),
	},
	// Calibration: a key that changes with the claim does not dedupe the reclaimed send.
	StalledFinalizeClaimKey: {
		...safety({ ...shipped, ...noLedger, finalizeStalls: true, providerKey: "claim" }),
		expected: doubleSend(STALLED_TRACE),
	},
	// Residual: a ledger write that itself outlasts the lease resends. Only a provider key dedupes it.
	StalledMark: {
		...safety({ ...shipped, markStalls: true }),
		expected: doubleSend(STALLED_TRACE),
	},
	StalledMarkKeyed: {
		...safety({ ...shipped, markStalls: true, providerKey: "delivery" }),
		expected: { states: 41712, transitions: 87715 },
	},
	// Residual: a worker that dies after the send and before the marker is resent at lease expiry.
	CrashBeforeMark: {
		...safety({ ...shipped, crashes: true }),
		expected: doubleSend("Claim(w1) Tick SendLands(w1) Crash(w1) Tick Tick Claim(w2) SendLands(w2)"),
	},
	// Calibration for at-least-once: a reservation written before the send drops the alert when
	// the worker dies before sending, because the reclaim takes the reservation for a send.
	ReserveBeforeSend: {
		...safety({ ...shipped, ledger: "beforeSend", crashes: true }),
		expected: {
			invariant: "NoLostAlert",
			actions: "Claim(w1) Tick MarkSent(w1) Crash(w1) Tick Tick Claim(w2) FinalizeOk(w2)",
		},
	},
	Vacuity: {
		model: lease(shipped),
		invariants: { SomeSendReachable: (s) => s.sends === 0 },
		expected: { invariant: "SomeSendReachable", actions: "Claim(w1) SendLands(w1)" },
	},
} satisfies Record<string, Scenario<State>>
