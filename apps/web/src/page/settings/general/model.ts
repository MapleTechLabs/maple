import * as Policy from "@maple/domain/policy"
import { MapleRegion } from "@maple/domain/organization-regions"
import { Schema } from "effect"
import { AsyncData, File } from "foldkit"
import { defineMessageUnion } from "foldkit/message"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as Dialog from "@maple/views/ui/dialog"
import { DraftState } from "../../../native/pages/settings/shared/draft"

// The General tab: the active Clerk organization's logo and name, its data region and the danger zone.

export const OrgInfo = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	hasImage: Schema.Boolean,
	region: MapleRegion,
})
export type OrgInfo = typeof OrgInfo.Type

/** One filtered page of admins: the count gates leaving, the first name fills the notice. */
export const AdminsInfo = Schema.Struct({
	count: Schema.Number,
	firstAdminName: Schema.NullOr(Schema.String),
})
export type AdminsInfo = typeof AdminsInfo.Type

/** `null`: no active organization (the empty state). */
export const OrgData = AsyncData.Schema(Schema.NullOr(OrgInfo), LoadFailure)
export const AdminsData = AsyncData.Schema(AdminsInfo, LoadFailure)

export const Model = Schema.Struct({
	grants: Schema.Array(Policy.PermissionName),
	org: OrgData.schema,
	admins: AdminsData.schema,
	name: DraftState(Schema.String),
	isSavingName: Schema.Boolean,
	isSavingLogo: Schema.Boolean,
	isDragging: Schema.Boolean,
	leaveDialog: Dialog.Model,
	isLeaving: Schema.Boolean,
	deleteDialog: Dialog.Model,
	confirmText: Schema.String,
	isDeleting: Schema.Boolean,
})
export type Model = typeof Model.Type

/** The viewer may change the organization name and logo (`organization:manage`). */
export const canManage = (model: Pick<Model, "grants">): boolean =>
	Policy.can(model.grants, "organization:manage")

const done = <A extends Schema.Top>(schema: A) => ({ result: Schema.Result(schema, Schema.String) })

export const Message = defineMessageUnion({
	CompletedFetchOrganization: { result: Schema.Result(Schema.NullOr(OrgInfo), LoadFailure) },
	CompletedFetchAdmins: { result: Schema.Result(AdminsInfo, LoadFailure) },
	ChangedName: { value: Schema.String },
	ClickedDiscardName: {},
	ClickedSaveName: {},
	CompletedSaveName: { submitted: Schema.String, sent: Schema.String, ...done(Schema.Void) },
	ClickedPickLogo: {},
	CompletedPickLogo: {},
	DraggedOverLogo: {},
	LeftLogo: {},
	PickedLogo: { files: Schema.Array(File.File) },
	ClickedRemoveLogo: {},
	CompletedSetLogo: { isRemoved: Schema.Boolean, ...done(Schema.Void) },
	ClickedLeave: {},
	GotLeaveDialogMessage: { message: Dialog.Message },
	ClickedConfirmLeave: {},
	CompletedLeave: done(Schema.Void),
	ClickedDelete: {},
	GotDeleteDialogMessage: { message: Dialog.Message },
	ChangedConfirmText: { value: Schema.String },
	ClickedConfirmDelete: {},
	CompletedDelete: { result: Schema.Result(Schema.Void, LoadFailure) },
	CompletedSwitchAway: {},
})
export type Message = typeof Message.Type
