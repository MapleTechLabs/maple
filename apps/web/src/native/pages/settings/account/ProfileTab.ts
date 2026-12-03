// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Profile tab: name and picture, and deleting the account. */
import { Command, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { initialsFrom } from "@maple/ui/lib/initials"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { AvatarFallback } from "@maple/views/kit/Display"
import { Field, FieldLabel } from "@maple/views/kit/Field"
import { warmAvatarTone } from "@maple/views/ui/avatar-tone"
import { Effect, Option, Schema, String as Str } from "effect"
import { signOutClearingSaved } from "../../../queries/persistence"
import { AccountSectionSkeleton } from "../../../kit/AccountSkeleton"
import { DangerRow, DangerZone } from "../../../kit/DangerZone"
import { checkImageFile, clickFileInput, ImageDropzone, TypeToConfirmField } from "../../../kit/ImageDropzone"
import { SaveBar } from "../../../kit/SaveBar"
import { SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import { settledWith, withUser, withUserReverified } from "./clerk-write"
import {
	AccountTextField,
	AccountUserTag,
	failureToasts,
	fieldIds,
	ReadAccountUser,
	stateFor,
	successToast,
	userOf,
} from "./shared"
import type { AccountUser } from "./user"

export const AVATAR_INPUT_ID = "account-avatar-input"

export const NameDraft = Schema.Struct({
	userId: Schema.String,
	firstName: Schema.String,
	lastName: Schema.String,
})
export type NameDraft = typeof NameDraft.Type

export const ProfileModel = Schema.Struct({
	draft: Schema.NullOr(NameDraft),
	/** The names last saved, for the user they were saved for: shown before the re-read lands. */
	saved: Schema.NullOr(NameDraft),
	isSavingName: Schema.Boolean,
	isSavingAvatar: Schema.Boolean,
	isDragging: Schema.Boolean,
	isDeleteOpen: Schema.Boolean,
	confirmText: Schema.String,
	isDeleting: Schema.Boolean,
})
export type ProfileModel = typeof ProfileModel.Type

export const PROFILE_ENTRY: ProfileModel = {
	draft: null,
	saved: null,
	isSavingName: false,
	isSavingAvatar: false,
	isDragging: false,
	isDeleteOpen: false,
	confirmText: "",
	isDeleting: false,
}

export const ProfileMessage = UiSchema.TaggedEnum({
	ChangedFirstName: { value: Schema.String },
	ChangedLastName: { value: Schema.String },
	ClickedSaveName: {},
	ClickedDiscardName: {},
	SavedName: { userId: Schema.String, firstName: Schema.String, lastName: Schema.String },
	FailedSaveName: { error: Schema.String },
	ClickedPickAvatar: {},
	DraggedOverAvatar: {},
	LeftAvatar: {},
	PickedAvatar: { files: Schema.Array(Schema.instanceOf(File)) },
	ClickedRemoveAvatar: {},
	SetAvatar: { isRemoved: Schema.Boolean },
	FailedSetAvatar: { error: Schema.String },
	ClickedDelete: {},
	ClosedDelete: {},
	ChangedConfirmText: { value: Schema.String },
	ClickedConfirmDelete: {},
	/** `afterSignOutUrl` takes the signed-out app to the sign-in page. */
	Deleted: {},
	FailedDelete: { error: Schema.String },
})
export type ProfileMessage = typeof ProfileMessage.Type
const Msg = ProfileMessage

export class SaveName extends Command.Service<SaveName>()("account/SaveName", {
	args: { userId: Schema.String, firstName: Schema.String, lastName: Schema.String },
	success: Msg,
	invalidates: () => [AccountUserTag],
}) {
	static readonly layer = this.toLayer(({ userId, firstName, lastName }) =>
		withUser("Couldn't update profile", (user) => user.update({ firstName, lastName })).pipe(
			settledWith(
				() => Msg.SavedName({ userId, firstName, lastName }),
				(error) => Msg.FailedSaveName({ error }),
			),
		),
	)
}

/** Opens the hidden picture input's picker. */
export class PickAvatar extends Command.Service<PickAvatar>()("account/PickAvatar", {}) {
	static readonly layer = this.toLayer(Effect.succeed(() => clickFileInput(AVATAR_INPUT_ID)))
}

export class SetAvatar extends Command.Service<SetAvatar>()("account/SetAvatar", {
	args: { file: Schema.NullOr(Schema.instanceOf(File)) },
	success: Msg,
	invalidates: () => [AccountUserTag],
}) {
	static readonly layer = this.toLayer(({ file }) =>
		withUser(
			file === null ? "Couldn't remove profile picture" : "Couldn't update profile picture",
			(user) => user.setProfileImage({ file }),
		).pipe(
			settledWith(
				() => Msg.SetAvatar({ isRemoved: file === null }),
				(error) => Msg.FailedSetAvatar({ error }),
			),
		),
	)
}

/** `user.delete()`, then `signOut()`: the session is gone with the user. */
export class DeleteAccount extends Command.Service<DeleteAccount>()("account/DeleteAccount", {
	success: Msg,
}) {
	static readonly layer = this.toLayer(() =>
		withUserReverified("Couldn't delete account", (user) => user.delete()).pipe(
			Effect.tap(() => signOutClearingSaved),
			settledWith(
				() => Msg.Deleted(),
				(error) => Msg.FailedDelete({ error }),
			),
		),
	)
}

/** The user as the page shows it: a name just saved stands in until the re-read has it. */
export const shownUser = (model: ProfileModel, user: AccountUser): AccountUser =>
	model.saved !== null && model.saved.userId === user.id
		? { ...user, firstName: model.saved.firstName, lastName: model.saved.lastName }
		: user

/** The name fields: the edits typed against this user, else the saved name. */
export const namesOf = (model: ProfileModel, user: AccountUser) =>
	model.draft !== null && model.draft.userId === user.id
		? { firstName: model.draft.firstName, lastName: model.draft.lastName }
		: { firstName: user.firstName, lastName: user.lastName }

export const isNameDirty = (model: ProfileModel, user: AccountUser): boolean => {
	const names = namesOf(model, user)
	return Str.trim(names.firstName) !== user.firstName || Str.trim(names.lastName) !== user.lastName
}

/** A user has no unique display name to type back, so the primary email is the confirm string. */
export const isConfirmMatching = (model: ProfileModel, user: AccountUser): boolean =>
	user.primaryEmail !== null &&
	user.primaryEmail.length > 0 &&
	Str.trim(model.confirmText) === user.primaryEmail

export const ProfileTabDef = Html.component({
	name: "AccountProfileTab",
	props: Schema.Struct({}),
	model: ProfileModel,
	message: Msg,
	queries: { user: { query: ReadAccountUser, args: () => ({}) } },
})

type H = Html.H<ProfileMessage>
type Impl = Parameters<typeof ProfileTabDef.make>[0]
type Dollar = Parameters<Extract<Impl["update"], { readonly ClickedSaveName: unknown }>["ClickedSaveName"]>[0]

const DANGER_DESCRIPTION =
	"Permanently delete your Maple account. You are removed from every organization you belong to. Organizations you own, and the telemetry in them, are not deleted: hand them over or delete them first."

/** The initials in the dropzone, until avatar images are rendered. */
const UserAvatar = (h: H, name: string) =>
	AvatarFallback(
		h,
		{
			corners: "square",
			fill: "muted",
			size: "lg",
			className: "size-full",
			fallbackClassName: `font-medium ${warmAvatarTone(name)}`,
		},
		initialsFrom(name),
	)

const ProfileSection = (h: H, model: ProfileModel, user: AccountUser) => {
	const names = namesOf(model, user)
	const displayName = user.fullName ?? user.primaryEmail ?? "You"
	const pictureState = stateFor("")
	return SettingsSection(
		h,
		{
			id: "account-profile",
			title: "Profile",
			description: ["Your name and picture as they appear to other members of your organizations."],
		},
		[
			h.div.class("space-y-4 max-w-md").children(
				Field(h, { state: pictureState }).children(
					FieldLabel(h, { ids: fieldIds("account-picture"), state: pictureState }).children(
						"Profile picture",
					),
					ImageDropzone(h, {
						inputId: AVATAR_INPUT_ID,
						preview: UserAvatar(h, displayName),
						isUploading: model.isSavingAvatar,
						isDragging: model.isDragging,
						targetLabel: "Change profile picture",
						changeLabel: "Change picture",
						onPick: Msg.ClickedPickAvatar(),
						onFiles: (files) => Msg.PickedAvatar({ files }),
						onDragOver: Msg.DraggedOverAvatar(),
						onDragLeave: Msg.LeftAvatar(),
						...(user.hasImage && { onRemove: Msg.ClickedRemoveAvatar() }),
					}),
				),
				h.div.class("grid grid-cols-2 gap-3").children(
					AccountTextField(h, {
						id: "account-first-name",
						label: "First name",
						value: names.firstName,
						onInput: (value) => Msg.ChangedFirstName({ value }),
						autoComplete: "given-name",
						placeholder: "First name",
						isDisabled: model.isSavingName,
					}),
					AccountTextField(h, {
						id: "account-last-name",
						label: "Last name",
						value: names.lastName,
						onInput: (value) => Msg.ChangedLastName({ value }),
						autoComplete: "family-name",
						placeholder: "Last name",
						isDisabled: model.isSavingName,
					}),
				),
			),
		],
	)
}

const DeleteSection = (h: H, user: AccountUser) =>
	user.deleteSelfEnabled
		? [
				DangerZone(h, { id: "account-danger", description: [DANGER_DESCRIPTION] }, [
					DangerRow(h, {
						title: "Delete account",
						description: [
							"Delete ",
							user.primaryEmail ?? "your account",
							" and sign out everywhere.",
						],
						action: Button(h, { variant: "destructive", size: "sm" }, ["Delete account"]).on(
							"click",
							Msg.ClickedDelete(),
						),
					}),
				]),
			]
		: []

const DeleteDialog = (h: H, model: ProfileModel, user: AccountUser) =>
	ConfirmDialog(h, {
		id: "account-delete",
		open: model.isDeleteOpen,
		onClose: Msg.ClosedDelete(),
		title: "Delete your account?",
		description:
			"Your profile, sign-in methods and organization memberships are permanently deleted, and every session is signed out. This cannot be undone.",
		confirmLabel: "Delete account",
		isPending: model.isDeleting,
		isConfirmDisabled: !isConfirmMatching(model, user),
		onConfirm: Msg.ClickedConfirmDelete(),
		children: [
			TypeToConfirmField(h, {
				id: "account-delete-confirm",
				expected: user.primaryEmail ?? "",
				value: model.confirmText,
				onInput: (value) => Msg.ChangedConfirmText({ value }),
			}),
		],
	})

const currentUser = ($: Dollar): AccountUser | null => {
	const user = userOf($.queries)
	return user === null ? null : shownUser($.model, user)
}

const editName = ($: Dollar, patch: Readonly<{ firstName?: string; lastName?: string }>) => {
	const user = currentUser($)
	return user === null
		? $.model
		: $.evolve({ draft: { userId: user.id, ...namesOf($.model, user), ...patch } })
}

const startAvatar = ($: Dollar, file: File | null) =>
	$.model.isSavingAvatar
		? $.model
		: $.evolve({ isSavingAvatar: true, isDragging: false }).run(SetAvatar.make({ file }))

export const profileTabImpl: Impl = {
	init: ($) => $.set(PROFILE_ENTRY),
	update: {
		ChangedFirstName: ($, { value }) => editName($, { firstName: value }),
		ChangedLastName: ($, { value }) => editName($, { lastName: value }),
		ClickedSaveName: ($) => {
			const user = currentUser($)
			if (user === null || $.model.isSavingName || !isNameDirty($.model, user)) return $.model
			const names = namesOf($.model, user)
			return $.evolve({ isSavingName: true }).run(
				SaveName.make({
					userId: user.id,
					firstName: Str.trim(names.firstName),
					lastName: Str.trim(names.lastName),
				}),
			)
		},
		ClickedDiscardName: ($) => ($.model.isSavingName ? $.model : $.evolve({ draft: null })),
		// The saved names show at once; a draft typed past them while saving stays.
		SavedName: ($, sent) => {
			const saved = { userId: sent.userId, firstName: sent.firstName, lastName: sent.lastName }
			const next = { ...$.model, isSavingName: false, saved }
			const user = userOf($.queries)
			const isDirty = user !== null && isNameDirty(next, shownUser(next, user))
			return $.evolve({ isSavingName: false, saved, ...(!isDirty && { draft: null }) }).run(
				successToast("Profile updated"),
			)
		},
		FailedSaveName: ($, { error }) => $.evolve({ isSavingName: false }).run(...failureToasts(error)),
		ClickedPickAvatar: ($) => ($.model.isSavingAvatar ? $.model : $.run(PickAvatar.make({}))),
		DraggedOverAvatar: ($) => $.evolve({ isDragging: true }),
		LeftAvatar: ($) => $.evolve({ isDragging: false }),
		PickedAvatar: ($, { files }) =>
			Option.match(Option.fromNullishOr(files[0]), {
				onNone: () => $.evolve({ isDragging: false }),
				onSome: (file) =>
					Option.match(checkImageFile(file), {
						onNone: () => startAvatar($, file),
						onSome: (problem) => $.evolve({ isDragging: false }).run(...failureToasts(problem)),
					}),
			}),
		ClickedRemoveAvatar: ($) => startAvatar($, null),
		SetAvatar: ($, { isRemoved }) =>
			$.evolve({ isSavingAvatar: false }).run(
				successToast(isRemoved ? "Profile picture removed" : "Profile picture updated"),
			),
		FailedSetAvatar: ($, { error }) => $.evolve({ isSavingAvatar: false }).run(...failureToasts(error)),
		ClickedDelete: ($) => $.evolve({ isDeleteOpen: true }),
		// Closed, the typed confirmation is dropped; held open while the delete runs.
		ClosedDelete: ($) =>
			$.model.isDeleting ? $.model : $.evolve({ isDeleteOpen: false, confirmText: "" }),
		ChangedConfirmText: ($, { value }) => $.evolve({ confirmText: value }),
		ClickedConfirmDelete: ($) => {
			const user = currentUser($)
			return user === null || $.model.isDeleting || !isConfirmMatching($.model, user)
				? $.model
				: $.evolve({ isDeleting: true }).run(DeleteAccount.make({}))
		},
		Deleted: ($) => $.evolve({ isDeleting: false }),
		FailedDelete: ($, { error }) => $.evolve({ isDeleting: false }).run(...failureToasts(error)),
	},
	view: (h, model) => {
		const read = userOf(h.queries)
		if (read === null) return AccountSectionSkeleton(h)
		const user = shownUser(model, read)
		return SettingsSections(h, [
			ProfileSection(h, model, user),
			...DeleteSection(h, user),
			...SaveBar(h, {
				isDirty: isNameDirty(model, user),
				isPending: model.isSavingName,
				onDiscard: Msg.ClickedDiscardName(),
				onSave: Msg.ClickedSaveName(),
			}),
			DeleteDialog(h, model, user),
		])
	},
}

export const ProfileTab = ProfileTabDef.make(profileTabImpl)

export const profileTabLayers = [
	SaveName.layer,
	PickAvatar.layer,
	SetAvatar.layer,
	DeleteAccount.layer,
] as const
