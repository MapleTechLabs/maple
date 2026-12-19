import { Cause, Clock, Effect, Number as Num, Option, Result, Schema } from "effect"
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
	type VerifyProbe,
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

// Keep executor diagnostics out of chat. Tool text, defects and rejected rows
// can contain query details or captured values. Only report stable reasons.
class ProbeCallError extends Schema.TaggedError<ProbeCallError>()("@maple/ai/chat/ProbeCallError", {
	reason: Schema.Literals([
		"tool_not_found",
		"executor_defect",
		"query_failed",
		"access_denied",
		"unavailable",
		"tool_error",
		"timeout",
		"invalid_response",
	]),
	category: Schema.optional(Schema.String),
}) {}

const executeProbe = (
	{ executor, tenant }: Pick<ProbeContext, "executor" | "tenant">,
	tool: "verify_probe" | "stop_probe",
	input: typeof VerifyProbe.Type,
) =>
	Effect.gen(function* () {
		const result = yield* Effect.suspend(() => executor.execute(tenant, tool, input, "chat")).pipe(
			Effect.mapError(() => new ProbeCallError({ reason: "tool_not_found" })),
			Effect.catchDefect((defect) =>
				Effect.fail(
					new ProbeCallError({
						reason: "executor_defect",
						category: defect instanceof Error ? defect.name : "Unknown",
					}),
				),
			),
		)
		if (!result.isError) return result.structuredContent
		const category = result.failureCategory
		const reason =
			category === "query"
				? "query_failed"
				: category === "permission" || category === "auth"
					? "access_denied"
					: category === "unavailable" || category === "not_ready"
						? "unavailable"
						: "tool_error"
		return yield* new ProbeCallError({ reason, category })
	})

const observeProbeCall = <A>(
	operation: "stop" | "verify",
	revision: number,
	call: Effect.Effect<A, ProbeCallError | Cause.TimeoutError>,
) =>
	call.pipe(
		Effect.mapError((error) =>
			Cause.isTimeoutError(error) ? new ProbeCallError({ reason: "timeout" }) : error,
		),
		Effect.tapError(({ reason, category }) =>
			Effect.gen(function* () {
				yield* Effect.annotateCurrentSpan({
					"maple.probe.revision": revision,
					[`maple.probe.${operation}.failure_reason`]: reason,
				})
				yield* Effect.logWarning(
					operation === "stop"
						? "Could not confirm early stop of approved probe"
						: "Could not verify approved probe",
				).pipe(Effect.annotateLogs({ revision, reason, category }))
			}),
		),
		Effect.result,
	)

export const stopApprovedProbe = (ctx: Pick<ProbeContext, "executor" | "tenant">, probe: ProbeFollowUp) =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis
		if (now >= probe.expires_at_ms) return false
		const input = { ...scopeOf(probe), revision: probe.revision }
		const stop = Effect.gen(function* () {
			const response = yield* executeProbe(ctx, "stop_probe", input)
			const config = Schema.decodeUnknownOption(ProbeConfiguration)(response)
			if (
				Option.isNone(config) ||
				config.value.service !== input.service ||
				config.value.environment !== input.environment ||
				config.value.snapshot.target !== null ||
				config.value.snapshot.revision !== Num.increment(input.revision)
			)
				return yield* new ProbeCallError({ reason: "invalid_response" })
		})
		const outcome = yield* observeProbeCall(
			"stop",
			probe.revision,
			stop.pipe(Effect.timeout("5 seconds")),
		)
		return Result.isSuccess(outcome)
	})

// Publication predates model admission. The turn owns cleanup until collection
// has actually attempted it, including on an interrupted or refused preflight.
export function makeProbeCleanup<R>(
	probe: ProbeFollowUp | undefined,
	stop: (probe: ProbeFollowUp) => Effect.Effect<boolean, never, R>,
) {
	let attempted = false
	return {
		onCleanup: () => {
			attempted = true
		},
		fallback: Effect.suspend(() => (probe && !attempted ? Effect.asVoid(stop(probe)) : Effect.void)),
	}
}

// The controller, not the model, owns polling and cleanup. Each executor call
// has its own connection scope so no Postgres connection is held between polls.
export const collectProbeEvidence = (ctx: ProbeContext, probe: ProbeFollowUp, onCleanup?: () => void) =>
	Effect.gen(function* () {
		const { messageId, append } = ctx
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
			const response = yield* executeProbe(ctx, "verify_probe", input)
			const verified = Option.filter(
				Schema.decodeUnknownOption(ProbeVerification)(response),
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
			if (Option.isNone(verified)) return yield* new ProbeCallError({ reason: "invalid_response" })
			return verified.value
		})
		let attempt = 0
		let unavailableRetries = 0
		const poll = Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis
			// Each read needs fresh grants. Space out later reads instead of caching
			// an authorization decision across polls, and keep the final export check.
			const interval = attempt <= 2 ? 5000 : 10_000
			if (attempt > 0 && now < deadline)
				yield* Effect.sleep(Num.ReducerMin.combine(interval, Num.subtract(deadline, now)))
			attempt = Num.increment(attempt)
			const outcome = yield* Effect.result(verify)
			const checkedAt = yield* Clock.currentTimeMillis
			if (checkedAt >= deadline) return { outcome, again: false }
			if (Result.isFailure(outcome)) {
				// Retry only temporary unavailability, using the same poll budget.
				// Missing membership and revoked grants are final.
				if (outcome.failure.reason !== "unavailable" || unavailableRetries >= 2)
					return { outcome, again: false }
				unavailableRetries = Num.increment(unavailableRetries)
				yield* Effect.annotateCurrentSpan(
					"maple.probe.verify.unavailable_retries",
					unavailableRetries,
				)
				return { outcome, again: true }
			}
			const row = outcome.success
			return {
				outcome,
				again: row.status !== "delivered" || (comparison !== undefined && !row.pair),
			}
		}).pipe(
			Effect.repeat({ while: ({ again }) => again, times: 14 }),
			Effect.flatMap(({ outcome }) => Effect.fromResult(outcome)),
		)
		const evidence = yield* announce.pipe(
			Effect.andThen(
				observeProbeCall("verify", probe.revision, poll.pipe(Effect.timeout("75 seconds"))),
			),
			Effect.ensuring(stop),
		)
		const row = Result.getOrUndefined(evidence)
		const status = !row
			? "verification_failed"
			: comparison && row.status === "delivered" && !row.pair
				? "comparison_incomplete"
				: row.status
		const result = {
			status,
			...(Result.isFailure(evidence) ? { failure_reason: evidence.failure.reason } : undefined),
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
			...(Result.isFailure(evidence) ? { isError: true } : undefined),
		})
		const table = result.pair && evidenceTable(result.pair)
		if (table) append({ type: "text-delta", messageId, text: table })
		return result
	})
