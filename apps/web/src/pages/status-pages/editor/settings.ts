/** The Settings tab: the page's fields behind a save bar, Publish now, the break-glass token, delete. */
import { StatusPageAutoIncidents, StatusPageIncidentImpact } from "@maple/domain"
import type {
	V2StatusPage,
	V2StatusPageBreakGlassToken,
	V2StatusPagePublishResult,
} from "@maple/domain/http/v2"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Option, Schema, String as Str } from "effect"
import {
	type BrandingField,
	hasSettingsIssues,
	httpsIssue,
	imageUploadIssue,
	isSameSettings,
	type SettingsForm,
	settingsFormOf,
	settingsPayload,
	type SettingsTextField,
	type ThemeForm,
} from "../model/shared/form"
import { SLUG_TAKEN } from "../model/shared/slug"
import { Navigate } from "../../../app-requests"
import { statusPageHref, statusPagesHref } from "../api"
import { PickBrandingImage, ReadBrandingImage } from "./commands-local"
import {
	DeleteEditorPage,
	PublishEditorPage,
	RevokeEditorToken,
	RotateEditorToken,
	SaveEditorSettings,
} from "./commands-writes"
import type { BreakGlassAction } from "./model"
import { canBreakGlass, canManage, type Ctx, isSettingsDirty, pageIdOf, pageOf, settingsOf } from "./reads"
import { errorToast, navigate, out, type Out, toast } from "./step"

const decodeAutoIncidents = Schema.decodeUnknownOption(StatusPageAutoIncidents)

const decodeImpact = Schema.decodeUnknownOption(StatusPageIncidentImpact)

const withSettings = (c: Ctx, change: (form: SettingsForm) => SettingsForm): Out =>
	Option.match(settingsOf(c), {
		onNone: () => out(c.model),
		onSome: (form) => out({ ...c.model, settingsEdits: change(form) }),
	})

export const changeSetting = (c: Ctx, field: SettingsTextField, value: string): Out =>
	field === "autoIncidents"
		? Option.match(decodeAutoIncidents(value), {
				onNone: () => out(c.model),
				onSome: (autoIncidents) => withSettings(c, (form) => ({ ...form, autoIncidents })),
			})
		: field === "autoIncidentImpact"
			? Option.match(decodeImpact(value), {
					onNone: () => out(c.model),
					onSome: (autoIncidentImpact) =>
						withSettings(c, (form) => ({ ...form, autoIncidentImpact })),
				})
			: withSettings(c, (form) => ({
					...form,
					[field]: field === "slug" ? Str.toLowerCase(Str.trim(value)) : value,
				}))

export const changeTheme = (c: Ctx, change: Partial<ThemeForm>): Out =>
	withSettings(c, (form) => ({ ...form, theme: { ...form.theme, ...change } }))

export const togglePoweredBy = (c: Ctx): Out =>
	withSettings(c, (form) => ({ ...form, showPoweredBy: !form.showPoweredBy }))

export const discardSettings = (c: Ctx): Out =>
	out({
		...c.model,
		settingsEdits: null,
		settingsFailure: null,
		brandingRead: Num.increment(c.model.brandingRead),
	})

// BRANDING

export const pickBrandingImage = (c: Ctx, field: BrandingField): Out =>
	canManage(c) ? out(c.model, PickBrandingImage.make({ field })) : out(c.model)

/** A dropped or picked logo or favicon: read into the form when the API would take it. */
export const takeBrandingImage = (c: Ctx, field: BrandingField, files: ReadonlyArray<File>): Out => {
	const settled = { ...c.model, brandingDrag: null }
	const file = files[0]
	if (file === undefined || !canManage(c)) return out(settled)
	const issue = imageUploadIssue({ type: file.type, size: file.size })
	const read = Num.increment(c.model.brandingRead)
	return issue === null
		? out({ ...settled, brandingRead: read }, ReadBrandingImage.make({ field, read, file }))
		: out(settled, toast("error", "Couldn't use that image", issue))
}

/** Opens the upload-or-link dialog on the image, its link prefilled when it is one. */
export const editBrandingImage = (c: Ctx, field: BrandingField): Out => {
	if (!canManage(c)) return out(c.model)
	const current = Option.match(settingsOf(c), { onNone: () => "", onSome: (form) => Str.trim(form[field]) })
	return out({
		...c.model,
		brandingDialogField: field,
		brandingLink: Str.startsWith("https://")(current) ? current : "",
		brandingDrag: null,
		brandingRead: Num.increment(c.model.brandingRead),
		isBrandingOpen: true,
	})
}

/** The image takes the value, and the dialog closes if it was open. */
const applyBrandingImage = (c: Ctx, field: BrandingField, value: string): Out => {
	const changed = changeSetting(c, field, value)
	return out({ ...changed.model, isBrandingOpen: false })
}

/** A finished file read; one superseded by a later upload, link, removal or discard is dropped. */
export const readBrandingImage = (c: Ctx, field: BrandingField, read: number, dataUrl: string | null): Out =>
	read !== c.model.brandingRead
		? out(c.model)
		: dataUrl === null
			? out(c.model, toast("error", "Couldn't read that image"))
			: applyBrandingImage(c, field, dataUrl)

export const removeBrandingImage = (c: Ctx, field: BrandingField): Out =>
	changeSetting(
		{ ...c, model: { ...c.model, brandingRead: Num.increment(c.model.brandingRead) } },
		field,
		"",
	)

export const submitBrandingLink = (c: Ctx): Out => {
	const link = Str.trim(c.model.brandingLink)
	return link === "" || httpsIssue(link) !== null
		? out(c.model)
		: applyBrandingImage(
				{ ...c, model: { ...c.model, brandingRead: Num.increment(c.model.brandingRead) } },
				c.model.brandingDialogField,
				link,
			)
}

// SAVE

export const saveSettings = (c: Ctx): Out => {
	const edits = c.model.settingsEdits
	const pageId = pageIdOf(c)
	return pageId === null ||
		edits === null ||
		c.model.isSavingSettings ||
		c.model.isApplyingJson ||
		!canManage(c) ||
		hasSettingsIssues(edits)
		? out(c.model)
		: out(
				{ ...c.model, isSavingSettings: true, sentSettings: edits, settingsFailure: null },
				SaveEditorSettings.make({ pageId, payload: settingsPayload(edits) }),
			)
}

/** Settings edits that leaving would lose: not the form a save in flight is sending. */
export const isSettingsAtRisk = (c: Ctx): boolean => {
	const { isSavingSettings, sentSettings, settingsEdits } = c.model
	return (
		isSettingsDirty(c) &&
		!(
			isSavingSettings &&
			sentSettings !== null &&
			settingsEdits !== null &&
			isSameSettings(sentSettings, settingsEdits)
		)
	)
}

/** The saved page shows over the read; edits made while it was in flight stay. */
export const savedSettings = (c: Ctx, page: V2StatusPage): Out => {
	const next = { ...c.model, isSavingSettings: false, takenSlug: null, savedPage: page }
	const isCaughtUp = next.settingsEdits !== null && isSameSettings(next.settingsEdits, settingsFormOf(page))
	return out(isCaughtUp ? { ...next, settingsEdits: null } : next, toast("success", "Settings saved"))
}

/** A taken address is the field's error, not the form's. */
export const saveSettingsFailed = (c: Ctx, settingsFailure: LoadFailure, slug: string | undefined): Out =>
	out(
		settingsFailure.code === SLUG_TAKEN && slug !== undefined
			? { ...c.model, isSavingSettings: false, takenSlug: slug }
			: { ...c.model, isSavingSettings: false, settingsFailure },
	)

// PUBLISH

export const publish = (c: Ctx): Out => {
	const pageId = pageIdOf(c)
	return pageId === null || c.model.isPublishing || !canManage(c)
		? out(c.model)
		: out({ ...c.model, isPublishing: true }, PublishEditorPage.make({ pageId }))
}

const PUBLISH_COPY = {
	published: "Published",
	unchanged: "Already up to date",
	queued: "Publish queued",
} as const satisfies Record<V2StatusPagePublishResult["outcome"], string>

/** A draft going public gets the live screen; a published page a toast. */
export const published = (c: Ctx, outcome: V2StatusPagePublishResult): Out => {
	const settled = { ...c.model, isPublishing: false }
	const wasDraft = Option.match(pageOf(c), { onNone: () => false, onSome: (page) => page.draft })
	const pageId = pageIdOf(c)
	return wasDraft && pageId !== null
		? out(settled, navigate(statusPageHref(pageId, "live")))
		: out(
				settled,
				toast(
					"success",
					PUBLISH_COPY[outcome.outcome],
					outcome.outcome === "queued" ? "It goes out with the next minutely publish." : "",
				),
			)
}

export const publishFailed = (c: Ctx, failure: LoadFailure): Out =>
	out({ ...c.model, isPublishing: false }, errorToast("Couldn't publish", failure))

// BREAK-GLASS

export const runBreakGlass = (c: Ctx): Out => {
	const action = c.model.breakGlassAction
	const pageId = pageIdOf(c)
	return pageId === null || action === null || c.model.isChangingBreakGlass || !canBreakGlass(c)
		? out(c.model)
		: out(
				{ ...c.model, isChangingBreakGlass: true },
				action === "rotate" ? RotateEditorToken.make({ pageId }) : RevokeEditorToken.make({ pageId }),
			)
}

/** The first token is issued at once; replacing or revoking one asks first. */
export const askBreakGlass = (c: Ctx, action: BreakGlassAction): Out => {
	if (!canBreakGlass(c)) return out(c.model)
	const hasToken = Option.match(pageOf(c), {
		onNone: () => false,
		onSome: (page) => page.break_glass_token_suffix !== null,
	})
	return action === "rotate" && !hasToken
		? runBreakGlass({ ...c, model: { ...c.model, breakGlassAction: "rotate" } })
		: out({ ...c.model, breakGlassAction: action, isBreakGlassOpen: true })
}

export const rotated = (c: Ctx, token: V2StatusPageBreakGlassToken): Out =>
	out({
		...c.model,
		isChangingBreakGlass: false,
		isBreakGlassOpen: false,
		revealedToken: { token: token.token, suffix: token.token_suffix },
	})

export const revoked = (c: Ctx, page: V2StatusPage): Out =>
	out(
		{
			...c.model,
			isChangingBreakGlass: false,
			isBreakGlassOpen: false,
			revealedToken: null,
			savedPage: page,
		},
		toast("success", "Break-glass token revoked"),
	)

export const breakGlassFailed = (c: Ctx, title: string, failure: LoadFailure): Out =>
	out({ ...c.model, isChangingBreakGlass: false }, errorToast(title, failure))

// DELETE

export const confirmDeletePage = (c: Ctx): Out => {
	const pageId = pageIdOf(c)
	return pageId === null || c.model.isDeletingPage || !canManage(c)
		? out(c.model)
		: out({ ...c.model, isDeletingPage: true }, DeleteEditorPage.make({ pageId }))
}

export const deletedPage = (c: Ctx): Out =>
	out(
		{ ...c.model, isDeletingPage: false, isDeletePageOpen: false },
		Navigate.make({
			url: statusPagesHref(),
			isReplace: true,
			toast: { type: "success", title: "Status page deleted", description: "" },
		}),
	)

export const deletePageFailed = (c: Ctx, failure: LoadFailure): Out =>
	out({ ...c.model, isDeletingPage: false }, errorToast("Couldn't delete the status page", failure))
