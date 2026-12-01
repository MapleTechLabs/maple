import { cn } from "@maple/ui/lib/utils"
import { Submodel } from "foldkit"
import { createLazy, type Html, type HtmlBuilder } from "foldkit/html"
import { ResolveThemeColors } from "@maple/views/charts/theme-colors"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { alert, alertDescription, alertTitle } from "@maple/views/ui/alert"
import { errorState } from "@maple/views/ui/error-state"
import { icon } from "@maple/views/ui/icon"
import { skeleton } from "@maple/views/ui/skeleton"
import { hstack } from "@maple/views/ui/stack"
import { textLink } from "@maple/views/ui/text-link"
import { typography } from "@maple/views/ui/typography"
import { newFlowHref } from "../flows/shared/data"
import { isRoutingUnknown, routedByLine, routingFlowOf, routingUnknownLine } from "../flows/shared/routed-by"
import type { PageViewInputs } from "../../contract"
import { dashboardPage } from "../../kit/dashboard-page"
import { detailTitle, detailTitleSkeleton } from "../../kit/detail-header"
import { stableSlice } from "../../kit/stable-slice"
import * as DestinationDialogView from "../destination/view"
import { RULE_CHART_TOKENS } from "../shared/rule-chart"
import type { RuleForm } from "./form"
import { Message } from "./message"
import type { Model, Notice } from "./model"
import { destinationTarget, isFlowRouted, isProtectedDefault } from "./derive"
import type { AlertQueryTiming } from "@maple/domain/http"
import { destinationsOf, draftTimingOf } from "./derive-rows"
import type { RuleCard } from "./form"
import {
	cardIssues,
	conditionSummary,
	nameSummary,
	notifySummary,
	type NameLookup,
	type NotifyNames,
	watchSummary,
	isProblemIssue,
} from "./summary"
import { sentenceCard, sentenceChain } from "../../kit/sentence-card"
import { actionBar } from "./view-action-bar"
import { conditionFields } from "./view-condition"
import { detailsSection } from "./view-details"
import { liveChartHero } from "./view-hero"
import { noiseSection } from "./view-noise"
import { notificationsSection } from "./view-notifications"
import { querySection } from "./view-query"
import { RULE_FORM_MAX_WIDTH } from "./view-step"
import { templatesOverlay } from "./view-templates"
import { Array as Arr, Option, String as Str } from "effect"

type H = HtmlBuilder<Message>

/** While the rule (or the draft's inputs) load. */
const formSkeleton = (h: H): Html =>
	h.div(
		[h.Class(cn("mx-auto w-full space-y-4", RULE_FORM_MAX_WIDTH))],
		[
			skeleton(h, "h-64 w-full"),
			h.div(
				[h.Class("grid gap-4 lg:grid-cols-[1.6fr_1fr]")],
				[
					skeleton(h, "h-96 w-full"),
					h.div(
						[h.Class("space-y-4")],
						[skeleton(h, "h-56 w-full"), skeleton(h, "h-40 w-full"), skeleton(h, "h-48 w-full")],
					),
				],
			),
		],
	)

/** The rules stream stopped, so the rule being edited can never load. */
const loadError = (h: H): Html =>
	h.div(
		[h.Class(cn("mx-auto w-full", RULE_FORM_MAX_WIDTH))],
		[
			errorState(h, {
				failure: toLoadFailure(null),
				title: "Couldn't load alert rules",
				message: "Live sync is unavailable.",
				onRetry: Message.ClickedReloadPage(),
				className: "py-12",
			}),
		],
	)

/** A rule this build cannot read: editing it here would save over fields it does not know. */
const unreadableRule = (h: H): Html =>
	h.div(
		[h.Class(cn("mx-auto w-full", RULE_FORM_MAX_WIDTH))],
		[
			errorState(h, {
				failure: toLoadFailure(null),
				title: "This rule needs a newer version of Maple",
				message: "It was saved by a newer version than this tab runs. Reload to edit it.",
				onRetry: Message.ClickedReloadPage(),
				className: "py-12",
			}),
		],
	)

const noticeBanner = (h: H, notices: ReadonlyArray<Notice>): ReadonlyArray<Html> =>
	notices.length === 0
		? []
		: [
				alert(
					h,
					{
						variant: Arr.some(notices, (notice) => notice.severity === "error") ? "crit" : "warn",
						className: "rounded-md",
					},
					[
						icon(h, "CircleWarningIcon", { size: 14 }),
						alertTitle(h, ["Review chart alert draft"]),
						alertDescription(h, [
							h.div(
								[h.Class("space-y-1")],
								Arr.map(notices, (notice) => h.p([], [notice.message])),
							),
						]),
					],
				),
			]

// `never[]` holds nothing, so sharing one is safe; a fresh `[]` would change the slice every render.
const NONE: Array<never> = []

/**
 * The draft without the fields the evaluator never reads (name, notes, tags, warning destinations,
 * message), kept by reference while the rest is unchanged: the query, condition, noise and chart
 * sections skip those edits. A critical tier's destinations stay, inside `escalation`.
 */
const evaluatedFormOf = stableSlice((form: RuleForm): RuleForm => ({
	...form,
	name: "",
	notes: "",
	tags: NONE,
	destinationIds: NONE,
	notificationTitle: "",
	notificationBody: "",
}))

/** How the Notify summary names destinations and chains, from the lists the editor holds. */
const notifyNamesOf = (model: Model): NotifyNames => {
	const destinations = destinationsOf(model)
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
				model.destinations === null ? null : destinations,
				(destination) => destination.id === id,
				(destination) => destinationTarget(destination).primary,
			),
		chain: (id) =>
			lookup(
				model.isEscalationChainsFailed ? null : model.escalationChains,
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
	/** The open card's body: a width cap for a card of short fields. */
	bodyClassName?: string | undefined
	body: () => ReadonlyArray<Html>
}>

const ruleCard = (
	h: H,
	model: Model,
	form: RuleForm,
	timing: AlertQueryTiming | null,
	isDefault: boolean,
	spec: CardSpec,
): Html => {
	const issues = cardIssues(form, spec.card, timing, isDefault, isFlowRouted(model))
	return sentenceCard(
		h,
		{
			id: spec.card,
			lead: spec.lead,
			hint: spec.hint,
			status: issues.length > 0 ? "missing" : "done",
			issues: Arr.filter(issues, (issue) => !isProblemIssue(issue)),
			problems: Arr.filter(issues, isProblemIssue),
			summary: spec.summary,
			isExpanded: model.expandedCards.includes(spec.card),
			onExpand: Message.ClickedExpandCard({ card: spec.card }),
			onCollapse: Message.ClickedCollapseCard({ card: spec.card }),
			...(spec.bodyClassName === undefined ? undefined : { bodyClassName: spec.bodyClassName }),
		},
		spec.body,
	)
}

/** The quiet way out of the simple editor: a flow seeded with this rule and its destinations. */
const addStepsAction = (h: H, ruleId: string): Html =>
	hstack(
		h,
		{ gap: "2", wrap: true, className: "pt-2", attributes: [h.DataAttribute("slot", "add-steps")] },
		[
			typography(h, { size: "xs", tone: "muted" }, [
				"Need to wait, correlate or investigate before notifying?",
			]),
			textLink(h, { href: newFlowHref({ fromRule: ruleId }), size: "xs" }, ["Add steps"]),
		],
	)

const notifyCard = (h: H, model: Model, form: RuleForm, hasFlows: boolean): CardSpec => {
	const routedBy = hasFlows ? routingFlowOf(model.routingFlows, model.editingRuleId) : Option.none()
	return Option.match(routedBy, {
		onSome: (flow): CardSpec => ({
			card: "notify",
			lead: "Notify",
			summary: `Routed by ${flow.name}`,
			bodyClassName: SHORT_FIELDS,
			body: () => [
				routedByLine(h, flow),
				typography(h, { size: "xs", tone: "muted", as: "p" }, [
					"The flow decides who hears about it. This rule still checks and records breaches, and opens no incident of its own.",
				]),
			],
		}),
		onNone: (): CardSpec => ({
			card: "notify",
			lead: "Notify",
			summary: notifySummary(form, notifyNamesOf(model)),
			bodyClassName: SHORT_FIELDS,
			body: () => [
				...(hasFlows && isRoutingUnknown(model.routingFlows)
					? [routingUnknownLine(h, Message.ClickedRetryRoutingFlows())]
					: []),
				notificationsSection(h, model, form),
				...(hasFlows && model.editingRuleId !== null ? [addStepsAction(h, model.editingRuleId)] : []),
			],
		}),
	})
}

const surface = (
	h: H,
	model: Model,
	form: RuleForm,
	timeZone: string,
	hasFlows: boolean,
): ReadonlyArray<Html> => {
	const evaluated = evaluatedFormOf(form)
	// An anomaly rule has no condition to tune: the detector decides, so "Alert when" and the chart go.
	const isAnomaly = form.signalType === "anomaly"
	const isDefault = isProtectedDefault(model)
	const timing = draftTimingOf(model, form)
	const condition: CardSpec = {
		card: "condition",
		lead: "Alert when",
		hint: "The dashed line on the chart is your threshold.",
		summary: conditionSummary(form),
		bodyClassName: SHORT_FIELDS,
		body: () => [conditionFields(h, model, evaluated), noiseSection(h, model, evaluated)],
	}
	const cards: ReadonlyArray<CardSpec> = [
		{
			card: "watch",
			lead: "When",
			hint: isAnomaly
				? "Which anomalies this rule pages on."
				: "A built-in signal, or a query built like a dashboard widget.",
			summary: watchSummary(form, isDefault),
			body: () => [querySection(h, model, evaluated)],
		},
		...(isAnomaly ? [] : [condition]),
		notifyCard(h, model, form, hasFlows),
		{
			card: "name",
			lead: "Name",
			summary: nameSummary(form),
			bodyClassName: SHORT_FIELDS,
			body: () => [detailsSection(h, model, form)],
		},
	]
	return [
		h.div(
			[h.Class(cn("mx-auto w-full space-y-6", RULE_FORM_MAX_WIDTH))],
			[
				...noticeBanner(h, model.notices),
				...(isAnomaly ? [] : [liveChartHero(h, model, form, evaluated, timeZone)]),
				sentenceChain(
					h,
					{ label: "Rule" },
					Arr.map(cards, (spec) => ruleCard(h, model, form, timing, isDefault, spec)),
				),
			],
		),
		actionBar(h, model, form),
		templatesOverlay(h, model),
	]
}

const dialogSlot = createLazy()

const destinationDialog = (h: H, dialog: Model["destinationDialog"], grants: Model["grants"]): Html =>
	h.submodel({
		slotId: "alert-rule-destination",
		model: dialog,
		view: DestinationDialogView.view,
		viewInputs: { id: "alert-rule-destination", grants },
		toParentMessage: (message) => Message.GotDestinationDialogMessage({ message }),
	})

/** The rule's name as the page title; a new rule reads "New alert rule" until it is named. */
const titleOf = (h: H, model: Model): Html | undefined => {
	const form = model.form
	if (form === null) return model.status === "Loading" ? detailTitleSkeleton(h, false) : undefined
	const name = Str.trim(form.name)
	const isNew = model.editingRuleId === null
	return detailTitle(h, {
		kind: [isNew ? "New alert rule" : "Alert rule"],
		title: [name === "" ? "Unnamed rule" : name],
		placeholder: name === "",
	})
}

export const view = Submodel.defineView<Model, Message, PageViewInputs>((model, inputs, h) => {
	const form = model.form
	return h.div(
		[h.Class("contents"), h.OnMount(ResolveThemeColors({ tokens: RULE_CHART_TOKENS }))],
		[
			dashboardPage(
				h,
				{ titleContent: titleOf(h, model) },
				form !== null
					? surface(h, model, form, inputs.context.timeZone, inputs.context.hasAlertFlows === true)
					: [
							model.status === "Failed"
								? loadError(h)
								: model.status === "Unreadable"
									? unreadableRule(h)
									: formSkeleton(h),
						],
			),
			dialogSlot(destinationDialog, [h, model.destinationDialog, model.grants]),
		],
	)
})

export const breadcrumbsOf = (model: Model) => [
	{ label: "Alerts", href: "/alerts" },
	{ label: "Rules", href: "/alerts/rules" },
	{
		label: (model.form === null ? model.search.ruleId !== undefined : model.editingRuleId !== null)
			? "Edit rule"
			: "New rule",
	},
]
