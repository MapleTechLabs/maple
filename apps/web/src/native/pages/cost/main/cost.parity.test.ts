// Baselines: the Foldkit Cost page's HTML per state, written while it still renders.
import { PlanetScaleCostStatus, VercelCostStatus } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { foldkitHtml } from "@maple/views/parity/render"
import * as Field from "@maple/views/ui/field"
import { Array as Arr, Effect, Result } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { init as labInit } from "../../../../lab/cost-lab"
import { LAB_PLANETSCALE_ORGANIZATION, LAB_VERCEL_TEAM } from "../../../../lab/cost-fixture"
import { LAB_CONTEXT } from "../../../../lab/gcp-host"
import * as LinkDialog from "../../../../page/cost/link-dialog"
import { Message } from "../../../../page/cost/message"
import type { Model } from "../../../../page/cost/model"
import { update } from "../../../../page/cost/update"
import { view } from "../../../../page/cost/view"
import { type CostAnswer, type CostEdit, COST_STATES, type CostState } from "./states"

const step = (model: Model, message: Message): Model => update(model, message, LAB_CONTEXT).model

const answered = (model: Model, answer: CostAnswer): Model => {
	switch (answer._tag) {
		case "GrantsUnread":
			return { ...model, grants: null }
		case "SourcesFailed":
			return step(
				model,
				Message.CompletedLoadSources({
					key: model.sources.key ?? "",
					result: Result.fail(toLoadFailure("The sources could not be read")),
				}),
			)
		case "Vercel":
			return step(
				model,
				Message.CompletedLoadVercelStatus({
					key: model.vercel.key ?? "",
					result:
						answer.status === "failed"
							? Result.fail(toLoadFailure("Vercel could not be read"))
							: Result.succeed(
									new VercelCostStatus({
										team: answer.status.hasTeam ? LAB_VERCEL_TEAM : null,
										authFailed: answer.status.authFailed,
										added: answer.status.added,
									}),
								),
				}),
			)
		case "PlanetScale":
			return step(
				model,
				Message.CompletedLoadPlanetScaleStatus({
					key: model.planetscale.key ?? "",
					result: Result.succeed(
						new PlanetScaleCostStatus({
							organization: LAB_PLANETSCALE_ORGANIZATION,
							invoiceAccess: answer.status.invoiceAccess,
							added: answer.status.added,
						}),
					),
				}),
			)
	}
}

const edited = (model: Model, edit: CostEdit): Model => {
	switch (edit._tag) {
		case "Submit":
			return step(
				step(
					model,
					Message.GotCredentialDraftMessage({
						message: Field.Message.ChangedValue({ value: edit.secret }),
					}),
				),
				Message.SubmittedCredential(),
			)
		case "ConfirmRemove":
			return step(model, Message.ClickedConfirmRemove())
		case "OpenStep":
			return step(
				model,
				edit.step === "vercel"
					? Message.ClickedAddVercel()
					: edit.step === "planetscale"
						? Message.ClickedAddPlanetScale()
						: Message.ClickedAddGcp(),
			)
		case "AddGithub": {
			const installations = model.githubInstallations
			const first =
				installations._tag === "Success"
					? Arr.findFirst(installations.data.installations, (row) => row.state === "available")
					: undefined
			return first === undefined || first._tag === "None"
				? model
				: step(
						model,
						Message.ClickedAddGithubInstallation({ installationId: first.value.installationId }),
					)
		}
		case "LinkSave":
			return step(model, Message.GotLinkDialogMessage({ message: LinkDialog.Message.ClickedSave() }))
		case "LinkSaveFailed":
			return step(
				model,
				Message.GotLinkDialogMessage({
					message: LinkDialog.Message.CompletedSave({
						result: Result.fail({ ...toLoadFailure("refused"), message: edit.message }),
					}),
				}),
			)
		case "Reloading":
			return { ...model, isReloading: true }
	}
}

const modelOf = (state: CostState): Model => {
	const start = labInit({ state: state.start }).model.cost
	// Edits first: an answer may be to the read an edit sent (a step opened, then its status failed).
	const withEdits = Arr.reduce(state.edits ?? [], start, edited)
	return Arr.reduce(state.answers ?? [], withEdits, answered)
}

// The GCP step's commands are drawn highlighted, once the highlighter loaded.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("cost page baselines", () => {
	it.each(COST_STATES)("draws %s", async (name, state) => {
		const model = modelOf(state)
		const html = await foldkitHtml<Message>((h) => view(model, { context: LAB_CONTEXT }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
