import { Effect, Schema } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import { nativeLabPage } from "../../native/lab"
import { type FixtureLogin, signInFixturePage } from "../../native/pages/sign-in/fixtures"
import { defineLabWithFlags } from "../define"

// `/lab/sign-in?item=<login>`: the self-hosted sign-in form (Effect UI) over a fake login that
// never answers, accepts, rejects the password or cannot reach the server. Type and submit to see it.

const ITEMS = [
	"pending",
	"accepted",
	"rejected",
	"unreachable",
] as const satisfies ReadonlyArray<FixtureLogin>

const Item = Schema.Literals(ITEMS)
type Item = typeof Item.Type
const isItem = Schema.is(Item)

const Model = Schema.Struct({ item: Item })
type Model = typeof Model.Type

const Message = defineMessageUnion({ Ignored: {} })
type Message = typeof Message.Type

const flags = Effect.sync(() => {
	const item = new URLSearchParams(window.location.search).get("item")
	return { item: isItem(item) ? item : "rejected" }
})

const pages = {
	pending: nativeLabPage("sign-in-pending", signInFixturePage("pending"), {}),
	accepted: nativeLabPage("sign-in-accepted", signInFixturePage("accepted"), {}),
	rejected: nativeLabPage("sign-in-rejected", signInFixturePage("rejected"), {}),
	unreachable: nativeLabPage("sign-in-unreachable", signInFixturePage("unreachable"), {}),
}

const view = (model: Model, h: HtmlBuilder<Message>): Html => pages[model.item](h)

export const lab = defineLabWithFlags("Sign-in", {
	Model,
	Flags: Model,
	flags,
	init: (input: Model) => ({ model: input }),
	update: (model: Model, _message: Message) => ({ model }),
	view,
})
