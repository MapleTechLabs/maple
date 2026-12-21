/** The rule editor's view: loading, failed, unreadable, or the sentence cards over the live chart. */
import type { View } from "effect/ui"
import { cn } from "@maple/ui/lib/utils"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Array as Arr, Option, String as Str } from "effect"
import { HStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { newFlowHref } from "../model/flows/data"
import { isRoutingUnknown, routingFlowOf } from "../model/flows/routed-by"
import { RoutedByLine, RoutingUnknownLine } from "../flows/routed-by-view"
import { destinationTarget } from "./derive"
import type { RuleCard, RuleForm } from "./form"
import type { Notice } from "./form"
import {
	cardIssues,
	conditionSummary,
	isProblemIssue,
	type NameLookup,
	nameSummary,
	type NotifyNames,
	notifySummary,
	watchSummary,
} from "./summary"
import { isClerkAuthEnabled } from "../../../platform/auth-mode"
import { DashboardPage } from "../../../kit/DashboardPage"
import { DestinationDialog } from "../../../kit/destination-dialog/DestinationDialog"
import { DetailTitle, DetailTitleSkeleton } from "../../../kit/DetailHeader"
import { RuleTemplates } from "../../../kit/RuleTemplates"
import { SentenceCard, SentenceChain } from "../../../kit/SentenceCard"
import { grantsOf, type RuleEditorDef } from "./def"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { RuleEditorMessage as Msg } from "./messages"
import type { RuleEditorModel } from "./model"
import { ActionBarView } from "./view-action-bar"
import { ConditionFields } from "./view-condition"
import { DetailsSection } from "./view-details"
import { LiveChartHero } from "./view-hero"
import { NoiseSection } from "./view-noise"
import { NotificationsSection } from "./view-notifications"
import { QuerySection } from "./view-query"
import { type EditorView, type H, viewOf } from "./view-state"

export type ViewH = Parameters<Parameters<typeof RuleEditorDef.view>[0]>[0]

/** The form body and the sticky action bar line up on it. */
export const RULE_FORM_MAX_WIDTH = "max-w-[1400px]"

const FormSkeleton = (h: H) =>
	h.div
		.class(cn("mx-auto w-full space-y-4", RULE_FORM_MAX_WIDTH))
		.children(
			Skeleton(h, { className: "h-64 w-full" }),
			h.div
				.class("grid gap-4 lg:grid-cols-[1.6fr_1fr]")
				.children(
					Skeleton(h, { className: "h-96 w-full" }),
					h.div
						.class("space-y-4")
						.children(
							Skeleton(h, { className: "h-56 w-full" }),
							Skeleton(h, { className: "h-40 w-full" }),
							Skeleton(h, { className: "h-48 w-full" }),
						),
				),
		)

const Stopped = (h: H, title: string, message: string) =>
	h.div.class(cn("mx-auto w-full", RULE_FORM_MAX_WIDTH)).children(
		ErrorState(h, {
			failure: toLoadFailure(null),
			title,
			message,
			onRetry: Msg.ClickedReloadPage(),
			className: "py-12",
		}),
	)

const NoticeBanner = (h: H, notices: ReadonlyArray<Notice>) =>
	notices.length > 0 &&
	Alert(h, {
		variant: Arr.some(notices, (notice) => notice.severity === "error") ? "crit" : "warn",
		className: "rounded-md",
	}).children(
		Icon(h, "CircleWarningIcon", { size: 14 }),
		AlertTitle(h).children("Review chart alert draft"),
		AlertDescription(h).children(
			h.div.class("space-y-1").children(...Arr.map(notices, (notice) => h.p.children(notice.message))),
		),
	)

/** The draft without the fields the evaluator never reads (name, notes, tags, warning destinations, message). */
const evaluatedFormOf = (form: RuleForm): RuleForm => ({
	...form,
	name: "",
	notes: "",
	tags: [],
	destinationIds: [],
	notificationTitle: "",
	notificationBody: "",
})

/** How the Notify summary names destinations and chains, from the lists the editor holds. */
const notifyNamesOf = (v: EditorView): NotifyNames => {
	// A list that has not answered (or failed, for chains) is loading, never "removed".
	const lookup = <A>(
		list: ReadonlyArray<A> | null,
		isMatch: (item: A) => boolean,
		nameOf: (item: A) => string,
	): NameLookup =>
		list === null
			? { _tag: "Loading" }
			: Option.match(Arr.findFirst(list, isMatch), {
					onNone: (): NameLookup => ({ _tag: "Gone" }),
					onSome: (item): NameLookup => ({ _tag: "Found", name: nameOf(item) }),
				})
	return {
		destination: (id) =>
			lookup(
				v.destinationRows,
				(destination) => destination.id === id,
				(destination) => destinationTarget(destination).primary,
			),
		chain: (id) =>
			lookup(
				v.isChainsFailed ? null : v.chains,
				(chain) => chain.id === id,
				(chain) => chain.name,
			),
	}
}

// A card of short fields stops near 768px, so nothing stretches across the page.
const SHORT_FIELDS = "max-w-3xl"

type CardSpec = Readonly<{
	card: RuleCard
	lead: string
	hint?: string | undefined
	summary: string
	bodyClassName?: string | undefined
	body: () => View.Children<Msg>
}>

const RuleCardView = (h: H, v: EditorView, spec: CardSpec) => {
	const issues = cardIssues(v.form, spec.card, v.timing, v.isDefault)
	return SentenceCard(
		h,
		{
			id: spec.card,
			lead: spec.lead,
			hint: spec.hint,
			status: issues.length > 0 ? "missing" : "done",
			issues: Arr.filter(issues, (issue) => !isProblemIssue(issue)),
			problems: Arr.filter(issues, isProblemIssue),
			summary: spec.summary,
			isExpanded: v.model.expandedCards.includes(spec.card),
			onExpand: Msg.ClickedExpandCard({ card: spec.card }),
			onCollapse: Msg.ClickedCollapseCard({ card: spec.card }),
			bodyClassName: spec.bodyClassName,
		},
		spec.body,
	)
}

/** The quiet way out of the simple editor: a flow seeded with this rule and its destinations. */
const AddStepsAction = (h: H, ruleId: string) =>
	HStack(h, { gap: "2", wrap: true, className: "pt-2" })
		.attrs({ "data-slot": "add-steps" })
		.children(
			Typography(h, { size: "xs", tone: "muted" }).children(
				"Need to wait, correlate or investigate before notifying?",
			),
			TextLink(h, { href: newFlowHref({ fromRule: ruleId }), size: "xs" }).children("Add steps"),
		)

/** Notify: the rule's own notifications, under the live alert flow that routes it (`alertFlows` only). */
const NotifyCard = (h: H, v: EditorView): CardSpec => {
	const hasFlows = v.props.context.hasAlertFlows
	const routedBy = hasFlows ? routingFlowOf(v.routingFlows, v.model.editingRuleId) : Option.none()
	const ruleId = v.model.editingRuleId
	return Option.match(routedBy, {
		onSome: (flow): CardSpec => ({
			card: "notify",
			lead: "Notify",
			summary: `Routed by ${flow.name}`,
			bodyClassName: SHORT_FIELDS,
			body: () => [
				RoutedByLine(h, flow),
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					"While the flow is live, it decides who hears about it. When the flow is off or only watching, the rule's own notifications below are used.",
				),
				NotificationsSection(h, v),
			],
		}),
		onNone: (): CardSpec => ({
			card: "notify",
			lead: "Notify",
			summary: notifySummary(v.form, notifyNamesOf(v)),
			bodyClassName: SHORT_FIELDS,
			body: () => [
				hasFlows && isRoutingUnknown(v.routingFlows)
					? RoutingUnknownLine(h, Msg.ClickedRetryRoutingFlows())
					: null,
				NotificationsSection(h, v),
				hasFlows && ruleId !== null ? AddStepsAction(h, ruleId) : null,
			],
		}),
	})
}

const Surface = (h: H, v: EditorView) => {
	const form = v.form
	const evaluated = evaluatedFormOf(form)
	// An anomaly rule has no condition to tune: the detector decides, so "Alert when" and the chart go.
	const isAnomaly = form.signalType === "anomaly"
	const condition: CardSpec = {
		card: "condition",
		lead: "Alert when",
		hint: "The dashed line on the chart is your threshold.",
		summary: conditionSummary(form),
		bodyClassName: SHORT_FIELDS,
		body: () => [ConditionFields(h, v, evaluated), NoiseSection(h, v, evaluated)],
	}
	const cards: ReadonlyArray<CardSpec> = [
		{
			card: "watch",
			lead: "When",
			hint: isAnomaly
				? "Which anomalies this rule pages on."
				: "A built-in signal, or a query built like a dashboard widget.",
			summary: watchSummary(form, v.isDefault),
			body: () => [QuerySection(h, v, evaluated)],
		},
		...(isAnomaly ? [] : [condition]),
		NotifyCard(h, v),
		{
			card: "name",
			lead: "Name",
			summary: nameSummary(form),
			bodyClassName: SHORT_FIELDS,
			body: () => [DetailsSection(h, v)],
		},
	]
	return [
		h.div
			.class(cn("mx-auto w-full space-y-6", RULE_FORM_MAX_WIDTH))
			.children(
				NoticeBanner(h, v.model.notices),
				!isAnomaly && LiveChartHero(h, v, evaluated),
				SentenceChain(h, { label: "Rule" }).children(
					...Arr.map(cards, (spec) => RuleCardView(h, v, spec)),
				),
			),
		ActionBarView(h, v),
		RuleTemplates(h, {
			open: v.model.isTemplatesOpen,
			onClose: Msg.ClosedTemplates(),
			onPick: (id) => Msg.ClickedTemplate({ id }),
			onStartBlank: Msg.ClickedStartBlank(),
		}),
	] as const
}

/** The rule's name as the page title; a new rule reads "New alert rule" until it is named. */
const Title = (h: H, model: RuleEditorModel) => {
	const form = model.form
	if (form === null) return model.status === "Loading" ? DetailTitleSkeleton(h, false) : undefined
	const name = Str.trim(form.name)
	return DetailTitle(h, {
		kind: [model.editingRuleId === null ? "New alert rule" : "Alert rule"],
		title: [name === "" ? "Unnamed rule" : name],
		placeholder: name === "",
	})
}

const Body = (h: ViewH, model: RuleEditorModel) => {
	const form = model.form
	if (form !== null) return Surface(h, viewOf(h, model, form))
	return [
		model.status === "Failed"
			? Stopped(h, "Couldn't load alert rules", "Live sync is unavailable.")
			: model.status === "Unreadable"
				? Stopped(
						h,
						"This rule needs a newer version of Maple",
						"It was saved by a newer version than this tab runs. Reload to edit it.",
					)
				: FormSkeleton(h),
	] as const
}

export const RuleEditorView = (h: ViewH, model: RuleEditorModel) => {
	const dialog = model.destinationDialog
	return h.div.class("contents").children(
		DashboardPage(h, { titleContent: Title(h, model) }, Body(h, model)),
		ConfirmDialog(h, {
			id: "rule-editor-leave",
			open: model.isLeaveOpen,
			onClose: Msg.RequestedCloseLeaveDialog(),
			title: "Unsaved changes",
			description: "This rule has changes you have not saved. Leave without saving them?",
			cancelLabel: "Stay",
			confirmLabel: "Discard changes",
			onConfirm: Msg.ClickedDiscard(),
		}),
		dialog !== null &&
			DestinationDialog(h, {
				key: `alert-rule-destination-${dialog.opening}`,
				props: {
					id: "alert-rule-destination",
					open: true,
					orgId: h.props.context.orgId,
					grants: grantsOf(h),
					isEmailAvailable: isClerkAuthEnabled,
					form: dialog.form,
					editingId: null,
					isProviderLocked: true,
				},
				onEmit: (event) =>
					event._tag === "Closed"
						? Msg.ClosedDestinationDialog()
						: event._tag === "Created"
							? Msg.CreatedDestination({ id: event.id })
							: Msg.DestinationToast({
									type: event.type,
									title: event.title,
									description: event.description,
								}),
			}),
	)
}

/** The crumbs: Alerts, Rules, then whether this is a new rule or an edit. */
export const breadcrumbsOf = (isEdit: boolean) => [
	{ label: "Alerts", href: "/alerts" },
	{ label: "Rules", href: "/alerts/rules" },
	{ label: isEdit ? "Edit rule" : "New rule" },
]
