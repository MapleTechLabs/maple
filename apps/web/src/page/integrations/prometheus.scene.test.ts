import * as Policy from "@maple/domain/policy"
import { OrgId } from "@maple/domain"
import { V2ScrapeTarget } from "@maple/domain/http/v2"
import { Result, Schema, Array as Arr } from "effect"
import { expect as expectView, given, role, scene, withViewInputs } from "foldkit/scene"
import { describe, expect, test } from "vitest"
import * as Animation from "@foldkit/ui/animation"
import { toLoadFailure } from "@maple/views/data/load-failure"
import * as Dialog from "@maple/views/ui/dialog"
import * as Field from "@maple/views/ui/field"
import { PageOutMessage, type PageContext } from "../contract"
import { Message } from "./message"
import { PrometheusMessage } from "./prometheus"
import type { Model } from "./model"
import { init, update } from "./update"
import { view as pageView } from "./view"

const orgId = Schema.decodeSync(OrgId)("org_acme")
const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }
const scrape = (message: PrometheusMessage) => Message.GotPrometheusMessage({ message })
const pageUpdate = (model: Model, message: Message) => update(model, message, context)
const view = withViewInputs(pageView, { context })()
const names = (commands: ReadonlyArray<{ readonly name: string }> | undefined) =>
	Arr.map(commands ?? [], ({ name }) => name)
const steps = (model: Model, messages: ReadonlyArray<Message>) =>
	Arr.reduce(messages, model, (current, message) => pageUpdate(current, message).model)

const target = Schema.decodeSync(V2ScrapeTarget)({
	id: "scrp_YoxMqYdzUJ1tH4BqCWxPH3",
	object: "scrape_target",
	name: "redis exporter",
	service_name: "cart-svc",
	url: "https://redis.internal:9121/metrics",
	target_type: "prometheus",
	organization: null,
	include_branches: [],
	exclude_branches: [],
	scrape_interval_seconds: 60,
	labels_json: null,
	auth_type: "none",
	has_credentials: false,
	managed_by: null,
	enabled: true,
	last_scrape_at: "2026-10-01T11:13:00.000Z",
	last_scrape_error: null,
	created_at: "2026-09-01T00:00:00.000Z",
	updated_at: "2026-09-02T00:00:00.000Z",
})

const loaded = (): Model => {
	const model = init({ search: { integration: "prometheus" } }, context).model
	return pageUpdate(
		model,
		Message.CompletedLoadScrapeTargets({
			key: model.statuses.scrapeTargets.key ?? "",
			result: Result.succeed([target]),
		}),
	).model
}

describe("prometheus scrape targets", () => {
	test("selecting a target reads its checks; a stale answer is dropped", () => {
		const selected = pageUpdate(loaded(), scrape(PrometheusMessage.ClickedTarget({ id: target.id })))
		expect(names(selected.commands)).toEqual(["FetchScrapeTargetChecks"])
		const late = pageUpdate(
			selected.model,
			scrape(PrometheusMessage.CompletedFetchChecks({ key: "old", result: Result.succeed([]) })),
		)
		expect(late.model.prometheusCard.checks).toEqual(selected.model.prometheusCard.checks)
	})

	test("the form validates and saves once, then selects and probes the new target", () => {
		const opened = loaded()
		expect(names(pageUpdate(opened, scrape(PrometheusMessage.SubmittedTargetForm())).commands)).toEqual(
			[],
		)
		const filled = steps(opened, [
			scrape(
				PrometheusMessage.GotFormFieldMessage({
					field: "name",
					message: Field.Message.ChangedValue({ value: "node" }),
				}),
			),
			scrape(
				PrometheusMessage.GotFormFieldMessage({
					field: "url",
					message: Field.Message.ChangedValue({ value: "https://n/metrics" }),
				}),
			),
		])
		const saving = pageUpdate(filled, scrape(PrometheusMessage.SubmittedTargetForm()))
		expect(names(saving.commands)).toEqual(["SaveScrapeTarget"])
		expect(
			names(pageUpdate(saving.model, scrape(PrometheusMessage.SubmittedTargetForm())).commands),
		).toEqual([])
		const saved = pageUpdate(
			saving.model,
			scrape(PrometheusMessage.CompletedSave({ isEdit: false, id: target.id, failure: null })),
		)
		expect(saved.model.prometheusCard.selectedId).toBe(target.id)
		expect(names(saved.commands)).toContain("ProbeScrapeTarget")
		expect(saved.outMessage).toEqual(
			PageOutMessage.RequestedToast({
				type: "success",
				title: "Scrape target created",
				description: "",
			}),
		)
	})

	test("an out-of-range interval keeps the form invalid", () => {
		const opened = loaded()
		const invalid = steps(opened, [
			scrape(
				PrometheusMessage.GotFormFieldMessage({
					field: "name",
					message: Field.Message.ChangedValue({ value: "x" }),
				}),
			),
			scrape(
				PrometheusMessage.GotFormFieldMessage({
					field: "url",
					message: Field.Message.ChangedValue({ value: "https://x" }),
				}),
			),
			scrape(
				PrometheusMessage.GotFormFieldMessage({
					field: "interval",
					message: Field.Message.ChangedValue({ value: "2" }),
				}),
			),
		])
		expect(names(pageUpdate(invalid, scrape(PrometheusMessage.SubmittedTargetForm())).commands)).toEqual(
			[],
		)
	})

	test("a failed probe toasts and stops spinning", () => {
		const probing = pageUpdate(loaded(), scrape(PrometheusMessage.ClickedProbe({ id: target.id })))
		expect(names(probing.commands)).toEqual(["ProbeScrapeTarget"])
		const failed = pageUpdate(
			probing.model,
			scrape(
				PrometheusMessage.CompletedProbe({
					id: target.id,
					failure: toLoadFailure("x"),
					success: false,
					error: null,
				}),
			),
		)
		expect(failed.model.prometheusCard.probing).toEqual([])
		scene(
			{ update: pageUpdate, view },
			given(failed.model),
			expectView(role("button", { name: "Sync now" })).toBeEnabled(),
			expectView(role("link", { name: "Add another target" })).toExist(),
		)
	})

	test("probing, pausing and deleting a target follow scrape_targets:manage, not integrations:manage", () => {
		const as = (grants: ReadonlyArray<Policy.Permission>) =>
			pageUpdate(loaded(), Message.CompletedLoadSession({ grants, hasDataSources: false })).model
		scene(
			{ update: pageUpdate, view },
			given(as(["telemetry:read", "integrations:manage"])),
			expectView(role("button", { name: "Sync now" })).toBeDisabled(),
			expectView(role("group", { name: Policy.denialFor("scrape_targets:manage").message })).toExist(),
		)
		scene(
			{ update: pageUpdate, view },
			given(as(["telemetry:read", "scrape_targets:manage"])),
			expectView(role("button", { name: "Sync now" })).toBeEnabled(),
		)
	})
})

describe("prometheus delete dialog while the delete is out", () => {
	const deleteDialogMessage = (message: Dialog.Message) =>
		scrape(PrometheusMessage.GotTargetDeleteDialogMessage({ message }))

	test("confirming before the open transition settles still opens the dialog; Escape waits for the delete", () => {
		const pending = steps(loaded(), [
			scrape(PrometheusMessage.ClickedDeleteTarget({ id: target.id })),
			scrape(PrometheusMessage.ConfirmedTargetDelete()),
		])
		expect(pending.prometheusCard.isDeleting).toBe(true)
		expect(pending.prometheusCard.deleteDialog.animation.transitionState).toBe("EnterStart")
		const painted = pageUpdate(
			pending,
			deleteDialogMessage(
				Dialog.Message.GotAnimationMessage({
					message: Animation.Message.CompletedWaitForPaint({
						generation: pending.prometheusCard.deleteDialog.animation.transitionGeneration,
					}),
				}),
			),
		).model
		expect(painted.prometheusCard.deleteDialog.animation.transitionState).toBe("EnterAnimating")
		const escaped = pageUpdate(painted, deleteDialogMessage(Dialog.Message.PressedEscape())).model
		expect(escaped.prometheusCard.deleteDialog.isOpen).toBe(true)
		expect(escaped.prometheusCard.isDeleting).toBe(true)
	})
})
