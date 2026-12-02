// Baselines: the Foldkit status page editor's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { StatusPagePublicId } from "@maple/domain/http/v2"
import { foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitDialog from "@maple/views/ui/dialog"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Result, Schema, String as Str } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import { downMonitor, httpMonitor } from "../../../page/kit/uptime/test-monitors"
import type { PageContext } from "../../../page/contract"
import { Message } from "../../../page/status-pages/editor/message"
import type { Model } from "../../../page/status-pages/editor/model"
import { init, update } from "../../../page/status-pages/editor/update"
import { view } from "../../../page/status-pages/editor/view"
import { component, statusPage, statusPageConfig } from "../../../page/status-pages/shared/test-pages"
import {
	ADMIN,
	EDITOR_INCIDENTS,
	EDITOR_NOW,
	EDITOR_ORG_KEY,
	EDITOR_STATES,
	type EditorCase,
	type EditorStep,
	customDomain,
} from "./editor-states"

const ORG = "org_parity"
const context: PageContext = { orgId: Schema.decodeSync(OrgId)(ORG), pinnedNamespace: null, timeZone: "UTC" }
const PUBLIC_ID = Schema.encodeSync(StatusPagePublicId)(statusPage().id)
const DEFAULT_COMPONENTS = [component(1), component(2), component(3)]

const steps = (model: Model, messages: ReadonlyArray<Message>) =>
	Arr.reduce(messages, model, (current, message) => update(current, message, context).model)

const pageOfCase = (c: EditorCase) => (c.page !== undefined && "ok" in c.page ? c.page.ok : statusPage())
const componentsOfCase = (c: EditorCase) =>
	c.components === undefined || c.components === "pending" || !Array.isArray(c.components)
		? DEFAULT_COMPONENTS
		: c.components

const messagesOf = (model: Model, c: EditorCase, step: EditorStep): ReadonlyArray<Message> => {
	switch (step._tag) {
		case "OpenComponent":
			return [Message.ClickedComponent({ componentId: step.id })]
		case "ComponentField":
			return [Message.ChangedComponentField({ field: step.field, value: step.value })]
		case "MoveComponent":
			return [Message.PressedMoveComponent({ componentId: step.id, offset: step.offset })]
		case "AskDeleteComponent":
			return [Message.ClickedDeleteComponent({ componentId: step.id })]
		case "OpenAdd":
			return [Message.ClickedAddComponent()]
		case "OpenIncident":
			return [Message.ClickedIncident({ incidentId: step.id })]
		case "NewIncident":
			return [Message.ClickedNewIncident({ kind: step.kind })]
		case "IncidentField":
			return [Message.ChangedIncidentField({ field: step.field, value: step.value })]
		case "ToggleIncidentComponent":
			return [Message.ToggledIncidentComponent({ componentId: step.id })]
		case "ReviewIncident":
			return [Message.SubmittedIncidentWrite()]
		case "PostUpdate":
			return [Message.ClickedPostUpdate({ incidentId: step.id, isResolving: step.isResolving })]
		case "UpdateField":
			return [Message.ChangedUpdateField({ field: step.field, value: step.value })]
		case "ReviewUpdate":
			return [Message.SubmittedUpdateWrite()]
		case "EditIncident":
			return [Message.ClickedEditIncident({ incidentId: step.id })]
		case "IncidentEditField":
			return [Message.ChangedIncidentEditField({ field: step.field, value: step.value })]
		case "AskDeleteIncident":
			return [Message.ClickedDeleteIncident({ incidentId: step.id })]
		case "Setting":
			return [Message.ChangedSetting({ field: step.field, value: step.value })]
		case "SaveSettingsFailed":
			return [
				Message.ClickedSaveSettings(),
				Message.CompletedSaveSettings({ result: Result.fail(step.failure) }),
			]
		case "PickVisibility":
			return [Message.PickedVisibility({ visibility: step.visibility })]
		case "Password":
			return [Message.ChangedPassword({ value: step.value })]
		case "CustomDomain":
			return [Message.ChangedCustomDomain({ value: step.value })]
		case "AskRemoveDomain":
			return [Message.ClickedRemoveCustomDomain()]
		case "BreakGlass":
			return [step.action === "rotate" ? Message.ClickedRotateToken() : Message.ClickedRevokeToken()]
		case "TokenIssued": {
			const issue = [
				Message.ClickedRotateToken(),
				Message.CompletedRotateToken({
					result: Result.succeed({
						id: statusPage().id,
						object: "status_page.break_glass_token",
						token: step.token,
						token_suffix: step.suffix,
					}),
				}),
			]
			const rotated = steps(model, issue)
			return [
				...issue,
				Message.CompletedFetchPage({
					key: rotated.page.key ?? "",
					result: Result.succeed({ ...pageOfCase(c), break_glass_token_suffix: step.suffix }),
				}),
			]
		}
		case "EditJson":
			return [Message.ClickedEditJson()]
		case "Json":
			return [Message.ChangedJson({ value: step.value })]
		case "AskDeletePage":
			return [Message.ClickedDeletePage()]
		case "EditBranding":
			return [Message.ClickedEditBrandingImage({ field: step.field })]
		case "PickPreset":
			return [Message.PickedThemePreset({ preset: step.preset })]
		case "ThemeColor":
			return [Message.ChangedThemeColor({ field: step.field, value: step.value })]
		case "Publish":
			return [Message.ClickedPublish()]
		case "PreviewState":
			return [Message.PickedPreviewState({ state: step.state })]
		case "PreviewWidth":
			return [Message.PickedPreviewWidth({ width: step.width })]
	}
}

const settle = (dialog: FoldkitDialog.Model): FoldkitDialog.Model =>
	dialog.isOpen ? FoldkitDialog.init(dialog.id, dialog.kind, { isOpen: true }) : dialog

/** Open dialogs drawn settled, as the kit's dialog baselines draw them (no opening transition frame). */
const settled = (model: Model): Model => ({
	...model,
	panelSheet: settle(model.panelSheet),
	discardComponentDialog: settle(model.discardComponentDialog),
	deleteComponentDialog: settle(model.deleteComponentDialog),
	composeDialog: settle(model.composeDialog),
	updateDialog: settle(model.updateDialog),
	editIncidentDialog: settle(model.editIncidentDialog),
	deleteIncidentDialog: settle(model.deleteIncidentDialog),
	brandingDialog: settle(model.brandingDialog),
	breakGlassDialog: settle(model.breakGlassDialog),
	deletePageDialog: settle(model.deletePageDialog),
	removeCustomDomainDialog: settle(model.removeCustomDomainDialog),
})

const modelOf = (c: EditorCase): Model => {
	const start = init(
		{
			_tag: "StatusPage",
			pageId: c.rawPageId ?? PUBLIC_ID,
			search: { view: c.view, section: c.section },
		},
		context,
	).model
	const components = c.components
	const entered = steps(start, [
		Message.ReadClock({ nowMs: EDITOR_NOW }),
		...(c.noOrgKey === true ? [] : [Message.ComputedOrgKey({ orgKey: EDITOR_ORG_KEY })]),
		Message.CompletedFetchSession({ orgId: ORG, grants: c.grants ?? ADMIN }),
		...(c.page === undefined
			? []
			: [
					Message.CompletedFetchPage({
						key: start.page.key ?? "",
						result: "ok" in c.page ? Result.succeed(c.page.ok) : Result.fail(c.page.failed),
					}),
				]),
		...(components === "pending"
			? []
			: [
					Message.CompletedFetchComponents({
						key: start.components.key ?? "",
						result:
							components !== undefined && "failed" in components
								? Result.fail(components.failed)
								: Result.succeed(componentsOfCase(c)),
					}),
				]),
		Message.CompletedFetchIncidents({
			key: start.incidents.key ?? "",
			result: Result.succeed(c.incidents ?? EDITOR_INCIDENTS),
		}),
		Message.CompletedFetchMonitors({
			key: start.monitors.key ?? "",
			result:
				c.monitorsFail === true
					? Result.fail(toLoadFailure(new Error("monitors down")))
					: Result.succeed([httpMonitor(), downMonitor()]),
		}),
		...(start.customDomain.key === null
			? []
			: [
					Message.CompletedFetchCustomDomain({
						key: start.customDomain.key,
						result:
							c.customDomain !== undefined && "failed" in c.customDomain
								? Result.fail(c.customDomain.failed)
								: Result.succeed(c.customDomain ?? customDomain()),
					}),
				]),
		...(start.config.key === null
			? []
			: [
					Message.CompletedFetchConfig({
						key: start.config.key,
						result:
							c.configFail === true
								? Result.fail(toLoadFailure(new Error("config down")))
								: Result.succeed(statusPageConfig(pageOfCase(c), componentsOfCase(c))),
					}),
				]),
	])
	const stepped = Arr.reduce(c.steps ?? [], entered, (model, step) =>
		steps(model, messagesOf(model, c, step)),
	)
	return settled(stepped)
}

describe("status page editor baselines", () => {
	it.each(EDITOR_STATES)("draws %s", async (name, c) => {
		const html = await foldkitHtml((h: HtmlBuilder<unknown>) =>
			h.submodel({
				slotId: "page",
				model: modelOf(c),
				view,
				viewInputs: { context },
				toParentMessage: (m) => m,
			}),
		).then(Str.replaceAll(' data-starting-style=""', ""))
		await expect(html).toMatchFileSnapshot(`__parity__/editor-${name}.html`)
	})
})
