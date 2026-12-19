import { randomUUID } from "node:crypto"
import { Effect, Schema, Number as Num } from "effect"
import { InvestigationService } from "@maple/backend/services/errors/InvestigationService"
import { InvestigationCreateRequest, type TenantContext } from "@maple/domain/http"
import { InvestigationProbe } from "@maple/domain/http/probes"
import { AGENTS, probeFollowUpAgent } from "../../chat/agents"
import { diagnosisCompletion } from "../../chat/investigation"
import { allowOnly } from "../../chat/permissions"
import { suggestProbe } from "../../chat/probe-follow-up"
import { solveChatTurn, type Transcript } from "../chat-turn"
import type { Checkout } from "./checkout"

export interface Trial {
	readonly enabled: boolean
	readonly report: string
	readonly answer: string
	readonly durationMs: number
	readonly turns: ReadonlyArray<Transcript>
	readonly proposed: boolean
	readonly capture?: Awaited<ReturnType<Checkout["capture"]>>
}

// Each trial gets a new investigation and an empty chat. Neither can enumerate other
// investigations, read the fixture source, run arbitrary queries or publish a probe.
export async function solve(world: Checkout, enabled: boolean): Promise<Trial> {
	const { rt, executor, prompt, admin } = world
	const origin = { kind: "autonomous" } as const
	const tenant: TenantContext = {
		...rt.tenant,
		orgId: admin.orgId,
		chatMode: "investigate",
		turnOrigin: origin,
		permissions: enabled ? ["telemetry:read", "probes:read"] : ["telemetry:read"],
	}
	const investigations = await rt.runtime.runPromise(Effect.service(InvestigationService))
	const { id } = await rt.runtime.runPromise(
		investigations.createInvestigation(
			tenant.orgId,
			null,
			Schema.decodeSync(InvestigationCreateRequest)({
				subject: { type: "freeform", title: "Checkout incident", prompt, contextRefs: [] },
			}),
		),
	)
	const rules = allowOnly([
		"inspect_trace",
		"inspect_span",
		"search_traces",
		...(enabled ? ["list_probe_targets", "get_probe"] : []),
	])
	const turns: Transcript[] = []
	let proposal: InvestigationProbe | undefined
	let proposed = false
	const completion = diagnosisCompletion(
		origin,
		(request) => investigations.submitDiagnosis(tenant.orgId, id, request),
		(probe) => {
			proposed = true
			return suggestProbe(
				{
					executor,
					tenant,
					messageId: randomUUID(),
					append: (event) => {
						if (
							event.type === "tool-call" &&
							event.proposed &&
							event.name === "investigate_probe"
						)
							proposal = Schema.decodeUnknownSync(InvestigationProbe)(event.input)
					},
				},
				probe,
			)
		},
	)
	const started = performance.now()
	const initial = await Effect.runPromise(
		solveChatTurn({
			tenant,
			executor,
			origin,
			tab: "inv-",
			text: prompt,
			maxToolCalls: AGENTS.investigate.budget.maxToolCalls,
			agent: { ...AGENTS.investigate, autonomousPermission: { public: rules, private: rules } },
			completion,
		}),
	)
	turns.push(initial)
	const doc = await rt.runtime.runPromise(investigations.getInvestigation(tenant.orgId, id))
	const report = doc.report?.suspectedCause ?? ""
	const capture = enabled && proposal && !initial.errored ? await world.capture(proposal) : undefined
	if (capture) {
		turns.push(
			await Effect.runPromise(
				solveChatTurn({
					tenant: admin,
					executor,
					tab: "inv-",
					maxToolCalls: AGENTS.investigate.budget.maxToolCalls,
					agent: probeFollowUpAgent(AGENTS.investigate),
					text: Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))({
						investigation_id: id,
						probe: capture.probe,
						evidence: capture.evidence,
					}),
				}),
			),
		)
	}
	const answer = capture ? (turns[1]?.answer ?? "") : report
	return {
		enabled,
		turns,
		answer,
		report,
		proposed,
		durationMs: Num.round(Num.subtract(performance.now(), started), 0),
		...(capture ? { capture } : undefined),
	}
}
