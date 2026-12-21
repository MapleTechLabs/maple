import * as SecureRandom from "effect/crypto/SecureRandom"
import { Cause, DateTime, Effect } from "effect"
import {
	chatSessionKind,
	decidedBy,
	type ChatEventInput,
	type ChatMessage,
	type ChatProposalOutcome,
	type ChatProposalSettlement,
	type ChatTurnOrigin,
	type ChatTurnTenantEncoded,
} from "@maple/domain/chat-session"
import type { AppliedProposal, ApplyChatProposalInput } from "./apply-proposal"
import { attempt, ChatSessionError, tenantOwnsSession } from "./chat-session-schema"

/** What the copy says when applying an approved mutation fell over rather than failing in-band. */
const PROPOSAL_FAILED = "Maple couldn't apply this change. Check whether it went through in Maple."

/**
 * How a session runs a mutation somebody approved.
 *
 * A port rather than a call, for the reason the whole module has: what actually runs the tool is
 * the MCP service graph, which must not be reachable from a class the worker entry exports
 * (Cloudflare error 10021). The Worker's own applier reaches it behind a dynamic import and is the
 * default; a test of the settling supplies its own rather than building that graph.
 *
 * The signature is the applier's own, through a type-only import — erased at compile time, so it
 * costs nothing at module scope; the ban is on the VALUE import below.
 */
export type ProposalApplier = (
	input: ApplyChatProposalInput,
) => Effect.Effect<AppliedProposal, ChatSessionError>

export const applyThroughWorker: ProposalApplier = (input) =>
	attempt("Failed to apply a proposal", () => import("./apply-proposal")).pipe(
		Effect.flatMap(({ applyChatProposal }) =>
			applyChatProposal(input).pipe(
				// An interrupt or a runtime that would not build: settled with the session's own copy.
				Effect.catchCause((cause) =>
					Effect.fail(
						new ChatSessionError({
							message: "Failed to apply a proposal",
							cause: Cause.squash(cause),
						}),
					),
				),
			),
		),
	)

/** A proposed tool call, as the log holds it. */
export interface Proposal {
	/** The assistant message that issued it — the id a `tool-result` has to be appended under. */
	readonly messageId: string
	readonly name: string
	readonly input: unknown
	/** Whether somebody has already decided it. */
	readonly settled: boolean
}

/** The open proposal with this call id, whether it is still open, and what it asked for. */
export const findProposal = (
	messages: ReadonlyArray<ChatMessage>,
	toolCallId: string,
): Proposal | undefined => {
	for (const message of messages) {
		for (const call of message.toolCalls) {
			if (call.id !== toolCallId || call.proposed !== true) continue
			return {
				messageId: message.id,
				name: call.name,
				input: call.input,
				settled: "output" in call,
			}
		}
	}
	return undefined
}

/**
 * Run the proposed tool.
 *
 * A failure becomes an error result rather than being re-raised: the proposal is settled either
 * way, because leaving live controls on a mutation that may or may not have run is the worse of
 * the two — the reader is told it failed and can act in Maple.
 */
export const applyProposal = (
	applier: ProposalApplier,
	env: Record<string, unknown>,
	settlement: ChatProposalSettlement,
	proposal: Proposal,
): Effect.Effect<AppliedProposal> =>
	applier({
		...settlement,
		env,
		tool: proposal.name,
		input: proposal.input,
	}).pipe(
		Effect.catchTag("@maple/ai/chat/ChatSessionError", (error) =>
			Effect.logError("[chat.approval] Failed to apply a proposal", error.cause).pipe(
				Effect.as({
					output: PROPOSAL_FAILED,
					isError: true,
					...(proposal.name === "investigate_probe" ? { unconfirmed: true as const } : undefined),
				}),
			),
		),
	)

export interface ProbeTurnStart {
	readonly messageId: string
	readonly sessionId: string
	readonly tenant: ChatTurnTenantEncoded
	readonly origin: ChatTurnOrigin
	readonly userMessageId: string
	readonly probe: NonNullable<AppliedProposal["probe"]>
	readonly text: string
	readonly startedAt: number
}

export interface SettleProposalDeps {
	readonly env: Record<string, unknown>
	readonly applier: ProposalApplier
	readonly settling: Set<string>
	readonly isStartingProbe: () => boolean
	readonly setStartingProbe: (value: boolean) => void
	readonly history: () => ReadonlyArray<ChatMessage>
	readonly expireStale: (next: { readonly sessionId: string; readonly origin: ChatTurnOrigin }) => void
	readonly isSlotIdle: () => boolean
	readonly append: (event: ChatEventInput) => number
	readonly persistHistorySnapshot: () => void
	readonly claimProbeTurn: (turn: ProbeTurnStart) => boolean
	readonly launchProbeTurn: (turn: ProbeTurnStart) => void
	readonly failTurn: (messageId: string) => void
}

export const settleChatProposal = (
	deps: SettleProposalDeps,
	input: ChatProposalSettlement,
): Effect.Effect<ChatProposalOutcome> => {
	const proposal = findProposal(deps.history(), input.toolCallId)
	if (proposal === undefined) return Effect.succeed("unknown")
	// Two clicks on one control: the durable half catches the second once the first has written
	// its result, and the in-memory half catches it while the first is still running the tool.
	if (proposal.settled || deps.settling.has(input.toolCallId)) return Effect.succeed("settled")
	const probeApproval = input.decision === "approve" && proposal.name === "investigate_probe"
	if (probeApproval) {
		if (
			!("tenant" in input) ||
			!tenantOwnsSession(input) ||
			chatSessionKind(input.sessionId).mode !== "investigate"
		)
			return Effect.succeed("unknown")
		deps.expireStale({ sessionId: input.sessionId, origin: input.approver })
		if (deps.isStartingProbe() || !deps.isSlotIdle()) return Effect.succeed("busy")
		deps.setStartingProbe(true)
	}
	deps.settling.add(input.toolCallId)
	// Only an explicit approve runs the tool. This arrives undecoded over RPC from other
	// Workers, so a skewed or malformed decision declines rather than approving.
	const decided: Effect.Effect<AppliedProposal> =
		input.decision === "approve"
			? applyProposal(deps.applier, deps.env, input, proposal)
			: Effect.succeed({
					output:
						proposal.name === "investigate_probe"
							? `Declined ${decidedBy(input.approver)}. This decision did not start a capture.`
							: `Declined ${decidedBy(input.approver)}. The tool did not run.`,
					isError: true,
				})
	let claimed: string | undefined
	let controllerStarted = false
	const record = (result: AppliedProposal): ChatProposalOutcome => {
		// Leave an uncertain approval open. Retrying uses the same durable approval ID.
		if (probeApproval && result.unconfirmed) return "unconfirmed"
		deps.append({
			type: "tool-result",
			// The assistant message that issued the proposal: the transcript fold opens a message
			// by id and only then finds the call in it, so anything else leaves the proposal open.
			messageId: proposal.messageId,
			callId: input.toolCallId,
			output: result.output,
			...(result.isError ? { isError: true } : undefined),
		})
		deps.persistHistorySnapshot()
		if (probeApproval && "tenant" in input && !result.isError && result.probe !== undefined) {
			// No synthetic user message. The recorded decision authorizes this exact revision.
			const messageId = SecureRandom.uuidV4Unsafe()
			const turn: ProbeTurnStart = {
				messageId,
				sessionId: input.sessionId,
				tenant: input.tenant,
				origin: input.approver,
				userMessageId: input.toolCallId,
				probe: result.probe,
				text: "",
				startedAt: DateTime.nowUnsafe().epochMilliseconds,
			}
			if (deps.claimProbeTurn(turn)) {
				claimed = messageId
				deps.append({ type: "turn-start", messageId })
				deps.launchProbeTurn(turn)
				controllerStarted = true
			}
		}
		return "decided"
	}
	// Publication precedes the first durable write. Until the runner owns
	// cleanup, compensate even for a failed INSERT or an interrupted handoff.
	const settle = probeApproval
		? Effect.acquireUseRelease(
				decided,
				(result) =>
					Effect.sync(() => record(result)).pipe(
						// No runner will release a claim left behind by a failed start.
						// The outer release still compensates if closing the turn fails.
						Effect.tapCause(() =>
							Effect.sync(() => {
								if (claimed && !controllerStarted) deps.failTurn(claimed)
							}),
						),
					),
				(result) => {
					if (controllerStarted || result.isError || !result.probe) return Effect.void
					const { service, environment, revision } = result.probe
					return applyProposal(deps.applier, deps.env, input, {
						...proposal,
						name: "stop_probe",
						input: { service, environment, revision },
					}).pipe(
						Effect.flatMap((stop) =>
							stop.isError
								? Effect.logWarning("[chat.approval] Could not stop an unclaimed probe").pipe(
										Effect.annotateLogs({ revision }),
									)
								: Effect.void,
						),
					)
				},
			)
		: Effect.map(decided, record)
	return settle.pipe(
		Effect.ensuring(
			Effect.sync(() => {
				deps.settling.delete(input.toolCallId)
				if (probeApproval) deps.setStartingProbe(false)
			}),
		),
	)
}
