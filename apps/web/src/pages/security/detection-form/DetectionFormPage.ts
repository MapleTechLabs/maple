/** `/security/detections/new` (Effect UI): the editor of one audit log detection, new or (`?detectionId=`) existing. */
import { AlertDestinationId, AlertRuleId, type AuditDetection } from "@maple/domain/http"
import { Command, Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { failureMessage, LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Equal, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { detectionsHref, isForbidden } from "../kit/detection-format"
import { templateOf } from "../kit/detection-templates"
import { SecurityDetectionNewSearch } from "../../../route/search"
import { appRequestsLayer, Navigate } from "../../../app-requests"
import { confirmUnsavedEdits, reportBreadcrumbs } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { FormActionBar, FormCard, FormScrollArea, ManagersOnlyPage } from "../../../kit/FormSection"
import { pickedDestination } from "../../../kit/PickList"
import { ResourceNotFound } from "../../../kit/ResourceNotFound"
import { AlertDestinationRows } from "../../../queries/alerts"
import { ListDetections } from "../../../queries/security-detections"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { auditAccessOf } from "../audit-log/derive"
import { detectionFormCrumbs } from "../sources"
import {
	detectionIn,
	formFromDetection,
	formFromSearch,
	formIssues,
	wirePayload,
	withoutTemplate,
	withTemplate,
} from "./derive"
import { Form } from "./form"
import { DetectionFormMessage as Msg, RetryDetectionForm, SaveDetection } from "./messages"
import {
	ConditionSection,
	EnabledSection,
	FORM_WIDTH,
	type H,
	MatchesSection,
	NameSection,
	NotifySection,
	SeveritySection,
	TemplateSection,
} from "./view"

export const DetectionFormProps = nativePageProps({ search: SecurityDetectionNewSearch })
type DetectionFormProps = typeof DetectionFormProps.Type

export const DetectionFormModel = Schema.Struct({
	/** The form once edited; until then it reads from the route or the edited detection. */
	form: Schema.NullOr(Form),
	/** The ready-made detection last picked in "Start from"; `null` is the route's, `""` none. */
	templateId: Schema.NullOr(Schema.String),
	isSaving: Schema.Boolean,
	/** The last save's failure, shown above the action bar in the server's words. */
	saveFailure: Schema.NullOr(LoadFailure),
})
export type DetectionFormModel = typeof DetectionFormModel.Type

const decodeRuleId = Schema.decodeUnknownOption(AlertRuleId)
const decodeDestinationId = Schema.decodeUnknownOption(AlertDestinationId)

/** The detection being edited; `null` creates (or the URL names something that is not an id). */
const editingIdOf = (props: DetectionFormProps): AlertRuleId | null =>
	props.search.detectionId === undefined ? null : Option.getOrNull(decodeRuleId(props.search.detectionId))

const DetectionFormDef = Html.component({
	name: "SecurityDetectionFormPage",
	props: DetectionFormProps,
	model: DetectionFormModel,
	message: Msg,
	queries: {
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
		// There is no read of one detection: the org's list holds at most 50.
		existing: {
			query: ListDetections,
			args: ({ props, queries }) =>
				editingIdOf(props) !== null &&
				auditAccessOf(props.context.requiresSession, queries.grants) === "ask"
					? { orgId: props.context.orgId }
					: undefined,
		},
		// The org's alert destinations, live: the same rows the SLO and budget editors pick from.
		destinations: { query: AlertDestinationRows, args: ({ props }) => ({ orgId: props.context.orgId }) },
	},
})

type Impl = Parameters<typeof DetectionFormDef.make>[0]
type Queries = Parameters<Parameters<typeof DetectionFormDef.view>[0]>[0]["queries"]
type State = Readonly<{ model: DetectionFormModel; props: DetectionFormProps; queries: Queries }>

const existingOf = ({ props, queries }: Pick<State, "props" | "queries">): Option.Option<AuditDetection> =>
	AsyncResult.isSuccess(queries.existing)
		? detectionIn(queries.existing.value, editingIdOf(props))
		: Option.none()

/** The URL names a detection that is not an id, or that the org's list does not hold. */
const isMissingOf = ({ props, queries }: Pick<State, "props" | "queries">): boolean =>
	(props.search.detectionId !== undefined && editingIdOf(props) === null) ||
	(editingIdOf(props) !== null &&
		AsyncResult.isSuccess(queries.existing) &&
		Option.isNone(existingOf({ props, queries })))

/** The form as it stands: edited, else the edited detection's once it loads, else the route's. */
const currentForm = (state: State): Form =>
	state.model.form ??
	Option.match(existingOf(state), {
		onNone: () => formFromSearch(state.props.search),
		onSome: formFromDetection,
	})

/** The form differs from the one it opened with. */
const isDirty = (state: State): boolean =>
	state.model.form !== null &&
	!Equal.equals(state.model.form, currentForm({ ...state, model: { ...state.model, form: null } }))

const templateIdOf = ({ model, props }: Pick<State, "model" | "props">): string =>
	model.templateId ??
	Option.match(templateOf(props.search.template), { onNone: () => "", onSome: (template) => template.id })

// A change answers the server's last refusal: its message is about the form as it was.
const withForm = (state: State, patch: Partial<Form>): Partial<DetectionFormModel> => ({
	form: { ...currentForm(state), ...patch },
	saveFailure: null,
})

const update: Impl["update"] = {
	ClickedRetry: ($) => $.run(RetryDetectionForm.make({})),
	PickedTemplate: ($, { id }) =>
		Option.match(templateOf(id), {
			// Back to a blank detection only from a template: nothing typed by hand is wiped.
			onNone: () =>
				$.evolve({
					templateId: "",
					form: templateIdOf($) === "" ? currentForm($) : withoutTemplate(currentForm($)),
					saveFailure: null,
				}),
			onSome: (template) =>
				$.evolve({
					templateId: template.id,
					form: withTemplate(currentForm($), template),
					saveFailure: null,
				}),
		}),
	ChangedText: ($, { field, value }) => $.evolve(withForm($, { [field]: value })),
	ChangedSelect: ($, { field, value }) => $.evolve(withForm($, { [field]: value })),
	PickedSeverity: ($, { severity }) => $.evolve(withForm($, { severity })),
	ToggledEnabled: ($) => $.evolve(withForm($, { enabled: !currentForm($).enabled })),
	RemovedDestination: ($, { id }) =>
		$.evolve(
			withForm($, {
				destinationIds: Arr.filter(currentForm($).destinationIds, (existing) => existing !== id),
			}),
		),
	PickedDestination: ($, { id }) => {
		const ids = currentForm($).destinationIds
		const rows = AsyncResult.isSuccess($.queries.destinations) ? $.queries.destinations.value : null
		return Option.match(Option.flatMap(pickedDestination(id, rows, ids), decodeDestinationId), {
			onNone: () => $.model,
			onSome: (picked) => $.evolve(withForm($, { destinationIds: [...ids, picked] })),
		})
	},
	ClickedSave: ($) => {
		const form = currentForm($)
		return $.model.isSaving || isMissingOf($) || formIssues(form).length > 0
			? $.model
			: $.evolve({ form, isSaving: true, saveFailure: null }).run(
					SaveDetection.make({ editingId: editingIdOf($.props), payload: wirePayload(form) }).pipe(
						Command.match({
							onSuccess: () => Msg.SucceededSave(),
							onFailure: (failure) => Msg.FailedSave({ failure }),
						}),
					),
				)
	},
	// The list reads again on arrival.
	SucceededSave: ($) =>
		$.evolve({ isSaving: false }).run(
			Navigate.make({
				url: detectionsHref(),
				isReplace: true,
				toast: {
					type: "success",
					title: editingIdOf($.props) === null ? "Detection created" : "Changes saved",
					description: "",
				},
			}),
		),
	// Inline above the action bar, in the server's words: a taken name, the cap.
	FailedSave: ($, { failure }) => $.evolve({ isSaving: false, saveFailure: failure }),
}

const BACK = { href: detectionsHref(), label: "Back to detections" }
const DESCRIPTION = "Opens an alert incident when enough matching audit events arrive within a window."

const ActionBar = (h: H, model: DetectionFormModel, form: Form, isNew: boolean) => {
	const issues = formIssues(form)
	return FormActionBar(h, {
		issues,
		widthClass: FORM_WIDTH,
		notice:
			model.saveFailure === null
				? null
				: Alert(h, { variant: "crit", size: "sm", className: `mb-3 ${FORM_WIDTH}` }).children(
						Icon(h, "CircleXmarkIcon"),
						AlertTitle(h).children("Couldn't save the detection"),
						AlertDescription(h).children(failureMessage(model.saveFailure)),
					),
		actions: [
			LinkButton(h, { variant: "outline", href: detectionsHref() }, ["Cancel"]),
			Button(h, { isDisabled: issues.length > 0, isLoading: model.isSaving }, [
				isNew ? "Create detection" : "Save changes",
			]).on("click", Msg.ClickedSave()),
		],
	})
}

const failureOf = (existing: Queries["existing"]): LoadFailure | null =>
	AsyncResult.matchWithError(existing, {
		onInitial: () => null,
		onSuccess: () => null,
		onError: (failure): LoadFailure | null => failure,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
	})

const view: Impl["view"] = (h, model) => {
	const state: State = { model, props: h.props, queries: h.queries }
	const isEdit = editingIdOf(h.props) !== null
	const isMissing = isMissingOf(state)
	const header = {
		// An id that is not one is still a link to a detection, not the start of a new one.
		title: isEdit || isMissing ? "Edit detection" : "New detection",
		description: DESCRIPTION,
	}
	const loading = () =>
		DashboardPage(h, header, [
			Skeleton(h, { className: "h-24 w-full" }),
			Skeleton(h, { className: "h-80 w-full" }),
		])
	const access = auditAccessOf(h.props.context.requiresSession, h.queries.grants)
	if (access === "unknown") return loading()
	const existingFailure = isEdit ? failureOf(h.queries.existing) : null
	// The session, or the API when the session could not say, refused the viewer.
	if (
		access === "denied" ||
		(model.saveFailure !== null && isForbidden(model.saveFailure)) ||
		(existingFailure !== null && isForbidden(existingFailure))
	)
		return ManagersOnlyPage(h, { header, permission: "audit_log:read", back: BACK })
	if (isMissing)
		return DashboardPage(h, header, [
			ResourceNotFound(h, {
				title: "Detection not found",
				description: "It may have been deleted. The list shows the ones the organization has now.",
				back: BACK,
			}),
		])
	if (existingFailure !== null)
		return DashboardPage(h, header, [
			ErrorState(h, {
				failure: existingFailure,
				title: "Couldn't load the detection",
				onRetry: Msg.ClickedRetry(),
			}),
		])
	if (isEdit && !AsyncResult.isSuccess(h.queries.existing)) return loading()
	const form = currentForm(state)
	const destinations = AsyncResult.isSuccess(h.queries.destinations) ? h.queries.destinations.value : null
	return DashboardPage(h, { ...header, fill: true }, [
		FormScrollArea(h, [
			FormCard(
				h,
				[
					...(isEdit ? [] : [TemplateSection(h, templateIdOf(state))]),
					NameSection(h, form),
					MatchesSection(h, form),
					ConditionSection(h, form),
					SeveritySection(h, form),
					NotifySection(h, form, destinations, model.isSaving),
					EnabledSection(h, form),
				],
				FORM_WIDTH,
			),
		]),
		ActionBar(h, model, form, !isEdit),
	])
}

/** The editor entered with `seed` over its entry Model, as if those messages had already arrived. */
export const seededDetectionFormPage = (seed: Partial<DetectionFormModel> = {}) =>
	DetectionFormDef.make({
		init: ($) => $.set({ form: null, templateId: null, isSaving: false, saveFailure: null, ...seed }),
		update,
		subscriptions: ($) => [
			reportBreadcrumbs(detectionFormCrumbs()),
			confirmUnsavedEdits(
				!$.model.isSaving && isDirty($),
				"This detection has changes you have not saved. Leave without saving them?",
			),
		],
		view,
	})

export const DetectionFormPageNoDeps = seededDetectionFormPage()

/** The editor with its reads and its save. */
export const DetectionFormPage = DetectionFormPageNoDeps.pipe(
	Component.provide([
		ReadSessionGrants.layer,
		ListDetections.layer,
		AlertDestinationRows.layer,
		RetryDetectionForm.layer,
		SaveDetection.layer,
		...appRequestsLayer,
	]),
)
