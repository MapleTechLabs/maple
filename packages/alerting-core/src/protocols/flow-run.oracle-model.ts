import type { Oracle } from "@maple/oracle"
import { Number as Num, Array as Arr } from "effect"
import type { Scenario } from "./scenario"

// One PgWorkflowEngine run: gate -> notify -> incident_open. An invocation may
// stall past the lease, leaving another invocation free to claim the same run.
// Deliveries count enqueues. Provider retries belong to the lease model.
type Tick = {
	pc: "idle" | "gate" | "act" | "read" | "write" | "cleanup_resolve" | "cleanup_cancel" | "finish" | "done"
	held: number
	seen: number
}
type State = {
	now: number
	attempt: number
	claimedAt: number
	status: "running" | "incident_open" | "suppressed" | "cancelled"
	worldGatePass: boolean
	gateJournal: "none" | "pass" | "suppressed"
	notifyJournal: boolean
	incidentOpen: boolean
	deliveries: number
	interrupted: boolean
	reachedIncidentOpen: boolean
	wokenForCleanup: boolean
	ticks: readonly Tick[]
}

const leaseTicks = 2
const maxTime = 6
const idle: Tick = { pc: "idle", held: 0, seen: 0 }

const flow = ({ fence = true, journal = true, slots = 2 } = {}): Oracle.Model<State> => ({
	initial: {
		now: 1,
		attempt: 0,
		claimedAt: 0,
		status: "running",
		worldGatePass: true,
		gateJournal: "none",
		notifyJournal: false,
		incidentOpen: false,
		deliveries: 0,
		interrupted: false,
		reachedIncidentOpen: false,
		wokenForCleanup: false,
		ticks: Arr.replicate(idle, slots),
	},
	// Only the clock bound may stop the run; any other dead end is a missing transition.
	terminal: (s) => s.now === maxTime,
	*next(s) {
		const active = s.status === "running" || s.status === "incident_open"
		const available = active && (s.claimedAt === 0 || Num.sum(s.claimedAt, leaseTicks) <= s.now)
		if (s.now < maxTime) yield ["Tick", { ...s, now: Num.increment(s.now) }]
		if (s.worldGatePass) yield ["WorldFlip", { ...s, worldGatePass: false }]
		if (!s.interrupted && active) {
			// Bulk cancellation fences stale holders immediately. A wake only signals them.
			yield ["ExternalInterruptWake", { ...s, interrupted: true }]
			yield [
				"ExternalInterruptBulk",
				{ ...s, interrupted: true, attempt: Num.increment(s.attempt), claimedAt: 0 },
			]
		}

		for (const [index, t] of s.ticks.entries()) {
			const id = `t${Num.increment(index)}`
			const owns = s.attempt === t.held
			const update = (patch: Partial<Tick>, run: Partial<State> = {}): State => ({
				...s,
				...run,
				ticks: Arr.map(s.ticks, (tick, i) => (i === index ? { ...tick, ...patch } : tick)),
			})
			const move = (pc: Tick["pc"], run: Partial<State> = {}) => update({ pc }, run)
			switch (t.pc) {
				case "idle":
					if (available && (s.status === "running" || s.interrupted))
						yield [
							`Claim(${id})`,
							update(
								{
									pc: s.interrupted ? "cleanup_resolve" : "gate",
									held: Num.increment(s.attempt),
								},
								{ attempt: Num.increment(s.attempt), claimedAt: s.now },
							),
						]
					break
				case "done":
					// Cron can schedule a fresh cleanup tick after all earlier ticks finished.
					if (
						available &&
						s.interrupted &&
						!Arr.some(
							s.ticks,
							(u) => u.pc === "idle" || u.pc === "cleanup_resolve" || u.pc === "cleanup_cancel",
						)
					)
						yield [`WakeCleanupTick(${id})`, update(idle, { wokenForCleanup: true })]
					break
				case "gate": {
					const act = fence ? "act" : "read"
					const label = `GateStep(${id})`
					if (s.interrupted) yield [label, move("cleanup_resolve")]
					else if (journal && s.gateJournal !== "none")
						yield [label, move(s.gateJournal === "pass" ? act : "finish")]
					else if (fence && !owns) yield [label, move("done")]
					else if (s.worldGatePass)
						yield [label, move(act, { gateJournal: journal ? "pass" : s.gateJournal })]
					else
						yield [
							label,
							move("done", {
								status: "suppressed",
								claimedAt: 0,
								gateJournal: journal ? "suppressed" : s.gateJournal,
							}),
						]
					break
				}
				case "act": {
					// The attempt check, notify journal, incident and enqueue share one transaction.
					const label = `ActFenced(${id})`
					if (!owns) yield [label, move("done")]
					else if (s.notifyJournal) yield [label, move("finish")]
					else
						yield [
							label,
							move("finish", {
								notifyJournal: true,
								incidentOpen: true,
								deliveries: Num.increment(s.deliveries),
							}),
						]
					break
				}
				case "read":
					yield [`ActRead(${id})`, update({ pc: "write", seen: s.deliveries })]
					break
				case "write":
					yield [
						`ActWrite(${id})`,
						move("finish", {
							notifyJournal: true,
							incidentOpen: true,
							deliveries: Num.sum(s.deliveries, Number(t.seen === 0)),
						}),
					]
					break
				case "cleanup_resolve":
					// flowResolveRun precedes the separate fenced terminal status write.
					yield [`CleanupResolve(${id})`, move("cleanup_cancel", { incidentOpen: false })]
					break
				case "cleanup_cancel":
					yield [
						`CleanupCancel(${id})`,
						move("done", !fence || owns ? { status: "cancelled", claimedAt: 0 } : {}),
					]
					break
				case "finish": {
					const label = `Finish(${id})`
					if (s.interrupted) yield [label, move(!fence || owns ? "cleanup_resolve" : "done")]
					else
						yield [
							label,
							move(
								"done",
								owns
									? {
											status: s.notifyJournal ? "incident_open" : s.status,
											reachedIncidentOpen: s.notifyJournal || s.reachedIncidentOpen,
											claimedAt: 0,
										}
									: {},
							),
						]
					break
				}
			}
		}
	},
})

const TypeOK = (s: State) =>
	Number.isInteger(s.now) &&
	s.now >= 1 &&
	s.now <= maxTime &&
	Number.isInteger(s.deliveries) &&
	s.deliveries >= 0 &&
	Arr.contains(["running", "incident_open", "suppressed", "cancelled"], s.status) &&
	Arr.contains(["none", "pass", "suppressed"], s.gateJournal) &&
	typeof s.reachedIncidentOpen === "boolean" &&
	typeof s.wokenForCleanup === "boolean" &&
	Arr.every(s.ticks, (t) =>
		Arr.contains(
			["idle", "gate", "act", "read", "write", "cleanup_resolve", "cleanup_cancel", "finish", "done"],
			t.pc,
		),
	)
const NoDoubleSend = (s: State) => s.deliveries <= 1
const NoDivergentReplay = (s: State) => s.deliveries === 0 || s.status !== "suppressed"
const NoOrphanedIncident = (s: State) => s.status !== "cancelled" || !s.incidentOpen

export const flowCases = {
	Shipped: {
		model: flow(),
		invariants: { TypeOK, NoDoubleSend, NoDivergentReplay, NoOrphanedIncident },
		expected: { states: 13628, transitions: 38898 },
	},
	Unfenced: {
		model: flow({ fence: false }),
		invariants: { TypeOK, NoDoubleSend },
		expected: {
			invariant: "NoDoubleSend",
			actions:
				"Claim(t1) Tick Tick GateStep(t1) ActRead(t1) Claim(t2) GateStep(t2) ActRead(t2) ActWrite(t1) ActWrite(t2)",
		},
	},
	Unjournaled: {
		model: flow({ journal: false }),
		invariants: { TypeOK, NoDivergentReplay },
		expected: {
			invariant: "NoDivergentReplay",
			actions: "Claim(t1) Tick Tick GateStep(t1) WorldFlip ActFenced(t1) Claim(t2) GateStep(t2)",
		},
	},
	Vacuity: {
		model: flow(),
		invariants: { TypeOK, NeverSent: (s) => s.deliveries === 0 },
		expected: { invariant: "NeverSent", actions: "Claim(t1) GateStep(t1) ActFenced(t1)" },
	},
	CleanupVacuity: {
		model: flow({ slots: 1 }),
		invariants: {
			TypeOK,
			NeverCleanedUp: (s) =>
				!(
					s.reachedIncidentOpen &&
					s.wokenForCleanup &&
					s.deliveries > 0 &&
					s.status === "cancelled" &&
					!s.incidentOpen
				),
		},
		expected: {
			invariant: "NeverCleanedUp",
			actions:
				"Claim(t1) GateStep(t1) ActFenced(t1) Finish(t1) ExternalInterruptWake WakeCleanupTick(t1) Claim(t1) CleanupResolve(t1) CleanupCancel(t1)",
		},
	},
} satisfies Record<string, Scenario<State>>
