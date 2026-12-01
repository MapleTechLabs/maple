import { chartEnvHandlers } from "@maple/views/charts/chart-env"
import type { V2Source } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { RetentionSignal } from "@maple/domain/retention"
import { Option, Result, String as Str, Array as Arr } from "effect"
import { AsyncData, Command } from "foldkit"
import * as Chart from "@maple/views/charts/chart"
import { LoadChartRuntime } from "@maple/views/charts/chart-runtime"
import * as Keyed from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { AppRoute, hrefOf } from "../../../route"
import type { SourceTab } from "../../../route/search"
import * as CopyButton from "@maple/views/ui/copy-button"
import * as Dialog from "@maple/views/ui/dialog"
import * as Menu from "@maple/views/ui/menu"
import { type PageContext, PageOutMessage, type PageReturn } from "../../contract"
import { copyToast } from "../../kit/clipboard"
import { RESUME_COPY, sourcesListKey, sourceUsageKey } from "../kit/data"
import * as Rules from "../kit/rules"
import * as Setup from "../kit/setup"
import { hasOwnRemoval } from "../kit/integration"
import {
	effectiveTab,
	focusIdOf,
	fromPublicSourceId,
	hasToken,
	integrationPlatformOf,
	scrapeTargetIdOf,
	tabsOf,
} from "../kit/shared"
import {
	initEmbedded,
	AwsMessage,
	GcpMessage,
	awsConnectionsOf,
	gcpConnectors,
	Message as IntegrationMessage,
	type Model as IntegrationModel,
	PrometheusMessage,
} from "../../integrations/embed"
import * as Integrations from "../../integrations/embed"
import {
	DeleteSource,
	FetchSourceList,
	FetchSourceRetention,
	FetchSourceUsage,
	PauseSource,
	ReadSourceClock,
	ReadSourceGrants,
	ResumeSource,
	RollSourceToken,
	SaveSource,
	SaveSourceRetention,
} from "./command"
import { parsePeriod } from "../../kit/retention"
import {
	changedRetentionSignals,
	INHERIT,
	initRetention,
	resetRetention,
	retentionPatch,
	storedSet,
} from "./retention"
import { isClerkAuthEnabled } from "../../../platform/auth-mode"
import { Message } from "./message"
import { canManage, canManageRetention, type Model, type SettingsForm } from "./model"

type Return = PageReturn<Model, Message>
type SourceRoute = Extract<AppRoute, { readonly _tag: "Source" }>

export const PAUSE_MENU_ID = "source-pause-menu"
/** The pause menu's choices, keyed by the menu item value. */
export const PAUSE_CHOICES = [
	{ value: "1h", label: "For 1 hour", hours: 1 },
	{ value: "24h", label: "For 24 hours", hours: 24 },
	{ value: "resumed", label: "Until resumed", hours: null },
] as const

/** The route's source from the shared list, once it has loaded. */
export const sourceOf = (model: Model): Option.Option<V2Source> =>
	Option.flatMap(AsyncData.getData(model.list.data), (rows) =>
		Arr.findFirst(rows, (row) => row.id === model.sourceId),
	)

const loadList = (model: Model, context: PageContext, mode: Keyed.ReadMode): Return => {
	if (model.sourceId === null) return { model }
	return Option.match(Keyed.requestFor(model.list, sourcesListKey(context.orgId), mode), {
		onNone: () => ({ model }),
		onSome: (list) => ({
			model: { ...model, list },
			commands: [FetchSourceList({ key: list.key, refresh: mode !== "Load" })],
		}),
	})
}

/** The overview reads the usage as it mounts: the overview tab over a found source. */
const loadUsage = (model: Model, context: PageContext): Return => {
	const source = sourceOf(model)
	if (model.tab !== "overview" || Option.isNone(source)) return { model }
	const id = source.value.id
	const key = sourceUsageKey(context.orgId, id)
	return Option.match(Keyed.request(model.usage, key, "Load"), {
		onNone: () => ({ model }),
		onSome: (usage) => ({ model: { ...model, usage }, commands: [FetchSourceUsage({ key, id })] }),
	})
}

const settingsOf = (source: V2Source, context: PageContext): SettingsForm => ({
	builtFrom: source.updated_at,
	name: source.name,
	description: source.description ?? "",
	rules: Rules.init(source, context.hasProfiling === true),
	isSaving: false,
})

/** The form differs from the source it was built from: the save bar shows. */
export const isSettingsDirty = (form: SettingsForm): boolean => {
	const base = form.rules.existing
	if (base === null) return false
	return (
		form.name !== base.name ||
		form.description !== (base.description ?? "") ||
		(hasToken(base) && Rules.isRulesDirty(form.rules))
	)
}

/** Anything on the Settings tab to save: the source's form or its retention. */
export const isTabDirty = (model: Model): boolean =>
	(model.settings !== null && isSettingsDirty(model.settings)) ||
	changedRetentionSignals(model.retention, model.sourceId).length > 0

/** The tabs this viewer gets: Settings only changes the source, so it needs `sources:manage`. */
export const shownTabsOf = (model: Model, source: V2Source): ReadonlyArray<SourceTab> =>
	canManage(model) ? tabsOf(source) : Arr.filter(tabsOf(source), (tab) => tab !== "settings")

/** `?tab=` for this viewer; Settings waits for the grants before falling back to the overview. */
const openTab = (model: Model, source: V2Source): SourceTab => {
	const tab = effectiveTab(source, model.tab)
	return tab === "settings" && model.grants !== null && !canManage(model) ? "overview" : tab
}

/** The open tab's state, built as its component mounts; Settings rebuilds when `updated_at` moves. */
const withTabState = (model: Model, context: PageContext): Model =>
	Option.match(sourceOf(model), {
		onNone: () => model,
		onSome: (source) => withSourceTab({ ...model, tab: openTab(model, source) }, source, context),
	})

const withSourceTab = (model: Model, source: V2Source, context: PageContext): Model => ({
	...model,
	setup: model.tab !== "setup" ? null : (model.setup ?? Setup.init(source.platform)),
	settings:
		model.tab !== "settings"
			? null
			: model.settings !== null && model.settings.builtFrom === source.updated_at
				? model.settings
				: settingsOf(source, context),
	retention: model.tab !== "settings" ? null : model.retention,
})

/** Settings reads the retention policy as it mounts, once the viewer may open it. */
const loadRetention = (model: Model): Return =>
	model.tab !== "settings" || model.retention !== null || model.settings === null || !canManage(model)
		? { model }
		: { model: { ...model, retention: initRetention() }, commands: [FetchSourceRetention()] }

/** The open tab's reads: the overview's usage, Settings' retention. */
const loadTab = (model: Model, context: PageContext): Return =>
	andThen(loadUsage(model, context), loadRetention)

const andThen = (first: Return, next: (model: Model) => Return): Return => {
	const second = next(first.model)
	const merged: Return = { ...second, commands: [...(first.commands ?? []), ...(second.commands ?? [])] }
	const outMessage = second.outMessage ?? first.outMessage
	return outMessage === undefined ? merged : { ...merged, outMessage }
}

/** The embedded integration's step, lifted: its Commands answer as `GotConnectionMessage`. */
const liftConnection = (model: Model, step: PageReturn<IntegrationModel, IntegrationMessage>): Return => {
	const lifted: Return = {
		model: { ...model, connection: step.model },
		commands: Command.mapMessages(step.commands ?? [], (message) =>
			Message.GotConnectionMessage({ message }),
		),
	}
	return step.outMessage === undefined ? lifted : { ...lifted, outMessage: step.outMessage }
}

/** An integration source builds its integration once the source is known: the card, header and reads. */
const ensureConnection = (model: Model, context: PageContext): Return => {
	if (model.connection !== null) return { model }
	const source = Option.getOrNull(sourceOf(model))
	const platform = source === null ? null : integrationPlatformOf(source)
	if (source === null || platform === null) return { model }
	return andThen(liftConnection(model, initEmbedded(platform, context)), (next) =>
		syncTarget(next, context),
	)
}

/**
 * A Prometheus source's own target is selected while Connection shows (its scheduled checks
 * open without a click) and let go on other tabs, so the checks stop polling.
 */
const syncTarget = (model: Model, context: PageContext): Return => {
	const connection = model.connection
	const target = Option.match(sourceOf(model), { onNone: () => null, onSome: scrapeTargetIdOf })
	if (connection === null || target === null) return { model }
	const selected = connection.prometheusCard.selectedId
	if (model.tab !== "connection")
		return selected === null
			? { model }
			: {
					model: {
						...model,
						connection: {
							...connection,
							prometheusCard: { ...connection.prometheusCard, selectedId: null },
						},
					},
				}
	return selected === target
		? { model }
		: liftConnection(
				model,
				Integrations.update(
					connection,
					IntegrationMessage.GotPrometheusMessage({
						message: PrometheusMessage.ClickedTarget({ id: target }),
					}),
					context,
				),
			)
}

export const init = (route: SourceRoute, context: PageContext): Return => {
	const model: Model = {
		sourceId: Option.getOrNull(fromPublicSourceId(route.sourceId)),
		tab: route.search.tab ?? "overview",
		grants: isClerkAuthEnabled ? null : Policy.allPermissions,
		nowMs: null,
		list: Keyed.idle(),
		usage: Keyed.idle(),
		revealed: null,
		busy: null,
		pauseMenu: Menu.init(PAUSE_MENU_ID),
		rollDialog: Dialog.init("source-roll-dialog", "alert-dialog"),
		deleteDialog: Dialog.init("source-delete-dialog", "alert-dialog"),
		tokenCopy: CopyButton.init(),
		chart: Chart.init(),
		chartRuntime: { _tag: "Loading" },
		themeColors: null,
		setup: null,
		settings: null,
		retention: null,
		connection: null,
	}
	const runtime = LoadChartRuntime()
	const loaded = loadList(model, context, "Load")
	return {
		model: loaded.model,
		commands: [
			ReadSourceClock(),
			...(isClerkAuthEnabled ? [ReadSourceGrants()] : []),
			runtime,
			...(loaded.commands ?? []),
		],
	}
}

/** A tab link keeps the instance: the overview reads its usage again when it shows. */
export const routeChanged = (model: Model, route: SourceRoute, context: PageContext): Return =>
	andThen(
		loadTab(
			withTabState(
				{
					...model,
					tab: route.search.tab ?? "overview",
					setup: null,
					settings: null,
					retention: null,
				},
				context,
			),
			context,
		),
		(next) => syncTarget(next, context),
	)

const toast = (type: "success" | "error", title: string, description = "") =>
	PageOutMessage.RequestedToast({ type, title, description })

const failureToast = (title: string, failure: LoadFailure) => toast("error", title, failure.message)

const SOURCES_HREF = hrefOf(AppRoute.Sources({ search: {} }))

const liftMenu = (model: Model, step: ReturnType<typeof Menu.update>): Return => {
	const lifted: Return = {
		model: { ...model, pauseMenu: step.model },
		commands: Command.mapMessages(step.commands ?? [], (message) =>
			Message.GotPauseMenuMessage({ message }),
		),
	}
	const picked = step.outMessage?._tag === "SelectedItem" ? step.outMessage.value : null
	const choice = Arr.findFirst(PAUSE_CHOICES, (entry) => entry.value === picked)
	if (Option.isNone(choice) || model.sourceId === null || model.busy !== null) return lifted
	return {
		...lifted,
		model: { ...lifted.model, busy: "pause" },
		commands: [
			...(lifted.commands ?? []),
			PauseSource({ id: model.sourceId, hours: choice.value.hours }),
		],
	}
}

const liftDialog = (
	model: Model,
	field: "rollDialog" | "deleteDialog",
	step: ReturnType<typeof Dialog.update>,
): Return => ({
	model: { ...model, [field]: step.model },
	commands: Command.mapMessages(step.commands ?? [], (message) =>
		field === "rollDialog"
			? Message.GotRollDialogMessage({ message })
			: Message.GotDeleteDialogMessage({ message }),
	),
})

/** A write settled: refresh the list on success, toast either way. */
const settled = <A>(
	model: Model,
	context: PageContext,
	result: Result.Result<A, LoadFailure>,
	copy: Readonly<{ success: string; error: string }>,
): Return =>
	Result.match(result, {
		onFailure: (failure) => ({
			model: { ...model, busy: null },
			outMessage: failureToast(copy.error, failure),
		}),
		onSuccess: () => ({
			...loadList({ ...model, busy: null }, context, "Supersede"),
			outMessage: toast("success", copy.success),
		}),
	})

const withSource = (model: Model, run: (id: NonNullable<Model["sourceId"]>) => Return): Return =>
	model.sourceId === null || model.busy !== null ? { model } : run(model.sourceId)

const withSettings = (model: Model, write: (form: SettingsForm) => SettingsForm): Model =>
	model.settings === null ? model : { ...model, settings: write(model.settings) }

/**
 * The settings form's save: basics for the default source and integrations, rules for token
 * sources, and the retention PATCH when a period changed. Each request answers on its own.
 */
const save = (model: Model): Return => {
	const source = sourceOf(model)
	const form = model.settings
	const retention = model.retention
	if (Option.isNone(source) || form === null || form.isSaving || retention?.isSaving === true)
		return { model }
	const outcome = Rules.rulesOutcome(form.rules)
	const name = Str.trim(form.name)
	const isToken = hasToken(source.value)
	if (name.length === 0 || (isToken && !outcome.valid)) return { model }
	const description = Str.trim(form.description)
	const basics = { name, description: description.length > 0 ? description : null }
	const id = source.value.id
	const sendRetention =
		retention !== null && canManageRetention(model) && changedRetentionSignals(retention, id).length > 0
	// A save with nothing changed still sends the source, as the form always has.
	const sendSource = isSettingsDirty(form) || !sendRetention
	return {
		model: {
			...withSettings(model, (current) => ({ ...current, isSaving: sendSource })),
			retention:
				retention === null
					? null
					: {
							...retention,
							isSaving: sendRetention,
							savedWithSource: sendSource,
							savedAlongside: false,
						},
		},
		commands: [
			...(sendSource
				? [
						SaveSource({
							id,
							payload: isToken ? { ...basics, ...outcome.payload } : basics,
							expiry: isToken ? form.rules.expiry : null,
						}),
					]
				: []),
			...(sendRetention && retention !== null
				? [SaveSourceRetention({ id, payload: retentionPatch(retention, id) })]
				: []),
		],
	}
}

/** A row's pick: "inherit" follows the organization, anything else must be a period. */
const changedPeriod = (model: Model, signal: RetentionSignal, value: string): Return => {
	const retention = model.retention
	if (retention === null || retention.draft === null || retention.isSaving || !canManageRetention(model))
		return { model }
	const draft = retention.draft
	const next = value === INHERIT ? Option.some(null) : parsePeriod(value)
	return Option.match(next, {
		onNone: () => ({ model }),
		onSome: (days) => ({
			model: { ...model, retention: { ...retention, draft: { ...draft, [signal]: days } } },
			// The sentence under the row dates from now, never from a clock read long ago.
			commands: [ReadSourceClock()],
		}),
	})
}

/** Google Cloud's integration page keeps a removed connection's cleanup script. */
const GCP_CLEANUP_HREF = hrefOf(AppRoute.SourcesNew({ search: { integration: "gcp" } }))

/** The source is gone: leave for `url`, keeping the write's toast or saying it was deleted. */
const leaveFor = (step: Return, url: string): Return => {
	const toast =
		step.outMessage?._tag === "RequestedToast"
			? step.outMessage
			: { type: "success" as const, title: "Source deleted", description: "" }
	return {
		...step,
		outMessage: PageOutMessage.RequestedNavigation({
			url,
			isReplace: true,
			toast: { type: toast.type, title: toast.title, description: toast.description },
		}),
	}
}

/** The AWS integration page keeps a removed connection's cleanup script. */
const AWS_CLEANUP_HREF = hrefOf(AppRoute.SourcesNew({ search: { integration: "aws" } }))

/**
 * A write in the Connection tab changes this source too: removing what it stands for (its own
 * target or connection, or the whole integration) deletes the source, so the page leaves for the
 * list; a toggle, edit or check re-reads it so the header follows.
 */
const afterConnectionWrite = (
	model: Model,
	message: IntegrationMessage,
	step: Return,
	context: PageContext,
): Return => {
	// Scrape-target, AWS and Google Cloud writes come wrapped for their module.
	const child =
		message._tag === "GotPrometheusMessage" ||
		message._tag === "GotAwsMessage" ||
		message._tag === "GotGcpMessage"
			? message.message
			: message
	// An AWS check rewrites the source's health; a background one only matters once it verifies. A
	// click during a background check makes it the user's, which only the card's model knows.
	const isAwsCheck =
		child._tag === "CompletedAwsCheck" &&
		(child.connection?.verified_at != null ||
			!(
				Option.getOrUndefined(
					Arr.findFirst(model.connection?.awsCard.checking ?? [], (entry) => entry.id === child.id),
				)?.quiet ?? child.quiet
			))
	const isAwsDisconnect = child._tag === "CompletedAwsDisconnect" && child.removed !== null
	const isWrite =
		child._tag === "CompletedTargetDelete" ||
		child._tag === "CompletedToggle" ||
		child._tag === "CompletedSave" ||
		child._tag === "CompletedDisconnect" ||
		child._tag === "CompletedGcpDisconnect" ||
		isAwsCheck ||
		isAwsDisconnect
	if (!isWrite || ("failure" in child && child.failure !== null)) return step
	const source = Option.getOrNull(sourceOf(model))
	const focus = source === null ? null : focusIdOf(source)
	const isGone =
		(child._tag === "CompletedDisconnect" &&
			// A multi-account Cloudflare grant disconnects as "cloudflare-multi".
			(child.integration === source?.platform ||
				(source?.platform === "cloudflare" && child.integration === "cloudflare-multi"))) ||
		((child._tag === "CompletedTargetDelete" ||
			child._tag === "CompletedGcpDisconnect" ||
			child._tag === "CompletedAwsDisconnect") &&
			child.id === focus)
	if (!isGone)
		// The re-read can be newer than the page clock: read it again so "ago" stays in the past.
		return andThen(step, (next) => {
			const reloaded = loadList(next, context, "Supersede")
			return { ...reloaded, commands: [ReadSourceClock(), ...(reloaded.commands ?? [])] }
		})
	if (child._tag === "CompletedGcpDisconnect") return leaveFor(step, GCP_CLEANUP_HREF)
	if (child._tag === "CompletedAwsDisconnect") return leaveFor(step, AWS_CLEANUP_HREF)
	return leaveFor(step, SOURCES_HREF)
}

/** Google Cloud and AWS remove through their own dialog (cleanup script first); the rest confirm here. */
const clickedDelete = (model: Model, context: PageContext): Return => {
	const source = Option.getOrNull(sourceOf(model))
	const focus = source === null ? null : focusIdOf(source)
	// A source whose connector is already gone has nothing to clean up: the generic dialog deletes it.
	if (source === null || !hasOwnRemoval(source) || focus === null)
		return liftDialog(model, "deleteDialog", Dialog.open(model.deleteDialog))
	if (source.platform === "aws") {
		const connection =
			model.connection === null
				? undefined
				: Option.getOrUndefined(
						Arr.findFirst(awsConnectionsOf(model.connection), (entry) => entry.id === focus),
					)
		if (model.connection === null || connection === undefined)
			return {
				model,
				outMessage: toast("error", "Couldn't load the AWS connection", "Try again in a moment."),
			}
		return liftConnection(
			model,
			Integrations.update(
				model.connection,
				IntegrationMessage.GotAwsMessage({
					message: AwsMessage.ClickedAwsDisconnect({ id: connection.id }),
				}),
				context,
			),
		)
	}
	if (
		model.connection === null ||
		!Arr.some(gcpConnectors(model.connection), (entry) => entry.id === focus)
	)
		return {
			model,
			outMessage: toast("error", "Couldn't load the Google Cloud connection", "Try again in a moment."),
		}
	return liftConnection(
		model,
		Integrations.update(
			model.connection,
			IntegrationMessage.GotGcpMessage({ message: GcpMessage.ClickedGcpDisconnect({ id: focus }) }),
			context,
		),
	)
}

export const update = (model: Model, message: Message, context: PageContext): Return =>
	Message.match<Return>(message, {
		ReadClock: ({ nowMs }) => ({ model: { ...model, nowMs } }),
		// A member sent to Settings lands on the overview, which reads its usage then.
		CompletedReadGrants: ({ grants }) => loadTab(withTabState({ ...model, grants }, context), context),
		CompletedFetchList: ({ key, result }) =>
			andThen(
				loadTab(
					withTabState({ ...model, list: Keyed.accept(model.list, key, result) }, context),
					context,
				),
				(next) => ensureConnection(next, context),
			),
		GotConnectionMessage: ({ message: child }) =>
			model.connection === null
				? { model }
				: afterConnectionWrite(
						model,
						child,
						liftConnection(model, Integrations.update(model.connection, child, context)),
						context,
					),
		CompletedFetchUsage: ({ key, result }) => ({
			model: { ...model, usage: Keyed.accept(model.usage, key, result) },
		}),
		...chartEnvHandlers(model),
		GotChartMessage: ({ message: inner }) => {
			const next = Chart.update(model.chart, inner)
			return {
				model: { ...model, chart: next.model },
				commands: Command.mapMessages(next.commands ?? [], (m) =>
					Message.GotChartMessage({ message: m }),
				),
			}
		},
		GotPauseMenuMessage: ({ message: inner }) => liftMenu(model, Menu.update(model.pauseMenu, inner)),
		ClickedResume: () =>
			withSource(model, (id) => ({
				model: { ...model, busy: "resume" },
				commands: [ResumeSource({ id })],
			})),
		ClickedRollToken: () => liftDialog(model, "rollDialog", Dialog.open(model.rollDialog)),
		ClickedDelete: () => clickedDelete(model, context),
		ClickedPauseUntilResumed: () =>
			withSource(model, (id) => {
				const closed = liftDialog(model, "deleteDialog", Dialog.close(model.deleteDialog))
				return {
					...closed,
					model: { ...closed.model, busy: "pause" },
					commands: [...(closed.commands ?? []), PauseSource({ id, hours: null })],
				}
			}),
		// A pending dialog ignores Escape and Cancel.
		GotRollDialogMessage: ({ message: inner }) =>
			model.busy === "roll" && Dialog.isDismissal(inner)
				? { model }
				: liftDialog(model, "rollDialog", Dialog.update(model.rollDialog, inner)),
		GotDeleteDialogMessage: ({ message: inner }) =>
			model.busy === "delete" && Dialog.isDismissal(inner)
				? { model }
				: liftDialog(model, "deleteDialog", Dialog.update(model.deleteDialog, inner)),
		ConfirmedRoll: () =>
			withSource(model, (id) => ({
				model: { ...model, busy: "roll" },
				commands: [RollSourceToken({ id })],
			})),
		ConfirmedDelete: () =>
			withSource(model, (id) => ({
				model: { ...model, busy: "delete" },
				commands: [DeleteSource({ id })],
			})),
		CompletedPause: ({ result }) =>
			settled(model, context, result, {
				success: "Source paused. Takes effect within a minute.",
				error: "Couldn't pause source",
			}),
		CompletedResume: ({ result }) => settled(model, context, result, RESUME_COPY),
		CompletedRoll: ({ result }) => {
			const closed = liftDialog({ ...model, busy: null }, "rollDialog", Dialog.close(model.rollDialog))
			return Result.match(result, {
				onFailure: (failure) => ({
					...closed,
					outMessage: failureToast("Couldn't roll token", failure),
				}),
				onSuccess: (rolled) =>
					andThen(closed, (next) =>
						loadList(
							{
								...next,
								revealed: { sourceId: rolled.id, secret: rolled.secret, rolled: true },
							},
							context,
							"Supersede",
						),
					),
			})
		},
		CompletedDelete: ({ result }) =>
			Result.match(result, {
				onFailure: (failure) => ({
					model: { ...model, busy: null },
					outMessage: failureToast("Couldn't delete source", failure),
				}),
				onSuccess: () => {
					const closed = liftDialog(
						{ ...model, busy: null },
						"deleteDialog",
						Dialog.close(model.deleteDialog),
					)
					const refreshed = andThen(closed, (next) => loadList(next, context, "Supersede"))
					return {
						...refreshed,
						outMessage: PageOutMessage.RequestedNavigation({
							url: SOURCES_HREF,
							isReplace: false,
							toast: { type: "success", title: "Source deleted", description: "" },
						}),
					}
				},
			}),
		GotSetupMessage: ({ message: inner }) => {
			if (model.setup === null) return { model }
			const step = Setup.update(model.setup, inner)
			return {
				model: { ...model, setup: step.model },
				commands: Command.mapMessages(step.commands ?? [], (m) =>
					Message.GotSetupMessage({ message: m }),
				),
			}
		},
		GotRulesMessage: ({ message: inner }) => {
			if (model.settings === null) return { model }
			const step = Rules.update(model.settings.rules, inner)
			return {
				model: withSettings(model, (form) => ({ ...form, rules: step.model })),
				commands: Command.mapMessages(step.commands ?? [], (m) =>
					Message.GotRulesMessage({ message: m }),
				),
			}
		},
		ChangedSettingsName: ({ value }) => ({
			model: withSettings(model, (form) => ({ ...form, name: value })),
		}),
		ChangedSettingsDescription: ({ value }) => ({
			model: withSettings(model, (form) => ({ ...form, description: value })),
		}),
		SubmittedSettings: () => save(model),
		ClickedDiscardSettings: () =>
			model.settings === null || model.settings.isSaving || model.retention?.isSaving === true
				? { model }
				: Option.match(sourceOf(model), {
						onNone: () => ({ model }),
						onSome: (source) => ({
							model: {
								...model,
								settings: settingsOf(source, context),
								retention:
									model.retention === null
										? null
										: resetRetention(model.retention, source.id),
							},
						}),
					}),
		CompletedFetchRetention: ({ result }) => {
			const retention = model.retention
			if (retention === null || model.sourceId === null) return { model }
			const sourceId = model.sourceId
			const policy = AsyncData.settle(retention.policy, result)
			// An untouched section follows what is stored; edits survive a refetch.
			const isDirty = changedRetentionSignals(retention, sourceId).length > 0
			const stored = Option.getOrNull(
				Option.map(AsyncData.getData(policy), (data) => storedSet(data, sourceId)),
			)
			return {
				model: {
					...model,
					retention: { ...retention, policy, draft: isDirty ? retention.draft : stored },
				},
			}
		},
		ClickedRetryRetention: () => {
			const retention = model.retention
			if (retention === null) return { model }
			// Loaded data stays while it refetches, so the draft is still compared against it.
			const policy = Option.getOrElse(
				AsyncData.revalidateOrLoad(retention.policy),
				() => retention.policy,
			)
			return {
				model: { ...model, retention: { ...retention, policy } },
				commands: [FetchSourceRetention()],
			}
		},
		ChangedRetentionPeriod: ({ signal, value }) => changedPeriod(model, signal, value),
		CompletedSaveRetention: ({ result }) => {
			const retention = model.retention
			if (retention === null || model.sourceId === null) return { model }
			const sourceId = model.sourceId
			return Result.match(result, {
				onSuccess: (policy) => {
					const saved: Return = {
						model: {
							...model,
							retention: {
								...retention,
								isSaving: false,
								policy: AsyncData.Success({ data: policy }),
								draft: storedSet(policy, sourceId),
								savedAlongside:
									retention.savedWithSource && model.settings?.isSaving === true,
							},
						},
					}
					// A save that sent the source too toasts once, from the source's answer. A source
					// that already failed reset `savedWithSource`, so this save toasts on its own.
					return retention.savedWithSource
						? saved
						: { ...saved, outMessage: toast("success", "Retention saved") }
				},
				onFailure: (failure) => ({
					model: { ...model, retention: { ...retention, isSaving: false } },
					outMessage: failureToast("Couldn't save retention", failure),
				}),
			})
		},
		CompletedSave: ({ result }) => {
			const retention = model.retention
			const retentionSaved = retention?.savedAlongside === true
			// Retention still in flight toasts its own answer once the source has failed.
			const retentionAfter =
				retention === null
					? null
					: Result.isFailure(result) && retention.isSaving
						? { ...retention, savedWithSource: false, savedAlongside: false }
						: { ...retention, savedAlongside: false }
			const step = settled(
				// Rebuilt from the saved source, so the form is clean before the list reload lands.
				Result.match(result, {
					onFailure: () => withSettings(model, (form) => ({ ...form, isSaving: false })),
					onSuccess: (saved) =>
						model.settings === null ? model : { ...model, settings: settingsOf(saved, context) },
				}),
				context,
				result,
				{
					success: "Source saved. Changes reach the gateway within a minute.",
					error: retentionSaved
						? "Couldn't save source. Retention was saved."
						: "Couldn't save source",
				},
			)
			return { ...step, model: { ...step.model, retention: retentionAfter } }
		},
		GotTokenCopyMessage: ({ message: inner }) => {
			const next = CopyButton.update(model.tokenCopy, inner)
			// Only the current copy toasts.
			const isCurrent = "generation" in inner && inner.generation === model.tokenCopy.generation
			const isDone = isCurrent && (inner._tag === "SucceededCopy" || inner._tag === "FailedCopy")
			const step: Return = {
				model: { ...model, tokenCopy: next.model },
				commands: Command.mapMessages(next.commands ?? [], (m) =>
					Message.GotTokenCopyMessage({ message: m }),
				),
			}
			return isDone
				? { ...step, outMessage: copyToast("Source token", inner._tag === "SucceededCopy") }
				: step
		},
	})
