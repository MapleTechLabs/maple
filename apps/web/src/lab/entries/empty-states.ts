import { OrgId } from "@maple/domain"
import { Clock, Effect, Result, Schema } from "effect"
import { AsyncData, Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import * as AgentSession from "../../page/agent-sessions/session/model"
import * as AgentSessionMessage from "../../page/agent-sessions/session/message"
import { dividerBlock } from "../../page/agent-sessions/session/transcript-lanes"
import { init as initSession } from "../../page/agent-sessions/session/update"
import { loadIndicator } from "../../page/agent-sessions/session/view-load"
import { notFoundContent } from "../../page/chrome"
import type { PageContext } from "../../page/contract"
import * as ErrorsMessage from "../../page/errors/hub/message"
import * as Errors from "../../page/errors/hub/model"
import { init as initErrors } from "../../page/errors/hub/update"
import { hubEmpty } from "../../page/errors/hub/view-empty"
import { pagingFooter } from "../../page/errors/hub/view-list"
import { SignalPresenceData } from "@maple/views/data/signal-presence"
import { nativeLabPage } from "../../native/lab"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../native/context"
import { recommendationFixturePage } from "../../native/pages/recommendations/fixtures"
import { defineLabWithFlags } from "../define"

// `/lab/empty-states?item=<item>`: one empty, load-more or inline-failure state per item, from
// static fixtures, so before and after can be captured from the same page.

export const ITEMS = [
	"errors-filtered",
	"errors-quiet",
	"errors-load-more",
	"errors-load-more-failed",
	"session-rest-failed",
	"recommendations-loading",
	"not-found",
] as const

const Item = Schema.Literals(ITEMS)
type Item = typeof Item.Type
const isItem = Schema.is(Item)

const Model = Schema.Struct({ item: Item, nowMs: Schema.Number })
type Model = typeof Model.Type

const Message = defineMessageUnion({ Ignored: {} })
type Message = typeof Message.Type

const Flags = Model
const flags = Effect.all({
	nowMs: Clock.currentTimeMillis,
	item: Effect.sync(() => {
		const item = new URLSearchParams(window.location.search).get("item")
		return isItem(item) ? item : "errors-filtered"
	}),
})

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_lab_empty_states"),
	pinnedNamespace: null,
	timeZone: "UTC",
}

const ignore = () => Message.Ignored()

type Presence = "present" | "absent"
const presenceOf = (status: Presence): SignalPresenceData =>
	AsyncData.settle(SignalPresenceData.Loading(), Result.succeed({ traces: { status, lastSeenMs: null } }))

const errorsModel = (nowMs: number, presence: Presence): Errors.Model => ({
	...initErrors({ search: {} }, context).model,
	nowMs,
	presence: presenceOf(presence),
})

const errorsEmptyView = Submodel.defineView<Errors.Model, ErrorsMessage.Message, { isNarrowed: boolean }>(
	(model, inputs, h) => hubEmpty(h, model, inputs.isNarrowed, context.timeZone),
)
const errorsFooterView = Submodel.defineView<
	Errors.Model,
	ErrorsMessage.Message,
	{ paging: "more" | "failed" }
>((_model, inputs, h) => h.div([], pagingFooter(h, inputs.paging)))

const FAILED_PROGRESS = {
	phase: "failed",
	agentSpansComplete: false,
	loadedSpans: 1200,
	loadedAgentSpans: 340,
} as const

const sessionView = Submodel.defineView<AgentSession.Model, AgentSessionMessage.Message>((model, h) =>
	h.div(
		[h.Class("flex flex-col gap-10")],
		[
			h.div([h.Class("flex justify-end border-b pb-4")], [loadIndicator(h, model, FAILED_PROGRESS)]),
			dividerBlock(
				h,
				{ kind: "divider", key: "divider:more", depth: 0, dividerKind: "more", startMs: undefined },
				FAILED_PROGRESS,
				"UTC",
				model.nowMs,
			),
		],
	),
)

/** The recommendation page with its list never answering. */
const recommendationsLoading = nativeLabPage("recommendations-loading", recommendationFixturePage(null), {
	recommendationKey: "lab",
	context: fixtureNativeContext({ orgId: context.orgId, timeZone: context.timeZone }),
	media: DESKTOP_MEDIA,
})

const itemView = (model: Model, h: HtmlBuilder<Message>): Html => {
	const { nowMs } = model
	switch (model.item) {
		case "errors-filtered":
		case "errors-quiet":
			return h.submodel({
				slotId: "lab-errors-empty",
				model: errorsModel(nowMs, "present"),
				view: errorsEmptyView,
				toParentMessage: ignore,
				viewInputs: { isNarrowed: model.item === "errors-filtered" },
			})
		case "errors-load-more":
		case "errors-load-more-failed":
			return h.submodel({
				slotId: "lab-errors-footer",
				model: errorsModel(nowMs, "present"),
				view: errorsFooterView,
				toParentMessage: ignore,
				viewInputs: { paging: model.item === "errors-load-more" ? "more" : "failed" },
			})
		case "session-rest-failed":
			return h.submodel({
				slotId: "lab-session",
				model: initSession({ sessionId: "lab-session", search: {} }, context).model,
				view: sessionView,
				toParentMessage: ignore,
			})
		case "recommendations-loading":
			return recommendationsLoading(h)
		case "not-found":
			return notFoundContent(h)
	}
}

const view = (model: Model, h: HtmlBuilder<Message>): Html =>
	h.div([h.Class("mx-auto w-full max-w-5xl p-6")], [h.div([h.Id("lab-item")], [itemView(model, h)])])

export const lab = defineLabWithFlags("Empty states", {
	Model,
	Flags,
	flags,
	init: (input: Model) => ({ model: input }),
	update: (model: Model, _message: Message) => ({ model }),
	view,
})
