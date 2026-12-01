import { Effect, Schema } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { nativeLabPage } from "../../native/lab"
import {
	FIXTURE_UUID,
	recommendationFixture,
	recommendationFixturePage,
} from "../../native/pages/recommendations/fixtures"
import { defineLabWithFlags } from "../define"

// `/lab/recommendation?item=<state>`: the recommendation page (Effect UI) in one state, over fixtures.

const props = {
	recommendationKey: FIXTURE_UUID,
	orgId: "org_lab_recommendation",
	timeZone: "UTC",
	requiresSession: true,
}

/** Each state's page, defined once: a lab mount is named by its state. */
const PAGES = {
	"rename-open": nativeLabPage(
		"recommendation-rename-open",
		recommendationFixturePage(Effect.succeed([recommendationFixture("rename", "open")])),
		props,
	),
	"double-emission-open": nativeLabPage(
		"recommendation-double-emission-open",
		recommendationFixturePage(Effect.succeed([recommendationFixture("double-emission", "open")])),
		props,
	),
	"naming-dismissed": nativeLabPage(
		"recommendation-naming-dismissed",
		recommendationFixturePage(Effect.succeed([recommendationFixture("naming", "dismissed")])),
		props,
	),
	"rename-applied": nativeLabPage(
		"recommendation-rename-applied",
		recommendationFixturePage(Effect.succeed([recommendationFixture("rename", "applied")])),
		props,
	),
	loading: nativeLabPage("recommendation-loading", recommendationFixturePage(null), props),
	failed: nativeLabPage(
		"recommendation-failed",
		recommendationFixturePage(Effect.fail(toLoadFailure(new Error("The API is down")))),
		props,
	),
	"not-found": nativeLabPage(
		"recommendation-not-found",
		recommendationFixturePage(Effect.succeed([])),
		props,
	),
} as const

const Item = Schema.Literals([
	"rename-open",
	"double-emission-open",
	"naming-dismissed",
	"rename-applied",
	"loading",
	"failed",
	"not-found",
])
const isItem = Schema.is(Item)

const Model = Schema.Struct({ item: Item })
type Model = typeof Model.Type

const Message = defineMessageUnion({ Ignored: {} })
type Message = typeof Message.Type

const flags = Effect.sync(() => {
	const item = new URLSearchParams(window.location.search).get("item")
	return { item: isItem(item) ? item : "rename-open" }
})

const view = (model: Model, h: HtmlBuilder<Message>): Html =>
	h.div([h.Class("h-dvh w-full overflow-hidden bg-background p-6")], [PAGES[model.item](h)])

export const lab = defineLabWithFlags("Recommendation", {
	Model,
	Flags: Model,
	flags,
	init: (input: Model) => ({ model: input }),
	update: (model: Model, _message: Message) => ({ model }),
	view,
})
