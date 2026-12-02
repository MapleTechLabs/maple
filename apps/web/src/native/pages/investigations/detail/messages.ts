// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The investigation page's messages, and the writes and browser effects that answer with them. */
import { InvestigationId } from "@maple/domain/http"
import { Command, UiSchema } from "@effect/ui"
import { readLocalStorage, writeLocalStorage } from "@maple/ui/lib/local-storage"
import { writeClipboard } from "@maple/ui/lib/clipboard"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { AGENT_TARGETS, isAgentTarget } from "@maple/web-data/investigations/agent-handoff"
import { Clock, Effect, Option, Schema } from "effect"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { InvestigationsTag } from "../../../queries/investigations"
import { InvestigationEscalationTag } from "./queries"
import { ChatMessage } from "../conversation/chat-model"
import { ProvenanceFields } from "./view-canvas"

export const AgentTargetSchema = Schema.Literals(AGENT_TARGETS)

export const InvestigationMessage = UiSchema.TaggedEnum({
	...ProvenanceFields,
	ReadClock: { nowMs: Schema.Number },
	TickedClock: { nowMs: Schema.Number },
	/** The live row answered: the graph is placed again for what it now holds. */
	ChangedSync: {},
	/** The tab or the open action in the URL changed. */
	ChangedRoute: {},
	ClickedPrimary: {},
	/** Mints a fresh scoped collection after the sync stalled or broke. */
	ClickedRetrySync: {},
	ClickedRetryEscalation: {},
	SucceededResolve: {},
	FailedResolve: { failure: LoadFailure },
	SucceededRestart: {},
	FailedRestart: { failure: LoadFailure },
	ClickedFollowUp: {},
	/** The header's overflow menu: `resolve` or `restart`. */
	PickedAction: { value: Schema.String },
	/** The stored agent (null when none or unreadable) and the page's origin. */
	ReadHandoff: { target: Schema.NullOr(AgentTargetSchema), origin: Schema.String },
	/** The handoff menu: an agent, or `copy`. */
	PickedHandoff: { value: Schema.String },
	CompletedCopyHandoffPrompt: { isOk: Schema.Boolean },
	/** The canvas's action sheet asked to close: `?action=` goes. */
	ClosedActionSheet: {},
	GotChatMessage: { message: ChatMessage },
	ClickedReportAction: { index: Schema.Number },
	ClosedReportSheet: {},
})
export type InvestigationMessage = typeof InvestigationMessage.Type
const Msg = InvestigationMessage

export const ReadInvestigationClock = Command.make("investigation/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.ReadClock({ nowMs })),
)

const HANDOFF_TARGET_KEY = "maple.investigation.agent-target"

/** The agent the reader picked last time, and the origin the prompt links back to. */
export const ReadHandoff = Command.make("investigation/ReadHandoff", {}, () =>
	Effect.sync(() =>
		Msg.ReadHandoff({
			target: Option.getOrNull(Option.filter(readLocalStorage(HANDOFF_TARGET_KEY), isAgentTarget)),
			origin: window.location.origin,
		}),
	),
)

export const SaveHandoffTarget = Command.make(
	"investigation/SaveHandoffTarget",
	{ args: { target: AgentTargetSchema } },
	({ target }) => Effect.sync(() => writeLocalStorage(HANDOFF_TARGET_KEY, target)),
)

/** A deep link chosen from the menu: the same navigation a click on the button's anchor makes. */
export const OpenHandoff = Command.make(
	"investigation/OpenHandoff",
	{ args: { href: Schema.String, target: AgentTargetSchema } },
	({ href, target }) =>
		Effect.sync(() => window.location.assign(href)).pipe(
			Effect.withSpan("investigation.handoff.open", { attributes: { "maple.handoff.target": target } }),
		),
)

export const CopyHandoffPrompt = Command.make(
	"investigation/CopyHandoffPrompt",
	{ args: { text: Schema.String } },
	({ text }) =>
		writeClipboard(text).pipe(
			Effect.tap((isOk) => Effect.annotateCurrentSpan("maple.handoff.copied", isOk)),
			Effect.withSpan("investigation.handoff.copy"),
			Effect.map((isOk) => Msg.CompletedCopyHandoffPrompt({ isOk })),
		),
)

/** `resolved`: the server allows it from a finished run only. */
export class ResolveInvestigation extends Command.Service<ResolveInvestigation>()("investigation/Resolve", {
	args: { id: InvestigationId },
	success: InvestigationMessage,
	invalidates: () => [InvestigationsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id }) =>
					client.investigations
						.updateStatus({ params: { id }, payload: { status: "resolved" } })
						.pipe(
							Effect.match({
								onSuccess: () => Msg.SucceededResolve(),
								onFailure: (failure) =>
									Msg.FailedResolve({ failure: toLoadFailure(failure) }),
							}),
						),
		),
	)
}

/** A new autonomous pass (Run again, Reopen); the previous report stays until a new diagnosis lands. */
export class RestartInvestigation extends Command.Service<RestartInvestigation>()("investigation/Restart", {
	args: { id: InvestigationId },
	success: InvestigationMessage,
	invalidates: () => [InvestigationsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id }) =>
					client.investigations.restart({ params: { id } }).pipe(
						Effect.match({
							onSuccess: () => Msg.SucceededRestart(),
							onFailure: (failure) => Msg.FailedRestart({ failure: toLoadFailure(failure) }),
						}),
					),
		),
	)
}

/** Try again on the escalation row: its read runs again. */
export class RetryEscalation extends Command.Service<RetryEscalation>()("investigation/RetryEscalation", {
	invalidates: () => [InvestigationEscalationTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
