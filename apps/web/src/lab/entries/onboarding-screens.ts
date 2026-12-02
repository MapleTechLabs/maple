import { Array as Arr, Effect, Record as Rec, Schema } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import { nativeLabPage } from "../../native/lab"
import { unsubscribeFixturePage } from "../../native/pages/onboarding/unsubscribe/fixtures"
import { defineLabWithFlags } from "../define"

// `/lab/onboarding-screens?item=<screen>`: the onboarding screens the root draws outside the shell,
// on Effect UI over fake requests. Click through to see each answer.

const pages = {
	"unsubscribe-pending": nativeLabPage("unsubscribe-pending", unsubscribeFixturePage("pending"), {
		token: "digest.lab",
	}),
	"unsubscribe-accepted": nativeLabPage("unsubscribe-accepted", unsubscribeFixturePage("accepted"), {
		token: "digest.lab",
	}),
	"unsubscribe-invalid": nativeLabPage("unsubscribe-invalid", unsubscribeFixturePage("invalid"), {
		token: "web-analytics.lab",
	}),
	"unsubscribe-failed": nativeLabPage("unsubscribe-failed", unsubscribeFixturePage("failed"), {
		token: "digest.lab",
	}),
	"unsubscribe-missing-token": nativeLabPage(
		"unsubscribe-missing-token",
		unsubscribeFixturePage("pending"),
		{
			token: null,
		},
	),
}

type Item = keyof typeof pages
const isItem = (value: string | null): value is Item =>
	value !== null && Arr.some(Rec.keys(pages), (key) => key === value)

const Model = Schema.Struct({ item: Schema.String })
type Model = typeof Model.Type

const Message = defineMessageUnion({ Ignored: {} })
type Message = typeof Message.Type

const flags = Effect.sync(() => {
	const item = new URLSearchParams(window.location.search).get("item")
	return { item: isItem(item) ? item : "unsubscribe-accepted" }
})

const view = (model: Model, h: HtmlBuilder<Message>): Html =>
	pages[isItem(model.item) ? model.item : "unsubscribe-accepted"](h)

export const lab = defineLabWithFlags("Onboarding screens", {
	Model,
	Flags: Model,
	flags,
	init: (input: Model) => ({ model: input }),
	update: (model: Model, _message: Message) => ({ model }),
	view,
})
