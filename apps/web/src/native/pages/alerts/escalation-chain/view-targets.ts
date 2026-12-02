// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What the editor's views read, and a step's target chips and picker entries. */
import type { AlertDestinationId } from "@maple/domain/http"
import type { V2EscalationChain, V2EscalationTarget, V2OnCallSchedule } from "@maple/domain/http/v2"
import type { Html } from "@effect/ui/html"
import type * as Policy from "@maple/domain/policy"
import {
	type AlertDestinationRow,
	type AlertRuleRow,
	rowToAlertDestinationDocument,
} from "@maple/web-data/collections/alerts"
import { FieldErrorText } from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import type { MenuEntry, MenuItemEntry } from "@maple/views/kit/MenuView"
import { PersonAvatar } from "@maple/views/kit/PersonAvatar"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import type { FieldIds, FieldState } from "@maple/views/ui/field.helpers"
import { hstackClass } from "@maple/views/ui/stack.helpers"
import { Array as Arr, Option, String as Str } from "effect"
import {
	CANNOT_RESPOND_REASON,
	routingTabHref,
	unableToRespond,
} from "../../../../page/alerts/shared/escalation-chains"
import { memberName, memberOf, type OrgMember } from "../../../../page/alerts/shared/org-members"
import type { PickedChip } from "../../../kit/PickChips"
import { ProviderLogo } from "../../../kit/ProviderLogo"
import type { EscalationChainModel } from "./def"
import { removeTargetButtonId } from "./def"
import { type Form, type StepDraft, targetKey } from "./form"
import { EscalationChainMessage as Msg } from "./messages"

export type H = Html.H<Msg>

/** Everything the editor draws from: the Model, the form as it stands and the reads. */
export type ChainView = Readonly<{
	model: EscalationChainModel
	form: Form
	chain: V2EscalationChain | null
	isEdit: boolean
	mayManage: boolean
	grants: ReadonlyArray<Policy.Permission>
	/** `null` until they load, and after a failed read (`isMembersFailed`). */
	members: ReadonlyArray<OrgMember> | null
	isMembersFailed: boolean
	schedules: ReadonlyArray<V2OnCallSchedule> | null
	isSchedulesFailed: boolean
	destinations: ReadonlyArray<AlertDestinationRow> | null
	rules: ReadonlyArray<AlertRuleRow> | null
}>

export const nameOr = <A extends { readonly id: string; readonly name: string }>(
	rows: ReadonlyArray<A> | null,
	id: string,
	fallback: string,
): string =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(rows ?? [], (row) => row.id === id),
			(row) => row.name,
		),
		() => (rows === null ? fallback : `Unavailable ${Str.toLowerCase(fallback)}`),
	)

/** A person by id; someone removed from the org reads "Unavailable member", as a deleted destination does. */
export const personName = (v: ChainView, userId: string): string =>
	memberName(v.members, userId, "Unavailable member")

/** A field's error once a save was tried, or at once for a number typed out of range. */
export const shown = (v: ChainView, error: Option.Option<string>, isImmediate = false) =>
	v.model.isShowingErrors || isImmediate ? error : Option.none<string>()

export const ErrorText = (h: H, error: Option.Option<string>) =>
	Option.match(error, {
		onNone: () => null,
		onSome: (text) => FieldErrorText(h).attr("role", "alert").children(text),
	})

export const isOutOfRange = (raw: string, error: Option.Option<string>) => raw !== "" && Option.isSome(error)

export const idsOf = (id: string): FieldIds => ({ control: id, label: `${id}-label`, error: `${id}-error` })

export const stateOf = (value: string, isInvalid: boolean): FieldState => ({
	isInvalid,
	isDirty: false,
	isFilled: value !== "",
	isFocused: false,
	isTouched: false,
})

/** Nothing can be typed: a save is in flight, or the viewer may only read the chain. */
export const isLocked = (v: ChainView): boolean => v.model.isSaving || !v.mayManage

/** A destination's own mark (Slack, PagerDuty, email); a bell once the destination is gone. */
const destinationMedia = (h: H, v: ChainView, id: AlertDestinationId) =>
	Option.match(
		Option.flatMap(
			Arr.findFirst(v.destinations ?? [], (row) => row.id === id),
			rowToAlertDestinationDocument,
		),
		{
			onNone: () => Icon(h, "BellIcon", { size: 14, className: "shrink-0 text-muted-foreground" }),
			onSome: (destination) =>
				ProviderLogo(h, {
					type: destination.type,
					chatConnector: destination.chatConnector ?? undefined,
					size: 30,
					isBare: true,
					className: hstackClass({ className: "shrink-0" }),
					isLogoBroken: Arr.contains(v.model.brokenLogos, destination.type),
					onLogoError: Msg.FailedLoadProviderLogo({ type: destination.type }),
				}),
		},
	)

/** Who a schedule pages right now, once the schedules have loaded. */
const onCallNote = (v: ChainView, scheduleId: string): string | undefined =>
	Option.getOrUndefined(
		Option.map(
			Arr.findFirst(v.schedules ?? [], (schedule) => schedule.id === scheduleId),
			(schedule) =>
				schedule.on_call_now === null
					? "nobody on call"
					: `${personName(v, schedule.on_call_now.user_id)} on call`,
		),
	)

/** A picked target's chip: a destination's logo, a member's avatar, a schedule's calendar. */
export const targetChip = (
	h: H,
	v: ChainView,
	key: string,
	index: number,
	target: V2EscalationTarget,
): PickedChip<Msg> => {
	const onRemove = Msg.ClickedRemoveTarget({ key, target: targetKey(target) })
	const removeId = removeTargetButtonId(key, targetKey(target))
	// The step is named: the same target may sit on several steps.
	const onStep = `on step ${index + 1}`
	switch (target.type) {
		case "destination": {
			const name = nameOr(v.destinations, target.destination_id, "Destination")
			return {
				key: targetKey(target),
				label: name,
				media: destinationMedia(h, v, target.destination_id),
				removeLabel: `Stop notifying ${name} ${onStep}`,
				removeId,
				onRemove,
			}
		}
		case "user": {
			const name = personName(v, target.user_id)
			return {
				key: targetKey(target),
				label: name,
				// Paging them stays allowed: the mark says they cannot act on the page.
				warning:
					unableToRespond([target], v.members).length === 0 ? undefined : CANNOT_RESPOND_REASON,
				media: PersonAvatar(h, {
					name,
					size: "xs",
					imageUrl: Option.getOrUndefined(
						Option.map(memberOf(v.members, target.user_id), (member) => member.imageUrl),
					),
				}),
				removeLabel: `Stop paging ${name} ${onStep}`,
				removeId,
				onRemove,
			}
		}
		case "schedule": {
			const name = nameOr(v.schedules, target.schedule_id, "Schedule")
			return {
				key: targetKey(target),
				label: name,
				media: Icon(h, "CalendarIcon", { size: 14, className: "shrink-0 text-muted-foreground" }),
				detail: onCallNote(v, target.schedule_id),
				removeLabel: `Stop paging ${name} ${onStep}`,
				removeId,
				onRemove,
			}
		}
	}
}

/** The picker with nothing to offer: where a destination is made (in its own tab, keeping the draft). */
const NothingToAdd = <M>(h: Html.H<M>, v: ChainView) =>
	h.div
		.class("px-2 py-1.5")
		.children(
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				(v.destinations ?? []).length === 0
					? "No destinations yet. "
					: "Everything is on this step already. ",
				TextLink(h, { href: routingTabHref() })
					.attrs({ target: "_blank", rel: "noopener" })
					.children("Create a destination"),
			),
		)

const loadingEntry = <M>(label: string): MenuEntry<M> => ({ _tag: "Label", label })

/** What the picker adds to a person whose role cannot respond, so the choice is informed. */
const CANNOT_RESPOND_ITEM: Pick<MenuItemEntry<never>, "meta" | "metaTone" | "tooltip"> = {
	meta: "Can't respond",
	metaTone: "warning",
	tooltip: { content: [CANNOT_RESPOND_REASON] },
}

/** The target picker: destinations, people and schedules not yet on the step, by kind. */
export const addEntries = <M>(h: Html.H<M>, v: ChainView, step: StepDraft): ReadonlyArray<MenuEntry<M>> => {
	const picked = new Set(Arr.map(step.targets, targetKey))
	const group = (
		groupLabel: string,
		items: ReadonlyArray<Omit<MenuItemEntry<M>, "_tag">>,
	): ReadonlyArray<MenuEntry<M>> => {
		const open = Arr.filter(items, (item) => !picked.has(item.value))
		return open.length === 0
			? []
			: [
					{
						_tag: "Group",
						label: groupLabel,
						entries: Arr.map(open, (item): MenuEntry<M> => ({ _tag: "Item", ...item })),
					},
				]
	}
	const entries: ReadonlyArray<MenuEntry<M>> = [
		...(v.destinations === null
			? [loadingEntry<M>("Loading destinations")]
			: group(
					"Destinations",
					Arr.map(v.destinations, (row) => ({ value: `destination:${row.id}`, label: row.name })),
				)),
		...(v.members === null
			? [loadingEntry<M>(v.isMembersFailed ? "People could not be loaded" : "Loading people")]
			: group(
					"People",
					Arr.map(v.members, (member) => ({
						value: `user:${member.userId}`,
						label: member.name,
						...(member.canRespondToIncidents ? undefined : CANNOT_RESPOND_ITEM),
					})),
				)),
		...(v.schedules === null
			? [loadingEntry<M>(v.isSchedulesFailed ? "Schedules could not be loaded" : "Loading schedules")]
			: group(
					"Whoever is on call on",
					Arr.map(v.schedules, (schedule) => ({
						value: `schedule:${schedule.id}`,
						label: schedule.name,
					})),
				)),
	]
	return entries.length === 0 ? [{ _tag: "Content", content: NothingToAdd(h, v) }] : entries
}
