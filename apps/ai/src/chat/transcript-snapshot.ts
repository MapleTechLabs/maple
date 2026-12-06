/**
 * Incremental transcript fold that can resume from a serialized `ChatMessage[]` snapshot at
 * `lastSeq`, avoiding a full `events` table replay on every `ChatSession.history()` call.
 *
 * Startup-CPU note: imported by `ChatSession.ts`, so this module must depend ONLY on `effect`
 * and `@maple/domain/chat-session` (never backend/service graphs).
 */
import {
	ChatMessage,
	ChatToolCall,
	type ChatEvent,
	type ChatTaskRef,
	type ChatTaskState,
} from "@maple/domain/chat-session"
import type { ChatTranscript } from "@maple/domain/chat-transcript"
import { Array as Arr, Option, Schema, String as Str } from "effect"

interface Draft {
	id: string
	role: ChatMessage["role"]
	text: string
	toolCalls: Array<ChatToolCall>
	createdAt: number
	startSeq: number
}

interface Drafts {
	readonly messages: Array<Draft>
	readonly byId: Map<string, Draft>
}

const makeDrafts = (): Drafts => ({ messages: [], byId: new Map() })

const openAssistant = (drafts: Drafts, id: string, createdAt: number, startSeq: number): Draft => {
	const existing = drafts.byId.get(id)
	if (existing) return existing
	const message: Draft = { id, role: "assistant", text: "", toolCalls: [], createdAt, startSeq }
	drafts.byId.set(id, message)
	drafts.messages.push(message)
	return message
}

const settleUnfinished = (drafts: Drafts, messageId: string, nested?: Map<string, Drafts>): void => {
	const message = drafts.byId.get(messageId)
	if (message === undefined) return
	message.toolCalls = Arr.map(message.toolCalls, (call) => {
		if (call.output !== undefined || call.proposed === true || call.stopped === true) return call
		const child = nested?.get(call.id)
		if (child !== undefined) Arr.forEach(child.messages, (draft) => settleUnfinished(child, draft.id))
		const task =
			call.task?.status === "running" ? { ...call.task, status: "aborted" as const } : call.task
		return new ChatToolCall({ ...call, stopped: true, ...(task === undefined ? undefined : { task }) })
	})
}

const foldInto = (
	drafts: Drafts,
	event: ChatEvent,
	createdAt: number,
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
			open(event.messageId).text += event.text
			break
		}
		case "tool-call": {
			const message = open(event.messageId)
			message.toolCalls.push(
				new ChatToolCall({
					id: event.callId,
					name: event.name,
					input: event.input,
					textOffset: message.text.length,
					...(event.proposed === true ? { proposed: true } : undefined),
					...(event.label === undefined ? undefined : { label: event.label }),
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
			const message = open(event.messageId)
			message.text = Str.slice(0, Math.max(0, message.text.length - event.retractChars))(message.text)
			break
		}
		case "turn-end":
			settleUnfinished(drafts, event.messageId, nested)
			break
	}
}

type TurnEndReason = Extract<ChatEvent, { type: "turn-end" }>["reason"]

const TASK_STATUS = {
	stop: "completed",
	error: "error",
	aborted: "aborted",
	"max-steps": "aborted",
} satisfies { readonly [R in TurnEndReason]: ChatTaskState["status"] }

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

	// @effect-diagnostics-next-line schemaClassObjectLiteral:off
	parent.toolCalls[index] = {
		...existing,
		// @effect-diagnostics-next-line schemaClassObjectLiteral:off
		task: {
			id: ref.id,
			agent: ref.agent,
			status: event.type === "turn-end" ? TASK_STATUS[event.reason] : "running",
			messages: child.messages,
		},
	}
}

/**
 * Restore a `ChatTranscript` from a persisted snapshot (`messages` folded through `lastSeq`),
 * or start empty when `initial` is omitted. Every subsequent `add` matches `makeChatTranscript`.
 */
export const makeSeededTranscript = (
	initial?: { readonly messages: ReadonlyArray<ChatMessage>; readonly lastSeq: number },
): ChatTranscript => {
	const top = makeDrafts()
	const nested = new Map<string, Drafts>()
	let seq = initial?.lastSeq ?? 0

	if (initial !== undefined) {
		for (const msg of initial.messages) {
			const toolCalls: Array<ChatToolCall> = Arr.map(msg.toolCalls, (call) => {
				if (call.task === undefined) return call
				const child = makeDrafts()
				for (const sub of call.task.messages) {
					const subDraft: Draft = {
						id: sub.id,
						role: sub.role,
						text: sub.text,
						toolCalls: Arr.map(
							sub.toolCalls,
							(subCall) =>
								new ChatToolCall({
									id: subCall.id,
									name: subCall.name,
									input: subCall.input,
									...(subCall.output === undefined ? undefined : { output: subCall.output }),
									...(subCall.isError === undefined ? undefined : { isError: subCall.isError }),
									...(subCall.stopped === undefined ? undefined : { stopped: subCall.stopped }),
									...(subCall.textOffset === undefined
										? undefined
										: { textOffset: subCall.textOffset }),
								}),
						),
						createdAt: sub.createdAt,
						startSeq: 0,
					}
					child.byId.set(subDraft.id, subDraft)
					child.messages.push(subDraft)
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
			const draft: Draft = {
				id: msg.id,
				role: msg.role,
				text: msg.text,
				toolCalls,
				createdAt: msg.createdAt,
				startSeq: msg.startSeq,
			}
			top.byId.set(draft.id, draft)
			top.messages.push(draft)
		}
	}

	return {
		messages: top.messages,
		get seq() {
			return seq
		},
		add: (event, createdAt) => {
			if (event.seq <= seq) return
			seq = event.seq
			if (event.type !== "user-message" && event.task !== undefined) {
				foldTaskEvent(top, nested, event, event.task, createdAt)
				return
			}
			foldInto(top, event, createdAt, nested)
		},
	}
}

let snapshotCodec:
	| {
			readonly encode: (messages: ReadonlyArray<ChatMessage>) => Option.Option<string>
			readonly decode: (raw: string) => Option.Option<ReadonlyArray<ChatMessage>>
	  }
	| undefined

const getSnapshotCodec = () => {
	if (snapshotCodec === undefined) {
		// `transcript.messages` holds plain `Draft` objects (matching `makeChatTranscript`), not
		// `ChatMessage` class instances, so serialize via `Schema.Unknown` and validate on decode
		// through `Schema.Array(ChatMessage)`.
		const encodeJson = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
		const decodeMessages = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(ChatMessage)))
		snapshotCodec = {
			encode: (messages) => encodeJson(messages),
			decode: decodeMessages,
		}
	}
	return snapshotCodec
}

export const encodeHistorySnapshot = (messages: ReadonlyArray<ChatMessage>): Option.Option<string> =>
	getSnapshotCodec().encode(messages)

export const decodeHistorySnapshot = (raw: string): Option.Option<ReadonlyArray<ChatMessage>> =>
	getSnapshotCodec().decode(raw)
