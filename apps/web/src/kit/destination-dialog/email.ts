/** An `email` destination's member picker (Effect UI), as `page/alerts/destination/email-fields-view`. */
import type { Html } from "effect/ui/html"
import { initialsFrom } from "@maple/ui/lib/initials"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Combobox, inputId } from "@maple/views/kit/Combobox"
import { ComboboxChipsView } from "@maple/views/kit/ComboboxView"
import { AvatarFallback } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Field, FieldDescription, FieldError, type FieldIds, FieldLabel } from "@maple/views/kit/Field"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { MAX_EMAIL_MEMBER_RECIPIENTS } from "@maple/web-data/alerts/form-utils"
import { Array as Arr, Option, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { OrgMember } from "../../pages/alerts/model/shared/org-members"
import { IDLE } from "./chat"
import type { DestinationForm } from "./form"
import { DestinationDialogMessage as Msg } from "./messages"

type H = Html.H<Msg>

export const MEMBER_COMBOBOX_ID = "destination-email-members"

const IDS: FieldIds = {
	control: inputId(MEMBER_COMBOBOX_ID),
	label: "destination-email-members-label",
	error: "destination-email-members-error",
	description: "destination-email-members-description",
}

/** A member as the picker lists them: the email is the secondary line when a name is the label. */
export type MemberOption = Readonly<{ userId: string; label: string; meta: string | null }>

/** Members with an email; the server re-resolves the picked ids to emails on save. */
export const memberOptionsOf = (members: ReadonlyArray<OrgMember>): ReadonlyArray<MemberOption> =>
	Arr.flatMap(members, (member): ReadonlyArray<MemberOption> =>
		member.email === ""
			? []
			: [
					{
						userId: member.userId,
						label: member.name,
						meta: member.name === member.email ? null : member.email,
					},
				],
	)

/** The typeahead matches the label, never the id. */
export const visibleMemberIds = (
	options: ReadonlyArray<MemberOption>,
	query: string,
): ReadonlyArray<string> => {
	const needle = Str.toLocaleLowerCase()(Str.trim(query))
	return Arr.map(
		Arr.filter(
			options,
			(option) => needle === "" || Str.includes(needle)(Str.toLocaleLowerCase()(option.label)),
		),
		(option) => option.userId,
	)
}

const Avatar = (h: H, option: MemberOption | undefined) =>
	AvatarFallback(h, { className: "size-5" }, initialsFrom(option?.label ?? ""))

const MemberItem = (h: H, option: MemberOption | undefined, value: string) => [
	HStack(h, { gap: "2", shrink: true, as: "span" }).children(
		Avatar(h, option),
		Typography(h, { truncate: true, className: "min-w-0 flex-1" }).children(option?.label ?? value),
		option?.meta != null &&
			Typography(h, { size: "xs", tone: "muted", numeric: true, className: "shrink-0" }).children(
				option.meta,
			),
	),
]

export type EmailFieldsInputs = Readonly<{
	members: AsyncResult.AsyncResult<ReadonlyArray<OrgMember>, string>
	form: DestinationForm
	query: string
}>

/** The recipients field: chips for the picked members, typeahead over their names. */
export const EmailFields = (h: H, { members, form, query }: EmailFieldsInputs) => {
	const isTooMany = form.memberUserIds.length > MAX_EMAIL_MEMBER_RECIPIENTS
	const isLoaded = !AsyncResult.isInitial(members) && !members.waiting
	const isFailed = AsyncResult.isFailure(members) && Option.isNone(AsyncResult.value(members))
	const options = memberOptionsOf(Option.getOrElse(AsyncResult.value(members), () => []))
	const byId = new Map(Arr.map(options, (option) => [option.userId, option] as const))
	const items = visibleMemberIds(options, query)
	return Field(h, { className: "items-stretch gap-1.5", state: IDLE }).children(
		FieldLabel(h, { ids: IDS, className: "text-xs", state: IDLE }).children("Recipients"),
		isFailed
			? ErrorState(h, {
					variant: "inline",
					failure: toLoadFailure(members.cause),
					title: "Couldn't load workspace members",
					message: Option.getOrUndefined(AsyncResult.error(members)),
					onRetry: Msg.ClickedRetryMembers(),
				})
			: Combobox(h, {
					key: MEMBER_COMBOBOX_ID,
					props: {
						id: MEMBER_COMBOBOX_ID,
						mode: "multiple",
						items,
						selected: form.memberUserIds,
						isUnfiltered: true,
					},
					onEmit: (event) =>
						event._tag === "ChangedSelection"
							? Msg.ChangedMembers({ selected: event.selected })
							: event._tag === "ChangedInput"
								? Msg.TypedMember({ value: event.value })
								: undefined,
					view: (combobox) =>
						h.div.class("contents").children(
							ComboboxChipsView(h, combobox, {
								items,
								ariaLabelledBy: IDS.label,
								placeholder:
									form.memberUserIds.length === 0 ? "Select members…" : "Add member…",
								// Filtered here: Empty shows only when nothing matched (`not-empty:p-2`).
								emptyText:
									items.length === 0
										? isLoaded
											? query === ""
												? "No members in this workspace"
												: `No members match "${query}"`
											: "Loading members…"
										: "",
								isUnfiltered: true,
								chipLeading: (value) => Avatar(h, byId.get(value)),
								chipLabel: (value) => byId.get(value)?.label ?? value,
								renderItem: (value) => MemberItem(h, byId.get(value), value),
							}),
						),
				}),
		FieldDescription(h, { ids: IDS, className: "text-2xs", state: IDLE }).children(
			`Alert emails go to the selected workspace members (up to ${MAX_EMAIL_MEMBER_RECIPIENTS}).`,
		),
		isTooMany &&
			FieldError(h, { ids: IDS, className: "text-2xs", state: IDLE }).children(
				`Select at most ${MAX_EMAIL_MEMBER_RECIPIENTS} members.`,
			),
	)
}
