// Baselines: the Foldkit integrations hub's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import * as Policy from "@maple/domain/policy"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Record as Rec, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { Message } from "../../../page/integrations/message"
import type { Model, Statuses } from "../../../page/integrations/model"
import { init, update } from "../../../page/integrations/update"
import { view } from "../../../page/integrations/view"
import { INTEGRATIONS_NOW } from "./fixture-data"
import { HUB_STATES, type HubAnswers, type StatusAnswers } from "./hub-states"

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_parity"),
	pinnedNamespace: null,
	timeZone: "UTC",
}

const DONE = {
	cloudflare: Message.CompletedLoadCloudflare,
	railway: Message.CompletedLoadRailway,
	vercel: Message.CompletedLoadVercel,
	planetscale: Message.CompletedLoadPlanetscale,
	planetscaleDatabases: Message.CompletedLoadPlanetscaleDatabases,
	gcp: Message.CompletedLoadGcp,
	aws: Message.CompletedLoadAws,
	supabase: Message.CompletedLoadSupabase,
	linear: Message.CompletedLoadLinear,
	github: Message.CompletedLoadGithub,
	searchConsole: Message.CompletedLoadSearchConsole,
	fleet: Message.CompletedLoadFleet,
	chat: Message.CompletedLoadChat,
	scrapeTargets: Message.CompletedLoadScrapeTargets,
	dataSources: Message.CompletedLoadDataSources,
} as const

/** One status answer as the page's own message, under the key its read went out with. */
const answerMessage = (
	model: Model,
	name: keyof Statuses,
	answers: StatusAnswers,
): ReadonlyArray<Message> => {
	const answer = answers[name]
	if (answer === undefined) return []
	const key = model.statuses[name].key ?? ""
	const result = "ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)
	// oxlint-disable-next-line typescript/no-explicit-any -- each slot's answer matches its own message
	const done: (fields: { key: string; result: Result.Result<any, any> }) => Message = DONE[name]
	return [done({ key, result })]
}

export const hubModelOf = (answers: HubAnswers): Model => {
	const entered = init({ search: {} }, context).model
	const session = update(
		entered,
		Message.CompletedLoadSession({
			grants: answers.grants ?? Policy.allPermissions,
			hasDataSources: answers.hasDataSources ?? true,
		}),
		context,
	).model
	const messages = [
		Message.CompletedReadClock({ nowMs: INTEGRATIONS_NOW }),
		...Arr.flatMap(Rec.keys(DONE), (name) => answerMessage(session, name, answers.statuses)),
		...(answers.filter === undefined ? [] : [Message.SelectedFilter({ filter: answers.filter })]),
	]
	return Arr.reduce(messages, session, (model, message) => update(model, message, context).model)
}

describe("integrations hub baselines", () => {
	it.each(HUB_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(hubModelOf(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/hub-${name}.html`)
	})
})
