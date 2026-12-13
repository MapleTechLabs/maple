// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Beside the chain: its name, notes and one-line preview, the rules that use it and its Delete. */
import type { AlertDestinationId } from "@maple/domain/http"
import { pluralize } from "@maple/ui/lib/format"
import { Button } from "@maple/views/kit/Button"
import { FieldInput, FieldLabel } from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { VStack } from "@maple/views/kit/Stack"
import { Textarea } from "@maple/views/kit/Textarea"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option } from "effect"
import { ruleHref } from "../../../kit/alert-links"
import { chainSummary } from "../model/shared/escalation-chains"
import { GatedControl } from "../../../kit/GatedControl"
import { descriptionError, nameError, previewOf } from "./form"
import { EscalationChainMessage as Msg } from "./messages"
import {
	type ChainView,
	ErrorText,
	type H,
	idsOf,
	isLocked,
	nameOr,
	personName,
	shown,
	stateOf,
} from "./view-targets"

/** The chain in one line, as it reads on the Routing section and in the rule editor. */
const Preview = (h: H, v: ChainView) => {
	const chain = previewOf(v.form)
	const summary =
		chain.steps.length === 0
			? "Pick who the first step pages to see the chain in one line."
			: chainSummary(chain, (id: AlertDestinationId) => nameOr(v.destinations, id, "Destination"), {
					userName: (id) => personName(v, id),
					scheduleName: (id) =>
						v.schedules === null ? undefined : nameOr(v.schedules, id, "Schedule"),
				})
	return VStack(h, { gap: "1.5" }).children(
		Typography(h, { size: "xs", tone: "muted", weight: "medium" }).children("Preview"),
		Typography(h, { size: "sm", as: "p", className: "break-words" }).children(summary),
	)
}

/** Name, notes and the one-line preview. */
const Details = (h: H, v: ChainView) => {
	const name = shown(v, nameError(v.form.name))
	const description = shown(v, descriptionError(v.form.description))
	const nameIds = idsOf("escalation-chain-name")
	const nameState = stateOf(v.form.name, Option.isSome(name))
	const notesIds = idsOf("escalation-chain-description")
	return Panel(h, { padded: "sm", className: "order-first gap-4 lg:order-none" }).children(
		VStack(h, { gap: "1.5" }).children(
			FieldLabel(h, { ids: nameIds, state: nameState }).children("Name"),
			FieldInput(h, { ids: nameIds, state: nameState, isDisabled: isLocked(v) })
				.attrs({ placeholder: "Checkout on-call", autocomplete: "off" })
				.value(v.form.name)
				.on("input", ({ value }) => Msg.ChangedName({ value })),
			ErrorText(h, name),
		),
		VStack(h, { gap: "1.5" }).children(
			FieldLabel(h, {
				ids: notesIds,
				state: stateOf(v.form.description, Option.isSome(description)),
			}).children("Notes"),
			Textarea(h, { id: notesIds.control, isDisabled: isLocked(v) })
				.attrs({
					"aria-labelledby": notesIds.label,
					placeholder: "Optional: who is on this chain and when to change it",
					rows: "2",
				})
				.value(v.form.description)
				.on("input", ({ value }) => Msg.ChangedDescription({ value })),
			ErrorText(h, description),
		),
		Preview(h, v),
	)
}

/** The rules whose tiers start this chain, as links; ones not synced yet are counted. */
const UsedBy = (h: H, v: ChainView) => {
	if (v.chain === null) return null
	const ruleIds = v.chain.rule_ids
	const rules = Arr.filter(v.rules ?? [], (rule) => Arr.some(ruleIds, (id) => id === rule.id))
	const others = Num.subtract(ruleIds.length, rules.length)
	return VStack(h, { gap: "1.5" }).children(
		Typography(h, { size: "xs", tone: "muted", weight: "medium" }).children(
			ruleIds.length === 0
				? "Not used by any rule"
				: `Used by ${ruleIds.length} ${pluralize(ruleIds.length, "rule")}`,
		),
		ruleIds.length > 0 &&
			h.ul.class("space-y-1").children(
				...Arr.map(rules, (rule) =>
					h.li.key(rule.id).children(
						Typography(h, { size: "sm" }).children(
							TextLink(h, { href: ruleHref(rule.id) }).children(rule.name),
						),
						// A paused rule starts no chain until it is resumed.
						!rule.enabled && Typography(h, { size: "xs", tone: "muted" }).children(" · paused"),
					),
				),
				others > 0 &&
					h.li.children(
						Typography(h, { size: "sm", tone: "muted" }).children(`and ${others} more`),
					),
			),
	)
}

/** Under the details: who uses the chain, and its quiet Delete. */
const Meta = (h: H, v: ChainView) => {
	const usedBy = UsedBy(h, v)
	if (usedBy === null && !v.isEdit) return null
	return VStack(h, { gap: "3", className: "px-1" }).children(
		usedBy,
		v.isEdit &&
			GatedControl(
				h,
				{ grants: v.grants },
				"oncall:manage",
				(isDenied) =>
					Button(
						h,
						{
							variant: "destructive-ghost",
							size: "sm",
							className: "-ml-2 self-start",
							isDisabled: isDenied || v.model.isSaving || v.model.isDeleting,
						},
						[Icon(h, "TrashIcon"), "Delete chain"],
					).on("click", Msg.ClickedDelete()),
				{ className: "self-start" },
			),
	)
}

// Below `lg` the aside dissolves into the grid: the details lead, the chain follows, then the rest.
export const Aside = (h: H, v: ChainView) =>
	h.aside.class("contents lg:sticky lg:top-0 lg:block lg:space-y-4").children(Details(h, v), Meta(h, v))
