// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** "Notify": one list per tier, its escalation chain, Send test while anything is picked, and the template. */
import { ALERT_TEMPLATE_VARIABLES, type AlertDestinationId, type EscalationChainId } from "@maple/domain/http"
import { comparatorSupportsTiers } from "@maple/web-data/alerts/form-utils"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Field, FieldInput, FieldLabel } from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Textarea } from "@maple/views/kit/Textarea"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { triggerId } from "@maple/views/ui/overlay/popup-state"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr, Option } from "effect"
import type { RuleForm, Tier } from "../../../../page/alerts/editor/form"
import { chainSelectIdOf, NO_CHAIN } from "../../../../page/alerts/editor/form-steps"
import { ALERT_SEVERITY_LABEL } from "../../../../page/alerts/shared/badges"
import { chainSummary, newChainHref } from "../../../../page/alerts/shared/escalation-chains"
import { TokenButton } from "../../../kit/QuietButtons"
import { FormSelect } from "./form-select"
import { RuleEditorMessage as Msg } from "./messages"
import { fieldStateOf, idsOf } from "./view-fields"
import { DestinationList } from "./view-notify"
import type { EditorView, H } from "./view-state"

const TITLE_PLACEHOLDER = "{{ event.emoji }} {{ rule.name }}: {{ event.label }}"
const BODY_PLACEHOLDER = Arr.join(
	[
		"{{ signal.label }} is *{{ value }}* ({{ comparator.label }} {{ threshold }}) over the last {{ window }}.",
		"*Severity:* {{ severity }} · *Group:* {{ group }}",
	],
	"\n",
)

const TierHeading = (h: H, severity: "warning" | "critical", text: string) =>
	h.p.class("flex items-center gap-1.5 text-xs font-medium text-muted-foreground").children(
		StatusDot(h, {
			tone: "custom",
			className: severity === "critical" ? "bg-severity-error" : "bg-severity-warn",
		}),
		text,
	)

/** The chain select's options: None, the org's chains, and a saved one the list no longer has. */
const chainOptions = (v: EditorView, chainId: EscalationChainId | null) => {
	const chains = v.chains ?? []
	const isMissing = chainId !== null && !Arr.some(chains, (chain) => chain.id === chainId)
	return [
		{ value: NO_CHAIN, label: "None" },
		...(isMissing
			? [{ value: chainId, label: v.chains === null ? "Saved chain" : "Unavailable chain" }]
			: []),
		...Arr.map(chains, (chain) => ({ value: chain.id, label: chain.name })),
	]
}

/** The escalation chain a tier starts on top of its destinations. */
const ChainPicker = (
	h: H,
	v: EditorView,
	tier: Tier,
	chainId: EscalationChainId | null,
	destinationIds: ReadonlyArray<AlertDestinationId>,
	label: string,
	isRouteRequired: boolean,
	isRevealed: boolean,
) => {
	const id = chainSelectIdOf(tier)
	const ids = idsOf(id, false)
	const value = chainId ?? NO_CHAIN
	const isUnrouted = isRevealed && isRouteRequired && chainId === null && destinationIds.length === 0
	const state = { ...fieldStateOf(value, undefined), isInvalid: isUnrouted }
	const nameOf = (destinationId: AlertDestinationId) =>
		Option.getOrElse(
			Option.map(
				Arr.findFirst(v.destinations, (destination) => destination.id === destinationId),
				(destination) => destination.name,
			),
			() => "an unavailable destination",
		)
	const selected = Arr.findFirst(v.chains ?? [], (chain) => chain.id === chainId)
	const note = Option.match(selected, {
		onSome: (chain) => [
			Typography(h, { size: "xs", tone: "muted", as: "p", className: "break-words" }).children(
				chainSummary(chain, nameOf),
			),
		],
		onNone: () => [
			...(v.isChainsFailed
				? [
						Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
							chainId === null
								? "Couldn't load escalation chains; reload the page to pick one"
								: "Couldn't load escalation chains; reload the page to change this one",
						),
					]
				: []),
			...(isUnrouted
				? [
						Typography(h, { size: "xs", tone: "destructive", as: "p" })
							.attr("id", ids.error)
							.children("Pick a destination or an escalation chain"),
					]
				: []),
		],
	})
	return FormSelect(h, id, value, chainOptions(v, chainId), {
		className: "w-full sm:w-80",
		labelledBy: ids.label,
		errorId: isUnrouted ? ids.error : undefined,
		toView: (parts) =>
			Field(h, { className: "items-stretch gap-1.5", state }).children(
				HStack(h, { gap: "3", wrap: true }).children(
					FieldLabel(h, { ids, state, className: "text-xs" }).children(label),
					TextLink(h, { size: "xs", href: newChainHref(), tone: "muted" })
						.attrs({ target: "_blank", rel: "noopener" })
						.children("Create a chain"),
				),
				...parts,
				...note,
			),
	})
}

const TierRouting = (
	h: H,
	v: EditorView,
	tier: Tier,
	destinationIds: ReadonlyArray<AlertDestinationId>,
	chainId: EscalationChainId | null,
	tiered: boolean,
	isRouteRequired: boolean,
	isRevealed: boolean,
	emptyText: string,
) =>
	VStack(h, { gap: "3" }).children(
		DestinationList(h, v, tier, destinationIds, emptyText),
		ChainPicker(
			h,
			v,
			tier,
			chainId,
			destinationIds,
			// Two tiers render two pickers, so each needs its own accessible name.
			tiered ? `${ALERT_SEVERITY_LABEL[tier]} escalation chain` : "Escalation chain",
			isRouteRequired,
			isRevealed,
		),
	)

/** "Insert a variable": one button per template variable. */
const Variables = (h: H) =>
	h.div
		.class("space-y-1.5")
		.children(
			Typography(h, { size: "xs", tone: "muted" }).children("Insert a variable:"),
			HStack(h, { gap: "1", align: "stretch", wrap: true }).children(
				...Arr.map(ALERT_TEMPLATE_VARIABLES, (variable) =>
					TokenButton(h, variable.key).on(
						"click",
						Msg.ClickedTemplateVariable({ key: variable.key }),
					),
				),
			),
		)

/** Collapsed until opened, or open when the rule has one. */
const MessageTemplate = (h: H, v: EditorView) => {
	const form = v.form
	const mounted = v.model.mountedForm
	const hasTemplate = form.notificationTitle.length > 0 || form.notificationBody.length > 0
	const isOpen = v.model.isMessageTemplateOpen
	const titleState = fieldStateOf(form.notificationTitle, mounted?.notificationTitle)
	const bodyState = fieldStateOf(form.notificationBody, mounted?.notificationBody)
	const titleIds = idsOf("notification-title", false)
	const bodyIds = idsOf("notification-body", false)
	return h.div.children(
		Pressable(h, {
			className:
				"flex w-full items-center justify-between gap-2 text-left text-xs font-medium text-muted-foreground hover:text-foreground active:text-foreground",
		})
			.attr("aria-expanded", isOpen ? "true" : "false")
			.on("click", Msg.ToggledMessageTemplate())
			.children(
				HStack(h, { gap: "1.5", as: "span" }).children(
					Icon(h, isOpen ? "ChevronDownIcon" : "ChevronRightIcon", { size: 12 }),
					"Message template",
				),
				hasTemplate &&
					!isOpen &&
					Badge(h, { variant: "live", pill: true, size: "xs" }).children("Customized"),
			),
		isOpen &&
			h.div.class("mt-3 space-y-3").children(
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					"Customize the Slack / Discord / PagerDuty message. Leave blank to use Maple's default format. Supports ",
					InlineCode(h).children("{{ variable }}"),
					" substitution.",
				),
				Field(h, { className: "items-stretch gap-1.5", state: titleState }).children(
					FieldLabel(h, { ids: titleIds, state: titleState }).children("Title"),
					FieldInput(h, { ids: titleIds, state: titleState })
						.attr("placeholder", TITLE_PLACEHOLDER)
						.value(form.notificationTitle)
						.on("input", ({ value }) => Msg.ChangedField({ field: "notificationTitle", value })),
				),
				Field(h, { className: "items-stretch gap-1.5", state: bodyState }).children(
					FieldLabel(h, { ids: bodyIds, state: bodyState }).children("Body (Markdown)"),
					Textarea(h, {
						id: "notification-body",
						className: typographyClass({ size: "xs", mono: true }),
					})
						.attrs({ "aria-labelledby": bodyIds.label, placeholder: BODY_PLACEHOLDER, rows: "4" })
						.value(form.notificationBody)
						.on("input", ({ value }) => Msg.ChangedField({ field: "notificationBody", value })),
				),
				Variables(h),
			),
	)
}

/** A tier's chain by name, for the empty destination list: "the Checkout on-call chain". */
const chainPhrase = (v: EditorView, chainId: EscalationChainId | null): string | null =>
	chainId === null
		? null
		: Option.match(
				Arr.findFirst(v.chains ?? [], (chain) => chain.id === chainId),
				{ onNone: () => "its escalation chain", onSome: (chain) => `the ${chain.name} chain` },
			)

/** What a tier with no destinations of its own still reaches, so the list never contradicts the chain. */
const emptyTextOf = (
	v: EditorView,
	form: RuleForm,
	escalation: RuleForm["escalation"],
	tier: Tier,
): string => {
	if (tier === "warning" || escalation === null) {
		const chain = chainPhrase(v, form.escalationChainId)
		return chain === null
			? "No one is notified yet"
			: `No destinations. Notifications go through ${chain}.`
	}
	const chain = chainPhrase(v, escalation.escalationChainId)
	if (form.destinationIds.length > 0)
		return `No extra destinations. Critical also goes to the warning destinations${chain === null ? "." : ` and ${chain}.`}`
	return chain === null
		? "No one is notified yet"
		: `No destinations of its own. Critical goes through ${chain}.`
}

export const NotificationsSection = (h: H, v: EditorView) => {
	const form = v.form
	const isRevealed = (tier: Tier) => v.invalid.has(triggerId(chainSelectIdOf(tier)))
	const escalation = comparatorSupportsTiers(form.comparator) ? form.escalation : null
	const isRouteRequired = form.signalType !== "anomaly"
	const isAnySelected = Arr.some(
		v.destinations,
		(d) => form.destinationIds.includes(d.id) || (escalation?.destinationIds.includes(d.id) ?? false),
	)
	return VStack(h, { gap: "4" }).children(
		isAnySelected &&
			HStack(h, { align: "stretch", justify: "end" }).children(
				Button(h, { variant: "outline", size: "sm", isLoading: v.model.test?.kind === "send" }, [
					Icon(h, "PaperPlaneIcon", { size: 12 }),
					"Send test",
				]).on("click", Msg.ClickedSendTest()),
			),
		escalation === null
			? TierRouting(
					h,
					v,
					"warning",
					form.destinationIds,
					form.escalationChainId,
					false,
					isRouteRequired,
					isRevealed("warning"),
					emptyTextOf(v, form, escalation, "warning"),
				)
			: h.div
					.class("space-y-4")
					.children(
						form.signalType === "anomaly" &&
							Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
								"Maple rates each anomaly warning or critical by how far it strays from its baseline.",
							),
						h.div
							.class("space-y-1.5")
							.children(
								TierHeading(h, "warning", ALERT_SEVERITY_LABEL.warning),
								TierRouting(
									h,
									v,
									"warning",
									form.destinationIds,
									form.escalationChainId,
									true,
									isRouteRequired,
									isRevealed("warning"),
									emptyTextOf(v, form, escalation, "warning"),
								),
							),
						h.div
							.class("space-y-1.5")
							.children(
								TierHeading(h, "critical", "Critical, on top of the warning destinations"),
								TierRouting(
									h,
									v,
									"critical",
									escalation.destinationIds,
									escalation.escalationChainId,
									true,
									isRouteRequired,
									isRevealed("critical"),
									emptyTextOf(v, form, escalation, "critical"),
								),
							),
					),
		MessageTemplate(h, v),
	)
}
