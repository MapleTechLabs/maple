// Baselines: the Foldkit sources list's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import * as Policy from "@maple/domain/policy"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { Message } from "../../../page/sources/list/message"
import type { Model } from "../../../page/sources/list/model"
import { init, update } from "../../../page/sources/list/update"
import { view } from "../../../page/sources/list/view"
import { AppRoute } from "../../../route"
import { SOURCES_NOW } from "./fixture-data"
import { type ListAnswers, LIST_STATES } from "./list-states"

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_parity"),
	pinnedNamespace: null,
	timeZone: "UTC",
}

const result = <A, E>(answer: Readonly<{ ok: A }> | Readonly<{ failed: E }>) =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

const messagesOf = (model: Model, answers: ListAnswers): ReadonlyArray<Message> => [
	Message.ReadClock({ nowMs: SOURCES_NOW }),
	Message.CompletedReadGrants({ grants: answers.grants ?? Policy.allPermissions }),
	...(answers.list === undefined
		? []
		: [Message.CompletedFetchList({ key: model.list.key ?? "", result: result(answers.list) })]),
	...(answers.usage === undefined
		? []
		: [Message.CompletedFetchUsage({ key: model.usage.key ?? "", result: result(answers.usage) })]),
]

const modelOf = (answers: ListAnswers): Model => {
	const entered = init(AppRoute.Sources({ search: { q: answers.q } }), context).model
	const settled = Arr.reduce(
		messagesOf(entered, answers),
		entered,
		(model, message) => update(model, message, context).model,
	)
	return { ...settled, resuming: answers.resuming ?? null }
}

describe("sources list baselines", () => {
	it.each(LIST_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(modelOf(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/list-${name}.html`)
	})
})
