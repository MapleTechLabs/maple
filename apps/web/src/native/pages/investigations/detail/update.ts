// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The investigation page's update and subscriptions. */
import { Command, Subscription } from "@effect/ui"
import * as Canvas from "@maple/views/service-map/xyflow/canvas"
import {
	AGENT_TARGET_LABEL,
	agentDeepLink,
	handoffPrompt,
	isAgentTarget,
} from "@maple/web-data/investigations/agent-handoff"
import { Array as Arr, Clock, Duration, Effect, Option, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute, hrefOf } from "../../../../route"
import { Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { chatUpdate } from "../conversation/chat-step"
import { chatTail } from "../conversation/chat-tail"
import type { ChatStep } from "../conversation/chat-update"
import { handoffInputOf, openActionIndexOf, tabOf } from "./derive"
import type { InvestigationDef } from "./InvestigationPage"
import {
	CopyHandoffPrompt,
	InvestigationMessage as Msg,
	OpenHandoff,
	ResolveInvestigation,
	RestartInvestigation,
	RetryEscalation,
	SaveHandoffTarget,
} from "./messages"
import { breadcrumbsOf, decodeId, followConversation, investigationOf, replaceCanvas, syncOf } from "./state"
import { primaryKind } from "./view-header"

type Impl = Parameters<typeof InvestigationDef.make>[0]
type Update = Extract<Impl["update"], { readonly ReadClock: unknown }>
type Step = Parameters<Update["ReadClock"]>[0]

const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

const investigation = ($: Step) => investigationOf($.props.id, $.queries.sync)

const isResolved = ($: Step) => Option.exists(investigation($), (found) => found.status === "resolved")

/** The investigation's own URL with `search`. */
const navigateSearch = (
	$: Step,
	search: Parameters<typeof AppRoute.Investigation>[0]["search"],
	isReplace: boolean,
) => $.run(Navigate.make({ url: hrefOf(AppRoute.Investigation({ id: $.props.id, search })), isReplace }))

/** The tab, kept, with no `?action=`. */
const tabSearch = ($: Step) => {
	const tab = tabOf($.props.search)
	return tab === "overview" ? {} : { tab }
}

/** A chat step folded into the page: its Model, its Commands answering as page messages, its toast. */
const foldChat = ($: Step, step: ChatStep | null, canvas = $.model.canvas) =>
	step === null
		? $.evolve({ canvas })
		: $.evolve({ chat: step.model, canvas }).run(
				...Arr.map(step.commands, (command) =>
					Command.map(command, (message) => Msg.GotChatMessage({ message })),
				),
				...step.silent,
				...(step.toast === null ? [] : [toast(step.toast.type, step.toast.title)]),
			)

const follow = ($: Step) =>
	foldChat($, followConversation($.model.chat, $.props.context.orgId, $.props.search, investigation($)))

const startWrite = ($: Step, kind: "resolve" | "restart") =>
	$.model.busy !== null
		? $.model
		: Option.match(decodeId($.props.id), {
				onNone: () => $.model,
				onSome: (id) =>
					$.evolve({ busy: kind }).run(
						kind === "resolve"
							? ResolveInvestigation.make({ id })
							: RestartInvestigation.make({ id }),
					),
			})

export const investigationUpdate: Update = {
	ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
	TickedClock: ($, { nowMs }) => $.evolve({ nowMs }),
	ChangedSync: ($) => {
		const found = investigation($)
		if (Option.isNone(found)) return $.model
		return foldChat(
			$,
			followConversation($.model.chat, $.props.context.orgId, $.props.search, found),
			replaceCanvas($.model.canvas, found.value, $.props.context.timeZone),
		)
	},
	ChangedRoute: follow,
	ClickedPrimary: ($) =>
		Option.match(investigation($), {
			onNone: () => $.model,
			onSome: (found) => startWrite($, primaryKind(found)),
		}),
	PickedAction: ($, { value }) => startWrite($, value === "resolve" ? "resolve" : "restart"),
	ClickedRetrySync: ($) => $.evolve({ syncAttempt: (n) => n + 1 }),
	ClickedRetryEscalation: ($) => $.run(RetryEscalation.make({})),
	SucceededResolve: ($) => $.evolve({ busy: null }).run(toast("success", "Investigation resolved")),
	FailedResolve: ($, { failure }) =>
		$.evolve({ busy: null }).run(toast("error", "Couldn't resolve investigation", failure.message)),
	SucceededRestart: ($) =>
		$.evolve({ busy: null }).run(
			toast("success", isResolved($) ? "Investigation reopened" : "Investigation restarted"),
		),
	FailedRestart: ($, { failure }) =>
		$.evolve({ busy: null }).run(
			toast(
				"error",
				isResolved($) ? "Couldn't reopen investigation" : "Couldn't restart investigation",
				failure.message,
			),
		),
	ClickedFollowUp: ($) => navigateSearch($, { tab: "chat" }, false),
	ClickedAction: ($, { index }) => navigateSearch($, { ...tabSearch($), action: index }, true),
	ClosedActionSheet: ($) =>
		openActionIndexOf($.props.search) === null ? $.model : navigateSearch($, tabSearch($), true),
	ClickedNodeLink: ($, { href }) => $.run(Navigate.make({ url: href, isReplace: false })),
	ClickedPlaceGraph: ($) =>
		Option.match(investigation($), {
			onNone: () => $.model,
			onSome: (found) =>
				$.evolve({ canvas: replaceCanvas($.model.canvas, found, $.props.context.timeZone) }),
		}),
	GotCanvasMessage: ($, { message }) => {
		const updated = Canvas.update($.model.canvas, message, [])
		const isZoom = message._tag === "ClickedZoomIn" || message._tag === "ClickedZoomOut"
		const canvas = isZoom ? { ...updated, movedByUser: true } : updated
		const found = investigation($)
		return $.evolve({
			canvas:
				message._tag === "ResizedPane" && !canvas.movedByUser && Option.isSome(found)
					? replaceCanvas(canvas, found.value, $.props.context.timeZone)
					: canvas,
		})
	},
	ReadHandoff: ($, { target, origin }) =>
		$.evolve({ handoff: (handoff) => ({ origin, target: target ?? handoff.target }) }),
	PickedHandoff: ($, { value }) =>
		Option.match(investigation($), {
			onNone: () => $.model,
			onSome: (found) => {
				const repo = AsyncResult.isSuccess($.queries.repo) ? $.queries.repo.value : null
				const input = handoffInputOf({ origin: $.model.handoff.origin, repo }, found)
				if (!isAgentTarget(value))
					return $.run(CopyHandoffPrompt.make({ text: handoffPrompt(input) }))
				// Picking an agent opens it and makes it the button's default from now on. A browser
				// without the agent's handler opens nothing, so the toast names the way out.
				return $.evolve({ handoff: (handoff) => ({ ...handoff, target: value }) }).run(
					SaveHandoffTarget.make({ target: value }).pipe(Command.asNoop),
					OpenHandoff.make({ href: agentDeepLink(value, input), target: value }).pipe(
						Command.asNoop,
					),
					toast(
						"success",
						`Opening ${AGENT_TARGET_LABEL[value]}`,
						"Nothing opened? Install it, or choose Copy prompt from the same menu.",
					),
				)
			},
		}),
	CompletedCopyHandoffPrompt: ($, { isOk }) =>
		$.run(
			isOk
				? toast("success", "Prompt copied", "Paste it into your coding agent.")
				: toast("error", "Couldn't copy the prompt"),
		),
	GotChatMessage: ($, { message }) =>
		$.model.chat === null ? $.model : foldChat($, chatUpdate($.model.chat, message)),
	ClickedReportAction: ($, { index }) => $.evolve({ reportActionIndex: index, isReportSheetOpen: true }),
	ClosedReportSheet: ($) => $.evolve({ isReportSheetOpen: false }),
}

/**
 * A running pass's page clock: relative times and the stall notice. The elapsed figures count each
 * second in their own `ElapsedClock`, so this tick redraws the page only every ten seconds.
 */
const clock = Stream.tick(Duration.seconds(10)).pipe(
	Stream.drop(1),
	Stream.mapEffect(() => Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.TickedClock({ nowMs }))),
)

export const investigationSubscriptions: Impl["subscriptions"] = ($) => {
	const sync = syncOf($.props.id, $.queries.sync)
	const isRunning = sync._tag === "Ready" && sync.investigation.status === "investigating"
	return [
		reportBreadcrumbs(breadcrumbsOf(sync)),
		Subscription.make("investigation-clock", isRunning, (running) => (running ? clock : Stream.empty)),
		Subscription.make(
			"investigation-route",
			`${tabOf($.props.search)}|${openActionIndexOf($.props.search) ?? ""}`,
			() => Stream.make(Msg.ChangedRoute()),
		),
		chatTail($.model.chat, (message) => Msg.GotChatMessage({ message })),
	]
}
