// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { OrgId } from "@maple/domain"
import { Clock, Effect, Schema } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import { Html as EffectHtml } from "@effect/ui/html"
import { LoadIndicator } from "../../native/pages/agent-sessions/session/Frames"
import { SessionMessage } from "../../native/pages/agent-sessions/session/messages"
import { DividerBlock } from "../../native/pages/agent-sessions/session/TranscriptLanes"
import { notFoundContent } from "../../page/chrome"
import type { PageContext } from "../../native/page-context"
import { nativeLabPage } from "../../native/lab"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../native/context"
import { recommendationFixturePage } from "../../native/pages/recommendations/fixtures"
import { defineLabWithFlags } from "../define"

// `/lab/empty-states?item=<item>`: one empty, load-more or inline-failure state per item, from
// static fixtures, so before and after can be captured from the same page.

export const ITEMS = ["session-rest-failed", "recommendations-loading", "not-found"] as const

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
		return isItem(item) ? item : "session-rest-failed"
	}),
})

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_lab_empty_states"),
	pinnedNamespace: null,
	timeZone: "UTC",
}

const FAILED_PROGRESS = {
	phase: "failed",
	agentSpansComplete: false,
	loadedSpans: 1200,
	loadedAgentSpans: 340,
} as const

/** The session's load indicator and transcript divider once the rest of a large session failed. */
const SessionRestFailed = EffectHtml.component({
	name: "LabSessionRestFailed",
	model: Schema.Struct({}),
	message: SessionMessage,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		h.div.class("flex flex-col gap-10").children(
			h.div.class("flex justify-end border-b pb-4").children(
				LoadIndicator(h, {
					progress: FAILED_PROGRESS,
					totals: undefined,
					onRetry: SessionMessage.ClickedRetryLoad(),
				}),
			),
			DividerBlock(
				h,
				{ kind: "divider", key: "divider:more", depth: 0, dividerKind: "more", startMs: undefined },
				FAILED_PROGRESS,
				"UTC",
				0,
			),
		),
})

const sessionRestFailed = nativeLabPage("session-rest-failed", SessionRestFailed, {})

/** The recommendation page with its list never answering. */
const recommendationsLoading = nativeLabPage("recommendations-loading", recommendationFixturePage(null), {
	recommendationKey: "lab",
	context: fixtureNativeContext({ orgId: context.orgId, timeZone: context.timeZone }),
	media: DESKTOP_MEDIA,
})

const itemView = (model: Model, h: HtmlBuilder<Message>): Html => {
	switch (model.item) {
		case "session-rest-failed":
			return sessionRestFailed(h)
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
