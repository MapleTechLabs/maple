/**
 * The Custom domain section (set, check and remove the page's domain) and Advanced's JSON editor
 * (the page as one document, applied in one write).
 */
import {
	hasStatusPageConfigChanges,
	normalizeStatusPageConfig,
	type StatusPageConfig,
	type V2StatusPage,
	type V2StatusPageCustomDomain,
} from "@maple/domain/http/v2"
import { customDomainIssue, normalizeCustomDomain } from "@maple/domain/status-page"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Option, Result } from "effect"
import { type DraftResult, formatConfig, parseDraft } from "./config-json"
import { isSameSettings, settingsFormOf } from "../model/shared/form"
import {
	ApplyEditorConfig,
	CheckEditorCustomDomain,
	RemoveEditorCustomDomain,
	SetEditorCustomDomain,
} from "./commands-writes"
import type { EditorModel } from "./model"
import { canManage, configOf, type Ctx, customDomainOf, isSettingsDirty, pageIdOf, pageOf } from "./reads"
import { errorToast, out, type Out, toast } from "./step"

// CUSTOM DOMAIN

/** The hostname field: the draft, else the saved domain. */
export const customDomainInput = (c: Ctx): string =>
	c.model.customDomainDraft ??
	Option.match(customDomainOf(c), { onNone: () => "", onSome: (domain) => domain.hostname ?? "" })

/** Why the typed hostname cannot be saved yet, or null; an untouched field shows nothing. */
export const customDomainDraftIssue = (c: Pick<Ctx, "model">): string | null =>
	c.model.customDomainDraft === null
		? null
		: customDomainIssue(normalizeCustomDomain(c.model.customDomainDraft))

/** A typed hostname that is not the saved one, and no save is sending. */
export const isCustomDomainDirty = (c: Ctx): boolean =>
	c.model.customDomainDraft !== null &&
	c.model.customDomainAction !== "set" &&
	normalizeCustomDomain(c.model.customDomainDraft) !==
		Option.getOrElse(
			Option.flatMap(customDomainOf(c), (domain) => Option.fromNullishOr(domain.hostname)),
			() => "",
		)

/** The JSON draft's text differs from the document it was opened on, and no apply is sending it. */
export const isJsonDirty = (c: Pick<Ctx, "model">): boolean =>
	c.model.jsonEdit !== null &&
	!c.model.isApplyingJson &&
	c.model.jsonEdit.draft !== formatConfig(c.model.jsonEdit.base)

export const changeCustomDomain = (c: Ctx, value: string): Out =>
	out({ ...c.model, customDomainDraft: value, customDomainFailure: null })

export const submitCustomDomain = (c: Ctx): Out => {
	const draft = c.model.customDomainDraft
	const pageId = pageIdOf(c)
	return pageId === null ||
		draft === null ||
		c.model.customDomainAction !== null ||
		!canManage(c) ||
		customDomainDraftIssue(c) !== null
		? out(c.model)
		: out(
				{ ...c.model, customDomainAction: "set", customDomainFailure: null },
				SetEditorCustomDomain.make({ pageId, hostname: normalizeCustomDomain(draft) }),
			)
}

/** The answer shows over the read, so the section shows the domain as the server left it. */
const withDomain = (c: Ctx, domain: V2StatusPageCustomDomain): EditorModel => ({
	...c.model,
	customDomainAction: null,
	savedDomain: domain,
})

export const savedCustomDomain = (c: Ctx, domain: V2StatusPageCustomDomain): Out =>
	out(
		{ ...withDomain(c, domain), customDomainDraft: null },
		toast("success", "Custom domain saved", "Add the DNS records below."),
	)

export const setCustomDomainFailed = (c: Ctx, customDomainFailure: LoadFailure): Out =>
	out({ ...c.model, customDomainAction: null, customDomainFailure })

export const checkCustomDomain = (c: Ctx): Out => {
	const pageId = pageIdOf(c)
	return pageId === null || c.model.customDomainAction !== null || !canManage(c)
		? out(c.model)
		: out(
				{ ...c.model, customDomainAction: "check", customDomainFailure: null },
				CheckEditorCustomDomain.make({ pageId }),
			)
}

const CHECK_COPY = {
	pending_dns: "Still waiting for DNS",
	pending_ssl: "DNS found, the certificate is on its way",
	active: "Your custom domain is live",
	failed: "The domain needs attention",
} as const satisfies Record<NonNullable<V2StatusPageCustomDomain["status"]>, string>

export const checkedCustomDomain = (c: Ctx, domain: V2StatusPageCustomDomain): Out =>
	out(
		withDomain(c, domain),
		toast(
			domain.status === "failed" ? "error" : "success",
			domain.status === null ? "Checked" : CHECK_COPY[domain.status],
		),
	)

export const domainActionFailed = (c: Ctx, title: string, failure: LoadFailure): Out =>
	out({ ...c.model, customDomainAction: null }, errorToast(title, failure))

export const confirmRemoveCustomDomain = (c: Ctx): Out => {
	const pageId = pageIdOf(c)
	return pageId === null || c.model.customDomainAction !== null || !canManage(c)
		? out(c.model)
		: out({ ...c.model, customDomainAction: "remove" }, RemoveEditorCustomDomain.make({ pageId }))
}

export const removedCustomDomain = (c: Ctx, domain: V2StatusPageCustomDomain): Out =>
	out(
		{
			...withDomain(c, domain),
			customDomainDraft: null,
			customDomainFailure: null,
			isRemoveDomainOpen: false,
		},
		toast("success", "Custom domain removed"),
	)

// JSON

/** The draft parsed against the document it was opened from; none while not editing. */
export const draftOf = (c: Pick<Ctx, "model">): Option.Option<DraftResult> =>
	c.model.jsonEdit === null
		? Option.none()
		: Option.some(parseDraft(c.model.jsonEdit.draft, c.model.jsonEdit.base))

const hasChanges = (draft: DraftResult): boolean =>
	Result.match(draft, {
		onFailure: () => false,
		onSuccess: ({ changes }) => hasStatusPageConfigChanges(changes),
	})

/** Apply needs a valid draft that changes something, and no unsaved Settings edits to fight. */
export const canApply = (c: Ctx): boolean =>
	canManage(c) &&
	!c.model.isApplyingJson &&
	!c.model.isSavingSettings &&
	!isSettingsDirty(c) &&
	Option.match(draftOf(c), { onNone: () => false, onSome: hasChanges })

/** Opens the editor on the saved document; Reset runs it again over the draft. */
export const editJson = (c: Ctx): Out =>
	canManage(c)
		? Option.match(configOf(c), {
				onNone: () => out(c.model),
				onSome: (current) =>
					out({
						...c.model,
						jsonEdit: { draft: formatConfig(current), base: current, isRebasing: false },
						jsonFailure: null,
					}),
			})
		: out(c.model)

/** Ignored while an apply runs: its result replaces the draft, and would drop the keystrokes. */
export const changeJson = (c: Ctx, value: string): Out =>
	c.model.jsonEdit === null || c.model.isApplyingJson
		? out(c.model)
		: out({ ...c.model, jsonEdit: { ...c.model.jsonEdit, draft: value }, jsonFailure: null })

export const cancelJson = (c: Ctx): Out =>
	c.model.isApplyingJson ? out(c.model) : out({ ...c.model, jsonEdit: null, jsonFailure: null })

export const applyJson = (c: Ctx): Out => {
	const pageId = pageIdOf(c)
	if (pageId === null || !canApply(c)) return out(c.model)
	// The version the draft was opened from, not the newest read: a re-read must not hide someone else's edit.
	const ifVersion = c.model.jsonEdit?.base.version
	return Option.match(draftOf(c), {
		onNone: () => out(c.model),
		onSome: (draft) =>
			Result.match(draft, {
				onFailure: () => out(c.model),
				onSuccess: ({ config }) =>
					out(
						{ ...c.model, isApplyingJson: true, jsonFailure: null },
						ApplyEditorConfig.make({ pageId, config, ifVersion }),
					),
			}),
	})
}

/** The loaded page with the applied document's settings, to compare Settings edits against. */
const pageWith = (page: V2StatusPage, applied: StatusPageConfig): V2StatusPage => {
	const config = normalizeStatusPageConfig(applied)
	return {
		...page,
		name: config.name,
		slug: config.slug,
		description: config.description,
		website_url: config.website_url,
		logo_url: config.logo_url,
		logo_dark_url: config.logo_dark_url,
		favicon_url: config.favicon_url,
		support_url: config.support_url,
		privacy_url: config.privacy_url,
		terms_url: config.terms_url,
		show_powered_by: config.show_powered_by,
		auto_incidents: config.auto_incidents,
		auto_incident_template: config.auto_incident_template,
		theme: config.theme,
	}
}

/**
 * Settings edits survive an apply when they are real edits: ones that match neither the page the
 * apply replaced nor the one it wrote were typed meanwhile, and are kept.
 */
const settingsAfterApply = (c: Ctx, applied: StatusPageConfig): EditorModel["settingsEdits"] => {
	const edits = c.model.settingsEdits
	if (edits === null || !isSettingsDirty(c)) return null
	return Option.match(pageOf(c), {
		onNone: () => edits,
		onSome: (page) => (isSameSettings(edits, settingsFormOf(pageWith(page, applied))) ? null : edits),
	})
}

/** Deleted components take their incident links with them: every read is fetched again. */
export const appliedJson = (c: Ctx, applied: StatusPageConfig): Out =>
	out(
		{ ...c.model, isApplyingJson: false, jsonEdit: null, settingsEdits: settingsAfterApply(c, applied) },
		toast("success", "Config applied", "It goes out with the next publish."),
	)

/** A conflict means the page moved on: the read comes again and the draft rebases onto it, keeping the text. */
export const applyJsonFailed = (c: Ctx, jsonFailure: LoadFailure): Out =>
	out(
		jsonFailure.code === "status_page_conflict"
			? {
					...c.model,
					isApplyingJson: false,
					jsonEdit: c.model.jsonEdit === null ? null : { ...c.model.jsonEdit, isRebasing: true },
					jsonFailure,
				}
			: { ...c.model, isApplyingJson: false, jsonFailure },
	)

/**
 * Once the read after a conflict lands, the draft is checked against the current page: the
 * summary shows what the next Apply would overwrite, and that Apply carries the current version.
 */
export const rebaseJsonDraft = (c: Ctx): EditorModel => {
	const edit = c.model.jsonEdit
	return edit !== null && edit.isRebasing
		? Option.match(configOf(c), {
				onNone: () => c.model,
				onSome: (current) => ({
					...c.model,
					jsonEdit: { ...edit, base: current, isRebasing: false },
					jsonFailure: null,
				}),
			})
		: c.model
}
