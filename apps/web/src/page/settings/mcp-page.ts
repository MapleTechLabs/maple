import * as Policy from "@maple/domain/policy"
import { isClerkAuthEnabled } from "../../platform/auth-mode"
import { Array as Arr, Result, Schema, Stream } from "effect"
import { absurd } from "effect/Function"
import { Command, Submodel, Subscription, Update } from "foldkit"
import { defineMessageUnion } from "foldkit/message"
import type { Resources } from "../../platform/resources"
import {
	definePage,
	type PageContext,
	type PageReturn,
	type PageSubscriptionInput,
	type PageViewInputs,
} from "../contract"
import { AppRoute, hrefOf } from "../../route"
import { dashboardPage } from "../kit/dashboard-page"
import { type NavShellSection, navShell } from "../kit/nav-shell"
import { settingsTabLabels, visibleSections } from "./nav"
import { FetchSettingsSession, ReadSettingsClock } from "./command"
import { Message as SettingsMessage } from "./message"
import * as McpMessage from "./mcp/message"
import * as McpModel from "./mcp/model"
import * as Mcp from "./mcp/update"
import * as McpView from "./mcp/view"
import { apiKeyRows } from "./subscription"

// `/mcp`: the same MCP tab as `/settings/mcp`, standalone.

export const Model = Schema.Struct({
	nowMs: Schema.Number,
	grants: Schema.Array(Policy.PermissionName),
	mcp: McpModel.Model,
})
export type Model = typeof Model.Type

export const Message = defineMessageUnion({
	GotSettingsMessage: { message: SettingsMessage },
	GotMcpMessage: { message: McpMessage.Message },
})
export type Message = typeof Message.Type

type Return = PageReturn<Model, Message>

export const toSettings = (message: SettingsMessage) => Message.GotSettingsMessage({ message })
export const toMcp = (message: McpMessage.Message) => Message.GotMcpMessage({ message })

export const init = (_route: unknown, _context: PageContext): Return => {
	const step = Mcp.init()
	return {
		model: { nowMs: 0, grants: isClerkAuthEnabled ? [] : Policy.allPermissions, mcp: step.model },
		commands: [
			Command.mapMessage(ReadSettingsClock(), toSettings),
			Command.mapMessage(FetchSettingsSession(), toSettings),
			...Command.mapMessages(step.commands ?? [], toMcp),
		],
	}
}

export const update = (model: Model, message: Message, _context: PageContext): Return =>
	Message.match<Return>(message, {
		// Only the clock and session Commands are borrowed from `/settings`.
		GotSettingsMessage: ({ message: inner }) => {
			if (inner._tag === "ReadClock") return { model: { ...model, nowMs: inner.nowMs } }
			if (inner._tag !== "CompletedFetchSession") return { model }
			const grants = Result.getOrElse(
				Result.map(inner.result, (session) => session.grants),
				(): ReadonlyArray<Policy.Permission> => [],
			)
			return { model: { ...model, grants: isClerkAuthEnabled ? grants : Policy.allPermissions } }
		},
		GotMcpMessage: ({ message: inner }) => {
			const step = Mcp.update(model.mcp, inner)
			return Update.withOutMessage(
				{
					model: { ...model, mcp: step.model },
					commands: Command.mapMessages(step.commands ?? [], toMcp),
				},
				step.outMessage,
			)
		},
	})

/** The settings nav as links: this page does not read the org flags, so data rows it can't confirm stay hidden. */
const settingsNav = (grants: ReadonlyArray<Policy.Permission>): ReadonlyArray<NavShellSection<never>> =>
	Arr.map(
		visibleSections({
			isClerk: isClerkAuthEnabled,
			grants,
			canAccessDataPlatform: false,
			hasDataSources: false,
		}),
		(section) => ({
			...section,
			items: Arr.map(section.items, (row) =>
				row.kind === "link"
					? row
					: {
							...row,
							kind: "link" as const,
							// The MCP row is this page: a Settings tab would rebuild it without a just-made key.
							href:
								row.id === "mcp"
									? hrefOf(AppRoute.Mcp())
									: hrefOf(AppRoute.Settings({ search: { tab: row.id } })),
						},
			),
		}),
	)

export const view = Submodel.defineView<Model, Message, PageViewInputs>((model, inputs, h) =>
	dashboardPage(
		h,
		{
			title: settingsTabLabels.mcp,
			description: McpView.description,
			width: "settings",
			filtersLabel: "Settings",
			filters: navShell(h, settingsNav(model.grants), "mcp", absurd<Message>),
		},
		[
			h.submodel({
				slotId: "mcp-page",
				model: model.mcp,
				view: McpView.view,
				toParentMessage: toMcp,
				viewInputs: { grants: model.grants, nowMs: model.nowMs, timeZone: inputs.context.timeZone },
			}),
		],
	),
)

/** An MCP key creation preloads the `api_keys` shape. */
const subscriptions = Subscription.make<PageSubscriptionInput<Model>, Message, Resources>()((entry) => ({
	apiKeys: entry(
		{ orgId: Schema.String, isReading: Schema.Boolean },
		{
			modelToDependencies: ({ model, context }) => ({
				orgId: context.orgId,
				isReading: model.mcp.createKey.isCreating || model.mcp.createKey.created !== null,
			}),
			dependenciesToStream: ({ orgId, isReading }) =>
				isReading
					? apiKeyRows(orgId, (rows) => toSettings(SettingsMessage.UpdatedApiKeys({ orgId, rows })))
					: Stream.empty,
		},
	),
}))

export const page = definePage(
	"McpPage",
	{ Model, Message },
	{ routes: ["Mcp"], init, update, view, subscriptions, breadcrumbs: () => [{ label: "MCP" }] },
)
