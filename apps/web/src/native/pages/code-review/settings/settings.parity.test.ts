// Baselines: the Foldkit Settings tab's HTML per state, written while it still renders.
import * as Policy from "@maple/domain/policy"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import * as Select from "@maple/views/ui/select"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import * as RulesForm from "../../../../page/code-review/rules-form/form"
import { Message, type Model } from "../../../../page/code-review/settings/model"
import { activeRepositories, init, update } from "../../../../page/code-review/settings/update"
import { view } from "../../../../page/code-review/settings/view"
import { failure } from "../analytics/states"
import { orgId } from "../fixture-data"
import { type Answer, SETTINGS_STATES, type SettingsAnswers } from "./states"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

type Step = (model: Model) => ReadonlyArray<Message>

const resultOf = <A>(answer: Answer<A>): Result.Result<A, LoadFailure> =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

const form = (message: RulesForm.Message) => Message.GotDefaultsFormMessage({ message })

const repoAt = (model: Model, index: number) => activeRepositories(model)[index]

const stepsOf = (answers: SettingsAnswers): ReadonlyArray<Step> => [
	() => [Message.CompletedReadGrants({ grants: answers.grants ?? Policy.allPermissions })],
	(model) =>
		answers.settings === undefined
			? []
			: [
					Message.CompletedFetchSettings({
						key: model.settings.key ?? "",
						result: resultOf(answers.settings),
					}),
				],
	(model) =>
		answers.github === undefined
			? []
			: [
					Message.CompletedFetchStatus({
						key: model.githubStatus.key ?? "",
						result: resultOf(answers.github),
					}),
				],
	() =>
		answers.repoSearch === undefined ? [] : [Message.ChangedRepoSearch({ value: answers.repoSearch })],
	() =>
		answers.repoFilter === undefined ? [] : [Message.PickedRepoFilter({ filter: answers.repoFilter })],
	() =>
		answers.isSavingModel === true
			? [
					Message.GotModelSelectMessage({
						message: Select.Message.SelectedItem({ index: 6, value: "openai/gpt-6.1-sol" }),
					}),
				]
			: [],
	() => {
		const edits = answers.defaultsEdit ?? {}
		return [
			...(edits.instructions === undefined
				? []
				: [
						form(
							RulesForm.Message.ChangedText({
								field: "instructions",
								value: edits.instructions,
							}),
						),
					]),
			...(edits.dailyLimit === undefined
				? []
				: [form(RulesForm.Message.ChangedText({ field: "dailyLimit", value: edits.dailyLimit }))]),
		]
	},
	() => (answers.defaultsSave === undefined ? [] : [form(RulesForm.Message.ClickedSave())]),
	() =>
		answers.defaultsSave === "failed"
			? [
					Message.CompletedSaveSettings({
						purpose: "defaults",
						label: "",
						result: Result.fail(failure),
					}),
				]
			: [],
	(model) => {
		const repo = answers.busyRepo === undefined ? undefined : repoAt(model, answers.busyRepo)
		return repo === undefined
			? []
			: [
					Message.ToggledRepo({
						repositoryId: repo.id,
						fullName: repo.fullName,
						isEnabled: !repo.prReviewEnabled,
					}),
				]
	},
	(model) => {
		const repo = answers.configure === undefined ? undefined : repoAt(model, answers.configure.repo)
		return repo === undefined ? [] : [Message.ClickedConfigure({ repositoryId: repo.id })]
	},
	(model) => {
		const config = answers.configure?.config
		return config === undefined
			? []
			: [
					Message.CompletedFetchRepoConfig({
						key: model.repoConfig.key ?? "",
						result: resultOf(config),
					}),
				]
	},
]

export const settingsFoldkitModel = (answers: SettingsAnswers): Model =>
	Arr.reduce(stepsOf(answers), init({}, context).model, (model, step) =>
		Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("code review settings baselines", () => {
	it.each(SETTINGS_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(settingsFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
