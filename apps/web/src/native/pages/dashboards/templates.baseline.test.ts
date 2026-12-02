// Baselines: the Foldkit dashboard templates page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Record as Rec, Result, Schema, String as Str } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { Message } from "../../../page/dashboards/templates/message"
import type { Model } from "../../../page/dashboards/templates/model"
import { init, update } from "../../../page/dashboards/templates/update"
import { view } from "../../../page/dashboards/templates/view"
import { ENGINEER, PREVIEW, TEMPLATES_NOW, TEMPLATES_STATES, type TemplatesCase } from "./templates-states"

const ORG = "org_parity"
const context: PageContext = { orgId: Schema.decodeSync(OrgId)(ORG), pinnedNamespace: null, timeZone: "UTC" }
const DOWN = toLoadFailure(new Error("down"))

const steps = (model: Model, messages: ReadonlyArray<Message>) =>
	Arr.reduce(messages, model, (current, message) => update(current, message, context).model)

const listed = (c: TemplatesCase): Model => {
	const start = init({ search: c.template === undefined ? {} : { template: c.template } }, context).model
	return steps(start, [
		Message.CompletedReadClock({ nowMs: TEMPLATES_NOW }),
		Message.CompletedFetchSession({ orgId: ORG, grants: c.grants ?? ENGINEER }),
		...(c.templates === undefined
			? []
			: [
					Message.CompletedFetchTemplates({
						key: start.templates.key ?? "",
						result: c.templates === "failed" ? Result.fail(DOWN) : Result.succeed(c.templates),
					}),
				]),
		...(c.metrics === undefined
			? []
			: [
					Message.CompletedFetchMetrics({
						key: start.metrics.key ?? "",
						result: Result.succeed(c.metrics),
					}),
				]),
		...Arr.map(Rec.toEntries(c.parameters ?? {}), ([key, value]) =>
			Message.ChangedParameter({ key, value }),
		),
	])
}

/** The preview armed, answered, and its tiles failed, as the case asks. */
const previewed = (c: TemplatesCase, model: Model): Model => {
	if (c.preview === undefined) return model
	const armed = steps(model, [Message.ElapsedPreviewDelay({ generation: model.previewGeneration })])
	if (c.preview === "loading") return armed
	const answered = steps(armed, [
		Message.CompletedFetchPreview({ key: armed.preview.key ?? "", result: Result.succeed(PREVIEW) }),
	])
	if (c.preview === "answered") return answered
	return steps(
		answered,
		Arr.map(Rec.keys(answered.requests), (key) =>
			Message.CompletedFetchWidget({
				key,
				result: Result.fail({ title: null, message: "The warehouse timed out", kind: "runtime" }),
			}),
		),
	)
}

const modelOf = (c: TemplatesCase): Model => {
	const model = previewed(c, listed(c))
	return {
		...model,
		searchDraft: c.query ?? "",
		query: c.query ?? "",
		filter: c.filter ?? "all",
		isCreating: c.isCreating ?? false,
	}
}

describe("dashboard templates baselines", () => {
	it.each(TEMPLATES_STATES)("draws %s", async (name, c) => {
		const viewInputs = { context, isBelowLg: c.isBelowLg ?? false }
		const html = await foldkitHtml((h: HtmlBuilder<unknown>) =>
			h.submodel({ slotId: "page", model: modelOf(c), view, viewInputs, toParentMessage: (m) => m }),
		).then(Str.replaceAll(' data-starting-style=""', ""))
		await expect(html).toMatchFileSnapshot(`__parity__/templates-${name}.html`)
	})
})
