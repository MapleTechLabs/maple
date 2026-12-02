// Baselines: the Foldkit `/sources/new` page's HTML per state (and the drawer's flow), written while it still renders.
import * as Policy from "@maple/domain/policy"
import { foldkitHtml } from "@maple/views/parity/render"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { Array as Arr, Effect, Result } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { beforeAll, describe, expect, it } from "vitest"
import { bodyEmbed, headerEmbed } from "../../../../page/sources/new/embed"
import { Message } from "../../../../page/sources/new/message"
import type { Model } from "../../../../page/sources/new/model"
import { initPage, update } from "../../../../page/sources/new/update"
import { view } from "../../../../page/sources/new/view"
import { AppRoute } from "../../../../route"
import { foldkitContext, foldkitModelOf } from "../../integrations/detail/foldkit-model"
import { CONNECT_STATES, type ConnectCase, createdSource } from "./connect-states"

const context = foldkitContext

const run = (model: Model, messages: ReadonlyArray<Message>): Model =>
	Arr.reduce(messages, model, (current, message) => update(current, message, context).model)

const listed = (model: Model, c: ConnectCase): Model =>
	c.list === undefined || c.list === "loading" || model.list.key === null
		? model
		: run(model, [Message.CompletedFetchList({ key: model.list.key, result: Result.succeed(c.list) })])

const createdAs = (model: Model, c: ConnectCase): Model => {
	if (c.created === undefined) return model
	const answered = run(model, [
		Message.SubmittedForm(),
		Message.CompletedCreate({ result: Result.succeed(createdSource(false)) }),
	])
	const key = answered.firstData.key ?? ""
	const { secret: _secret, ...source } = createdSource(c.created === "receiving")
	return listed(run(answered, [Message.CompletedFetchSource({ key, result: Result.succeed(source) })]), c)
}

/** The page entered as the case says, its reads answered, then the case's own steps. */
export const foldkitConnectModel = (c: ConnectCase): Model => {
	const search =
		c.platform !== undefined
			? { platform: c.platform }
			: c.integration !== undefined
				? { integration: c.integration }
				: {}
	const entered = initPage(AppRoute.SourcesNew({ search }), context).model
	const granted: Model =
		c.grants === "loading"
			? { ...entered, grants: null }
			: run(entered, [
					Message.CompletedReadGrants({
						grants: c.grants === "member" ? [] : Policy.allPermissions,
					}),
				])
	const withStatuses: Model =
		c.statuses === undefined
			? granted
			: {
					...granted,
					integrations: foldkitModelOf(
						c.integration === undefined
							? { statuses: c.statuses }
							: { integration: c.integration, statuses: c.statuses },
					),
				}
	const typed = run(listed(withStatuses, c), [
		...(c.search === undefined ? [] : [Message.ChangedSearch({ value: c.search })]),
		...(c.name === undefined ? [] : [Message.ChangedName({ value: c.name })]),
		...(c.isAdvancedOpen === true ? [Message.ToggledAdvanced()] : []),
		...(c.isSaving === true ? [Message.SubmittedForm()] : []),
	])
	const staged: Model = {
		...typed,
		stage: c.stage ?? typed.stage,
		hasAddedTarget: c.hasAddedTarget === true,
	}
	return createdAs(staged, c)
}

const pageHtml = (model: Model) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({ slotId: "page", model, view, viewInputs: { context }, toParentMessage: (m) => m }),
	)

const drawerHtml = (model: Model) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.div(
			[],
			[
				h.submodel({
					slotId: "header",
					model,
					view: headerEmbed,
					viewInputs: { titleId: "connect-drawer-title" },
					toParentMessage: (m) => m,
				}),
				h.submodel({
					slotId: "body",
					model,
					view: bodyEmbed,
					viewInputs: { timeZone: "UTC" },
					toParentMessage: (m) => m,
				}),
			],
		),
	)

beforeAll(() => Effect.runPromise(awaitHighlighter))

/** Baselines the native page's intended differences updated (see `connect.parity.test.ts`). */
const UPDATED = new Set(["push-advanced", "vercel-loading", "vercel-connect", "vercel-connected"])

describe("/sources/new baselines", () => {
	it.each(Arr.filter(CONNECT_STATES, ([name]) => !UPDATED.has(name)))("draws %s", async (name, c) => {
		const model = foldkitConnectModel(c)
		const html = c.host === "drawer" ? await drawerHtml(model) : await pageHtml(model)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
