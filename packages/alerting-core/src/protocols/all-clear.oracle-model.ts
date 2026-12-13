import * as Num from "effect/Number"
import type { Oracle } from "@maple/oracle"
import type { Scenario } from "./scenario"

// AlertsService.resolveLatePage races the evaluator resolving one incident
// while a trigger is in flight to one destination. A null stamp means the
// incident was flap-suppressed and has yet to tell anybody.
type Stamp = "null" | "trigger"
type State = {
	inc: "open" | "resolved"
	stamp: Stamp
	snapToldNobody: boolean
	evPc: "prefetch" | "resolve" | "queue" | "done"
	wPc: "check" | "send" | "late" | "record" | "done"
	pageRow: "queued" | "processing" | "success"
	landed: boolean
	allClears: number
}

const done = (s: State) => s.evPc === "done" && s.wPc === "done"
const NoStrandedPage = (s: State) => !done(s) || !s.landed || s.allClears >= 1
const OneAllClear = (s: State) => s.allClears <= 1
const PageCanLand = (s: State) => !s.landed

const allClear = (decide: "prefetch" | "queue" | "txn", stamp: Stamp): Oracle.Model<State> => ({
	initial: {
		inc: "open",
		stamp,
		snapToldNobody: true,
		evPc: "prefetch",
		wPc: "check",
		pageRow: "queued",
		landed: false,
		allClears: 0,
	},
	*next(s) {
		// The shipped check counts in-flight and successful deliveries as told.
		const toldNobody = s.stamp === "null" && (decide === "prefetch" || s.pageRow === "queued")
		switch (s.evPc) {
			case "done":
				break
			case "prefetch":
				yield ["Prefetch", { ...s, snapToldNobody: toldNobody, evPc: "resolve" }]
				break
			case "resolve":
				yield [
					"Resolve",
					{
						...s,
						inc: "resolved",
						evPc: decide === "txn" ? "done" : "queue",
						allClears: Num.sum(s.allClears, Number(decide === "txn" && !toldNobody)),
					},
				]
				break
			case "queue": {
				const skip = decide === "queue" ? toldNobody : s.snapToldNobody
				yield [
					"QueueAllClear",
					{ ...s, allClears: Num.sum(s.allClears, Number(!skip)), evPc: "done" },
				]
				break
			}
		}

		switch (s.wPc) {
			case "done":
				break
			case "check":
				yield ["Check", { ...s, pageRow: "processing", wPc: s.inc === "open" ? "send" : "done" }]
				break
			case "send":
				yield ["Send", { ...s, landed: true, wPc: "late" }]
				break
			case "late":
				yield [
					"LatePage",
					{
						...s,
						allClears: s.inc === "resolved" && s.allClears === 0 ? 1 : s.allClears,
						wPc: "record",
					},
				]
				break
			case "record":
				yield ["Record", { ...s, pageRow: "success", stamp: "trigger", wPc: "done" }]
				break
		}
		if (done(s)) yield ["Next", s]
	},
})

const duplicate = { invariant: "OneAllClear", actions: "Prefetch Check Resolve Send LatePage QueueAllClear" }

export const allClearCases = {
	Shipped: {
		model: allClear("queue", "null"),
		invariants: { NoStrandedPage },
		expected: { states: 43, transitions: 63 },
	},
	// Open race. A page lands between the resolve commit and the all-clear insert.
	ShippedDuplicate: {
		model: allClear("queue", "trigger"),
		invariants: { OneAllClear },
		expected: duplicate,
	},
	BuggyDuplicate: {
		model: allClear("prefetch", "trigger"),
		invariants: { OneAllClear },
		expected: duplicate,
	},
	// Replayed in AlertsService.delivery-races.test.ts with a flap-suppressed incident.
	BuggyStranded: {
		model: allClear("prefetch", "null"),
		invariants: { NoStrandedPage },
		expected: {
			invariant: "NoStrandedPage",
			actions: "Prefetch Check Send LatePage Resolve QueueAllClear Record",
		},
	},
	// Proposed fix. Queue in the resolve transaction under the incident lock.
	TransactionalNull: {
		model: allClear("txn", "null"),
		invariants: { NoStrandedPage, OneAllClear },
		expected: { states: 24, transitions: 35 },
	},
	TransactionalTrigger: {
		model: allClear("txn", "trigger"),
		invariants: { NoStrandedPage, OneAllClear },
		expected: { states: 16, transitions: 24 },
	},
	Vacuity: {
		model: allClear("txn", "trigger"),
		invariants: { PageCanLand },
		expected: { invariant: "PageCanLand", actions: "Check Send" },
	},
} satisfies Record<string, Scenario<State>>
