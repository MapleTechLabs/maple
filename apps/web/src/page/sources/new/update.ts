import type { V2Source } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { PushSourcePlatform } from "@maple/primitives"
import { Option, Result, String as Str } from "effect"
import { AsyncData, Command } from "foldkit"
import * as Keyed from "@maple/views/data/keyed"
import type { Resources } from "../../../platform/resources"
import { type AppRoute, AppRoute as Routes, hrefOf } from "../../../route"
import * as CopyButton from "@maple/views/ui/copy-button"
import { type PageContext, PageOutMessage, type PageReturn } from "../../contract"
import { sourceRetrieveKey, sourcesListKey } from "../kit/data"
import { defaultSourceName } from "../kit/platforms"
import * as Rules from "../kit/rules"
import * as Setup from "../kit/setup"
import { isClerkAuthEnabled } from "../../../platform/auth-mode"
import {
	CreateSource,
	FetchCreatedSource,
	FetchSourcesList,
	ReadNewSourceGrants,
	ScrollToTop,
	WaitFirstDataPoll,
} from "./command"
import {
	type DataIntegration,
	initEmbedded,
	isDataIntegration,
	type Message as IntegrationMessage,
	type Model as IntegrationModel,
	canContinue,
	type FlowSpec,
	flowOf,
	nextStage,
	previousStage,
} from "../../integrations/embed"
import * as Integrations from "../../integrations/embed"
import { Message } from "./message"
import type { Model } from "./model"

type Return = PageReturn<Model, Message>

/** The flow is done with, from its first step's Back or the drawer's Done: its host decides where to. */
type FlowExit = Readonly<{ _tag: "ExitedConnectFlow" }>
const exited: FlowExit = { _tag: "ExitedConnectFlow" }

/** A step of the flow on its own: a page fact for the root, or the exit for its host. */
export type FlowReturn = Omit<Return, "outMessage"> & Readonly<{ outMessage?: PageOutMessage | FlowExit }>
type Cmd = Command.Command<Message, never, Resources>
type NewRoute = Extract<AppRoute, { readonly _tag: "SourcesNew" }>

const navigate = (url: string): PageOutMessage =>
	PageOutMessage.RequestedNavigation({ url, isReplace: false })

/** The push page's form, fresh for each platform pick; a created source keeps its own snippet tabs. */
const withForm = (model: Model, platform: PushSourcePlatform | null, context: PageContext): Model => ({
	...model,
	platform,
	name: platform === null ? "" : defaultSourceName(platform),
	isAdvancedOpen: false,
	rules: Rules.init(null, context.hasProfiling === true),
	isSaving: false,
	setup: model.created !== null || platform === null ? model.setup : Setup.init(platform),
})

/** The form's list read; `refresh` when it mounts again in the same visit (the cached list was dropped). */
const readList = (model: Model, context: PageContext, refresh: boolean): Return => {
	const key = sourcesListKey(context.orgId)
	const next = refresh
		? Option.some(Keyed.supersede(model.list, key))
		: Keyed.request(model.list, key, "Load")
	return Option.match(next, {
		onNone: () => ({ model }),
		onSome: (list) => ({
			model: { ...model, list },
			commands: [FetchSourcesList({ key: list.key ?? key, refresh })],
		}),
	})
}

/** `?integration=` when it names a data integration and no push platform is picked. */
const integrationOf = (route: NewRoute): DataIntegration | null => {
	const raw = route.search.integration
	return route.search.platform === undefined && raw !== undefined && isDataIntegration(raw) ? raw : null
}

/** The integrations module's step, lifted: its Commands answer as `GotIntegrationsMessage`. */
const liftIntegrations = (model: Model, step: PageReturn<IntegrationModel, IntegrationMessage>): Return => {
	const stage =
		model.integration === "github" && step.model.githubCard.selection !== null ? "connect" : model.stage
	const lifted: Return = {
		model: { ...model, integrations: step.model, stage },
		commands: Command.mapMessages(step.commands ?? [], (message) =>
			Message.GotIntegrationsMessage({ message }),
		),
	}
	const result = step.outMessage === undefined ? lifted : { ...lifted, outMessage: step.outMessage }
	return stage !== model.stage ? scrolledToTop(result) : result
}

/** Both steps' Commands; the second's outMessage wins, else the first's (a connect toast). */
const merge = (first: Return, second: Return): Return => {
	const merged: Return = { ...second, commands: [...(first.commands ?? []), ...(second.commands ?? [])] }
	const outMessage = second.outMessage ?? first.outMessage
	return outMessage === undefined ? merged : { ...merged, outMessage }
}

export const init = (route: NewRoute, context: PageContext): Return => {
	const platform = route.search.platform ?? null
	const integration = integrationOf(route)
	const embedded = initEmbedded(integration, context)
	const model = withForm(
		{
			// Read only on the page under Clerk; self-hosted sessions hold every permission.
			grants: isClerkAuthEnabled ? null : Policy.allPermissions,
			search: "",
			platform: null,
			name: "",
			isAdvancedOpen: false,
			rules: Rules.init(null, context.hasProfiling === true),
			isSaving: false,
			list: Keyed.idle(),
			created: null,
			firstData: Keyed.idle(),
			setup: Setup.init("opentelemetry"),
			tokenCopy: CopyButton.init(),
			integration,
			integrations: embedded.model,
			hasAddedTarget: false,
			stage: "connect",
		},
		platform,
		context,
	)
	const lifted = liftIntegrations(model, embedded)
	// An integration's step reads the list too: once connected it links to the source it made.
	return platform === null && integration === null
		? lifted
		: merge(lifted, readList(lifted.model, context, false))
}

/** The page reads the session's grants: connecting needs `sources:manage`. */
export const initPage = (route: NewRoute, context: PageContext): Return => {
	const step = init(route, context)
	return isClerkAuthEnabled
		? { ...step, commands: [ReadNewSourceGrants(), ...(step.commands ?? [])] }
		: step
}

const scrolledToTop = (step: Return): Return => ({
	...step,
	commands: [...(step.commands ?? []), ScrollToTop()],
})

/** Another source or integration opens at the top of the page. */
export const routeChanged = (model: Model, route: NewRoute, context: PageContext): Return => {
	const step = enterRoute(model, route, context)
	return step.model.platform === model.platform && step.model.integration === model.integration
		? step
		: scrolledToTop(step)
}

const enterRoute = (model: Model, route: NewRoute, context: PageContext): Return => {
	const platform = route.search.platform ?? null
	const integration = integrationOf(route)
	const entered: Return =
		integration === model.integration
			? { model }
			: liftIntegrations(
					{ ...model, integration, stage: "connect" },
					Integrations.routeChanged(
						model.integrations,
						{ search: integration === null ? {} : { integration } },
						context,
					),
				)
	if (platform === model.platform)
		return integration === null || integration === model.integration
			? entered
			: merge(entered, readList(entered.model, context, false))
	const next = withForm(
		{ ...entered.model, list: platform === null ? Keyed.idle() : entered.model.list },
		platform,
		context,
	)
	if (model.created !== null) return { ...entered, model: next }
	// Back to the picker clears the form's list; an integration's step reads it again.
	if (platform === null)
		return integration === null
			? { ...entered, model: next }
			: merge(entered, readList(next, context, false))
	return merge(entered, readList(next, context, true))
}

/** The chosen integration's place in the flow, or null on the picker and push platforms. */
export const flowSpecOf = (model: Model): FlowSpec | null =>
	model.integration === null
		? null
		: flowOf(model.integrations, model.integration, { hasAddedTarget: model.hasAddedTarget })

/** Connect's answer is in: the source exists (WarpStream: a target was added in this visit). */
export const isIntegrationConnected = (model: Model): boolean =>
	(flowSpecOf(model)?.connected ?? null) !== null

/** The polled source, else the one the create answered. */
export const latestOf = (model: Model): V2Source | null =>
	model.created === null
		? null
		: Option.getOrElse(AsyncData.getData(model.firstData.data), () => model.created?.source ?? null)

export const isReceiving = (model: Model): boolean => {
	const latest = latestOf(model)
	return latest !== null && latest.last_used_at !== null
}

const readCreated = (
	model: Model,
	context: PageContext,
	source: V2Source,
	mode: Keyed.RequestMode,
): Return => {
	const key = sourceRetrieveKey(context.orgId, source.id)
	return Option.match(Keyed.request(model.firstData, key, mode), {
		onNone: () => ({ model }),
		onSome: (firstData) => ({
			model: { ...model, firstData },
			commands: [FetchCreatedSource({ key, id: source.id, refresh: mode === "Refresh" })],
		}),
	})
}

const submit = (model: Model): Return => {
	const outcome = Rules.rulesOutcome(model.rules)
	const name = Str.trim(model.name)
	if (
		model.platform === null ||
		model.created !== null ||
		model.isSaving ||
		name.length === 0 ||
		!outcome.valid
	)
		return { model }
	const command: Cmd = CreateSource({
		name,
		platform: model.platform,
		rules: outcome.payload,
		expiry: model.rules.expiry,
	})
	return { model: { ...model, isSaving: true }, commands: [command] }
}

const delegate = <Child, ChildMessage>(
	step: {
		readonly model: Child
		readonly commands?: ReadonlyArray<Command.Command<ChildMessage, never, Resources>>
	},
	set: (child: Child) => Model,
	wrap: (message: ChildMessage) => Message,
): Return => ({ model: set(step.model), commands: Command.mapMessages(step.commands ?? [], wrap) })

/** Polls on while nothing has arrived, success or failure. */
const pollUnlessReceiving = (step: Return): Return =>
	step.model.created === null || isReceiving(step.model) || step.model.firstData.key === null
		? step
		: {
				...step,
				commands: [...(step.commands ?? []), WaitFirstDataPoll({ key: step.model.firstData.key })],
			}

/** The page's step: leaving the flow goes back to the picker. */
export const update = (model: Model, message: Message, context: PageContext): Return => {
	const { outMessage, ...step } = updateFlow(model, message, context)
	return outMessage === undefined
		? step
		: {
				...step,
				outMessage:
					outMessage._tag === "ExitedConnectFlow"
						? navigate(hrefOf(Routes.SourcesNew({ search: {} })))
						: outMessage,
			}
}

export const updateFlow = (model: Model, message: Message, context: PageContext): FlowReturn =>
	Message.match<FlowReturn>(message, {
		CompletedReadGrants: ({ grants }) => ({ model: { ...model, grants: grants ?? model.grants } }),
		ClickedPushPlatform: ({ platform }) => ({
			model,
			outMessage: navigate(hrefOf(Routes.SourcesNew({ search: { platform } }))),
		}),
		ClickedIntegration: ({ integration }) => ({
			model,
			outMessage: navigate(hrefOf(Routes.SourcesNew({ search: { integration } }))),
		}),
		GotIntegrationsMessage: ({ message: child }) => {
			const integration = model.integration
			const scrape = child._tag === "GotPrometheusMessage" ? child.message : null
			const added = scrape?._tag === "CompletedSave" && !scrape.isEdit && scrape.failure === null
			const step = liftIntegrations(
				added && integration === "warpstream" ? { ...model, hasAddedTarget: true } : model,
				Integrations.update(model.integrations, child, context),
			)
			// A connect just finished or a target was added: its source is new, so read the list again.
			return integration !== null &&
				(added || (!isIntegrationConnected(model) && isIntegrationConnected(step.model)))
				? merge(step, readList(step.model, context, true))
				: step
		},
		ChangedSearch: ({ value }) => ({ model: { ...model, search: value } }),
		ChangedName: ({ value }) => ({ model: { ...model, name: value } }),
		ToggledAdvanced: () => ({ model: { ...model, isAdvancedOpen: !model.isAdvancedOpen } }),
		GotRulesMessage: ({ message: inner }) =>
			delegate(
				Rules.update(model.rules, inner),
				(rules) => ({ ...model, rules }),
				(child) => Message.GotRulesMessage({ message: child }),
			),
		ClickedBack: () => ({ model, outMessage: exited }),
		ClickedDone: () => ({ model, outMessage: exited }),
		ClickedContinue: () => {
			const spec = flowSpecOf(model)
			const next = spec === null ? null : nextStage(spec, model.stage)
			return spec === null || next === null || !canContinue(spec, model.stage)
				? { model }
				: scrolledToTop({ model: { ...model, stage: next } })
		},
		ClickedStepBack: () => {
			const spec = flowSpecOf(model)
			const previous = spec === null ? null : previousStage(spec, model.stage)
			return previous === null
				? { model, outMessage: exited }
				: scrolledToTop({ model: { ...model, stage: previous } })
		},
		SubmittedForm: () => submit(model),
		CompletedScrollToTop: () => ({ model }),
		CompletedCreate: ({ result }) =>
			Result.match(result, {
				onFailure: (failure) => ({
					model: { ...model, isSaving: false },
					outMessage: PageOutMessage.RequestedToast({
						type: "error",
						title: "Couldn't create source",
						description: failure.message,
					}),
				}),
				onSuccess: ({ secret, ...source }) => {
					const refreshed = readList({ ...model, isSaving: false }, context, true)
					// The tabs the form showed stay as picked, unless the route moved on while it saved.
					const created: Model = {
						...refreshed.model,
						created: { source, secret },
						setup: source.platform === model.platform ? model.setup : Setup.init(source.platform),
					}
					const read = readCreated(created, context, source, "Load")
					return scrolledToTop({
						model: read.model,
						commands: [...(refreshed.commands ?? []), ...(read.commands ?? [])],
					})
				},
			}),
		CompletedFetchList: ({ key, result }) => ({
			model: { ...model, list: Keyed.accept(model.list, key, result) },
		}),
		CompletedFetchSource: ({ key, result }) =>
			key !== model.firstData.key
				? { model }
				: pollUnlessReceiving({
						model: { ...model, firstData: Keyed.accept(model.firstData, key, result) },
					}),
		ElapsedPoll: ({ key }) =>
			key !== model.firstData.key || model.created === null || isReceiving(model)
				? { model }
				: readCreated(model, context, model.created.source, "Refresh"),
		GotSetupMessage: ({ message: inner }) =>
			delegate(
				Setup.update(model.setup, inner),
				(setup) => ({ ...model, setup }),
				(child) => Message.GotSetupMessage({ message: child }),
			),
		GotTokenCopyMessage: ({ message: inner }) =>
			delegate(
				CopyButton.update(model.tokenCopy, inner),
				(tokenCopy) => ({ ...model, tokenCopy }),
				(child) => Message.GotTokenCopyMessage({ message: child }),
			),
	})
