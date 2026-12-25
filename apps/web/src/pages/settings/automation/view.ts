/** The Automation tab's view: the escalation policy form, the simulator, recent deliveries and grouping rules. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type {
	AlertDestinationDocument,
	EscalationPolicyEvaluationDocument,
	IssueEscalationAttemptsResponse,
	IssueEscalationPolicyDocument,
	IssueSeverity,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Field, FieldLabel, type FieldState } from "@maple/views/kit/Field"
import { ListRow } from "@maple/views/kit/ListRow"
import { SelectControl, selectControlId, selectOption } from "@maple/views/kit/SelectControl"
import { Panel } from "@maple/views/kit/Panel"
import { MultiSegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { SettingRow } from "@maple/views/kit/SettingRow"
import { Skeleton, SkeletonBlock, SkeletonList, SkeletonSlowNote } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, Option, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { routingTabHref } from "../../alerts/model/shared/escalation-chains"
import { providerOf } from "../../alerts/model/shared/providers"
import { docsUrl } from "../../../kit/docs"
import { SEVERITY_LABEL, SEVERITY_ORDER } from "../../../kit/issue-severity"
import { GatedControl } from "../../../kit/GatedControl"
import { SeverityBadge } from "../../../kit/IssueSeverity"
import { SeverityDot } from "../../../kit/IssueTriage"
import { ProviderLogo } from "../../../kit/ProviderLogo"
import { RelativeTime } from "../../../kit/RelativeTime"
import { AdminOnlyNote, SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import { failureOf } from "../../../queries/result"
import {
	type AutomationTabModel,
	AutomationTabMessage as Msg,
	type AutomationTabProps,
	canManage,
	draftOf,
	isSameDraft,
	type PolicyDraft,
} from "./AutomationTab"
import { ErrorNotifications } from "./ErrorNotifications"
import { GroupingRules } from "./GroupingRules"

type H = Html.H<Msg>

type AutomationQueries = Readonly<{
	policy: AsyncResult.AsyncResult<IssueEscalationPolicyDocument, LoadFailure>
	attempts: AsyncResult.AsyncResult<IssueEscalationAttemptsResponse, LoadFailure>
	destinations: AsyncResult.AsyncResult<ReadonlyArray<AlertDestinationDocument>>
}>

export type AutomationCtx = Readonly<{
	model: AutomationTabModel
	props: AutomationTabProps
	queries: AutomationQueries
}>

const IDLE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
}
const CONFIDENCE_ENTRIES: ReadonlyArray<SelectEntry> = Arr.map(
	[
		{ value: "any", label: "Any" },
		{ value: "low", label: "Low" },
		{ value: "medium", label: "Medium" },
		{ value: "high", label: "High" },
	],
	(item): SelectEntry => ({ _tag: "Item", item }),
)

const destinationsOf = (queries: AutomationQueries): ReadonlyArray<AlertDestinationDocument> | null =>
	Option.getOrNull(AsyncResult.value(queries.destinations))

const destinationOptions = (
	h: H,
	model: AutomationTabModel,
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

const SeverityRule = (
	h: H,
	ctx: AutomationCtx,
	draft: PolicyDraft,
	severity: IssueSeverity,
	destinations: ReadonlyArray<AlertDestinationDocument>,
) => {
	const isLocked = !canManage(ctx.props) || ctx.model.isSaving
	const id = `escalation-confidence-${severity}`
	return h.div
		.class("space-y-2 border-t border-border-subtle pt-3")
		.key(severity)
		.children(
			HStack(h, { gap: "3", justify: "between" }).children(
				SeverityBadge(h, severity),
				HStack(h, { gap: "2" }).children(
					Typography(h, { size: "2xs", tone: "muted" }).children("Min. AI confidence"),
					Select(h, {
						key: id,
						props: { id, value: draft[severity].minConfidence, entries: CONFIDENCE_ENTRIES },
						onEmit: { ChangedValue: ({ value }) => Msg.PickedConfidence({ severity, value }) },
						view: (select) =>
							h.div.class("contents").children(
								...SelectView(h, select, {
									entries: CONFIDENCE_ENTRIES,
									size: "sm",
									className: "w-24",
									ariaLabel: `Minimum AI confidence for ${severity} severity`,
									// Without a destination the severity escalates nowhere, and its row is not saved.
									isDisabled: isLocked || draft[severity].destinationIds.length === 0,
									renderValue: (value) => [value],
								}),
							),
					}),
				),
			),
			MultiSegmentedSelect(h, {
				options: destinationOptions(h, ctx.model, destinations),
				value: draft[severity].destinationIds,
				onToggle: (destinationId) => Msg.ToggledDestination({ severity, destinationId }),
				isDisabled: isLocked,
				ariaLabel: `Destinations for ${severity} severity`,
				size: "sm",
			}),
		)
}

const PolicySkeleton = (h: H) =>
	h.div.class("space-y-2").children(SkeletonBlock(h, { height: "40" }), SkeletonSlowNote(h))

const DestinationsBlock = (h: H, ctx: AutomationCtx, draft: PolicyDraft) => {
	const destinations = destinationsOf(ctx.queries)
	if (destinations === null)
		return h.div
			.class("space-y-2")
			.children(Skeleton(h, { className: "h-24 w-full" }), SkeletonSlowNote(h))
	if (destinations.length === 0)
		return h.div
			.class("space-y-3")
			.children(
				Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
					"Escalation sends triaged issues to a destination. Add a Slack, email or webhook destination first.",
				),
				HStack(h, { wrap: true, className: "gap-x-4 gap-y-2" }).children(
					LinkButton(h, { size: "sm", variant: "outline", href: routingTabHref() }, [
						"Add a destination",
					]),
					DocsLink(h, docsUrl("destinations")),
				),
			)
	return h.div
		.class("space-y-4")
		.children(Arr.map(SEVERITY_ORDER, (severity) => SeverityRule(h, ctx, draft, severity, destinations)))
}

const PolicyForm = (h: H, ctx: AutomationCtx, draft: PolicyDraft) => {
	const { model, props } = ctx
	const isLocked = !canManage(props) || model.isSaving
	return h.div.class("space-y-4").children(
		Panel(h, { padded: true, className: "gap-4" }).children(
			SettingRow(h, {
				ids: {
					control: "escalation-enabled-input",
					label: "escalation-enabled-label",
					description: "escalation-enabled-description",
				},
				label: "Severity escalation",
				description:
					"Route issues to destinations when AI triage or a teammate sets their severity. Fires once per issue and severity level, upward only.",
				filled: draft.enabled,
				disabled: isLocked,
				control: SwitchControl(h, {
					id: "escalation-enabled",
					inputId: "escalation-enabled-input",
					isChecked: draft.enabled,
					isDisabled: isLocked,
					labelledBy: "escalation-enabled-label",
					describedBy: "escalation-enabled-description",
					isFilled: draft.enabled,
					onToggle: Msg.ToggledEnabled(),
				}),
			}),
			DestinationsBlock(h, ctx, draft),
			HStack(h, {
				align: "stretch",
				justify: "end",
				className: "border-t border-border-subtle pt-3",
			}).children(
				GatedControl(h, props, "error_policy:manage", (isDisabled) => {
					const button = Button(h, { size: "sm", isLoading: model.isSaving, isDisabled }, [
						"Save policy",
					])
					return isDisabled ? button : button.on("click", Msg.ClickedSavePolicy())
				}),
			),
		),
		!canManage(props) &&
			props.isKnownMember &&
			AdminOnlyNote(h, [Policy.denialFor("error_policy:manage").message]),
	)
}

const PolicySection = (h: H, ctx: AutomationCtx) => {
	const draft = draftOf(ctx)
	const failure = failureOf(ctx.queries.policy)
	return SettingsSection(
		h,
		{
			id: "automation-policy-heading",
			title: "Severity and confidence routing",
			description: [
				"The minimum confidence applies only to severities the AI sets. A severity a person sets always goes through.",
			],
			framed: false,
		},
		[
			draft !== null
				? PolicyForm(h, ctx, draft)
				: h.div.children(
						failure !== null
							? ErrorState(h, {
									failure,
									title: "Couldn't load the escalation policy",
									variant: "row",
									onRetry: Msg.ClickedRetryPolicy(),
								})
							: PolicySkeleton(h),
					),
		],
	)
}

const SimulatorField = (h: H, name: string, label: string, control: View.Content<Msg, unknown>) =>
	Field(h, { state: IDLE }).children(
		FieldLabel(h, {
			ids: {
				control: selectControlId(`simulator-${name}`),
				label: `simulator-${name}-label`,
				error: `simulator-${name}-error`,
			},
			state: IDLE,
		}).children(label),
		control,
	)

const decisionOf = (ctx: AutomationCtx): EscalationPolicyEvaluationDocument | null => {
	const draft = draftOf(ctx)
	const evaluated = ctx.model.evaluated
	return evaluated !== null && draft !== null && isSameDraft(evaluated.draft, draft)
		? evaluated.decision
		: null
}

const DecisionText = (h: H, ctx: AutomationCtx): ReadonlyArray<View.Content<Msg> | string> => {
	const muted = (text: string) =>
		Typography(h, { size: "sm", tone: "muted", className: "font-prose" }).children(text)
	if (draftOf(ctx) === null)
		return [
			muted(
				failureOf(ctx.queries.policy) !== null
					? "The simulator needs the escalation policy, which didn't load."
					: "The simulator is available once the escalation policy loads.",
			),
		]
	if (ctx.model.edits !== null)
		return [muted("Save the policy above to simulate it. The simulator evaluates the saved policy.")]
	const evaluated = decisionOf(ctx)
	if (evaluated === null)
		return [muted("Preview the worker's decision under the saved policy without sending a notification.")]
	const destinations = destinationsOf(ctx.queries) ?? []
	return [
		Badge(h, { variant: "outline" }).children(Str.capitalize(evaluated.outcome)),
		Typography(h, { size: "sm", tone: "muted" }).children(
			evaluated.outcome === "route"
				? Arr.join(
						Arr.map(evaluated.destinationIds, (id) =>
							Option.match(
								Arr.findFirst(destinations, (destination) => destination.id === id),
								{ onNone: () => id, onSome: (destination) => destination.name },
							),
						),
						", ",
					)
				: evaluated.skipReason === null
					? ""
					: Str.replaceAll("_", " ")(evaluated.skipReason),
		),
	]
}

const SEVERITY_ENTRIES: ReadonlyArray<SelectEntry> = Arr.map(SEVERITY_ORDER, (severity): SelectEntry => ({
	_tag: "Item",
	item: { value: severity, label: SEVERITY_LABEL[severity] },
}))

const severityOf = (value: string): IssueSeverity | null =>
	Option.getOrNull(Arr.findFirst(SEVERITY_ORDER, (entry) => entry === value))

const Simulator = (h: H, ctx: AutomationCtx) => {
	const { model } = ctx
	// Without a loaded policy nothing can be evaluated, so the inputs wait with the button.
	const isWaiting = draftOf(ctx) === null
	return SettingsSection<Msg, unknown>(
		h,
		{ id: "automation-simulator-heading", title: "Policy simulator" },
		[
			h.div.class("grid gap-4 md:grid-cols-3").children(
				Select(h, {
					key: "simulator-severity",
					props: { id: "simulator-severity", value: model.severity, entries: SEVERITY_ENTRIES },
					onEmit: { ChangedValue: ({ value }) => Msg.PickedSeverity({ value }) },
					view: (select) =>
						SimulatorField(
							h,
							"severity",
							"Severity",
							h.div.class("contents").children(
								...SelectView(h, select, {
									entries: SEVERITY_ENTRIES,
									ariaLabel: "Severity",
									className: "h-8 w-full",
									isDisabled: isWaiting,
									renderValue: (value) => {
										const severity = severityOf(value)
										return [
											HStack(h, { gap: "2", as: "span" }).children(
												SeverityDot(h, severity),
												severity === null ? "Not set" : SEVERITY_LABEL[severity],
											),
										]
									},
									renderItem: (option) => [
										HStack(h, { gap: "2", as: "span" }).children(
											SeverityDot(h, severityOf(option.value)),
											option.label,
										),
									],
								}),
							),
						),
				}),
				SimulatorField(
					h,
					"source",
					"Decision source",
					SelectControl(h, {
						id: "simulator-source",
						className: "w-full text-sm",
						value: model.source,
						isDisabled: isWaiting,
						labelledBy: "simulator-source-label",
						entries: [
							selectOption("ai", "AI diagnosis"),
							selectOption("manual", "Manual change"),
						],
						onChange: (value) => Msg.ChangedSource({ value }),
					}),
				),
				SimulatorField(
					h,
					"confidence",
					"AI confidence",
					SelectControl(h, {
						id: "simulator-confidence",
						className: "w-full text-sm",
						value: model.confidence,
						isDisabled: isWaiting || model.source === "manual",
						labelledBy: "simulator-confidence-label",
						entries: [
							selectOption("high", "High"),
							selectOption("medium", "Medium"),
							selectOption("low", "Low"),
						],
						onChange: (value) => Msg.ChangedConfidence({ value }),
					}),
				),
			),
			HStack(h, { gap: "3", align: "center", wrap: true, className: "mt-4 border-t pt-4" }).children(
				Button(
					h,
					{
						variant: "outline",
						size: "sm",
						isLoading: model.isEvaluating,
						isDisabled: model.edits !== null || isWaiting,
					},
					["Evaluate policy"],
				).on("click", Msg.ClickedEvaluate()),
				...DecisionText(h, ctx),
			),
		],
	)
}

const RecentDeliveries = (h: H, ctx: AutomationCtx) => {
	const failure = failureOf(ctx.queries.attempts)
	const response = Option.getOrNull(AsyncResult.value(ctx.queries.attempts))
	return SettingsSection(
		h,
		{
			id: "automation-recent-heading",
			title: "Recent escalation deliveries",
			padded: false,
			// A failed read is the bare dashed row, like the policy's above.
			framed: failure === null,
		},
		[
			failure !== null
				? ErrorState(h, {
						failure,
						title: "Couldn't load recent deliveries",
						variant: "row",
						onRetry: Msg.ClickedRetryAttempts(),
					})
				: response === null
					? h.div.children(
							SkeletonList(h, { rows: 3, rowClassName: "h-10", gap: "2", className: "p-4" }),
							SkeletonSlowNote(h, "px-4 pb-3"),
						)
					: response.attempts.length === 0
						? EmptyMessage(h).children("No escalation attempts have been recorded")
						: h.div.children(
								Arr.map(response.attempts, (attempt) =>
									ListRow(h, {
										divided: true,
										leading: HStack(h, {
											gap: "2",
											align: "center",
											as: "span",
											className: "w-32",
										}).children(
											SeverityBadge(h, attempt.severity),
											h.span.class("capitalize").children(attempt.status),
										),
										title: Typography(h, { tone: "muted", weight: "normal" }).children(
											attempt.deliveries.length > 0
												? Arr.join(
														Arr.map(
															attempt.deliveries,
															(delivery) =>
																`${delivery.destinationName ?? delivery.destinationId}: ${delivery.status}`,
														),
														", ",
													)
												: attempt.skipReason === null
													? "Awaiting delivery"
													: Str.replaceAll("_", " ")(attempt.skipReason),
										),
										trailing: RelativeTime(h, {
											value: attempt.createdAt,
											nowMs: ctx.props.nowMs,
											timeZone: ctx.props.timeZone,
											className: typographyClass({ size: "xs", tone: "muted" }),
										}),
									}),
								),
							),
		],
	)
}

export const automationTabView = (
	h: H,
	ctx: AutomationCtx,
	notifications: typeof ErrorNotifications,
	rules: typeof GroupingRules,
) =>
	SettingsSections<Msg, unknown>(h, [
		notifications(h, {
			key: "automation-error-notifications",
			props: {
				orgId: ctx.props.orgId,
				grants: ctx.props.grants,
				isKnownMember: ctx.props.isKnownMember,
			},
		}),
		PolicySection(h, ctx),
		Simulator(h, ctx),
		RecentDeliveries(h, ctx),
		rules(h, {
			key: "automation-grouping-rules",
			props: {
				orgId: ctx.props.orgId,
				grants: ctx.props.grants,
				isKnownMember: ctx.props.isKnownMember,
			},
		}),
	])
