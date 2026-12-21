// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Settings > Automation's "Error tracking notifications": org-wide notification policy
 * with deployment-environment routing rules and fallback default destinations.
 */
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import {
	type AlertDestinationDocument,
	AlertSeverity,
	ErrorNotificationPolicyDocument,
	ErrorNotificationPolicyUpsertRequest,
	MAX_ERROR_NOTIFICATION_ENV_ROUTES,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Alert, AlertTitle } from "@maple/views/kit/Alert"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Field, FieldError, FieldInput, FieldLabel, type FieldState } from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Panel } from "@maple/views/kit/Panel"
import { MultiSegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { SelectControl, selectControlId, selectOption } from "@maple/views/kit/SelectControl"
import { SettingRow } from "@maple/views/kit/SettingRow"
import { Skeleton, SkeletonBlock, SkeletonSlowNote } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Effect, Option, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { routingTabHref } from "../../alerts/model/shared/escalation-chains"
import { providerOf } from "../../alerts/model/shared/providers"
import { docsUrl } from "../../../kit/docs"
import { GatedControl } from "../../../kit/GatedControl"
import { ProviderLogo } from "../../../kit/ProviderLogo"
import { AdminOnlyNote, SettingsSection } from "../../../kit/SettingsSection"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import { ShowToast } from "../../../app-requests"
import {
	ErrorNotificationPolicyTag,
	EscalationDestinationsTag,
	ReadErrorNotificationPolicy,
	ReadEscalationDestinations,
} from "../../../queries/settings-automation"
import {
	draftOfNotificationPolicy,
	type EnvironmentRouteDraft,
	ErrorNotificationDraft,
	nextRouteId,
	type ScopeFieldKey,
	validateNotificationDraft,
} from "./error-notification-draft"

export const ErrorNotificationsProps = Schema.Struct({
	orgId: Schema.String,
	grants: Schema.Array(Policy.PermissionName),
	isKnownMember: Schema.Boolean,
})
export type ErrorNotificationsProps = typeof ErrorNotificationsProps.Type

export const ErrorNotificationsModel = Schema.Struct({
	edits: Schema.NullOr(ErrorNotificationDraft),
	isSaving: Schema.Boolean,
	validationError: Schema.NullOr(Schema.String),
	validationRouteId: Schema.NullOr(Schema.String),
	validationField: Schema.NullOr(Schema.String),
	brokenLogos: Schema.Array(Schema.String),
})
export type ErrorNotificationsModel = typeof ErrorNotificationsModel.Type

export const ERROR_NOTIFICATIONS_ENTRY: ErrorNotificationsModel = {
	edits: null,
	isSaving: false,
	validationError: null,
	validationRouteId: null,
	validationField: null,
	brokenLogos: [],
}

export const ErrorNotificationsMessage = UiSchema.TaggedEnum({
	FailedLoadProviderLogo: { type: Schema.String },
	ClickedRetry: {},
	ToggledEnabled: {},
	ToggledFirstSeen: {},
	ToggledRegression: {},
	ToggledResolve: {},
	ChangedMinOccurrenceCount: { value: Schema.String },
	ChangedSeverity: { value: Schema.String },
	ChangedEnvironments: { value: Schema.String },
	ChangedExcludeEnvironments: { value: Schema.String },
	ChangedServiceNames: { value: Schema.String },
	ChangedExcludeServiceNames: { value: Schema.String },
	ToggledDefaultDestination: { destinationId: Schema.String },
	ClickedClearDefaultDestinations: {},
	ClickedAddRoute: {},
	ClickedRemoveRoute: { id: Schema.String },
	ChangedRouteEnvironments: { id: Schema.String, value: Schema.String },
	ToggledRouteDestination: { id: Schema.String, destinationId: Schema.String },
	ClickedSave: {},
	Saved: { policy: ErrorNotificationPolicyDocument },
	FailedSave: { error: Schema.String },
})
export type ErrorNotificationsMessage = typeof ErrorNotificationsMessage.Type
const Msg = ErrorNotificationsMessage

export class SaveErrorNotificationPolicy extends Command.Service<SaveErrorNotificationPolicy>()(
	"automation/SaveErrorNotificationPolicy",
	{
		args: { orgId: Schema.String, request: ErrorNotificationPolicyUpsertRequest },
		success: Msg,
		writes: (success, { orgId }) =>
			success._tag === "Saved" ? [ReadErrorNotificationPolicy.set({ orgId }, success.policy)] : [],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ request }) =>
					client.errors.upsertNotificationPolicy({ payload: request }).pipe(
						Effect.match({
							onSuccess: (policy) => Msg.Saved({ policy }),
							onFailure: (error) => Msg.FailedSave({ error: toLoadFailure(error).message }),
						}),
					),
		),
	)
}

export class RefreshErrorNotificationPolicy extends Command.Service<RefreshErrorNotificationPolicy>()(
	"automation/RefreshErrorNotificationPolicy",
	{
		invalidates: () => [ErrorNotificationPolicyTag, EscalationDestinationsTag],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const ErrorNotificationsDef = Html.component({
	name: "ErrorNotifications",
	props: ErrorNotificationsProps,
	model: ErrorNotificationsModel,
	message: ErrorNotificationsMessage,
	queries: {
		policy: { query: ReadErrorNotificationPolicy, args: ({ props }) => ({ orgId: props.orgId }) },
		destinations: { query: ReadEscalationDestinations, args: ({ props }) => ({ orgId: props.orgId }) },
	},
})

type Impl = Parameters<typeof ErrorNotificationsDef.make>[0]
type Update = Extract<Impl["update"], { readonly ToggledEnabled: unknown }>
type Step = Parameters<Update["ToggledEnabled"]>[0]

const canManageOf = (props: Pick<ErrorNotificationsProps, "grants">): boolean =>
	Policy.can(props.grants, "error_policy:manage")

const storedDraftOf = (queries: Step["queries"]): ErrorNotificationDraft | null =>
	Option.getOrNull(Option.map(AsyncResult.value(queries.policy), draftOfNotificationPolicy))

const draftOf = ($: { readonly model: ErrorNotificationsModel; readonly queries: Step["queries"] }) =>
	$.model.edits ?? storedDraftOf($.queries)

const edit = ($: Step, change: (draft: ErrorNotificationDraft) => ErrorNotificationDraft) => {
	const draft = draftOf($)
	return draft === null || !canManageOf($.props) || $.model.isSaving
		? $.model
		: $.evolve({
				edits: change(draft),
				validationError: null,
				validationRouteId: null,
				validationField: null,
			})
}

const toggleId = (ids: ReadonlyArray<string>, id: string): ReadonlyArray<string> =>
	ids.includes(id) ? Arr.filter(ids, (existing) => existing !== id) : [...ids, id]

const markScopeDirty = (
	dirty: ReadonlyArray<ScopeFieldKey>,
	field: ScopeFieldKey,
): ReadonlyArray<ScopeFieldKey> => (dirty.includes(field) ? dirty : [...dirty, field])

const editRoute =
	(id: string, change: (route: EnvironmentRouteDraft) => EnvironmentRouteDraft) =>
	(draft: ErrorNotificationDraft): ErrorNotificationDraft => ({
		...draft,
		environmentRoutes: Arr.map(draft.environmentRoutes, (route) =>
			route.id === id ? change(route) : route,
		),
	})

const asSeverity = Schema.decodeUnknownOption(AlertSeverity)

const update: Update = {
	FailedLoadProviderLogo: ($, { type }) =>
		$.model.brokenLogos.includes(type)
			? $.model
			: $.evolve({ brokenLogos: [...$.model.brokenLogos, type] }),
	ClickedRetry: ($) => $.run(RefreshErrorNotificationPolicy.make({})),
	ToggledEnabled: ($) => edit($, (draft) => ({ ...draft, enabled: !draft.enabled })),
	ToggledFirstSeen: ($) => edit($, (draft) => ({ ...draft, notifyOnFirstSeen: !draft.notifyOnFirstSeen })),
	ToggledRegression: ($) =>
		edit($, (draft) => ({ ...draft, notifyOnRegression: !draft.notifyOnRegression })),
	ToggledResolve: ($) => edit($, (draft) => ({ ...draft, notifyOnResolve: !draft.notifyOnResolve })),
	ChangedMinOccurrenceCount: ($, { value }) =>
		edit($, (draft) => ({ ...draft, minOccurrenceCountText: value })),
	ChangedSeverity: ($, { value }) =>
		Option.match(asSeverity(value), {
			onNone: () => $.model,
			onSome: (severity) => edit($, (draft) => ({ ...draft, severity })),
		}),
	ChangedEnvironments: ($, { value }) =>
		edit($, (draft) => ({
			...draft,
			environmentsText: value,
			dirtyScopeFields: markScopeDirty(draft.dirtyScopeFields, "environments"),
		})),
	ChangedExcludeEnvironments: ($, { value }) =>
		edit($, (draft) => ({
			...draft,
			excludeEnvironmentsText: value,
			dirtyScopeFields: markScopeDirty(draft.dirtyScopeFields, "excludeEnvironments"),
		})),
	ChangedServiceNames: ($, { value }) =>
		edit($, (draft) => ({
			...draft,
			serviceNamesText: value,
			dirtyScopeFields: markScopeDirty(draft.dirtyScopeFields, "serviceNames"),
		})),
	ChangedExcludeServiceNames: ($, { value }) =>
		edit($, (draft) => ({
			...draft,
			excludeServiceNamesText: value,
			dirtyScopeFields: markScopeDirty(draft.dirtyScopeFields, "excludeServiceNames"),
		})),
	ToggledDefaultDestination: ($, { destinationId }) =>
		edit($, (draft) => ({ ...draft, destinationIds: toggleId(draft.destinationIds, destinationId) })),
	ClickedClearDefaultDestinations: ($) => edit($, (draft) => ({ ...draft, destinationIds: [] })),
	ClickedAddRoute: ($) =>
		edit($, (draft) =>
			draft.environmentRoutes.length >= MAX_ERROR_NOTIFICATION_ENV_ROUTES
				? draft
				: {
						...draft,
						environmentRoutes: [
							...draft.environmentRoutes,
							{
								id: nextRouteId(draft.environmentRoutes),
								environmentsText: "",
								destinationIds: [],
							},
						],
					},
		),
	ClickedRemoveRoute: ($, { id }) =>
		edit($, (draft) => ({
			...draft,
			environmentRoutes: Arr.filter(draft.environmentRoutes, (route) => route.id !== id),
		})),
	ChangedRouteEnvironments: ($, { id, value }) =>
		edit(
			$,
			editRoute(id, (route) => ({ ...route, environmentsText: value })),
		),
	ToggledRouteDestination: ($, { id, destinationId }) =>
		edit(
			$,
			editRoute(id, (route) => ({
				...route,
				destinationIds: toggleId(route.destinationIds, destinationId),
			})),
		),
	ClickedSave: ($) => {
		const draft = draftOf($)
		if (draft === null || $.model.isSaving || !canManageOf($.props)) return $.model
		const validated = validateNotificationDraft(draft)
		if (validated._tag === "Invalid") {
			return $.evolve({
				validationError: validated.message,
				validationRouteId: validated.routeId ?? null,
				validationField: validated.field ?? null,
			})
		}
		return $.evolve({
			isSaving: true,
			validationError: null,
			validationRouteId: null,
			validationField: null,
		}).run(SaveErrorNotificationPolicy.make({ orgId: $.props.orgId, request: validated.request }))
	},
	Saved: ($) =>
		$.evolve({
			isSaving: false,
			edits: null,
			validationError: null,
			validationRouteId: null,
			validationField: null,
		}).run(
			ShowToast.make({ type: "success", title: "Error notification policy saved", description: "" }),
		),
	FailedSave: ($, { error }) =>
		$.evolve({ isSaving: false }).run(
			ShowToast.make({
				type: "error",
				title: "Couldn't save error notification policy",
				description: error,
			}),
		),
}

type H = Html.H<ErrorNotificationsMessage>

const IDLE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
}

const destinationOptions = (
	h: H,
	model: ErrorNotificationsModel,
	destinations: ReadonlyArray<AlertDestinationDocument>,
) =>
	Arr.map(destinations, (destination) => ({
		value: destination.id,
		ariaLabel: `${destination.name} (${providerOf(destination.type).label})`,
		icon: ProviderLogo(h, {
			type: destination.type,
			size: 24,
			isBare: true,
			isLogoBroken: model.brokenLogos.includes(destination.type),
			onLogoError: Msg.FailedLoadProviderLogo({ type: destination.type }),
		}),
		label: HStack(h, { gap: "2", as: "span" }).children(
			Typography(h, { weight: "medium" }).children(destination.name),
			Typography(h, { size: "xs", tone: "muted" }).children(providerOf(destination.type).label),
		),
	}))

const EnvironmentRouteCard = (
	h: H,
	model: ErrorNotificationsModel,
	route: EnvironmentRouteDraft,
	destinations: ReadonlyArray<AlertDestinationDocument>,
	isLocked: boolean,
) => {
	const ids = {
		control: `error-notif-route-${route.id}-envs`,
		label: `error-notif-route-${route.id}-envs-label`,
		error: `error-notif-route-${route.id}-envs-error`,
	}
	const routeError = model.validationRouteId === route.id ? model.validationError : null
	const state = { ...IDLE, isFilled: route.environmentsText !== "", isInvalid: routeError !== null }
	return Panel(h, { padded: "sm", className: "gap-3" })
		.key(route.id)
		.children(
			HStack(h, { gap: "2", align: "end", justify: "between" }).children(
				Field(h, { state, className: "flex-1" }).children(
					FieldLabel(h, { ids, state }).children("Deployment environments"),
					FieldInput(h, { ids, state, isDisabled: isLocked })
						.attrs({
							placeholder: "qa or uat, prod",
							spellcheck: "false",
						})
						.value(route.environmentsText)
						.on("input", ({ value }) => Msg.ChangedRouteEnvironments({ id: route.id, value })),
					routeError !== null && FieldError(h, { ids, state }).children(routeError),
				),
				IconButton(
					h,
					{
						label: `Remove environment route ${Str.trim(route.environmentsText) || "new route"}`,
						size: "icon-sm",
						isDisabled: isLocked,
					},
					[Icon(h, "TrashIcon")],
				).on("click", Msg.ClickedRemoveRoute({ id: route.id })),
			),
			destinations.length > 0 &&
				MultiSegmentedSelect(h, {
					options: destinationOptions(h, model, destinations),
					value: route.destinationIds,
					onToggle: (destinationId) => Msg.ToggledRouteDestination({ id: route.id, destinationId }),
					isDisabled: isLocked,
					ariaLabel: `Destinations for ${Str.trim(route.environmentsText) || "new route"}`,
					size: "sm",
				}),
			destinations.length === 0 &&
				route.destinationIds.length > 0 &&
				Typography(h, { size: "xs", tone: "muted" }).children(
					`${route.destinationIds.length} saved ${route.destinationIds.length === 1 ? "destination" : "destinations"} unavailable — remove this route or add a destination.`,
				),
			route.destinationIds.length === 0 &&
				Typography(h, { size: "xs", tone: "muted" }).children(
					"No destinations selected — notifications for matching environments will fall back to default destinations.",
				),
		)
}

const DestinationsSection = (
	h: H,
	model: ErrorNotificationsModel,
	props: ErrorNotificationsProps,
	draft: ErrorNotificationDraft,
	destinations: ReadonlyArray<AlertDestinationDocument> | null,
	destinationsFailure: LoadFailure | null,
) => {
	const isLocked = !canManageOf(props) || model.isSaving
	if (destinations === null) {
		if (destinationsFailure !== null) {
			return ErrorState(h, {
				failure: destinationsFailure,
				title: "Couldn't load alert destinations",
				variant: "row",
				onRetry: Msg.ClickedRetry(),
			})
		}
		return h.div
			.class("space-y-2")
			.children(Skeleton(h, { className: "h-24 w-full" }), SkeletonSlowNote(h))
	}
	const noDestinationsPrompt = h.div
		.class("space-y-3 border-t border-border-subtle pt-3")
		.children(
			Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
				"Add a Slack, email, or webhook destination first to receive Error Tracking notifications.",
			),
			HStack(h, { wrap: true, className: "gap-x-4 gap-y-2" }).children(
				LinkButton(h, { size: "sm", variant: "outline", href: routingTabHref() }, [
					"Add a destination",
				]),
				DocsLink(h, docsUrl("destinations")),
			),
		)
	const hasRoutes = draft.environmentRoutes.length > 0
	if (destinations.length === 0 && draft.destinationIds.length === 0 && !hasRoutes) {
		return noDestinationsPrompt
	}
	return VStack(h, { gap: "4", className: "border-t border-border-subtle pt-3" }).children(
		destinations.length === 0
			? VStack(h, { gap: "3" }).children(
					draft.destinationIds.length > 0 &&
						HStack(h, { gap: "2", justify: "between", align: "center", wrap: true }).children(
							Typography(h, { size: "xs", tone: "muted" }).children(
								`${draft.destinationIds.length} saved default ${draft.destinationIds.length === 1 ? "destination" : "destinations"} unavailable.`,
							),
							GatedControl(h, props, "error_policy:manage", (isGated) =>
								Button(
									h,
									{
										size: "sm",
										variant: "outline",
										isDisabled: isGated || model.isSaving,
									},
									["Clear saved defaults"],
								).on("click", Msg.ClickedClearDefaultDestinations()),
							),
						),
					noDestinationsPrompt,
				)
			: VStack(h, { gap: "2" }).children(
					Typography(h, { size: "sm", weight: "medium" }).children(
						hasRoutes ? "Default destinations (fallback)" : "Destinations",
					),
					Typography(h, { size: "xs", tone: "muted" }).children(
						hasRoutes
							? "Used when an occurrence has no deployment environment or doesn't match any environment route below."
							: "All enabled Error Tracking notifications deliver to these destinations. Add environment routes below to route by deployment environment.",
					),
					MultiSegmentedSelect(h, {
						options: destinationOptions(h, model, destinations),
						value: draft.destinationIds,
						onToggle: (destinationId) => Msg.ToggledDefaultDestination({ destinationId }),
						isDisabled: isLocked,
						ariaLabel: "Default error notification destinations",
						size: "sm",
					}),
				),
		(destinations.length > 0 || hasRoutes) &&
			VStack(h, { gap: "2", className: "border-t border-border-subtle pt-3" }).children(
				HStack(h, { gap: "2", justify: "between", wrap: true }).children(
					VStack(h, { gap: "0.5" }).children(
						Typography(h, { size: "sm", weight: "medium" }).children("Environment routing rules"),
						Typography(h, { size: "xs", tone: "muted" }).children(
							"Route notifications by triggering deployment.environment (case-insensitive, comma-separated). Slack titles include [ENV] automatically.",
						),
					),
					destinations.length > 0 &&
						GatedControl(h, props, "error_policy:manage", (isGated) =>
							Button(
								h,
								{
									size: "sm",
									variant: "outline",
									className: "gap-1",
									isDisabled:
										isGated ||
										model.isSaving ||
										draft.environmentRoutes.length >= MAX_ERROR_NOTIFICATION_ENV_ROUTES,
								},
								[Icon(h, "PlusIcon"), "Add environment route"],
							).on("click", Msg.ClickedAddRoute()),
						),
				),
				...Arr.map(draft.environmentRoutes, (route) =>
					EnvironmentRouteCard(h, model, route, destinations, isLocked),
				),
			),
	)
}

const ScopePatternField = (
	h: H,
	model: ErrorNotificationsModel,
	input: {
		readonly field: ScopeFieldKey
		readonly id: string
		readonly label: string
		readonly placeholder: string
		readonly value: string
		readonly isLocked: boolean
		readonly onInput: (value: string) => ErrorNotificationsMessage
	},
) => {
	const ids = {
		control: input.id,
		label: `${input.id}-label`,
		error: `${input.id}-error`,
	}
	const fieldError = model.validationField === input.field ? model.validationError : null
	const state = { ...IDLE, isFilled: input.value !== "", isInvalid: fieldError !== null }
	return Field(h, { state }).children(
		FieldLabel(h, { ids, state }).children(input.label),
		FieldInput(h, { ids, state, isDisabled: input.isLocked })
			.attrs({ placeholder: input.placeholder, spellcheck: "false" })
			.value(input.value)
			.on("input", ({ value }) => input.onInput(value)),
		fieldError !== null && FieldError(h, { ids, state }).children(fieldError),
	)
}

const ScopeSection = (
	h: H,
	model: ErrorNotificationsModel,
	draft: ErrorNotificationDraft,
	isLocked: boolean,
) =>
	VStack(h, { gap: "3", className: "border-t border-border-subtle pt-3" }).children(
		VStack(h, { gap: "0.5" }).children(
			Typography(h, { size: "sm", weight: "medium" }).children("Environment & service scope"),
			Typography(h, { size: "xs", tone: "muted" }).children(
				"Filter which deployment environments and services trigger notifications before routing. Comma-separated, case-insensitive, and supports * wildcards (e.g. preview-*). Exclusions win over inclusions.",
			),
		),
		h.div.class("grid gap-4 sm:grid-cols-2").children(
			ScopePatternField(h, model, {
				field: "environments",
				id: "error-notif-scope-environments",
				label: "Only environments",
				placeholder: "All environments (e.g. production, staging)",
				value: draft.environmentsText,
				isLocked,
				onInput: (value) => Msg.ChangedEnvironments({ value }),
			}),
			ScopePatternField(h, model, {
				field: "excludeEnvironments",
				id: "error-notif-scope-exclude-environments",
				label: "Exclude environments",
				placeholder: "None (e.g. qa, preview-*)",
				value: draft.excludeEnvironmentsText,
				isLocked,
				onInput: (value) => Msg.ChangedExcludeEnvironments({ value }),
			}),
			ScopePatternField(h, model, {
				field: "serviceNames",
				id: "error-notif-scope-services",
				label: "Only services",
				placeholder: "All services (e.g. checkout-api, payments)",
				value: draft.serviceNamesText,
				isLocked,
				onInput: (value) => Msg.ChangedServiceNames({ value }),
			}),
			ScopePatternField(h, model, {
				field: "excludeServiceNames",
				id: "error-notif-scope-exclude-services",
				label: "Exclude services",
				placeholder: "None (e.g. noisy-worker, cron-*)",
				value: draft.excludeServiceNamesText,
				isLocked,
				onInput: (value) => Msg.ChangedExcludeServiceNames({ value }),
			}),
		),
	)

const PolicyForm = (
	h: H,
	model: ErrorNotificationsModel,
	props: ErrorNotificationsProps,
	draft: ErrorNotificationDraft,
	destinations: ReadonlyArray<AlertDestinationDocument> | null,
	destinationsFailure: LoadFailure | null,
) => {
	const isLocked = !canManageOf(props) || model.isSaving
	const minCountIds = {
		control: "error-notif-min-count",
		label: "error-notif-min-count-label",
		error: "error-notif-min-count-error",
	}
	const severityIds = {
		control: selectControlId("error-notif-severity"),
		label: "error-notif-severity-label",
		error: "error-notif-severity-error",
	}
	return h.div.class("space-y-4").children(
		Panel(h, { padded: true, className: "gap-4" }).children(
			model.validationError !== null &&
				Alert(h, { variant: "crit", size: "sm", role: "alert" }).children(
					AlertTitle(h).children(model.validationError),
				),
			SettingRow(h, {
				ids: {
					control: "error-notif-enabled-input",
					label: "error-notif-enabled-label",
					description: "error-notif-enabled-description",
				},
				label: "Error tracking notifications",
				description:
					"Notify destinations when new issues open, resolved issues regress, or open incidents auto-resolve.",
				filled: draft.enabled,
				disabled: isLocked,
				control: SwitchControl(h, {
					id: "error-notif-enabled",
					inputId: "error-notif-enabled-input",
					isChecked: draft.enabled,
					isDisabled: isLocked,
					labelledBy: "error-notif-enabled-label",
					describedBy: "error-notif-enabled-description",
					isFilled: draft.enabled,
					onToggle: Msg.ToggledEnabled(),
				}),
			}),
			h.div.class("grid gap-3 border-t border-border-subtle pt-3 md:grid-cols-3").children(
				SettingRow(h, {
					ids: {
						control: "error-notif-first-seen-input",
						label: "error-notif-first-seen-label",
						description: "error-notif-first-seen-description",
					},
					label: "First seen",
					description: "When a new error becomes an issue",
					filled: draft.notifyOnFirstSeen,
					disabled: isLocked,
					control: SwitchControl(h, {
						id: "error-notif-first-seen",
						inputId: "error-notif-first-seen-input",
						isChecked: draft.notifyOnFirstSeen,
						isDisabled: isLocked,
						labelledBy: "error-notif-first-seen-label",
						describedBy: "error-notif-first-seen-description",
						isFilled: draft.notifyOnFirstSeen,
						onToggle: Msg.ToggledFirstSeen(),
					}),
				}),
				SettingRow(h, {
					ids: {
						control: "error-notif-regression-input",
						label: "error-notif-regression-label",
						description: "error-notif-regression-description",
					},
					label: "Regression",
					description: "When a resolved issue occurs again",
					filled: draft.notifyOnRegression,
					disabled: isLocked,
					control: SwitchControl(h, {
						id: "error-notif-regression",
						inputId: "error-notif-regression-input",
						isChecked: draft.notifyOnRegression,
						isDisabled: isLocked,
						labelledBy: "error-notif-regression-label",
						describedBy: "error-notif-regression-description",
						isFilled: draft.notifyOnRegression,
						onToggle: Msg.ToggledRegression(),
					}),
				}),
				SettingRow(h, {
					ids: {
						control: "error-notif-resolve-input",
						label: "error-notif-resolve-label",
						description: "error-notif-resolve-description",
					},
					label: "Auto-resolve",
					description: "When an incident resolves after silence",
					filled: draft.notifyOnResolve,
					disabled: isLocked,
					control: SwitchControl(h, {
						id: "error-notif-resolve",
						inputId: "error-notif-resolve-input",
						isChecked: draft.notifyOnResolve,
						isDisabled: isLocked,
						labelledBy: "error-notif-resolve-label",
						describedBy: "error-notif-resolve-description",
						isFilled: draft.notifyOnResolve,
						onToggle: Msg.ToggledResolve(),
					}),
				}),
			),
			h.div.class("grid gap-4 border-t border-border-subtle pt-3 sm:grid-cols-2").children(
				Field(h, { state: { ...IDLE, isFilled: draft.minOccurrenceCountText !== "" } }).children(
					FieldLabel(h, { ids: minCountIds, state: IDLE }).children("Min. occurrence count"),
					FieldInput(h, { ids: minCountIds, state: IDLE, isDisabled: isLocked })
						.attrs({ type: "number", min: "1", max: "100000" })
						.value(draft.minOccurrenceCountText)
						.on("input", ({ value }) => Msg.ChangedMinOccurrenceCount({ value })),
				),
				Field(h, { state: IDLE }).children(
					FieldLabel(h, { ids: severityIds, state: IDLE }).children("Notification severity"),
					SelectControl(h, {
						id: "error-notif-severity",
						className: "w-full text-sm",
						value: draft.severity,
						isDisabled: isLocked,
						labelledBy: severityIds.label,
						entries: [selectOption("warning", "Warning"), selectOption("critical", "Critical")],
						onChange: (value) => Msg.ChangedSeverity({ value }),
					}),
				),
			),
			ScopeSection(h, model, draft, isLocked),
			DestinationsSection(h, model, props, draft, destinations, destinationsFailure),
			HStack(h, {
				align: "stretch",
				justify: "end",
				className: "border-t border-border-subtle pt-3",
			}).children(
				GatedControl(h, props, "error_policy:manage", (isDisabled) => {
					const button = Button(
						h,
						{
							size: "sm",
							isLoading: model.isSaving,
							isDisabled: isDisabled || model.edits === null,
						},
						["Save notification policy"],
					)
					return isDisabled || model.edits === null ? button : button.on("click", Msg.ClickedSave())
				}),
			),
		),
		!canManageOf(props) &&
			props.isKnownMember &&
			AdminOnlyNote(h, [Policy.denialFor("error_policy:manage").message]),
	)
}

const view: Impl["view"] = (h, model) => {
	const draft = draftOf({ model, queries: h.queries })
	const failure = AsyncResult.isFailure(h.queries.policy)
		? Option.getOrNull(AsyncResult.error(h.queries.policy))
		: null
	const destinations = Option.getOrNull(AsyncResult.value(h.queries.destinations))
	const destinationsFailure = AsyncResult.isFailure(h.queries.destinations)
		? toLoadFailure(Option.getOrUndefined(AsyncResult.error(h.queries.destinations)))
		: null
	return SettingsSection(
		h,
		{
			id: "automation-error-notifications-heading",
			title: "Error tracking notifications",
			description: [
				"Control which environments and services trigger first-seen, regression, and auto-resolve notifications, and which destinations receive them.",
			],
			framed: false,
		},
		[
			draft !== null
				? PolicyForm(h, model, h.props, draft, destinations, destinationsFailure)
				: failure !== null
					? ErrorState(h, {
							failure,
							title: "Couldn't load the error notification policy",
							variant: "row",
							onRetry: Msg.ClickedRetry(),
						})
					: VStack(h, { gap: "2" }).children(
							SkeletonBlock(h, { height: "40" }),
							SkeletonSlowNote(h),
						),
		],
	)
}

export const ErrorNotifications = ErrorNotificationsDef.make({
	init: () => ERROR_NOTIFICATIONS_ENTRY,
	update,
	view,
})

export const seededErrorNotifications = (seed: Partial<ErrorNotificationsModel>) =>
	ErrorNotificationsDef.make({ init: () => ({ ...ERROR_NOTIFICATIONS_ENTRY, ...seed }), update, view })

export const errorNotificationsLayers = [
	ReadErrorNotificationPolicy.layer,
	SaveErrorNotificationPolicy.layer,
	RefreshErrorNotificationPolicy.layer,
] as const
