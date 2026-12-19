import { assert, describe, it } from "@effect/vitest"
import { Clock, Effect, Exit, Fiber, Layer, Logger, Schema } from "effect"
import { AuthorizationUnavailableError } from "@maple/domain/http"
import { OrgMembershipService } from "@maple/backend/services/auth/OrgMembershipService"
import { probeFollowUpExecute } from "./turn-actor"
import { TestClock } from "effect/testing"
import { OrgId, UserId } from "@maple/primitives"
import { McpToolNotFoundError } from "@maple/domain/mcp-tool-contract"
import type { ChatEventInput } from "@maple/domain/chat-session"
import type { McpToolExecutorApi } from "../mcp/dispatcher"
import { collectProbeEvidence, makeProbeCleanup, stopApprovedProbe, suggestProbe } from "./probe-follow-up"

const scope = { service: "api", environment: "prod" }
const selection = { target: "payments.charge", parameter: "provider" }
const probe = {
	...scope,
	...selection,
	span_name: "payments.charge",
	root_operation: "POST /checkout",
	trace_id: "0123456789abcdef0123456789abcdef",
	if_supported: "Investigate provider latency.",
	if_refuted: "Review the retry policy.",
	question: "Which path is slower?",
}
const permissions = [
	"telemetry:read",
	"probes:read",
	"probes:manage",
	"ai:act",
	"ai:ask",
	"investigations:run",
] as const
const activation = { ...probe, revision: 3, expires_at_ms: 60_000 }

function harness(execute: McpToolExecutorApi["execute"]) {
	const events: ChatEventInput[] = []
	return {
		events,
		messageId: "message",
		executor: { execute },
		tenant: {
			orgId: Schema.decodeSync(OrgId)("org_probe"),
			userId: Schema.decodeSync(UserId)("user_probe"),
			roles: [],
			permissions: ["probes:read"],
			authMode: "self_hosted",
		} as const,
		append: (event: ChatEventInput) => {
			events.push(event)
		},
	}
}

const verification = (status: string) => ({
	...scope,
	...selection,
	revision: 3,
	status,
	active: status !== "ended_without_evidence",
	reporting_instances: 1,
	bound_instances: 1,
	truncated: false,
	trace_id: status === "delivered" ? "0123456789abcdef0123456789abcdef" : null,
	span_id: status === "delivered" ? "0123456789abcdef" : null,
})

const authorizedHarness = Effect.gen(function* () {
	const calls: string[] = []
	const execute = yield* probeFollowUpExecute(
		(_tenant, name) => {
			calls.push(name)
			return Effect.succeed({
				content: [],
				structuredContent:
					name === "stop_probe"
						? { ...scope, snapshot: { revision: 4, target: null } }
						: verification(calls.length === 1 ? "waiting_for_event" : "delivered"),
			})
		},
		{ kind: "app" },
		activation,
	)
	const ctx = harness(execute)
	return { calls, ctx: { ...ctx, tenant: { ...ctx.tenant, permissions } } }
})

describe("investigation probe follow-up", () => {
	it.effect("proposes only a matching bound pair in an idle scope, never publishing", () =>
		Effect.gen(function* () {
			let active = true
			const ctx = harness((_tenant, name, input) => {
				assert.equal(name, "assess_probe")
				return Effect.succeed({
					content: [],
					structuredContent: { eligible: !active && input === probe, reason: "assessment" },
				})
			})
			yield* suggestProbe(ctx, probe)
			active = false
			yield* suggestProbe(ctx, { ...probe, parameter: "token" })
			assert.lengthOf(ctx.events, 0)
			yield* suggestProbe(ctx, probe)
			assert.lengthOf(ctx.events, 1)
			assert.include(ctx.events[0], {
				type: "tool-call",
				name: "investigate_probe",
				proposed: true,
				input: probe,
			})
		}),
	)
	it.effect("waits for storage then stops the approved revision and hands off only evidence IDs", () =>
		Effect.gen(function* () {
			const calls: string[] = []
			const ctx = harness((_tenant, name, input) => {
				calls.push(name)
				assert.deepStrictEqual(input, { ...scope, revision: 3 })
				return Effect.succeed({
					content: [],
					structuredContent:
						name === "stop_probe"
							? { ...scope, snapshot: { revision: 4, target: null } }
							: verification(calls.length === 1 ? "waiting_for_event" : "delivered"),
				})
			})
			const fiber = yield* collectProbeEvidence(ctx, activation).pipe(Effect.forkChild)
			yield* TestClock.adjust("5 seconds")
			const result = yield* Fiber.join(fiber)
			assert.deepStrictEqual(calls, ["verify_probe", "verify_probe", "stop_probe"])
			assert.deepStrictEqual(result, {
				status: "delivered",
				trace_id: "0123456789abcdef0123456789abcdef",
				span_id: "0123456789abcdef",
				early_stop_confirmed: true,
			})
			assert.lengthOf(ctx.events, 2)
		}),
	)
	it.effect(
		"rejects evidence for a different revision and does not claim a conflicting stop succeeded",
		() =>
			Effect.gen(function* () {
				const ctx = harness((_tenant, name) =>
					Effect.succeed({
						content: [],
						structuredContent:
							name === "stop_probe"
								? { ...scope, snapshot: { revision: 6, target: null } }
								: { ...verification("delivered"), revision: 5 },
					}),
				)
				const result = yield* collectProbeEvidence(ctx, activation)
				assert.deepStrictEqual(result, {
					status: "verification_failed",
					failure_reason: "invalid_response",
					trace_id: null,
					span_id: null,
					early_stop_confirmed: false,
				})
			}),
	)
	it.effect("can release an approved capture before verification starts", () =>
		Effect.gen(function* () {
			const calls: string[] = []
			const ctx = harness((_tenant, name, input) => {
				calls.push(name)
				assert.deepStrictEqual(input, { ...scope, revision: activation.revision })
				return Effect.succeed({
					content: [],
					structuredContent: { ...scope, snapshot: { revision: 4, target: null } },
				})
			})
			assert.isTrue(yield* stopApprovedProbe(ctx, activation))
			yield* TestClock.adjust("60 seconds")
			assert.isFalse(yield* stopApprovedProbe(ctx, activation))
			assert.deepStrictEqual(calls, ["stop_probe"])
		}),
	)
	it.effect("warns on a timed out teardown after failed preflight and preserves the original failure", () =>
		Effect.gen(function* () {
			const warnings: string[] = []
			const logs = Logger.layer([
				Logger.make(({ message, logLevel }) => {
					if (logLevel === "Warn") warnings.push(String(message))
				}),
			])
			const calls: string[] = []
			const ctx = harness((_tenant, name, input) => {
				calls.push(name)
				assert.deepStrictEqual(input, { ...scope, revision: 3 })
				return Effect.never
			})
			const cleanup = makeProbeCleanup(activation, (probe) => stopApprovedProbe(ctx, probe))
			const turn = yield* Effect.currentSpan
			const fiber = yield* Effect.fail("preflight failed").pipe(
				Effect.ensuring(cleanup.fallback),
				Effect.flip,
				Effect.provide(logs),
				Effect.forkChild,
			)
			yield* TestClock.adjust("5 seconds")
			assert.equal(yield* Fiber.join(fiber), "preflight failed")
			assert.deepStrictEqual(calls, ["stop_probe"])
			assert.deepStrictEqual(warnings, ["Could not confirm early stop of approved probe"])
			assert.equal(turn.attributes.get("maple.probe.revision"), 3)
			assert.equal(turn.attributes.get("maple.probe.stop.failure_reason"), "timeout")
		}).pipe(Effect.withSpan("chat.turn")),
	)
	it.effect("records a rejected stop once even when both cleanup finalizers run", () =>
		Effect.gen(function* () {
			const calls: string[] = []
			const ctx = harness((_tenant, name) => {
				calls.push(name)
				return name === "verify_probe"
					? Effect.succeed({ content: [], structuredContent: verification("delivered") })
					: Effect.succeed({ content: [], isError: true, failureCategory: "permission" })
			})
			const cleanup = makeProbeCleanup(activation, (probe) => stopApprovedProbe(ctx, probe))
			const turn = yield* Effect.currentSpan
			const result = yield* collectProbeEvidence(ctx, activation, cleanup.onCleanup).pipe(
				Effect.ensuring(cleanup.fallback),
			)
			assert.isFalse(result.early_stop_confirmed)
			assert.deepStrictEqual(calls, ["verify_probe", "stop_probe"])
			assert.equal(turn.attributes.get("maple.probe.stop.failure_reason"), "access_denied")
		}).pipe(Effect.withSpan("chat.turn")),
	)
	it.effect("records verification errors without exposing raw tool text or defects", () =>
		Effect.gen(function* () {
			const turn = yield* Effect.currentSpan
			for (const [reason, failure] of [
				[
					"query_failed",
					Effect.succeed({
						content: [{ type: "text" as const, text: "private query" }],
						isError: true,
						failureCategory: "query",
					}),
				],
				["executor_defect", Effect.die(new Error("private defect"))],
				[
					"tool_not_found",
					Effect.fail(
						new McpToolNotFoundError({ toolName: "verify_probe", message: "private detail" }),
					),
				],
			] as const) {
				const ctx = harness((_tenant, name) =>
					name === "verify_probe"
						? failure
						: Effect.succeed({
								content: [],
								structuredContent: { ...scope, snapshot: { revision: 4, target: null } },
							}),
				)
				const result = yield* collectProbeEvidence(ctx, activation)
				assert.deepStrictEqual(result, {
					status: "verification_failed",
					failure_reason: reason,
					trace_id: null,
					span_id: null,
					early_stop_confirmed: true,
				})
				assert.include(ctx.events[1], { type: "tool-result", output: result, isError: true })
				assert.equal(turn.attributes.get("maple.probe.verify.failure_reason"), reason)
			}
		}).pipe(Effect.withSpan("chat.turn")),
	)
	it.effect("distinguishes a verification timeout from expiry without evidence", () =>
		Effect.gen(function* () {
			const ctx = harness(() => Effect.never)
			const turn = yield* Effect.currentSpan
			const fiber = yield* collectProbeEvidence(ctx, activation).pipe(Effect.forkChild)
			yield* TestClock.adjust("75 seconds")
			const result = yield* Fiber.join(fiber)
			assert.equal(result.status, "verification_failed")
			assert.equal(result.failure_reason, "timeout")
			assert.equal(turn.attributes.get("maple.probe.verify.failure_reason"), "timeout")
			assert.isFalse(turn.attributes.has("maple.probe.stop.failure_reason"))
		}).pipe(Effect.withSpan("chat.turn")),
	)
	it.effect("skips the read during a directory outage and reauthorizes on the next poll", () =>
		Effect.gen(function* () {
			let lookups = 0
			const directory = Layer.mock(OrgMembershipService)({
				directory: "clerk",
				currentMembership: () =>
					++lookups === 2
						? Effect.fail(new AuthorizationUnavailableError({ message: "directory down" }))
						: Effect.succeedSome({ id: "membership", grants: permissions }),
			})
			const { ctx, calls } = yield* authorizedHarness.pipe(Effect.provide(directory))
			const turn = yield* Effect.currentSpan
			const fiber = yield* collectProbeEvidence(ctx, activation).pipe(Effect.forkChild)
			yield* TestClock.adjust("5 seconds")
			assert.deepStrictEqual(calls, ["verify_probe"])
			yield* TestClock.adjust("5 seconds")
			const result = yield* Fiber.join(fiber)
			assert.equal(result.status, "delivered")
			assert.isTrue(result.early_stop_confirmed)
			assert.equal(turn.attributes.get("maple.probe.verify.unavailable_retries"), 1)
			assert.isFalse(turn.attributes.has("maple.probe.verify.failure_reason"))
			assert.equal(lookups, 3)
			assert.deepStrictEqual(calls, ["verify_probe", "verify_probe", "stop_probe"])
			assert.lengthOf(ctx.events, 2)
		}).pipe(Effect.withSpan("chat.turn")),
	)
	it.effect("bounds unavailable retries and stops on exhaustion or the export deadline", () =>
		Effect.gen(function* () {
			for (const remaining of [60_000, -8_000]) {
				const now = yield* Clock.currentTimeMillis
				const calls: string[] = []
				const ctx = harness((_tenant, name) => {
					calls.push(name)
					return name === "stop_probe"
						? Effect.succeed({
								content: [],
								structuredContent: { ...scope, snapshot: { revision: 4, target: null } },
							})
						: Effect.succeed({ content: [], isError: true, failureCategory: "unavailable" })
				})
				const fiber = yield* collectProbeEvidence(ctx, {
					...activation,
					expires_at_ms: now + remaining,
				}).pipe(Effect.forkChild)
				yield* TestClock.adjust("10 seconds")
				const result = yield* Fiber.join(fiber)
				assert.equal(result.failure_reason, "unavailable")
				assert.equal(result.early_stop_confirmed, remaining > 0)
				assert.deepStrictEqual(
					calls,
					remaining > 0
						? ["verify_probe", "verify_probe", "verify_probe", "stop_probe"]
						: ["verify_probe", "verify_probe"],
				)
			}
		}),
	)
	it.effect("rechecks grants between polls and still cleans up the approved revision on revocation", () =>
		Effect.gen(function* () {
			let lookups = 0
			const directory = Layer.mock(OrgMembershipService)({
				directory: "clerk",
				currentMembership: () =>
					Effect.succeedSome({
						id: "membership",
						grants: ++lookups === 1 ? permissions : (["telemetry:read"] as const),
					}),
			})
			const { ctx, calls } = yield* authorizedHarness.pipe(Effect.provide(directory))
			const {
				tenant,
				executor: { execute },
			} = ctx
			const fiber = yield* collectProbeEvidence(ctx, activation).pipe(Effect.forkChild)
			yield* TestClock.adjust("5 seconds")
			const result = yield* Fiber.join(fiber)
			assert.equal(result.failure_reason, "access_denied")
			assert.isTrue(result.early_stop_confirmed)
			assert.equal(lookups, 2)
			const refused = yield* execute(tenant, "inspect_span", {}, "chat")
			assert.isTrue(refused.isError)
			const other = yield* execute(tenant, "stop_probe", { ...scope, revision: 4 }, "chat")
			assert.isTrue(other.isError)
			assert.deepStrictEqual(calls, ["verify_probe", "stop_probe"])
		}),
	)
	it.effect("accepts a delayed export after an operator stop", () =>
		Effect.gen(function* () {
			let checks = 0
			const ctx = harness((_tenant, name) =>
				Effect.succeed({
					content: [],
					structuredContent:
						name === "stop_probe"
							? {}
							: {
									...verification(++checks === 1 ? "ended_without_evidence" : "delivered"),
									active: false,
								},
				}),
			)
			const fiber = yield* collectProbeEvidence(ctx, activation).pipe(Effect.forkChild)
			yield* TestClock.adjust("5 seconds")
			assert.equal((yield* Fiber.join(fiber)).status, "delivered")
			assert.equal(checks, 2)
		}),
	)
	it.effect("bounds the wait, allows late exports and leaves expired revisions alone", () =>
		Effect.gen(function* () {
			const polls: number[] = []
			const ctx = harness((_tenant, name) =>
				Effect.gen(function* () {
					assert.equal(name, "verify_probe")
					const now = yield* Clock.currentTimeMillis
					polls.push(now)
					return {
						content: [],
						structuredContent: verification(
							now < 60_000 ? "waiting_for_event" : "ended_without_evidence",
						),
					}
				}),
			)
			const fiber = yield* collectProbeEvidence(ctx, activation).pipe(Effect.forkChild)
			yield* TestClock.adjust("70 seconds")
			assert.equal((yield* Fiber.join(fiber)).status, "ended_without_evidence")
			assert.deepStrictEqual(polls, [0, 5000, 10000, 20000, 30000, 40000, 50000, 60000, 70000])
			assert.lengthOf(ctx.events, 2)
		}),
	)
	it.effect("keeps polling after the first event and stops only the approved comparison revision", () =>
		Effect.gen(function* () {
			const comparison = { kind: "error" } as const
			const pair = {
				argument_equal: true,
				reference: {
					trace_id: "11111111111111111111111111111111",
					span_id: "2222222222222222",
					root_span_id: "refroot",
					root_status: "Ok",
					root_duration_ms: 8,
				},
				affected: {
					trace_id: "0123456789abcdef0123456789abcdef",
					span_id: "0123456789abcdef",
					root_span_id: "root",
					root_status: "Error",
					root_duration_ms: 12,
				},
			}
			const calls: string[] = []
			const ctx = harness((_tenant, name, input) => {
				calls.push(name)
				if (name === "stop_probe") {
					assert.deepStrictEqual(input, { ...scope, revision: 3 })
					return Effect.succeed({
						content: [],
						structuredContent: { ...scope, snapshot: { revision: 4, target: null } },
					})
				}
				assert.deepStrictEqual(input, { ...scope, revision: 3, comparison })
				return Effect.succeed({
					content: [],
					structuredContent: {
						...verification("delivered"),
						comparison,
						...(calls.length > 1 ? { pair } : undefined),
					},
				})
			})
			const fiber = yield* collectProbeEvidence(ctx, { ...activation, comparison }).pipe(
				Effect.forkChild,
			)
			yield* TestClock.adjust("5 seconds")
			const result = yield* Fiber.join(fiber)
			assert.deepStrictEqual(calls, ["verify_probe", "verify_probe", "stop_probe"])
			assert.deepStrictEqual(result.pair, pair)
			const table = ctx.events.at(-1)
			assert.isTrue(table?.type === "text-delta")
			if (table?.type === "text-delta") {
				assert.include(table.text, pair.reference.trace_id)
				assert.include(table.text, pair.affected.span_id)
				assert.include(table.text, "same in both")
			}
			assert.isTrue(result.early_stop_confirmed)
		}),
	)
	it.effect("reports a one-sided comparison as incomplete after the export grace period", () =>
		Effect.gen(function* () {
			const comparison = { kind: "latency", threshold_ms: 40 } as const
			const ctx = harness((_tenant, name) =>
				Effect.gen(function* () {
					assert.equal(name, "verify_probe")
					const now = yield* Clock.currentTimeMillis
					return {
						content: [],
						structuredContent: { ...verification("delivered"), comparison, active: now < 60_000 },
					}
				}),
			)
			const fiber = yield* collectProbeEvidence(ctx, { ...activation, comparison }).pipe(
				Effect.forkChild,
			)
			yield* TestClock.adjust("70 seconds")
			const result = yield* Fiber.join(fiber)
			assert.equal(result.status, "comparison_incomplete")
			assert.isUndefined(result.pair)
			assert.isFalse(result.early_stop_confirmed)
		}),
	)
	it.effect("rejects a pair whose sides do not satisfy the approved split", () =>
		Effect.gen(function* () {
			const comparison = { kind: "latency", threshold_ms: 40 } as const
			const ctx = harness((_tenant, name) =>
				Effect.succeed({
					content: [],
					structuredContent:
						name === "stop_probe"
							? { ...scope, snapshot: { revision: 4, target: null } }
							: {
									...verification("delivered"),
									comparison,
									pair: {
										argument_equal: false,
										reference: {
											trace_id: "reference",
											span_id: "refspan",
											root_span_id: "refroot",
											root_status: "Ok",
											root_duration_ms: 42,
										},
										affected: {
											trace_id: "0123456789abcdef0123456789abcdef",
											span_id: "0123456789abcdef",
											root_span_id: "root",
											root_status: "Unset",
											root_duration_ms: 90,
										},
									},
								},
				}),
			)
			const result = yield* collectProbeEvidence(ctx, { ...activation, comparison })
			assert.equal(result.status, "verification_failed")
			assert.isUndefined(result.pair)
			assert.isTrue(result.early_stop_confirmed)
		}),
	)
	it.effect("stops the approved revision if writing the first verification event fails", () =>
		Effect.gen(function* () {
			const calls: string[] = []
			const ctx = harness((_tenant, name, input) => {
				calls.push(name)
				assert.deepStrictEqual(input, { ...scope, revision: activation.revision })
				return Effect.succeed({
					content: [],
					structuredContent: { ...scope, snapshot: { revision: 4, target: null } },
				})
			})
			const result = yield* Effect.exit(
				collectProbeEvidence(
					{
						...ctx,
						append: () => {
							throw new Error("event write failed")
						},
					},
					activation,
					() => calls.push("cleanup"),
				),
			)
			assert.isTrue(Exit.isFailure(result))
			assert.deepStrictEqual(calls, ["stop_probe", "cleanup"])
		}),
	)
	it.effect("requests cleanup on cancellation and never treats query failures as empty traces", () =>
		Effect.gen(function* () {
			const calls: string[] = []
			const ctx = harness((_tenant, name) => {
				calls.push(name)
				return name === "verify_probe" && calls.length === 1
					? Effect.never
					: Effect.succeed({ content: [], isError: true })
			})
			const fiber = yield* collectProbeEvidence(ctx, activation).pipe(Effect.forkChild)
			yield* TestClock.adjust("1 second")
			yield* Fiber.interrupt(fiber)
			assert.deepStrictEqual(calls, ["verify_probe", "stop_probe"])
			assert.equal((yield* collectProbeEvidence(ctx, activation)).status, "verification_failed")
			assert.deepStrictEqual(calls, ["verify_probe", "stop_probe", "verify_probe", "stop_probe"])
		}),
	)
})
