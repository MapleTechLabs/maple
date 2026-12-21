/**
 * `ChatEvent` log → `ChatMessage` transcript.
 *
 * Deriving rather than storing messages keeps one source of truth: an event log that replays
 * identically wherever it is read. Text deltas concatenate; tool calls attach to the assistant
 * message that issued them and are completed in place by their result.
 *
 * The fold lives here rather than in the `ChatSession` Durable Object because more than one
 * reader needs it and they must not disagree: the object's `history()` replays the stored log
 * through it on a cold load, and a consumer tailing the live event stream folds the same events
 * into the same messages without waiting for a history read. (Web is a third reader of the same
 * events, but it folds into its own `UIMessage` — per-part streaming state, prose re-interleaved
 * at each call's `textOffset` — which is a different function, not this one.)
 *
 * The one thing a live fold cannot reproduce exactly is `createdAt`: a `ChatEvent` carries no
 * timestamp, so the value is whatever the caller passes. `history()` passes the row's stored
 * `created_at`; a tail can only pass receive time. Message *content* is identical either way.
 */
import { ChatToolCall } from "./chat-session"
import type { ChatEvent, ChatMessage, ChatTaskRef, ChatTaskState } from "./chat-session"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"

/**
 * A transcript being folded, event by event.
 *
 * Incremental rather than a one-shot `fold(events)`: a live tail has no end, and re-folding the
 * whole log per arriving event is quadratic in a turn that streams hundreds of deltas.
 */
export interface ChatTranscript {
	/**
	 * Fold one event, in `seq` order, with `createdAt` in epoch ms.
	 *
	 * Start from seq 0 or not at all. Joining mid-conversation is not a partial transcript but a
	 * subtly wrong one: a sub-agent's events are dropped deny-by-default when the `task` tool call
	 * that owns them arrived before the cursor.
	 */
	readonly add: (event: ChatEvent, createdAt: number) => void
	/** The transcript so far — the live array the fold appends to, not a copy. */
	readonly messages: ReadonlyArray<ChatMessage>
	/** The seq folded so far, which is also the cursor to resume a dropped stream from. */
	readonly seq: number
}

/** A persisted transcript snapshot that `makeChatTranscript` can resume folding from. */
export interface ChatTranscriptSeed {
	readonly messages: ReadonlyArray<ChatMessage>
	readonly lastSeq: number
}

/**
 * A transcript ready to be fed a log replay or a live tail, optionally seeded from a persisted
 * snapshot folded through `seed.lastSeq`.
 */
export const makeChatTranscript = (seed?: ChatTranscriptSeed): ChatTranscript => {
	const top = makeDrafts<Draft>()
	/** Nested transcripts by task call id, owned by this transcript. */
	const nested = new Map<string, Drafts>()
	let seq = seed?.lastSeq ?? 0
	if (seed !== undefined) {
		for (const msg of seed.messages) {
			const toolCalls: Array<ChatToolCall> = Arr.map(msg.toolCalls, (call) => {
				if (call.task === undefined) return new ChatToolCall({ ...call })
				const child = makeDrafts()
				for (const sub of call.task.messages) {
					seedSubDraft(
						child,
						sub,
						Arr.map(sub.toolCalls, (subCall) => new ChatToolCall({ ...subCall })),
					)
				}
				nested.set(call.id, child)
				// @effect-diagnostics-next-line schemaClassObjectLiteral:off
				return {
					...call,
					// @effect-diagnostics-next-line schemaClassObjectLiteral:off
					task: {
						...call.task,
						messages: child.messages,
					},
				}
			})
			seedTopDraft(top, msg, toolCalls)
		}
	}
	return {
		messages: top.messages,
		get seq() {
			return seq
		},
		add: (event, createdAt) => {
			// The fold is not idempotent — a re-applied delta doubles its text, a re-applied
			// `user-message` pushes the message twice — and a reconnect is *expected* to replay:
			// `subscribe(cursor)` resends from the cursor, and the cursor a reader held may predate
			// events it already folded. Dropping what this transcript has seen is what makes
			// "resume from here" and "do not re-apply this" the same number.
			if (event.seq <= seq) return
			seq = event.seq

			// A task-tagged event belongs to a sub-agent's transcript, which hangs off the parent's
			// `task` tool call — not to the top-level conversation. Routing it here is what keeps a
			// fan-out of sub-agents from appearing as a dozen stray assistant messages, in the
			// browser *and* in what is replayed to the model on the next turn.
			if (event.type !== "user-message" && event.task !== undefined) {
				foldTaskEvent(top, nested, event, event.task, createdAt)
				return
			}
			foldInto(top, event, createdAt, nested)
		},
	}
}

/**
 * A mutable mirror of `ChatMessage`.
 *
 * The fold concatenates deltas and completes tool calls in place; building it against the readonly
 * wire type would force a copy per delta, which is exactly the form that used to desynchronise
 * `byId` from `messages`.
 */
interface SubDraft {
	id: string
	role: ChatMessage["role"]
	text: string
	toolCalls: Array<ChatToolCall>
	createdAt: number
	/** Absent only on legacy sub-message snapshots written before `startSeq` was added to `ChatSubMessage`. */
	startSeq?: number
}

interface Draft extends SubDraft {
	startSeq: number
}

interface Drafts<D extends SubDraft = SubDraft> {
	readonly messages: Array<D>
	readonly byId: Map<string, D>
}

const makeDrafts = <D extends SubDraft = SubDraft>(): Drafts<D> => ({ messages: [], byId: new Map() })

const seedTopDraft = (drafts: Drafts<Draft>, msg: ChatMessage, toolCalls: Array<ChatToolCall>): void => {
	const draft: Draft = {
		id: msg.id,
		role: msg.role,
		text: msg.text,
		toolCalls,
		createdAt: msg.createdAt,
		startSeq: msg.startSeq,
	}
	drafts.byId.set(draft.id, draft)
	drafts.messages.push(draft)
}

const seedSubDraft = (
	drafts: Drafts,
	msg: {
		readonly id: string
		readonly role: ChatMessage["role"]
		readonly text: string
		readonly createdAt: number
		readonly startSeq?: number
	},
	toolCalls: Array<ChatToolCall>,
): void => {
	const draft: SubDraft = {
		id: msg.id,
		role: msg.role,
		text: msg.text,
		toolCalls,
		createdAt: msg.createdAt,
		...Option.match(Option.fromUndefinedOr(msg.startSeq), {
			onNone: () => undefined,
			onSome: (startSeq) => ({ startSeq }),
		}),
	}
	drafts.byId.set(draft.id, draft)
	drafts.messages.push(draft)
}

const openAssistant = (drafts: Drafts, id: string, createdAt: number, startSeq: number): SubDraft => {
	const existing = drafts.byId.get(id)
	if (existing) return existing
	const message: Draft = { id, role: "assistant", text: "", toolCalls: [], createdAt, startSeq }
	drafts.byId.set(id, message)
	drafts.messages.push(message)
	return message
}

/**
 * Fold one event into a set of drafts.
 *
 * Extracted so the top-level conversation and a sub-agent's nested transcript are folded by
 * *literally the same code* — two implementations of "concatenate deltas, settle tool calls in
 * place" would drift, and the nested one is the harder to notice when it does.
 */
const foldInto = (
	drafts: Drafts,
	event: ChatEvent,
	createdAt: number,
	/** The top level's sub-agent transcripts, which a stopped parent turn settles too. */
	nested?: Map<string, Drafts>,
): void => {
	const open = (messageId: string) => openAssistant(drafts, messageId, createdAt, event.seq)
	switch (event.type) {
		case "user-message": {
			const message: Draft = {
				id: event.id,
				role: "user",
				text: event.text,
				toolCalls: [],
				createdAt,
				startSeq: event.seq,
			}
			drafts.byId.set(event.id, message)
			drafts.messages.push(message)
			break
		}
		case "turn-start":
			open(event.messageId)
			break
		case "text-delta": {
			// Mutate in place. Replacing the array slot with a copy left `byId` pointing at an
			// object no longer in `messages`, so the *next* delta opened a brand-new assistant
			// message — a 400-token reply folded into ~400 one-token messages, in what the browser
			// rendered and in what the model was replayed on the next turn.
			const message = open(event.messageId)
			message.text = `${message.text}${event.text}`
			break
		}
		case "tool-call": {
			const message = open(event.messageId)
			message.toolCalls.push(
				new ChatToolCall({
					id: event.callId,
					name: event.name,
					input: event.input,
					// Where the prose stood when the model asked for this call. `ChatMessage` keeps text
					// and calls in two flat fields, so this offset is the only record of how the turn
					// actually unfolded — the client re-interleaves from it on a cold load.
					textOffset: message.text.length,
					...(event.proposed === true ? { proposed: true } : undefined),
					...Option.match(Option.fromUndefinedOr(event.label), {
						onNone: () => undefined,
						onSome: (label) => ({ label }),
					}),
				}),
			)
			break
		}
		case "tool-result": {
			const message = open(event.messageId)
			const index = Option.getOrElse(
				Arr.findFirstIndex(message.toolCalls, (call) => call.id === event.callId),
				() => -1,
			)
			const call = message.toolCalls[index]
			// Logs written before the adapter dropped it hold the approval gate's own refusal as a
			// proposal's result; it is not a decision. Can go once those sessions have aged out.
			if (
				call?.proposed === true &&
				event.isError === true &&
				event.output === `${call.name} requires user approval and was not executed.`
			) {
				break
			}
			if (call !== undefined) {
				message.toolCalls[index] = new ChatToolCall({
					...call,
					output: event.output,
					...(event.isError === true ? { isError: true } : undefined),
				})
			}
			break
		}
		case "turn-retry": {
			// Undo the text of the attempt that failed. The clamp is not defensive noise:
			// `Stream.takeWhile(holdsTurn)` in `apps/ai/src/chat/run.ts` can drop appends between a delta and
			// the retraction that accounts for it, so `retractChars` can legitimately exceed what
			// actually landed.
			const message = open(event.messageId)
			message.text = Str.slice(
				0,
				Num.ReducerMax.combine(0, Num.subtract(message.text.length, event.retractChars)),
			)(message.text)
			break
		}
		case "turn-end":
			settleUnfinished(drafts, event.messageId, nested)
			break
	}
}

/**
 * Mark the calls a turn ended before they settled as stopped, and a sub-agent still running under
 * one as aborted, with its own unsettled calls. A proposal is left alone: it waits on the user.
 */
const settleUnfinished = (drafts: Drafts, messageId: string, nested?: Map<string, Drafts>): void => {
	const message = drafts.byId.get(messageId)
	if (message === undefined) return
	message.toolCalls = Arr.map(message.toolCalls, (call) => {
		if (call.output !== undefined || call.proposed === true || call.stopped === true) return call
		const child = nested?.get(call.id)
		if (child !== undefined) Arr.forEach(child.messages, (draft) => settleUnfinished(child, draft.id))
		const task =
			call.task?.status === "running" ? { ...call.task, status: "aborted" as const } : call.task
		return new ChatToolCall({
			...call,
			stopped: true,
			...Option.match(Option.fromUndefinedOr(task), {
				onNone: () => undefined,
				onSome: (task) => ({ task }),
			}),
		})
	})
}

/**
 * Terminal reason → the status the UI shows on the sub-agent's card.
 *
 * Checked against the reason union rather than against `string`, so a reason added to `ChatEvent`
 * is a compile error here. Open-keyed with a `?? "completed"` default, it would instead have
 * shown the new terminal state as a success.
 */
const TASK_STATUS = {
	stop: "completed",
	error: "error",
	aborted: "aborted",
	"max-steps": "aborted",
} satisfies { readonly [R in TurnEndReason]: ChatTaskState["status"] }

type TurnEndReason = Extract<ChatEvent, { type: "turn-end" }>["reason"]

/**
 * Route one sub-agent event into the transcript hanging off its parent's `task` tool call.
 *
 * **Deny by default.** If the parent message or the parent tool call is not found, the event is
 * dropped. That is the guarantee that a malformed or out-of-order child event cannot corrupt the
 * parent conversation — and it costs nothing in practice, because the parent's `tool-call`
 * announcement is appended strictly before the tool's `execute` runs.
 */
const foldTaskEvent = (
	top: Drafts,
	nested: Map<string, Drafts>,
	event: ChatEvent,
	ref: ChatTaskRef,
	createdAt: number,
): void => {
	const parent = top.byId.get(ref.parentMessageId)
	if (!parent) return
	const index = Option.getOrElse(
		Arr.findFirstIndex(parent.toolCalls, (call) => call.id === ref.id),
		() => -1,
	)
	const existing = parent.toolCalls[index]
	if (existing === undefined) return

	const child = nested.get(ref.id) ?? makeDrafts()
	nested.set(ref.id, child)
	foldInto(child, event, createdAt)

	// `ChatToolCall` is the readonly wire type, so the call is rebuilt rather than mutated. Keying
	// the nested transcript by task id rather than by object identity is what makes that safe.
	// Plain on purpose: `task.messages` must stay the live `child.messages`, which a class
	// constructor would copy. Like the top-level drafts, the HTTP edge rebuilds real instances.
	// @effect-diagnostics-next-line schemaClassObjectLiteral:off
	parent.toolCalls[index] = {
		...existing,
		// @effect-diagnostics-next-line schemaClassObjectLiteral:off
		task: {
			id: ref.id,
			agent: ref.agent,
			status: event.type === "turn-end" ? TASK_STATUS[event.reason] : "running",
			// The nested drafts are structurally `ChatSubMessage` already — a sub-agent cannot nest
			// further, so no `task` field is ever present on them.
			messages: child.messages,
		},
	}
}
