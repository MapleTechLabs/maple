import { OrgId } from "@maple/domain"
import { formatWarehouseDateTime } from "@maple/query-engine"
import { Clock, Effect, Schema } from "effect"
import { AsyncData, Command, type Update } from "foldkit"
import { defineMessageUnion } from "foldkit/message"
import { ChartRuntime, LoadChartRuntime } from "@maple/views/charts/chart-runtime"
import { ThemeColors } from "@maple/views/charts/theme-colors"
import type { PageContext } from "../../page/contract"
import * as VercelProject from "../../page/infra-integrations/vercel/project/model"
import * as VercelProjectUpdate from "../../page/infra-integrations/vercel/project/update"
import type { Resources } from "../../platform/resources"
import {
	VERCEL_API_AI_GATEWAY,
	VERCEL_API_DEPLOYMENTS,
	VERCEL_API_DETAIL,
	VERCEL_BREAKDOWN,
	VERCEL_BUCKETS,
	VERCEL_DEPENDENCIES,
	VERCEL_FUNCTIONS,
	VERCEL_FUNCTION_BUCKETS,
	VERCEL_LATENCY_BUCKETS,
	VERCEL_PROJECTS,
	VERCEL_STATUS,
} from "../vercel-infra-fixtures"

// `/lab/infra`: the Vercel project page and the sections both Vercel pages share, over fixture rows.
// The Vercel list is `/lab/infra-vercel` (Effect UI).

const LAB_CONTEXT: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_lab_infra"),
	pinnedNamespace: null,
	timeZone: "UTC",
}

export const Model = Schema.Struct({
	/** `const NOW = Date.now()` at module load: the fixture is built from it. */
	nowMs: Schema.Number,
	timeZone: Schema.String,
	/** One project's page, its reads answered. */
	vercelProject: VercelProject.Model,
})
export type Model = typeof Model.Type

export const Message = defineMessageUnion({
	/** A retry in the Vercel sections frame: the fixtures have nothing to ask again. */
	ClickedVercelSectionRetry: {},
	GotVercelProjectMessage: { message: VercelProject.Message },
	SettledChartRuntime: { runtime: ChartRuntime },
	ResolvedThemeColors: { colors: ThemeColors },
})
export type Message = typeof Message.Type

export const Flags = Schema.Struct({ nowMs: Schema.Number, timeZone: Schema.String })
export type Flags = typeof Flags.Type

export const flags: Effect.Effect<Flags> = Effect.all({
	nowMs: Clock.currentTimeMillis,
	timeZone: Effect.sync(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
})

type Return = Update.Return<Model, Message, Resources>

const DAY_MS = 24 * 60 * 60 * 1000

const answered = <A>(data: A) => ({ key: "lab", data: AsyncData.Success({ data }) })

/** The fixtures' last day, so the request series fill the window's buckets. */
const vercelWindow = (nowMs: number) => ({
	startTime: formatWarehouseDateTime(nowMs - DAY_MS),
	endTime: formatWarehouseDateTime(nowMs),
})

const vercelProject = (flags: Flags): VercelProject.Model => ({
	...VercelProjectUpdate.init({ projectId: "prj_api", search: {} }, LAB_CONTEXT).model,
	window: vercelWindow(flags.nowMs),
	nowMs: flags.nowMs,
	status: answered(VERCEL_STATUS),
	projects: answered(VERCEL_PROJECTS),
	buckets: answered(VERCEL_BUCKETS),
	latency: answered(VERCEL_LATENCY_BUCKETS),
	breakdown: answered(VERCEL_BREAKDOWN.rows),
	functions: answered(VERCEL_FUNCTIONS),
	functionSeries: answered(VERCEL_FUNCTION_BUCKETS),
	dependencies: answered(VERCEL_DEPENDENCIES),
	detail: answered(VERCEL_API_DETAIL),
	deployments: answered(VERCEL_API_DEPLOYMENTS),
	aiGateway: answered(VERCEL_API_AI_GATEWAY),
})

/** The lists' reads are not sent: their Models carry the fixtures and the tables' local state. */
export const init = (flags: Flags): Return => ({
	model: {
		...flags,
		vercelProject: vercelProject(flags),
	},
	commands: [
		Command.mapMessage(LoadChartRuntime(), (message) =>
			Message.SettledChartRuntime({
				runtime:
					message._tag === "CompletedLoadChartRuntime"
						? { _tag: "Ready" }
						: { _tag: "Failed", reason: message.reason },
			}),
		),
	],
})

/** The chart runtime and theme reach the project frame. */
const vercelPatch = (
	model: Model,
	patch: Partial<Pick<VercelProject.Model, "chartRuntime" | "themeColors">>,
): Model => ({
	...model,
	vercelProject: { ...model.vercelProject, ...patch },
})

/** The Vercel pages' charts; their links, search and reads stay inert here. */
const LOCAL_VERCEL_MESSAGES: ReadonlySet<string> = new Set(["GotChartMessage"])

export const update = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		GotVercelProjectMessage: ({ message: inner }) => {
			if (!LOCAL_VERCEL_MESSAGES.has(inner._tag)) return { model }
			const next = VercelProjectUpdate.update(model.vercelProject, inner, LAB_CONTEXT)
			return {
				model: { ...model, vercelProject: next.model },
				commands: Command.mapMessages(next.commands ?? [], (child) =>
					Message.GotVercelProjectMessage({ message: child }),
				),
			}
		},
		ClickedVercelSectionRetry: () => ({ model }),
		SettledChartRuntime: ({ runtime }) => ({ model: vercelPatch(model, { chartRuntime: runtime }) }),
		ResolvedThemeColors: ({ colors }) => ({ model: vercelPatch(model, { themeColors: colors }) }),
	})
