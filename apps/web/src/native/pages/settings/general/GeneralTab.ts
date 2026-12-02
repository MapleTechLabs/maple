// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The General tab: the organization's logo and name, its data region and the danger zone. */
import { Html } from "@effect/ui/html"
import { Option, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as Draft from "../../../../page/settings/kit/draft"
import { Navigate, ShowToast } from "../../../app-requests"
import { checkImageFile } from "../../../kit/ImageDropzone"
import { ReadClerkOrganization, ReadOrganizationAdmins } from "../../../queries/settings-general"
import {
	DeleteOrganization,
	LeaveOrganization,
	PickLogo,
	RenameOrganization,
	SetLogo,
	SwitchAwayFromOrganization,
} from "./commands"
import {
	canManage,
	GENERAL_TAB_ENTRY,
	GeneralTabMessage,
	GeneralTabModel,
	GeneralTabProps,
	leaveEligibilityOf,
	nameDraftOf,
	orgOf,
} from "./model"
import { generalTabView } from "./view"

export const GeneralTabDef = Html.component({
	name: "GeneralTab",
	props: GeneralTabProps,
	model: GeneralTabModel,
	message: GeneralTabMessage,
	queries: {
		org: {
			query: ReadClerkOrganization,
			args: ({ props }) => ({ orgId: props.orgId }),
			// The saved name moved: a committed or superseded draft settles against it.
			onChange: (result) =>
				AsyncResult.isSuccess(result)
					? GeneralTabMessage.ReadOrganization({ name: result.value?.name ?? "" })
					: undefined,
		},
		admins: { query: ReadOrganizationAdmins, args: ({ props }) => ({ orgId: props.orgId }) },
	},
})

type GeneralTabImpl = Parameters<typeof GeneralTabDef.make>[0]

const sameString = (a: string, b: string) => a === b

const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

const savedNameOf = (queries: Parameters<typeof orgOf>[0]): string =>
	Option.getOrElse(
		Option.map(orgOf(queries), (org) => org.name),
		() => "",
	)

const orgIdOf = (queries: Parameters<typeof orgOf>[0]) => Option.map(orgOf(queries), (org) => org.id)

const update: GeneralTabImpl["update"] = {
	ReadOrganization: ($, { name }) => $.evolve({ name: Draft.settle($.model.name, name, sameString) }),
	ChangedName: ($, { value }) => $.evolve({ name: Draft.setDraft($.model.name, value) }),
	ClickedDiscardName: ($) => $.evolve({ name: Draft.discard() }),
	ClickedSaveName: ($) => {
		const submitted = nameDraftOf($.model, $.queries)
		const sent = Str.trim(submitted)
		return $.model.isSavingName || sent.length === 0
			? $.model
			: $.evolve({
					isSavingName: true,
					name: Draft.submit($.model.name, savedNameOf($.queries)),
				}).run(RenameOrganization.make({ submitted, sent }))
	},
	SucceededSaveName: ($, { submitted, sent }) =>
		$.evolve({
			isSavingName: false,
			name: Draft.commit($.model.name, { submitted, sent }, savedNameOf($.queries), sameString),
		}).run(toast("success", "Organization renamed")),
	FailedSaveName: ($, { error }) =>
		$.evolve({ isSavingName: false, name: Draft.abort($.model.name) }).run(toast("error", error)),
	ClickedPickLogo: ($) =>
		!canManage($.props) || $.model.isSavingLogo ? $.model : $.run(PickLogo.make({})),
	DraggedOverLogo: ($) => $.evolve({ isDragging: true }),
	LeftLogo: ($) => $.evolve({ isDragging: false }),
	PickedLogo: ($, { files }) =>
		Option.match(Option.fromNullishOr(files[0]), {
			onNone: () => $.evolve({ isDragging: false }),
			onSome: (file) =>
				Option.match(checkImageFile(file), {
					onNone: () =>
						!canManage($.props) || $.model.isSavingLogo
							? $.model
							: $.evolve({ isSavingLogo: true, isDragging: false }).run(SetLogo.make({ file })),
					onSome: (problem) => $.evolve({ isDragging: false }).run(toast("error", problem)),
				}),
		}),
	ClickedRemoveLogo: ($) =>
		!canManage($.props) || $.model.isSavingLogo
			? $.model
			: $.evolve({ isSavingLogo: true, isDragging: false }).run(SetLogo.make({ file: null })),
	SucceededSetLogo: ($, { isRemoved }) =>
		$.evolve({ isSavingLogo: false }).run(
			toast("success", isRemoved ? "Organization logo removed" : "Organization logo updated"),
		),
	FailedSetLogo: ($, { error }) => $.evolve({ isSavingLogo: false }).run(toast("error", error)),
	ClickedLeave: ($) => $.evolve({ isLeaveOpen: true }),
	ClosedLeave: ($) => ($.model.isLeaving ? $.model : $.evolve({ isLeaveOpen: false })),
	ClickedConfirmLeave: ($) =>
		Option.match(orgIdOf($.queries), {
			onNone: () => $.model,
			onSome: (orgId) =>
				$.model.isLeaving || leaveEligibilityOf($.props, $.queries) !== "allowed"
					? $.model
					: $.evolve({ isLeaving: true }).run(LeaveOrganization.make({ orgId })),
		}),
	SucceededLeave: ($) => {
		const closed = $.evolve({ isLeaveOpen: false }).run(
			toast("success", `You left ${savedNameOf($.queries)}`),
		)
		return Option.match(orgIdOf($.queries), {
			onNone: () => closed,
			onSome: (orgId) => closed.run(SwitchAwayFromOrganization.make({ orgId })),
		})
	},
	FailedLeave: ($, { error }) => $.evolve({ isLeaving: false }).run(toast("error", error)),
	ClickedDelete: ($) => $.evolve({ isDeleteOpen: true }),
	// Closing the dialog clears the typed name.
	ClosedDelete: ($) => ($.model.isDeleting ? $.model : $.evolve({ isDeleteOpen: false, confirmText: "" })),
	ChangedConfirmText: ($, { value }) => $.evolve({ confirmText: value }),
	ClickedConfirmDelete: ($) =>
		$.model.isDeleting || Str.trim($.model.confirmText) !== savedNameOf($.queries)
			? $.model
			: $.evolve({ isDeleting: true }).run(DeleteOrganization.make({})),
	SucceededDelete: ($) => {
		const closed = $.evolve({ isDeleteOpen: false, confirmText: "" }).run(
			toast("success", "Organization deleted"),
		)
		return Option.match(orgIdOf($.queries), {
			onNone: () => closed,
			onSome: (orgId) => closed.run(SwitchAwayFromOrganization.make({ orgId })),
		})
	},
	FailedDelete: ($, { failure }) =>
		$.evolve({ isDeleting: false }).run(toast("error", "Couldn't delete organization", failure.message)),
	CompletedSwitchAway: ($) =>
		$.evolve({ name: Draft.discard() }).run(Navigate.make({ url: "/", isReplace: false })),
}

const view: GeneralTabImpl["view"] = (h, model) => generalTabView(h, model, h.props, h.queries)

export const GeneralTab = GeneralTabDef.make({ init: () => GENERAL_TAB_ENTRY, update, view })

/** The tab entered with `seed` over its entry Model, as if those messages had already arrived. */
export const seededGeneralTab = (seed: Partial<GeneralTabModel>) =>
	GeneralTabDef.make({ init: () => ({ ...GENERAL_TAB_ENTRY, ...seed }), update, view })

/** The tab's reads and writes, for the page that mounts it to provide (with the app requests). */
export const generalTabLayers = [
	ReadClerkOrganization.layer,
	ReadOrganizationAdmins.layer,
	RenameOrganization.layer,
	PickLogo.layer,
	SetLogo.layer,
	LeaveOrganization.layer,
	DeleteOrganization.layer,
	SwitchAwayFromOrganization.layer,
] as const
