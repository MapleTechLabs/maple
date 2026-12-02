// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The General tab's props, Model, messages and the reads its view and update share. */
import * as Policy from "@maple/domain/policy"
import { UiSchema } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as Draft from "../../../../page/settings/kit/draft"
import type { AdminsInfo, OrgInfo } from "../../../queries/settings-general"

export const LOGO_INPUT_ID = "org-logo-input"

export const GeneralTabProps = Schema.Struct({
	orgId: Schema.String,
	grants: Schema.Array(Policy.PermissionName),
	/** The session answered: only then does the tab say what the viewer lacks. */
	isKnownMember: Schema.Boolean,
})
export type GeneralTabProps = typeof GeneralTabProps.Type

export const GeneralTabModel = Schema.Struct({
	name: Draft.DraftState(Schema.String),
	isSavingName: Schema.Boolean,
	isSavingLogo: Schema.Boolean,
	isDragging: Schema.Boolean,
	isLeaveOpen: Schema.Boolean,
	isLeaving: Schema.Boolean,
	isDeleteOpen: Schema.Boolean,
	confirmText: Schema.String,
	isDeleting: Schema.Boolean,
})
export type GeneralTabModel = typeof GeneralTabModel.Type

export const GENERAL_TAB_ENTRY: GeneralTabModel = {
	name: Draft.emptyDraft(),
	isSavingName: false,
	isSavingLogo: false,
	isDragging: false,
	isLeaveOpen: false,
	isLeaving: false,
	isDeleteOpen: false,
	confirmText: "",
	isDeleting: false,
}

const done = { error: Schema.String }

export const GeneralTabMessage = UiSchema.TaggedEnum({
	ReadOrganization: { name: Schema.String },
	ChangedName: { value: Schema.String },
	ClickedDiscardName: {},
	ClickedSaveName: {},
	SucceededSaveName: { submitted: Schema.String, sent: Schema.String },
	FailedSaveName: done,
	ClickedPickLogo: {},
	DraggedOverLogo: {},
	LeftLogo: {},
	PickedLogo: { files: Schema.Array(Schema.instanceOf(File)) },
	ClickedRemoveLogo: {},
	SucceededSetLogo: { isRemoved: Schema.Boolean },
	FailedSetLogo: done,
	ClickedLeave: {},
	ClosedLeave: {},
	ClickedConfirmLeave: {},
	SucceededLeave: {},
	FailedLeave: done,
	ClickedDelete: {},
	ClosedDelete: {},
	ChangedConfirmText: { value: Schema.String },
	ClickedConfirmDelete: {},
	SucceededDelete: {},
	FailedDelete: { failure: LoadFailure },
	CompletedSwitchAway: {},
})
export type GeneralTabMessage = typeof GeneralTabMessage.Type

export type GeneralQueries = Readonly<{
	org: AsyncResult.AsyncResult<OrgInfo | null, LoadFailure>
	admins: AsyncResult.AsyncResult<AdminsInfo, LoadFailure>
}>

/** The viewer may change the organization name and logo (`organization:manage`). */
export const canManage = (props: Pick<GeneralTabProps, "grants">): boolean =>
	Policy.can(props.grants, "organization:manage")

export const orgOf = (queries: Pick<GeneralQueries, "org">): Option.Option<OrgInfo> =>
	AsyncResult.isSuccess(queries.org) ? Option.fromNullishOr(queries.org.value) : Option.none()

const savedName = (queries: Pick<GeneralQueries, "org">): string =>
	Option.getOrElse(
		Option.map(orgOf(queries), (org) => org.name),
		() => "",
	)

const sameString = (a: string, b: string) => a === b

export const nameDraftOf = (model: GeneralTabModel, queries: Pick<GeneralQueries, "org">): string =>
	Draft.draftOf(model.name, savedName(queries))
export const isNameDirty = (model: GeneralTabModel, queries: Pick<GeneralQueries, "org">): boolean =>
	Draft.isDirty(model.name, savedName(queries), sameString)

export type LeaveEligibility = "allowed" | "checking" | "last-admin"

/** The last admin cannot leave; the count is unknown while it loads. */
export const leaveEligibilityOf = (
	props: GeneralTabProps,
	queries: Pick<GeneralQueries, "admins">,
): LeaveEligibility =>
	!canManage(props)
		? "allowed"
		: AsyncResult.isSuccess(queries.admins)
			? queries.admins.value.count > 1
				? "allowed"
				: "last-admin"
			: "checking"
