/** The Active sessions tab: where the user is signed in, and signing another device out. */
import { Typography } from "@maple/views/kit/Typography"
import { Command, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TruncatedTableCell,
} from "@maple/views/kit/Table"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { DateTime, Array as Arr, Effect, Option, Predicate, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	ClerkActionError,
	type ClerkSessionActivityResource,
	currentClerkSessionId,
} from "../../../platform/clerk"
import { RelativeTime } from "../../../kit/RelativeTime"
import { SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import { settledWith, withUser, withUserReverified } from "./clerk-write"
import { failureToasts, successToast } from "./shared"

export const SessionRow = Schema.Struct({
	id: Schema.String,
	device: Schema.String,
	location: Schema.String,
	isMobile: Schema.Boolean,
	lastActiveAtMs: Schema.Number,
})
export type SessionRow = typeof SessionRow.Type

export const SessionList = Schema.Struct({
	currentSessionId: Schema.NullOr(Schema.String),
	sessions: Schema.Array(SessionRow),
})
export type SessionList = typeof SessionList.Type

/** Clerk leaves an unknown part out as null, undefined or "". */
const isPresent = (part: string | null | undefined): part is string =>
	Predicate.isNotNullish(part) && part !== ""

const describeDevice = (session: ClerkSessionActivityResource): string => {
	const { browserName, browserVersion, deviceType } = session.latestActivity
	const browser = Arr.join(Arr.filter([browserName, browserVersion], isPresent), " ")
	return Arr.join(Arr.filter([deviceType, browser], isPresent), " · ") || "Unknown device"
}

const describeLocation = (session: ClerkSessionActivityResource): string => {
	const { city, country, ipAddress } = session.latestActivity
	return Arr.join(Arr.filter([city, country], isPresent), ", ") || ipAddress || "Unknown location"
}

const toRow = (session: ClerkSessionActivityResource): SessionRow => ({
	id: session.id,
	device: describeDevice(session),
	location: describeLocation(session),
	isMobile: session.latestActivity.isMobile ?? false,
	lastActiveAtMs: session.lastActiveAt.getTime(),
})

export const SessionsTag = Query.Tag("accountSessions")

/** `user.getSessions()`, with the session this browser holds; a failure in Clerk's words. */
export class ListAccountSessions extends Query.Service<ListAccountSessions>()("maple/ListAccountSessions", {
	success: SessionList,
	error: Schema.String,
	staleTime: "Infinity",
	tags: [SessionsTag],
}) {
	static readonly layer = this.toLayer(() =>
		Effect.gen(function* () {
			const currentSessionId = yield* currentClerkSessionId
			const sessions = yield* withUser("Couldn't load your sessions", (user) =>
				user.getSessions(),
			).pipe(
				Effect.mapBoth({
					// Clerk keeps the list it read first, so a session signed out here stays in it as revoked.
					onSuccess: (list) =>
						Arr.map(
							Arr.filter(list, (session) => session.status !== "revoked"),
							toRow,
						),
					onFailure: (error) => error.message,
				}),
			)
			return { currentSessionId, sessions }
		}),
	)
}

export const SessionsModel = Schema.Struct({
	/** The row on the sign-out dialog; kept through its exit animation. */
	revoking: Schema.NullOr(SessionRow),
	isRevokeOpen: Schema.Boolean,
	isRevoking: Schema.Boolean,
})
export type SessionsModel = typeof SessionsModel.Type

export const SESSIONS_ENTRY: SessionsModel = { revoking: null, isRevokeOpen: false, isRevoking: false }

export const SessionsMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedSignOut: { session: SessionRow },
	ClosedRevoke: {},
	ClickedConfirmSignOut: {},
	SucceededRevoke: {},
	FailedRevoke: { error: Schema.String },
})
export type SessionsMessage = typeof SessionsMessage.Type
const Msg = SessionsMessage

/** `revoke()` answers with the one session, so the list is read again rather than patched. */
export class RevokeSession extends Command.Service<RevokeSession>()("account/RevokeSession", {
	args: { id: Schema.String },
	success: Msg,
	invalidates: () => [SessionsTag],
}) {
	static readonly layer = this.toLayer(({ id }) =>
		withUserReverified("Couldn't sign out that session", (user) =>
			user.getSessions().then((sessions) =>
				Option.match(
					Arr.findFirst(sessions, (session) => session.id === id),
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
		).pipe(
			settledWith(
				() => Msg.SucceededRevoke(),
				(error) => Msg.FailedRevoke({ error }),
			),
		),
	)
}

export class RetrySessions extends Command.Service<RetrySessions>()("account/RetrySessions", {
	invalidates: () => [SessionsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const SessionsTabDef = Html.component({
	name: "AccountSessionsTab",
	props: Schema.Struct({ nowMs: Schema.Number, timeZone: Schema.String }),
	model: SessionsModel,
	message: Msg,
	queries: { list: { query: ListAccountSessions, args: () => ({}) } },
})

type H = Html.H<SessionsMessage>
type Impl = Parameters<typeof SessionsTabDef.make>[0]
type Inputs = Readonly<{ nowMs: number; timeZone: string }>

const SessionLine = (h: H, session: SessionRow, isCurrent: boolean, inputs: Inputs) =>
	TableRow(h)
		.key(session.id)
		.children(
			TruncatedTableCell(h).children(
				HStack(h, { gap: "2.5" }).children(
					Icon(h, session.isMobile ? "MobileIcon" : "ComputerIcon", {
						size: 16,
						className: "shrink-0 text-muted-foreground",
					}),
					TruncatedText(h, {
						text: session.device,
						className: typographyClass({ size: "xs", weight: "medium" }),
					}),
					isCurrent &&
						Badge(h, { variant: "secondary", className: "shrink-0" }).children("This device"),
				),
			),
			TableCell(h, "text-muted-foreground hidden text-xs sm:table-cell").children(session.location),
			TableCell(h, typographyClass({ size: "xs", tone: "muted" })).children(
				RelativeTime(h, {
					value: DateTime.formatIso(DateTime.makeUnsafe(session.lastActiveAtMs)),
					nowMs: inputs.nowMs,
					timeZone: inputs.timeZone,
				}),
			),
			// Revoking the current session would sign the user out from inside the page; Log out does that.
			TableCell(h).children(
				!isCurrent &&
					Button(h, { variant: "ghost", size: "sm" }, ["Sign out"]).on(
						"click",
						Msg.ClickedSignOut({ session }),
					),
			),
		)

const Body = (h: H, list: AsyncResult.AsyncResult<SessionList, string>, inputs: Inputs) => {
	if (AsyncResult.isSuccess(list))
		return Table(h).children(
			TableHeader(h).children(
				TableRow(h).children(
					TableHead(h, ["Device"]),
					TableHead(h, ["Location"], "hidden sm:table-cell"),
					TableHead(h, ["Last active"]),
					TableHead(h, [], "w-24"),
				),
			),
			TableBody(h).children(
				Arr.map(list.value.sessions, (session) =>
					SessionLine(h, session, session.id === list.value.currentSessionId, inputs),
				),
			),
		)
	if (AsyncResult.isFailure(list) && !list.waiting)
		return HStack(h, { gap: "4", justify: "between" }).children(
			Typography(h, { as: "p", size: "sm", tone: "error" }).children(
				Option.getOrElse(AsyncResult.error(list), () => "Couldn't load your sessions"),
			),
			Button(h, { variant: "outline", size: "sm" }, ["Try again"]).on("click", Msg.ClickedRetry()),
		)
	return SkeletonList(h, { rows: 2, rowClassName: "h-9", gap: "2" })
}

export const sessionsTabImpl: Impl = {
	init: ($) => $.set(SESSIONS_ENTRY),
	update: {
		ClickedRetry: ($) => $.run(RetrySessions.make({})),
		ClickedSignOut: ($, { session }) => $.evolve({ revoking: session, isRevokeOpen: true }),
		// Held open while the sign-out runs, so its answer lands in the dialog that sent it.
		ClosedRevoke: ($) => ($.model.isRevoking ? $.model : $.evolve({ isRevokeOpen: false })),
		ClickedConfirmSignOut: ($) =>
			$.model.revoking === null || $.model.isRevoking
				? $.model
				: $.evolve({ isRevoking: true }).run(RevokeSession.make({ id: $.model.revoking.id })),
		SucceededRevoke: ($) =>
			$.evolve({ isRevoking: false, isRevokeOpen: false }).run(successToast("Session signed out")),
		FailedRevoke: ($, { error }) => $.evolve({ isRevoking: false }).run(...failureToasts(error)),
	},
	view: (h, model) => {
		const isReady = AsyncResult.isSuccess(h.queries.list)
		return SettingsSections(h, [
			SettingsSection(
				h,
				{
					id: "account-sessions",
					title: "Active sessions",
					description: [
						"Devices currently signed in to your account. Sign out any you do not recognize.",
					],
					padded: !isReady,
				},
				[Body(h, h.queries.list, h.props)],
			),
			ConfirmDialog(h, {
				id: "account-revoke-session",
				open: model.isRevokeOpen,
				onClose: Msg.ClosedRevoke(),
				title: "Sign out this device?",
				description: `${model.revoking?.device ?? "This session"} will need to sign in again to reach Maple.`,
				confirmLabel: "Sign out",
				isPending: model.isRevoking,
				onConfirm: Msg.ClickedConfirmSignOut(),
			}),
		])
	},
}

export const SessionsTab = SessionsTabDef.make(sessionsTabImpl)

export const sessionsTabLayers = [
	ListAccountSessions.layer,
	RevokeSession.layer,
	RetrySessions.layer,
] as const
