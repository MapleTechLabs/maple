import { Clock, Effect, Number as Num, Option, Schema } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import type { ChatEventInput } from "@maple/domain/chat-session"
import type { TenantContext } from "@maple/domain/http"
import {
	ProbeConfiguration,
	ProbeAssessment,
	ProbeVerification,
	probeOutcome,
	type InvestigationProbe,
	type ProbePair,
} from "@maple/domain/http/probes"
import * as Policy from "@maple/domain/policy"
import type { McpToolExecutorApi } from "../mcp/dispatcher"
import type { ProbeFollowUp } from "./apply-proposal"

interface ProbeContext {
	readonly tenant: TenantContext
	readonly executor: Pick<McpToolExecutorApi, "execute">
	readonly messageId: string
	readonly append: (event: ChatEventInput) => void
}

const scopeOf = ({ service, environment }: InvestigationProbe) => ({ service, environment })

export const assessProposal = (ctx: Pick<ProbeContext, "tenant" | "executor">, probe: unknown) =>
	Effect.gen(function* () {
		if (!Policy.can(ctx.tenant.permissions, "probes:read")) return
		const answer = yield* ctx.executor.execute(ctx.tenant, "assess_probe", probe, "chat")
		if (answer.isError) return
		return Option.getOrUndefined(Schema.decodeUnknownOption(ProbeAssessment)(answer.structuredContent))
	}).pipe(
		Effect.timeoutOption("8 seconds"),
		Effect.map(Option.getOrUndefined),
		Effect.orElseSucceed(() => undefined),
	)

export const suggestProbe = (ctx: ProbeContext, probe: InvestigationProbe) =>
	Effect.gen(function* () {
		const decision = yield* assessProposal(ctx, probe)
		if (!decision?.eligible) return
		ctx.append({
			type: "tool-call",
			messageId: ctx.messageId,
			callId: SecureRandom.uuidV4Unsafe(),
			name: "investigate_probe",
			label: "Proposing a temporary probe",
			input: probe,
			proposed: true,
		})
	})

// The conversation renders trace IDs in table cells as links. Keep this
// evidence available even if the subsequent model call times out. Never put
// untrusted span text or captured values in the generated Markdown.
function evidenceTable(pair: ProbePair) {
	const { reference, affected } = pair
	const row = (label: string, sample: ProbePair["reference"]) => {
		if (!/^[0-9a-f]{32}$/.test(sample.trace_id) || !/^[0-9a-f]{16}$/.test(sample.span_id)) return
		return `| ${label} | ${sample.trace_id} | ${sample.span_id} | ${Num.round(sample.root_duration_ms, 2)} ms |`
	}
	const normal = row("Reference", reference)
	const observed = row("Affected", affected)
	if (!normal || !observed) return
	const statement = pair.argument_equal
		? "The recorded argument was the same in both requests."
		: "The recorded argument differed between these two requests."
	return `${statement}\n\n| Request | Trace | Probe span | Root duration |\n| --- | --- | --- | --- |\n${normal}\n${observed}\n\n`
}

export const stopApprovedProbe = (ctx: Pick<ProbeContext, "executor" | "tenant">, probe: ProbeFollowUp) =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis
		if (now >= probe.expires_at_ms) return false
		const input = { ...scopeOf(probe), revision: probe.revision }
		const result = yield* ctx.executor.execute(ctx.tenant, "stop_probe", input, "chat")
		const config = Schema.decodeUnknownOption(ProbeConfiguration)(result.structuredContent)
		return (
			result.isError !== true &&
			Option.isSome(config) &&
			config.value.service === input.service &&
			config.value.environment === input.environment &&
			config.value.snapshot.target === null &&
			config.value.snapshot.revision === Num.increment(input.revision)
		)
	}).pipe(
		Effect.timeoutOption("5 seconds"),
		Effect.map((result) => Option.getOrElse(result, () => false)),
		Effect.orElseSucceed(() => false),
	)

// The controller, not the model, owns polling and cleanup. Each executor call
// has its own connection scope so no Postgres connection is held between polls.
export const collectProbeEvidence = (ctx: ProbeContext, probe: ProbeFollowUp, onCleanup?: () => void) =>
	Effect.gen(function* () {
		const { executor, tenant, messageId, append } = ctx
		const stopInput = { ...scopeOf(probe), revision: probe.revision }
		const { comparison } = probe
		const input = { ...stopInput, ...(comparison ? { comparison } : undefined) }
		const callId = SecureRandom.uuidV4Unsafe()
		// The first durable write can fail too. Run it inside the same finalizer as polling.
		const announce = Effect.sync(() =>
			append({
				type: "tool-call",
				messageId,
				callId,
				name: "verify_probe",
				input,
				label: comparison ? "Waiting for two comparable traces" : "Waiting for a stored probe event",
			}),
		)
		const deadline = Num.sum(probe.expires_at_ms, 10_000)
		let stopped = false
		const stop = stopApprovedProbe(ctx, probe).pipe(
			Effect.map((confirmed) => {
				stopped = confirmed
				onCleanup?.()
			}),
		)
		const verify = Effect.gen(function* () {
			const result = yield* executor.execute(tenant, "verify_probe", input, "chat")
			if (result.isError) return Option.none()
			return Option.filter(
				Schema.decodeUnknownOption(ProbeVerification)(result.structuredContent),
				(row) =>
					row.service === input.service &&
					row.environment === input.environment &&
					row.revision === input.revision &&
					row.target === probe.target &&
					row.parameter === probe.parameter &&
					(row.status !== "delivered" || (row.trace_id !== null && row.span_id !== null)) &&
					(!row.pair ||
						(comparison !== undefined &&
							row.status === "delivered" &&
							row.pair.reference.trace_id !== row.pair.affected.trace_id &&
							row.trace_id === row.pair.affected.trace_id &&
							row.span_id === row.pair.affected.span_id &&
							probeOutcome(comparison, row.pair.reference) === "reference" &&
							probeOutcome(comparison, row.pair.affected) === "affected")),
			)
		}).pipe(Effect.orElseSucceed(() => Option.none()))
		let attempt = 0
		const poll = Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis
			if (attempt > 0 && now < deadline)
				yield* Effect.sleep(Num.ReducerMin.combine(5000, Num.subtract(deadline, now)))
			attempt = Num.increment(attempt)
			const row = yield* verify
			const checkedAt = yield* Clock.currentTimeMillis
			return { row, checkedAt }
		}).pipe(
			Effect.repeat({
				while: ({ row, checkedAt }) =>
					checkedAt < deadline &&
					Option.isSome(row) &&
					(row.value.status !== "delivered" || (comparison !== undefined && !row.value.pair)),
				times: 14,
			}),
			Effect.map(({ row }) => row),
		)
		const evidence = yield* announce.pipe(
			Effect.andThen(poll),
			Effect.timeoutOption("75 seconds"),
			Effect.map(Option.flatten),
			Effect.ensuring(stop),
		)
		const row = Option.getOrUndefined(evidence)
		const status = !row
			? "verification_failed"
			: comparison && row.status === "delivered" && !row.pair
				? "comparison_incomplete"
				: row.status
		const result = {
			status,
			trace_id: row?.trace_id ?? null,
			span_id: row?.span_id ?? null,
			...(row?.pair ? { pair: row.pair } : undefined),
			early_stop_confirmed: stopped,
		}
		append({
			type: "tool-result",
			messageId,
			callId,
			output: result,
			...(Option.isNone(evidence) ? { isError: true } : undefined),
		})
		const table = result.pair && evidenceTable(result.pair)
		if (table) append({ type: "text-delta", messageId, text: table })
		return result
	})
