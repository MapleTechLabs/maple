import { Array, Effect, Option, Predicate, Result, Schema } from "effect"
import { Command } from "foldkit"
import type { ClerkSessionActivityResource } from "../../../../platform/clerk"
import { ClerkActionError, currentClerkSessionId } from "../../../../platform/clerk"
import * as Dialog from "@maple/views/ui/dialog"
import { PageOutMessage, type PageReturn } from "../../../contract"
import { settled, withUser, withUserReverified } from "../../../../native/pages/settings/account/clerk-write"
import { Message, type Model, type SessionRow } from "./model"

type Return = PageReturn<Model, Message>

/** Clerk leaves an unknown part out as null, undefined or "". */
const isPresent = (part: string | null | undefined): part is string =>
	Predicate.isNotNullish(part) && part !== ""

const describeDevice = (session: ClerkSessionActivityResource): string => {
	const { browserName, browserVersion, deviceType } = session.latestActivity
	const browser = Array.join(Array.filter([browserName, browserVersion], isPresent), " ")
	return Array.join(Array.filter([deviceType, browser], isPresent), " · ") || "Unknown device"
}

const describeLocation = (session: ClerkSessionActivityResource): string => {
	const { city, country, ipAddress } = session.latestActivity
	return Array.join(Array.filter([city, country], isPresent), ", ") || ipAddress || "Unknown location"
}

const toRow = (session: ClerkSessionActivityResource): SessionRow => ({
	id: session.id,
	device: describeDevice(session),
	location: describeLocation(session),
	isMobile: session.latestActivity.isMobile ?? false,
	lastActiveAtMs: session.lastActiveAt.getTime(),
})

const LoadSessions = Command.define("LoadClerkSessions", {
	messages: [Message.CompletedLoad],
	execute: Effect.gen(function* () {
		const currentSessionId = yield* currentClerkSessionId
		const result = yield* withUser("Couldn't load your sessions", (user) => user.getSessions()).pipe(
			Effect.mapBoth({
				onSuccess: (sessions) => Array.map(sessions, toRow),
				onFailure: (error) => error.message,
			}),
			Effect.result,
		)
		return Message.CompletedLoad({ currentSessionId, result })
	}),
})

/** `revoke()` answers with the one session, so the list is read again rather than patched. */
const RevokeSession = Command.define("RevokeClerkSession", {
	args: { id: Schema.String },
	messages: [Message.CompletedRevoke],
	execute: ({ id }) =>
		withUserReverified("Couldn't sign out that session", (user) =>
			user.getSessions().then((sessions) =>
				Option.match(
					Array.findFirst(sessions, (session) => session.id === id),
					{
						onNone: () =>
							Promise.reject(
								new ClerkActionError({
									message: "Couldn't sign out that session",
									cause: undefined,
								}),
							),
						onSome: (session) => session.revoke(),
					},
				),
			),
		).pipe(settled((result) => Message.CompletedRevoke({ result }))),
})

export const init = (): Return => ({
	model: {
		state: { _tag: "Loading" },
		currentSessionId: null,
		revoking: null,
		revokeDialog: Dialog.init("account-revoke-session", "alert-dialog"),
		isRevoking: false,
	},
	commands: [LoadSessions()],
})

const liftRevoke = (model: Model, step: ReturnType<typeof Dialog.update>): Return => ({
	model: {
		...model,
		revokeDialog: step.model,
		...(step.outMessage?._tag === "Closed" && { revoking: null }),
	},
	commands: Command.mapMessages(step.commands ?? [], (message) =>
		Message.GotRevokeDialogMessage({ message }),
	),
})

export const update = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		CompletedLoad: ({ currentSessionId, result }) => ({
			model: {
				...model,
				currentSessionId,
				state: Result.match(result, {
					onSuccess: (sessions) => ({ _tag: "Ready", sessions }) as const,
					onFailure: (error) => ({ _tag: "Failed", message: error }) as const,
				}),
			},
		}),
		ClickedRetry: () => ({ model, commands: [LoadSessions()] }),
		ClickedSignOut: ({ session }) =>
			liftRevoke({ ...model, revoking: session }, Dialog.open(model.revokeDialog)),
		GotRevokeDialogMessage: ({ message: child }) =>
			model.isRevoking && Dialog.isDismissal(child)
				? { model }
				: liftRevoke(model, Dialog.update(model.revokeDialog, child)),
		ClickedConfirmSignOut: () =>
			model.revoking === null || model.isRevoking
				? { model }
				: {
						model: { ...model, isRevoking: true },
						commands: [RevokeSession({ id: model.revoking.id })],
					},
		CompletedRevoke: ({ result }) =>
			Result.match(result, {
				onSuccess: () => {
					const closed = liftRevoke(
						{ ...model, isRevoking: false },
						Dialog.close(model.revokeDialog),
					)
					return {
						...closed,
						commands: [...(closed.commands ?? []), LoadSessions()],
						outMessage: PageOutMessage.RequestedToast({
							type: "success",
							title: "Session signed out",
							description: "",
						}),
					}
				},
				onFailure: (error) => ({
					model: { ...model, isRevoking: false },
					outMessage: PageOutMessage.RequestedToast({
						type: "error",
						title: error,
						description: "",
					}),
				}),
			}),
	})
