/**
 * Each baseline state as the native page draws it: the fixture's answers, the page's Model, and the
 * Model of the dialog step that holds what was typed or refused.
 */
import { PlanetScaleCostStatus, VercelCostStatus } from "@maple/domain/http"
import type { VcsInstallationId } from "@maple/domain/vcs"
import { toLoadFailure } from "@maple/views/data/load-failure"
import * as Field from "@maple/views/kit/Field"
import { Array as Arr, Option } from "effect"
import {
	LAB_PLANETSCALE_ORGANIZATION,
	LAB_SERVICE_LINKS,
	LAB_SOURCES,
	LAB_VERCEL_TEAM,
} from "../../../../lab/cost-fixture"
import type { CredentialProvider } from "../shared/providers"
import type { CostModel } from "./def"
import { type CostAnswers, firstAvailable, githubFor } from "./fixtures"
import type { CostAnswer, CostEdit, CostStart, CostState } from "./states"

/** What a dialog step holds that its props do not say. */
export type StepSeed =
	| Readonly<{
			_tag: "Credential"
			provider: CredentialProvider
			draft: string
			error: string | null
			isSaving: boolean
	  }>
	| Readonly<{
			_tag: "Github"
			adding: VcsInstallationId | null
			refusal: Readonly<{
				installationId: VcsInstallationId
				message: string
				needsPermission: boolean
			}> | null
	  }>
	| Readonly<{ _tag: "Vercel"; error: string }>
	| Readonly<{ _tag: "PlanetScale"; error: Readonly<{ message: string; needsReconnect: boolean }> }>
	| Readonly<{ _tag: "Gcp"; table: string; error: string | null }>
	| Readonly<{ _tag: "Request"; subject: string; note: string }>
	| Readonly<{ _tag: "Link"; write: "Saving" | "Idle"; error: string | null }>

export type NativeState = Readonly<{
	answers: CostAnswers
	seed: Partial<CostModel>
	step?: StepSeed | undefined
}>

const KEY = "sk-or-v1-0123456789abcdef0123456789"
const TOKEN = "cfut_0123456789abcdefghij0123456789"
export const GCP_TABLE = "acme-billing.billing_export.gcp_billing_export_resource_v1_01A2B3_C4D5E6_F7A8B9"

/** The refusals the lab's API gives, word for word. */
const REFUSED = {
	key: "This is a regular API key. Reading spend needs a management key, which you create under Settings, Management keys in OpenRouter.",
	token: "This token can read 3 accounts. Create one limited to a single account.",
	tooBroad:
		"This token can do more than read billing: it can also read account members and Workers scripts. Create one with only the Billing: Read permission.",
	noSpend:
		"This OpenAI organization has no API spend in the last 180 days, so there is nothing to read yet.",
	morph: "Morph rejected this key. Create one at morphllm.com/dashboard/api-keys.",
	billing:
		"GitHub has not granted Maple access to billing yet. Accept the new permission in the organization's GitHub App settings.",
	vercel: "This Vercel token's role cannot read the team's billing. Use a token from an Owner, Member, Developer, Security, Billing or Enterprise Viewer role.",
	invoices: "Reconnect PlanetScale to grant Maple access to invoices.",
	gcp: "That is not a Cloud Billing export table. Copy its id from BigQuery: project.dataset.gcp_billing_export_v1_XXXXXX_XXXXXX_XXXXXX.",
} as const

const opened = (step: CostModel["addStep"], on: CostModel["addOpenedOn"] = "pick"): Partial<CostModel> => ({
	addOpen: true,
	addStep: step,
	addOpening: 1,
	addOpenedOn: on,
})

const removal = (provider: string): Partial<CostModel> => ({
	removeTarget: Option.getOrNull(
		Arr.findFirst(LAB_SOURCES.synced.sources, (source) => source.provider === provider),
	),
	removeOpen: true,
})

const credential = (
	provider: CredentialProvider,
	draft: string,
	error: string | null,
): NativeState["step"] => ({
	_tag: "Credential",
	provider,
	draft,
	error,
	isSaving: false,
})

/** The resource the link-service start links, with no link yet. */
const LINK_SERVICE: Partial<CostModel> = {
	linkOpen: true,
	linkOpening: 1,
	linkTarget: { match: "resource", value: "example-site", label: "example-site", link: null },
}

/** A start as the native page draws it, before any unanswered edit. */
const startOf = (start: CostStart): NativeState => {
	const answers: CostAnswers = { start }
	switch (start) {
		case "add-source":
			return { answers, seed: opened("pick") }
		case "add-source-search":
			return { answers, seed: { ...opened("pick"), providerSearch: "api" } }
		case "add-source-no-match":
			return { answers, seed: { ...opened("pick"), providerSearch: "mainframe" } }
		case "request-provider":
			return {
				answers,
				seed: { ...opened("request"), providerSearch: "Hetzner" },
				step: { _tag: "Request", subject: "Hetzner", note: "Cost per server and per project." },
			}
		case "add-openrouter":
		case "add-cloudflare":
		case "add-anthropic":
		case "add-openai":
		case "add-morph":
			return { answers, seed: opened(startProvider(start)) }
		case "key-refused":
			return { answers, seed: opened("openrouter"), step: credential("openrouter", KEY, REFUSED.key) }
		case "token-refused":
			return {
				answers,
				seed: opened("cloudflare"),
				step: credential("cloudflare", TOKEN, REFUSED.token),
			}
		case "token-too-broad":
			return {
				answers,
				seed: opened("cloudflare"),
				step: credential("cloudflare", TOKEN, REFUSED.tooBroad),
			}
		case "openai-no-spend":
			return {
				answers,
				seed: opened("openai"),
				step: credential("openai", "sk-admin-0123456789abcdefghij0123456789", REFUSED.noSpend),
			}
		case "morph-refused":
			return {
				answers,
				seed: opened("morph"),
				step: credential("morph", "sk-0123456789abcdefghij0123456789", REFUSED.morph),
			}
		case "replace-key":
			return { answers, seed: opened("openrouter", "openrouter") }
		case "replace-token":
			return { answers, seed: opened("cloudflare", "cloudflare") }
		case "add-github":
		case "github-none":
		case "github-reading":
		case "github-unread":
			return { answers, seed: opened("github") }
		case "github-refused": {
			// Each available organization's Add was refused in turn: the last refusal is on show.
			const last = Arr.last(
				Arr.filter(githubFor(start).installations, (row) => row.state === "available"),
			)
			return {
				answers,
				seed: opened("github"),
				step: {
					_tag: "Github",
					adding: null,
					refusal: Option.match(last, {
						onNone: () => null,
						onSome: (row) => ({
							installationId: row.installationId,
							message: REFUSED.billing,
							needsPermission: true,
						}),
					}),
				},
			}
		}
		case "add-vercel":
		case "vercel-not-connected":
			return { answers, seed: opened("vercel") }
		case "vercel-refused":
			return { answers, seed: opened("vercel"), step: { _tag: "Vercel", error: REFUSED.vercel } }
		case "add-planetscale":
		case "planetscale-reconnect":
		case "planetscale-not-connected":
			return { answers, seed: opened("planetscale") }
		case "planetscale-refused":
			return {
				answers,
				seed: opened("planetscale"),
				step: { _tag: "PlanetScale", error: { message: REFUSED.invoices, needsReconnect: true } },
			}
		case "add-gcp":
		case "gcp-pick":
		case "gcp-not-connected":
			return { answers, seed: opened("gcp") }
		case "gcp-filled":
			return { answers, seed: opened("gcp"), step: { _tag: "Gcp", table: GCP_TABLE, error: null } }
		case "gcp-refused":
			return {
				answers,
				seed: opened("gcp"),
				step: { _tag: "Gcp", table: "acme-billing.billing_export.costs", error: REFUSED.gcp },
			}
		case "remove-source":
			return { answers, seed: removal("openrouter") }
		case "remove-cloudflare":
			return { answers, seed: removal("cloudflare") }
		case "remove-github":
			return { answers, seed: removal("github") }
		case "remove-vercel":
			return { answers, seed: removal("vercel") }
		case "remove-planetscale":
			return { answers, seed: removal("planetscale") }
		case "link-service":
			return { answers, seed: LINK_SERVICE }
		case "change-link":
			return {
				answers,
				seed: {
					linkOpen: true,
					linkOpening: 1,
					linkTarget: {
						match: "resource",
						value: "example-web",
						label: "example-web",
						link: Option.getOrNull(
							Arr.findFirst(LAB_SERVICE_LINKS, (link) => link.value === "example-web"),
						),
					},
				},
			}
		default:
			return { answers, seed: {} }
	}
}

const startProvider = (
	start: "add-openrouter" | "add-cloudflare" | "add-anthropic" | "add-openai" | "add-morph",
) =>
	start === "add-openrouter"
		? "openrouter"
		: start === "add-cloudflare"
			? "cloudflare"
			: start === "add-anthropic"
				? "anthropic"
				: start === "add-openai"
					? "openai"
					: "morph"

const withAnswer = (state: NativeState, answer: CostAnswer): NativeState => {
	switch (answer._tag) {
		case "GrantsUnread":
			return { ...state, answers: { ...state.answers, grants: "unread" } }
		case "SourcesFailed":
			return {
				...state,
				answers: {
					...state.answers,
					sources: { failed: toLoadFailure("The sources could not be read") },
				},
			}
		case "Vercel":
			return {
				...state,
				answers: {
					...state.answers,
					vercel:
						answer.status === "failed"
							? toLoadFailure("Vercel could not be read")
							: new VercelCostStatus({
									team: answer.status.hasTeam ? LAB_VERCEL_TEAM : null,
									authFailed: answer.status.authFailed,
									added: answer.status.added,
								}),
				},
			}
		case "PlanetScale":
			return {
				...state,
				answers: {
					...state.answers,
					planetscale: new PlanetScaleCostStatus({
						organization: LAB_PLANETSCALE_ORGANIZATION,
						invoiceAccess: answer.status.invoiceAccess,
						added: answer.status.added,
					}),
				},
			}
	}
}

const withEdit = (state: NativeState, edit: CostEdit): NativeState => {
	switch (edit._tag) {
		case "Submit":
			return {
				...state,
				seed: { ...state.seed, sourceWrite: "Saving" },
				step: {
					_tag: "Credential",
					provider: edit.provider,
					draft: edit.secret,
					error: null,
					isSaving: true,
				},
			}
		case "ConfirmRemove":
			return { ...state, seed: { ...state.seed, sourceWrite: "Removing" } }
		case "OpenStep":
			return {
				...state,
				seed: { ...state.seed, ...opened(edit.step) },
				answers: {
					...state.answers,
					...(edit.step === "vercel"
						? { vercel: "pending" }
						: edit.step === "planetscale"
							? { planetscale: "pending" }
							: { gcp: "pending" }),
				},
			}
		case "AddGithub":
			return {
				...state,
				seed: { ...state.seed, sourceWrite: "Saving" },
				step: {
					_tag: "Github",
					adding: firstAvailable(state.answers.start)?.installationId ?? null,
					refusal: null,
				},
			}
		case "LinkSave":
			return { ...state, step: { _tag: "Link", write: "Saving", error: null } }
		case "LinkSaveFailed":
			return { ...state, step: { _tag: "Link", write: "Idle", error: edit.message } }
		case "Reloading":
			return { ...state, seed: { ...state.seed, isReloading: true } }
	}
}

/** A baseline state as the native page draws it. */
export const nativeStateOf = (state: CostState): NativeState => {
	const withEdits = Arr.reduce(state.edits ?? [], startOf(state.start), withEdit)
	// The step-read edits pend their read; an answer after them is the read's.
	return Arr.reduce(state.answers ?? [], withEdits, withAnswer)
}

/** The draft field a seeded step holds, as typed. */
export const typed = (value: string): Field.Model => Field.changedValue(Field.init(), value)
