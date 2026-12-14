// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Settings tab's derived values and its save queue, as the Foldkit tab's update had them. */
import {
	type GithubIntegrationStatus,
	type GithubRepoSummary,
	PR_REVIEW_MODELS,
	PrReviewModel,
	PrReviewOrgSettings,
	type PrReviewRepositoryConfig,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { isClerkAuthEnabled } from "../../../platform/auth-mode"
import { currentRegion } from "../../../platform/region"
import type { Queries, SavePurpose, SettingsModel } from "./def"

export const DEFAULT_MODEL = "default"
export const DEFAULT_MODEL_LABEL = "Maple default"
/** The EU instance only serves models with an in-region provider. */
export const MODEL_OPTIONS = Arr.filter(PR_REVIEW_MODELS, (model) => currentRegion !== "eu" || model.eu)
export const modelLabel = (value: string) =>
	value === DEFAULT_MODEL
		? DEFAULT_MODEL_LABEL
		: Arr.findFirst(MODEL_OPTIONS, (model) => model.id === value).pipe(
				Option.flatMapNullishOr((found) => found.label),
				Option.getOrElse(() => value),
			)
export const isModel = Schema.is(PrReviewModel)

type Reads = Pick<Queries, "settings" | "github" | "grants">

/**
 * The viewer's grants: the session's once it answers; until then every permission self-hosted
 * (where the viewer is the org's admin) and none under Clerk, as the Foldkit tab held them.
 */
export const grantsOf = (queries: Pick<Reads, "grants">): ReadonlyArray<Policy.Permission> =>
	AsyncResult.isSuccess(queries.grants) && queries.grants.value !== null
		? queries.grants.value
		: isClerkAuthEnabled
			? []
			: Policy.allPermissions

/** The viewer may change what this page edits (`code_review:configure`). */
export const canManage = (queries: Pick<Reads, "grants">): boolean =>
	Policy.can(grantsOf(queries), "code_review:configure")

/** The viewer may turn automatic approval on, or change the rules while it is on (`code_review:auto_approve`). */
export const canAutoApprove = (queries: Pick<Reads, "grants">): boolean =>
	Policy.can(grantsOf(queries), "code_review:auto_approve")

/** The settings as read, once they are in. */
export const settingsOf = (queries: Pick<Reads, "settings">): PrReviewOrgSettings | null =>
	AsyncResult.isSuccess(queries.settings) ? queries.settings.value.settings : null

/** The organization's default rules as read (none saved is the empty config). */
export const defaultsOf = (queries: Pick<Reads, "settings">): PrReviewRepositoryConfig | null =>
	settingsOf(queries)?.defaults ?? null

/** What every save is built from: this tab's writes over the server's settings. */
export const baseSettings = (model: SettingsModel, queries: Pick<Reads, "settings">): PrReviewOrgSettings =>
	model.localSettings ?? settingsOf(queries) ?? new PrReviewOrgSettings({})

export const withModel = (settings: PrReviewOrgSettings, picked: PrReviewModel | undefined) =>
	new PrReviewOrgSettings({
		...Option.match(Option.fromUndefinedOr(picked), {
			onNone: () => undefined,
			onSome: (picked) => ({ model: picked }),
		}),
		...Option.match(Option.fromUndefinedOr(settings.defaults), {
			onNone: () => undefined,
			onSome: (defaults) => ({ defaults }),
		}),
	})

export const withDefaults = (settings: PrReviewOrgSettings, defaults: PrReviewRepositoryConfig | undefined) =>
	new PrReviewOrgSettings({
		...Option.match(Option.fromUndefinedOr(settings.model), {
			onNone: () => undefined,
			onSome: (model) => ({ model }),
		}),
		...Option.match(Option.fromUndefinedOr(defaults), {
			onNone: () => undefined,
			onSome: (defaults) => ({ defaults }),
		}),
	})

export const currentModel = (settings: PrReviewOrgSettings) =>
	settings.model !== undefined && Arr.some(MODEL_OPTIONS, (model) => model.id === settings.model)
		? settings.model
		: DEFAULT_MODEL

/** The installation's active repositories, as the server has them. */
export const activeRepositories = (
	status: GithubIntegrationStatus | null,
): ReadonlyArray<GithubRepoSummary> =>
	status === null ? [] : Arr.filter(status.repositories, (repo) => repo.status === "active")

export const statusOf = (queries: Pick<Reads, "github">): GithubIntegrationStatus | null =>
	AsyncResult.isSuccess(queries.github) ? queries.github.value : null

/** A row's switch: the optimistic value while one is held, else the server's. */
export const isRepoEnabled = (model: SettingsModel, repo: GithubRepoSummary): boolean =>
	model.optimistic[repo.id]?.isEnabled ?? repo.prReviewEnabled

/** The server's `prReviewEnabled` for a repository. */
export const serverValueOf = (
	status: GithubIntegrationStatus | null,
	repositoryId: string,
): boolean | undefined =>
	Option.getOrUndefined(
		Option.map(
			Arr.findFirst(status?.repositories ?? [], (repo) => repo.id === repositoryId),
			(repo) => repo.prReviewEnabled,
		),
	)

/** A save to send now (when none is in flight), with the Model it leaves. */
export type Enqueued = Readonly<{
	model: SettingsModel
	send: Readonly<{ purpose: SavePurpose; label: string; settings: PrReviewOrgSettings }> | null
}>

/** Records `settings` as this tab's and writes it now, or after the save in flight. */
export const enqueueSave = (
	model: SettingsModel,
	purpose: SavePurpose,
	label: string,
	settings: PrReviewOrgSettings,
): Enqueued => {
	const next: SettingsModel = { ...model, localSettings: settings }
	return model.savingSettings === null
		? {
				model: { ...next, savingSettings: purpose, sentSettings: settings },
				send: { purpose, label, settings },
			}
		: {
				model: {
					...next,
					queuedSaves: [
						...Arr.filter(model.queuedSaves, (queued) => queued.purpose !== purpose),
						{ purpose, label },
					],
				},
				send: null,
			}
}

/** What a settled save leaves: the next save to send, or the settings re-read once none is left. */
export type Settled = Readonly<{ model: SettingsModel; send: Enqueued["send"]; reread: boolean }>

/**
 * A settings save settled: a failed field goes back to the last confirmed value, the next queued
 * save is sent with everything this tab wrote, and once none is left the settings are read again.
 */
export const settleSave = (
	model: SettingsModel,
	queries: Pick<Reads, "settings">,
	purpose: SavePurpose,
	isFailure: boolean,
): Settled => {
	const read = settingsOf(queries) ?? new PrReviewOrgSettings({})
	const confirmed = isFailure ? (model.confirmedSettings ?? read) : (model.sentSettings ?? read)
	const local = baseSettings(model, queries)
	const kept = !isFailure
		? local
		: purpose === "model"
			? withModel(local, confirmed.model)
			: withDefaults(local, confirmed.defaults)
	const [head, ...rest] = model.queuedSaves
	return head === undefined
		? {
				model: {
					...model,
					localSettings: kept,
					savingSettings: null,
					sentSettings: null,
					confirmedSettings: confirmed,
				},
				send: null,
				reread: true,
			}
		: {
				model: {
					...model,
					localSettings: kept,
					savingSettings: head.purpose,
					queuedSaves: rest,
					sentSettings: kept,
					confirmedSettings: confirmed,
				},
				send: { purpose: head.purpose, label: head.label, settings: kept },
				reread: false,
			}
}

/** `code_review_settings_viewed`'s props for the status the tab read. */
export const settingsViewedProps = (status: GithubIntegrationStatus) => {
	const repositories = status.connected ? activeRepositories(status) : []
	const counts = {
		connected: status.connected,
		repos_shown: repositories.length,
		repos_enabled: Arr.filter(repositories, (repo) => repo.prReviewEnabled).length,
		repos_with_prs: Arr.filter(repositories, (repo) => repo.pullRequestsOpened7d > 0).length,
	}
	if (repositories.length > 0) return counts
	return { ...counts, empty_reason: status.connected ? "no_repositories" : "not_connected" }
}
