/**
 * Basic settings' Who can view: who can read the page, and its password, picked as a draft and
 * saved together with the save bar. Each part saves through its own endpoint, in an order that
 * never leaves the page behind a password it lacks.
 */
import type { StatusPageVisibility } from "@maple/domain"
import type { V2StatusPage } from "@maple/domain/http/v2"
import {
	STATUS_PAGE_PASSWORD_MAX_LENGTH,
	STATUS_PAGE_PASSWORD_MIN_LENGTH,
} from "@maple/domain/status-page-access"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Option, Redacted } from "effect"
import { RemoveEditorPassword, SaveEditorVisibility, SetEditorPassword } from "./commands-writes"
import type { AccessAction, EditorModel } from "./model"
import { canChangeAccess, type Ctx, customDomainOf, failureOf, pageOf } from "./reads"
import { out, type Out, toast } from "./step"

/** Why the typed password cannot be saved, or null when it can. */
export const passwordIssue = (draft: string): string | null =>
	draft.length < STATUS_PAGE_PASSWORD_MIN_LENGTH
		? `Use at least ${STATUS_PAGE_PASSWORD_MIN_LENGTH} characters`
		: draft.length > STATUS_PAGE_PASSWORD_MAX_LENGTH
			? `Use at most ${STATUS_PAGE_PASSWORD_MAX_LENGTH} characters`
			: null

/** Who can view as picked: the draft, else the page's. */
export const draftVisibility = (c: Pick<Ctx, "model">, page: V2StatusPage): StatusPageVisibility =>
	c.model.visibilityDraft ?? page.visibility

/** Why an option cannot be picked or saved now, or null when it can. */
export const blockedReason = (c: Ctx, page: V2StatusPage, value: StatusPageVisibility): string | null => {
	if (value !== "internal" || page.visibility === "internal") return null
	// An internal page answers no custom domain, so one must be known to be absent first.
	return Option.match(customDomainOf(c), {
		onSome: (domain) => (domain.hostname === null ? null : "Remove the custom domain first."),
		onNone: () =>
			Option.isSome(failureOf(c.queries.customDomain))
				? "Couldn't check for a custom domain. Try again above."
				: "Checking for a custom domain…",
	})
}

export const isAccessDirty = (c: Pick<Ctx, "model">): boolean =>
	c.model.visibilityDraft !== null || c.model.passwordDraft !== ""

/** Why the draft cannot be saved, or null when it can. A password page needs a password. */
export const accessIssue = (c: Ctx, page: V2StatusPage): string | null => {
	const visibility = draftVisibility(c, page)
	if (visibility !== "password") return blockedReason(c, page, visibility)
	if (c.model.passwordDraft === "") return page.has_password ? null : "Type a password for visitors."
	return passwordIssue(c.model.passwordDraft) === null ? null : "Fix the password above."
}

/** Saving leaves the page open with a stored password, which nothing shows outside password mode. */
export const removesPassword = (c: Pick<Ctx, "model">, page: V2StatusPage): boolean =>
	page.has_password && draftVisibility(c, page) !== "password"

/** Who can view is saved, but removing the stored password after it failed. */
export const isPasswordLeft = (c: Pick<Ctx, "model">, page: V2StatusPage): boolean =>
	c.model.accessFailure !== null && !isAccessDirty(c) && removesPassword(c, page)

const isIdle = (c: Ctx): boolean => c.model.accessAction === null && canChangeAccess(c)

export const pickVisibility = (c: Ctx, visibility: StatusPageVisibility): Out =>
	Option.match(pageOf(c), {
		onNone: () => out(c.model),
		onSome: (page) =>
			isIdle(c)
				? out({
						...c.model,
						visibilityDraft: visibility === page.visibility ? null : visibility,
						// The password field leaves with Password-protected, and what was typed in it.
						passwordDraft: visibility === "password" ? c.model.passwordDraft : "",
					})
				: out(c.model),
	})

export const changePassword = (c: Ctx, value: string): Out =>
	isIdle(c) ? out({ ...c.model, passwordDraft: value }) : out(c.model)

export const discardAccess = (c: Ctx): Out =>
	out({ ...c.model, visibilityDraft: null, passwordDraft: "", accessFailure: null })

/** The next part of the save: the typed password, then the visibility, then a password left over. */
const saveNext = (model: EditorModel, page: V2StatusPage): Out => {
	if (model.passwordDraft !== "")
		return out(
			{ ...model, accessAction: "password" },
			SetEditorPassword.make({ pageId: page.id, password: Redacted.make(model.passwordDraft) }),
		)
	if (model.visibilityDraft !== null)
		return out(
			{ ...model, accessAction: "visibility" },
			SaveEditorVisibility.make({ pageId: page.id, visibility: model.visibilityDraft }),
		)
	if (removesPassword({ model }, page))
		return out(
			{ ...model, accessAction: "removePassword" },
			RemoveEditorPassword.make({ pageId: page.id }),
		)
	return out({ ...model, accessAction: null }, toast("success", "Access saved"))
}

export const saveAccess = (c: Ctx): Out =>
	Option.match(pageOf(c), {
		onNone: () => out(c.model),
		onSome: (page) =>
			isIdle(c) && (isAccessDirty(c) || isPasswordLeft(c, page)) && accessIssue(c, page) === null
				? saveNext({ ...c.model, accessFailure: null }, page)
				: out(c.model),
	})

/** What a saved part takes off the draft. */
const SAVED = {
	password: { passwordDraft: "" },
	visibility: { visibilityDraft: null },
	removePassword: {},
} as const satisfies Record<AccessAction, Partial<EditorModel>>

/** Access edits that leaving would lose: a save sends one part at a time, so the parts still waiting. */
export const isAccessAtRisk = ({ model }: Pick<Ctx, "model">): boolean =>
	isAccessDirty({
		model: { ...model, ...(model.accessAction === null ? undefined : SAVED[model.accessAction]) },
	})

/** A part saved moves on to the next. */
export const changedAccess = (c: Ctx, action: AccessAction, page: V2StatusPage): Out =>
	saveNext({ ...c.model, savedPage: page, ...SAVED[action] }, page)

/** A failure stops there, keeping what is still unsaved. */
export const accessFailed = (c: Ctx, accessFailure: LoadFailure): Out =>
	out({ ...c.model, accessAction: null, accessFailure })
