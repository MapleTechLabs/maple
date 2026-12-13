import {
	type FlowRunContext,
	type FlowTokenState,
	type SignalState,
	decideBranch,
	decideCorrelate,
	decideInvestigate,
	decideWait,
	dueTokens,
	firstHoldingGate,
	nextWakeAt,
	nodeById,
	predecessors,
	sleepToken,
	startLifecycleToken,
	takePort,
} from "@maple/alerting-core/flows"
import type { AlertFlowNode, AlertFlowNodeOf, AlertFlowStepOutcome } from "@maple/domain/alert-flows"
import { AlertPersistenceError, type AlertFlowRunStatus, type AlertRuleId } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertFlowRuns, AlertIncidents, Investigations, type AlertFlowRunRow } from "@maple/db/tables"
import { Array as Arr, Number as Num, Cause, Effect, Option, Record as Rec, String as Str } from "effect"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import {
	type FlowAdvanceOptions,
	INCIDENT_POLL_MS,
	INVESTIGATION_POLL_MS,
	MINUTE,
	decodeInvestigationIdSync,
	decodeContext,
	type RunFacts,
	signalKey,
	buildInvestigationPayload,
	noteReadFailure,
} from "./alert-flow-run-inputs"
import type { FlowCompletion, StepWrite } from "./alert-flow-completion"

/** Bounds one v1 run's work per tick; a longer path continues next tick. */
const MAX_NODES_PER_ADVANCE = 50

/**
 * The breach the signal counts for the run's group, or the earliest of any group when it has
 * none: when it began, and the state key of the group it came from.
 */
const breachOf = (
	facts: RunFacts,
	ruleId: AlertRuleId,
	groupKey: string,
	sameGroup: boolean,
): { readonly since: number; readonly key: string } | null => {
	const key = signalKey(ruleId, groupKey)
	const exact = facts.signals.get(key)
	if (exact !== undefined && exact !== null) return { since: exact, key }
	if (sameGroup) return null
	const starts = Arr.flatMap([...facts.signals.entries()], ([other, since]) =>
		Str.startsWith(`${ruleId}\u0000`)(other) && since !== null ? [{ since, key: other }] : [],
	)
	return Arr.reduce(starts, null, (earliest: { since: number; key: string } | null, start) =>
		earliest === null || start.since < earliest.since ? start : earliest,
	)
}

/** The original engine advances and persists a batch of due graph tokens in a single tick. */
export const makeFlowAdvanceV1 = (
	{ dbExecute, runtime, alerts, starter, inputs }: FlowAdvanceOptions,
	finish: FlowCompletion["finish"],
) => {
	const { loadFacts, deployedWithin, gatherItem } = inputs
	/** Starts the investigation under the org's daily budget; null when the budget refuses it. */
	const startInvestigation = Effect.fn("AlertFlowRunner.startInvestigation")(function* (
		run: AlertFlowRunRow,
		facts: RunFacts,
		node: AlertFlowNodeOf<"investigate">,
		context: FlowRunContext,
		nowMs: number,
	) {
		const triggerName = facts.ruleNames.get(run.triggerRuleId) ?? "an alert rule"

		const { subject, snapshot } = buildInvestigationPayload(
			run,
			facts.flowName,
			triggerName,
			node,
			context,
		)
		const investigationId = decodeInvestigationIdSync(runtime.makeUuid())
		const admission = yield* starter.admit({
			orgId: run.orgId,
			nowMs,
			severity: snapshot.severity,
			annotations: { "maple.alert_flow.run_id": run.id },
			// Only while this tick still holds the run: a lapsed claim must not spend the budget twice.
			spend: (db) =>
				Effect.gen(function* () {
					const held = yield* db.run(
						PG.from(AlertFlowRuns)
							.select("id")
							.where(($) => [$.id.eq(run.id), $.attempt.eq(run.attempt)])
							.forUpdate(),
					)
					if (held.length === 0) return false
					yield* db.run(
						PG.insertInto(Investigations).values({
							id: investigationId,
							orgId: run.orgId,
							status: "investigating",
							seededBy: "system",
							subjectJson: subject,
							snapshotJson: snapshot,
							incidentKind: null,
							incidentId: null,
							issueId: null,
							startedAt: nowMs,
							autonomousTurns: 1,
							createdAt: nowMs,
							updatedAt: nowMs,
						}),
					)
					// On the run at once: a tick whose later write fails polls this one, not a second.
					yield* db.run(
						PG.update(AlertFlowRuns)
							.set({ investigationId })
							.where(($) => [$.id.eq(run.id), $.attempt.eq(run.attempt)]),
					)
					return true
				}),
		})
		if (!admission.admitted || !admission.value) return null
		yield* starter.startTurn({
			orgId: run.orgId,
			investigationId,
			subject,
			snapshot,
			// Raised by an alert flow on its own, like an incident's triage: nobody wrote its prompt.
			startedBy: { kind: "producer", producer: "incident_triage" },
			nowMs,
		})
		return investigationId
	})

	return Effect.fn("AlertFlowRunner.advance")(function* (run: AlertFlowRunRow, nowMs: number) {
		yield* Effect.annotateCurrentSpan({
			orgId: run.orgId,
			"maple.alert_flow.id": run.flowId,
			"maple.alert_flow.run_id": run.id,
			"maple.alert_flow.version": run.version,
			"maple.alert_flow.mode": run.mode,
		})
		const loaded = yield* loadFacts(run)
		if (loaded === null || loaded.stopReason !== null) {
			// Nothing will advance it again: close what it opened and end it.
			const note = `Resolved: ${loaded?.stopReason ?? "the flow was deleted"}`
			yield* alerts.flowResolveRun(run.orgId, run.id, note)
			yield* finish(run, { status: "cancelled", nextWakeAt: null, endedAt: nowMs }, [])
			return { acted: false, ended: true }
		}
		const facts: RunFacts = loaded
		let context: FlowRunContext = Option.getOrElse(decodeContext(run.contextJson), () => ({
			trigger: {
				signalNodeId: run.triggerNodeId,
				value: null,
				severity: "critical",
				groupKey: run.groupKey,
				labels: {},
			},
			signals: {},
			gather: {},
			diagnosis: null,
		}))
		let tokens: FlowTokenState = run.tokensJson
		let incidentId = run.incidentId
		let investigationId = run.investigationId
		let acted = run.acted
		const steps: Array<StepWrite> = []
		// The episode that started this run, not a newer one: a breach that recovered and came back
		// during a wait must not pass the old run's recheck (it gets its own run).
		const triggerEpisode = facts.signals.get(signalKey(run.triggerRuleId, run.groupKey)) ?? null
		const triggerBreaching = triggerEpisode !== null && triggerEpisode === run.startedAt

		// Lifecycle: resolve with the trigger, and start the incident-event paths that are due.
		let incident = facts.incident
		if (incident !== null && incident.status === "open" && !triggerBreaching) {
			yield* alerts.flowResolve(
				run.orgId,
				incident.id,
				`Resolved: ${facts.ruleNames.get(run.triggerRuleId) ?? "the signal"} is back within its threshold`,
			)
			incident = { ...incident, status: "resolved" }
		}
		const lifecycleNodes = Arr.flatMap(facts.graph.nodes, (node) =>
			node.kind === "incident_event" ? [node] : [],
		)
		let pendingUnackAt: number | null = null
		if (incident !== null) {
			const repeatCounts = yield* Effect.forEach(lifecycleNodes, (node) => {
				const repeated = node.event.type === "repeated" ? node.event : null
				return repeated !== null
					? dbExecute((db) =>
							db.run(
								PG.from(AlertIncidents)
									.select("id")
									.where(($) => [
										$.orgId.eq(run.orgId),
										$.flowId.eq(run.flowId),
										$.firstTriggeredAt.gte(
											Num.subtract(
												nowMs,
												Num.multiply(repeated.within_minutes, MINUTE),
											),
										),
									])
									.limit(repeated.count),
							),
						).pipe(Effect.map((rows) => rows.length))
					: Effect.succeed(0)
			})
			Arr.forEach(lifecycleNodes, (node, index) => {
				const event = node.event
				if (incident === null) return
				if (event.type === "resolved" && incident.status === "resolved")
					tokens = startLifecycleToken(tokens, node.id, nowMs)
				if (event.type === "repeated" && (repeatCounts[index] ?? 0) >= event.count)
					tokens = startLifecycleToken(tokens, node.id, nowMs)
				if (
					event.type === "unacknowledged" &&
					incident.status === "open" &&
					incident.acknowledgedAt === null
				) {
					const dueAt = Num.sum(
						incident.firstTriggeredAt,
						Num.multiply(event.after_minutes, MINUTE),
					)
					if (nowMs >= dueAt) tokens = startLifecycleToken(tokens, node.id, nowMs)
					else pendingUnackAt = pendingUnackAt === null ? dueAt : Num.min(pendingUnackAt, dueAt)
				}
			})
		}

		const record = (step: StepWrite) => {
			steps.push(step)
		}
		const act = (
			node: AlertFlowNode,
			action: Parameters<typeof alerts.flowAct>[1],
			severity: "warning" | "critical",
		) =>
			Effect.gen(function* () {
				if (run.mode === "shadow") {
					// A shadow run that reached an action completed, as a live one would have.
					acted = true
					return { outcome: "would_send" as const, detail: "shadow mode: nothing sent" }
				}
				const result = yield* alerts.flowAct(
					{
						orgId: run.orgId,
						flowId: run.flowId,
						flowName: facts.flowName,
						runId: run.id,
						nodeId: node.id,
						attempt: run.attempt,
						triggerRuleId: run.triggerRuleId,
						groupKey: run.groupKey,
						severity,
						value: context.trigger.value,
						detail: context.diagnosis?.headline ?? null,
						nowMs,
					},
					action,
				)
				incidentId = result.incidentId
				acted = true
				if (result.queued === null)
					return {
						outcome: "sent" as const,
						detail: `${node.kind}: sent on an earlier attempt`,
					}
				if (result.statusPage === "missing")
					return {
						outcome: "failed" as const,
						detail: "status_page: the page or component no longer exists",
					}
				// Every destination it names is turned off: the step reached nobody, so say so.
				if (action.kind === "notify" && result.queued === 0)
					return {
						outcome: "failed" as const,
						detail: "notify: no enabled destination to send to",
					}
				if (result.statusPage === "unchanged")
					return {
						outcome: "passed" as const,
						detail: "status_page: the component is already on the incident",
					}
				return { outcome: "sent" as const, detail: `${node.kind}: ${result.queued} queued` }
			})

		let drained = false
		const stepOnce = Effect.gen(function* () {
			const token = Arr.head(dueTokens(tokens, nowMs))
			if (Option.isNone(token)) {
				drained = true
				return
			}
			const { nodeId, enteredAtMs } = token.value
			const node = nodeById(facts.graph, nodeId)
			if (node === undefined) {
				tokens = takePort(facts.graph, tokens, nodeId, "", nowMs)
				return
			}
			const decided = yield* executeNode(node, enteredAtMs)
			if (decided.kind === "wait") {
				tokens = sleepToken(tokens, nodeId, decided.untilMs)
				record({
					nodeId,
					port: null,
					outcome: "waiting",
					detail: decided.detail,
					output: null,
					startedAt: enteredAtMs,
					endedAt: null,
				})
				return
			}
			tokens = takePort(facts.graph, tokens, nodeId, decided.port, nowMs)
			record({
				nodeId,
				port: decided.port === "" ? null : decided.port,
				outcome: decided.outcome,
				detail: decided.detail,
				output: decided.output,
				startedAt: enteredAtMs,
				endedAt: nowMs,
			})
		})
		yield* Effect.forEach(Arr.range(1, MAX_NODES_PER_ADVANCE), () => (drained ? Effect.void : stepOnce), {
			discard: true,
		})

		function executeNode(node: AlertFlowNode, enteredAtMs: number) {
			return Effect.gen(function* (): Effect.fn.Return<
				| { readonly kind: "wait"; readonly untilMs: number; readonly detail: string | null }
				| {
						readonly kind: "take"
						readonly port: string
						readonly outcome: AlertFlowStepOutcome
						readonly detail: string | null
						readonly output: Record<string, unknown> | null
				  },
				AlertPersistenceError
			> {
				const take = (
					port: string,
					outcome: AlertFlowStepOutcome,
					detail: string | null,
					output: Record<string, unknown> | null = null,
				) => ({ kind: "take", port, outcome, detail, output }) as const
				switch (node.kind) {
					case "signal":
						return take(
							"out",
							"passed",
							`${facts.ruleNames.get(node.rule_id) ?? "rule"} breached (${context.trigger.value ?? "no value"})`,
						)
					case "incident_event":
						return take("out", "passed", null)
					case "end":
						return take(
							"",
							node.outcome === "suppressed" ? "suppressed" : "passed",
							`stopped: ${node.outcome}`,
						)
					case "correlate": {
						const sameGroup = Arr.isReadonlyArrayNonEmpty(node.match_groups_on)
						const inputs = Arr.flatMap(
							predecessors(facts.graph, node.id),
							(id): ReadonlyArray<SignalState> => {
								const input = nodeById(facts.graph, id)
								return input?.kind === "signal"
									? [
											{
												nodeId: id,
												breachedSinceMs:
													breachOf(facts, input.rule_id, run.groupKey, sameGroup)
														?.since ?? null,
											},
										]
									: []
							},
						)
						const decision = decideCorrelate(node, inputs, run.startedAt, nowMs)
						if (decision.kind === "take" && decision.port === "met") {
							// Branches read each correlated signal's value (`signal.<node>.value`).
							const values = Arr.flatMap(predecessors(facts.graph, node.id), (id) => {
								const input = nodeById(facts.graph, id)
								if (input?.kind !== "signal") return []
								// The value of the group whose breach met the correlation, not the run's own; null
								// when none breaches, unless the run already holds one (its trigger's).
								const breach = breachOf(facts, input.rule_id, run.groupKey, sameGroup)
								if (breach === null)
									return context.signals[id] === undefined
										? [[id, { value: null }] as const]
										: []
								return [[id, { value: facts.values.get(breach.key)?.value ?? null }] as const]
							})
							context = {
								...context,
								signals: { ...context.signals, ...Rec.fromEntries(values) },
							}
						}
						if (decision.kind === "wait")
							return {
								kind: "wait",
								untilMs: Num.min(decision.untilMs, Num.sum(nowMs, MINUTE)),
								detail: "waiting for the other signals",
							}
						return take(
							decision.port,
							decision.port === "met" ? "passed" : "suppressed",
							decision.port === "met"
								? "all signals breaching"
								: "the other signals stayed healthy",
						)
					}
					case "gate": {
						const deploys = yield* Effect.forEach(node.conditions, (condition) =>
							condition.type === "deploy"
								? deployedWithin(
										run.orgId,
										condition.service_name,
										condition.within_minutes,
										nowMs,
									).pipe(
										Effect.map(
											(hit) =>
												[
													`${condition.service_name ?? ""}|${condition.within_minutes}`,
													hit,
												] as const,
										),
										noteReadFailure("deploy_gate"),
										Effect.orElseSucceed(
											() =>
												[
													`${condition.service_name ?? ""}|${condition.within_minutes}`,
													false,
												] as const,
										),
									)
								: Effect.succeed(null),
						)
						const deployed = new Map(
							Arr.flatMap(deploys, (entry) => (entry === null ? [] : [entry])),
						)
						// Maintenance windows are written as silences ahead of time (the `maintenance_windows`
						// lane), so one silence read answers both conditions.
						const needsSilence = Arr.some(
							node.conditions,
							(c) => c.type === "silence" || c.type === "maintenance",
						)
						const silence = needsSilence
							? yield* alerts.flowSilenced(run.orgId, run.triggerRuleId, run.groupKey, nowMs)
							: { silenced: false, maintenance: false }
						const holding = firstHoldingGate(
							node,
							{
								deployInWindow: (service, within) =>
									deployed.get(`${service ?? ""}|${within}`) ?? false,
								maintenanceOpen: silence.maintenance,
								silenced: silence.silenced,
							},
							context,
							nowMs,
						)
						return holding === null
							? take("pass", "passed", "no condition holds")
							: take("suppressed", "suppressed", `held back: ${holding.type}`)
					}
					case "wait": {
						const decision = decideWait(node, enteredAtMs, nowMs, triggerBreaching)
						if (decision.kind === "wait")
							return {
								kind: "wait",
								untilMs: decision.untilMs,
								detail: `waiting ${node.minutes}m`,
							}
						return take(
							decision.port,
							decision.port === "recovered" ? "suppressed" : "passed",
							decision.port === "recovered" ? "recovered while waiting" : "still breaching",
						)
					}
					case "gather": {
						const items = yield* Effect.forEach(node.items, (item) =>
							gatherItem(run.orgId, item, nowMs),
						)
						const count = Arr.reduce(items, 0, (sum, item) => Num.sum(sum, item.lines.length))
						context = { ...context, gather: { ...context.gather, [node.id]: { count } } }
						return take(
							"out",
							"passed",
							`${count} items`,
							Rec.fromEntries(Arr.map(items, (item) => [item.type, item.lines] as const)),
						)
					}
					case "investigate": {
						if (investigationId === null) {
							const started = yield* startInvestigation(run, facts, node, context, nowMs).pipe(
								Effect.catchCause((cause) =>
									Cause.hasInterruptsOnly(cause)
										? Effect.interrupt
										: Effect.logWarning("Alert flow investigation did not start").pipe(
												Effect.annotateLogs({
													runId: run.id,
													error: summarizeCause(cause),
												}),
												Effect.as(null),
											),
								),
							)
							if (started === null) {
								context = {
									...context,
									diagnosis: {
										status: "timeout",
										confidence: null,
										severity: null,
										classification: null,
										headline: null,
										suspectedCause: null,
									},
								}
								return take(
									"timeout",
									"passed",
									"no investigation: the daily budget or the agent was unavailable",
								)
							}
							investigationId = started
							return {
								kind: "wait",
								untilMs: Num.sum(nowMs, INVESTIGATION_POLL_MS),
								detail: "investigating",
							}
						}
						const read = yield* inputs.readDiagnosis(run.orgId, investigationId, node)
						// Legacy runs keep polling a failed investigation until their original deadline.
						const landed = read.status === "done" ? read : null
						const decision = decideInvestigate(
							node,
							enteredAtMs,
							nowMs,
							landed?.landedAtMs ?? null,
						)
						const diagnosis =
							decision.kind === "take" && decision.port === "diagnosis"
								? (landed?.diagnosis ?? null)
								: null
						if (decision.kind === "wait")
							return {
								kind: "wait",
								untilMs: Num.min(decision.untilMs, Num.sum(nowMs, INVESTIGATION_POLL_MS)),
								detail: "investigating",
							}
						context = {
							...context,
							diagnosis: diagnosis ?? {
								status: "timeout",
								confidence: null,
								severity: null,
								classification: null,
								headline: null,
								suspectedCause: null,
							},
						}
						return take(decision.port, "passed", diagnosis?.headline ?? "no diagnosis in time")
					}
					case "branch": {
						const port = decideBranch(node, context)
						return take(port, "passed", `took ${port}`)
					}
					case "notify": {
						const result = yield* act(
							node,
							{ kind: "notify", destinationIds: node.destination_ids },
							node.severity,
						)
						return take("out", result.outcome, result.detail)
					}
					case "page": {
						const result = yield* act(
							node,
							{ kind: "page", chainId: node.escalation_chain_id },
							node.severity,
						)
						return take("out", result.outcome, result.detail)
					}
					case "status_page": {
						const result = yield* act(
							node,
							{
								kind: "status_page",
								pageId: node.status_page_id,
								componentId: node.component_id,
								status: node.status,
							},
							"critical",
						)
						return take("out", result.outcome, result.detail)
					}
				}
			})
		}

		const incidentOpen = incident !== null ? incident.status === "open" : incidentId !== null
		const wake = nextWakeAt(tokens)
		const status: AlertFlowRunStatus = Arr.isReadonlyArrayNonEmpty(tokens.tokens)
			? "running"
			: incidentOpen
				? "incident_open"
				: acted
					? "completed"
					: "suppressed"
		const ended = status === "completed" || status === "suppressed"
		// While its incident is open a run also wakes for an unacknowledged path and its poll.
		const incidentWake = incidentOpen
			? Num.min(pendingUnackAt ?? Number.POSITIVE_INFINITY, Num.sum(nowMs, INCIDENT_POLL_MS))
			: Number.POSITIVE_INFINITY
		const nextWake =
			status === "running"
				? Num.min(wake ?? Number.POSITIVE_INFINITY, incidentWake)
				: status === "incident_open"
					? incidentWake
					: null
		const written = yield* finish(
			run,
			{
				status,
				nextWakeAt: nextWake,
				endedAt: ended ? nowMs : null,
				tokensJson: tokens,
				contextJson: { ...context },
				incidentId,
				investigationId,
				acted,
			},
			steps,
			ended ? context.trigger.labels : undefined,
		)
		yield* Effect.annotateCurrentSpan({
			"maple.alert_flow.status": status,
			"maple.alert_flow.steps": steps.length,
		})
		return { acted: written && acted && !run.acted, ended: written && ended }
	})
}
