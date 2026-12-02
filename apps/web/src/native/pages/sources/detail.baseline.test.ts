// Baselines: the Foldkit source detail page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import * as Policy from "@maple/domain/policy"
import { foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitDialog from "@maple/views/ui/dialog"
import { Array as Arr, Effect, Result, Schema } from "effect"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { beforeAll, describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { Message as IntegrationMessage } from "../../../page/integrations/message"
import type { Statuses } from "../../../page/integrations/model"
import { Message } from "../../../page/sources/detail/message"
import type { Model } from "../../../page/sources/detail/model"
import { init, update } from "../../../page/sources/detail/update"
import { view } from "../../../page/sources/detail/view"
import { toPublicSourceId } from "../../../page/sources/kit/shared"
import { AppRoute } from "../../../route"
import { INTEGRATIONS_NOW } from "../integrations/fixture-data"
import { SOURCES_NOW } from "./fixture-data"
import { type DetailAnswers, DETAIL_STATES, listAnswerOf } from "./detail-states"

const contextOf = (answers: DetailAnswers): PageContext => ({
	orgId: Schema.decodeSync(OrgId)("org_parity"),
	pinnedNamespace: null,
	timeZone: "UTC",
	...(answers.profiling === true && { hasProfiling: true }),
})

const result = <A, E>(answer: Readonly<{ ok: A }> | Readonly<{ failed: E }>) =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

const keyOf = (model: Model, name: keyof Statuses) => model.connection?.statuses[name].key ?? ""

/** The status answers the states give, each as its own message. */
const statusAnswers = (model: Model, answers: DetailAnswers): ReadonlyArray<IntegrationMessage> => {
	const { cloudflare, aws, scrapeTargets } = answers.statuses ?? {}
	return [
		...(cloudflare === undefined
			? []
			: [
					IntegrationMessage.CompletedLoadCloudflare({
						key: keyOf(model, "cloudflare"),
						result: result(cloudflare),
					}),
				]),
		...(aws === undefined
			? []
			: [IntegrationMessage.CompletedLoadAws({ key: keyOf(model, "aws"), result: result(aws) })]),
		...(scrapeTargets === undefined
			? []
			: [
					IntegrationMessage.CompletedLoadScrapeTargets({
						key: keyOf(model, "scrapeTargets"),
						result: result(scrapeTargets),
					}),
				]),
	]
}

type Step = (model: Model) => ReadonlyArray<Message>

const connection = (message: IntegrationMessage) => Message.GotConnectionMessage({ message })

/** The embedded integration's session, clock and status answers, under the keys its reads went out with. */
const connectionAnswers =
	(answers: DetailAnswers): Step =>
	(model) =>
		model.connection === null
			? []
			: [
					connection(
						IntegrationMessage.CompletedLoadSession({
							grants: [...(answers.grants ?? Policy.allPermissions)],
							hasDataSources: true,
						}),
					),
					connection(IntegrationMessage.CompletedReadClock({ nowMs: INTEGRATIONS_NOW })),
					...Arr.map(statusAnswers(model, answers), connection),
				]

const steps = (answers: DetailAnswers): ReadonlyArray<Step> => {
	const list = listAnswerOf(answers)
	return [
		() => [
			Message.ReadClock({ nowMs: SOURCES_NOW }),
			Message.CompletedReadGrants({ grants: [...(answers.grants ?? Policy.allPermissions)] }),
		],
		(model) =>
			list === "pending"
				? []
				: [Message.CompletedFetchList({ key: model.list.key ?? "", result: result(list) })],
		connectionAnswers(answers),
		(model) =>
			answers.usage === undefined
				? []
				: [
						Message.CompletedFetchUsage({
							key: model.usage.key ?? "",
							result: result(answers.usage),
						}),
					],
		() =>
			answers.retention === undefined
				? []
				: [Message.CompletedFetchRetention({ result: result(answers.retention) })],
		() =>
			answers.editedName === undefined
				? []
				: [Message.ChangedSettingsName({ value: answers.editedName })],
	]
}

/** The page entered at the state's route, its reads answered, then its dialogs and writes settled. */
export const foldkitDetailModelOf = (answers: DetailAnswers): Model => {
	const context = contextOf(answers)
	const sourceId = answers.source === null ? "nope" : toPublicSourceId(answers.source.id)
	const route = AppRoute.Source({
		sourceId,
		search: answers.tab === undefined ? {} : { tab: answers.tab },
	})
	const entered = init(route, context).model
	const settled = Arr.reduce(steps(answers), entered, (model, step) =>
		Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)
	const open = (id: string) => FoldkitDialog.init(id, "alert-dialog", { isOpen: true })
	return {
		...settled,
		busy: answers.busy ?? null,
		revealed:
			answers.rolled === undefined || answers.source === null
				? null
				: { sourceId: answers.source.id, secret: answers.rolled, rolled: true },
		rollDialog: answers.dialog === "roll" ? open("source-roll-dialog") : settled.rollDialog,
		deleteDialog: answers.dialog === "delete" ? open("source-delete-dialog") : settled.deleteDialog,
	}
}

// Snippets are highlighted once the highlighter has loaded, as in the app.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("source detail baselines", () => {
	it.each(DETAIL_STATES)("draws %s", async (name, answers) => {
		const context = contextOf(answers)
		const html = await foldkitHtml<Message>((h) => view(foldkitDetailModelOf(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/detail-${name}.html`)
	})
})
