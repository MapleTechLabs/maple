/**
 * The Foldkit integrations page's Model on fixture answers, built through its own `init`/`update`:
 * the baseline tests draw the Foldkit view at it while that page still exists.
 */
import { OrgId } from "@maple/domain"
import * as FoldkitDialog from "@maple/views/ui/dialog"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Record as Rec, Result, Schema } from "effect"
import type { PageContext } from "../../../../page/contract"
import type { ConnectProvider } from "../../../../page/integrations/connect"
import { Message } from "../../../../page/integrations/message"
import type { Model, Statuses } from "../../../../page/integrations/model"
import { init, update } from "../../../../page/integrations/update"
import { INTEGRATIONS_NOW } from "../fixture-data"
import type { StatusAnswers } from "../hub-states"

export const foldkitContext: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_parity"),
	pinnedNamespace: null,
	timeZone: "UTC",
}

const DONE = {
	cloudflare: Message.CompletedLoadCloudflare,
	railway: Message.CompletedLoadRailway,
	vercel: Message.CompletedLoadVercel,
	planetscale: Message.CompletedLoadPlanetscale,
	planetscaleDatabases: Message.CompletedLoadPlanetscaleDatabases,
	gcp: Message.CompletedLoadGcp,
	aws: Message.CompletedLoadAws,
	supabase: Message.CompletedLoadSupabase,
	linear: Message.CompletedLoadLinear,
	github: Message.CompletedLoadGithub,
	searchConsole: Message.CompletedLoadSearchConsole,
	fleet: Message.CompletedLoadFleet,
	chat: Message.CompletedLoadChat,
	scrapeTargets: Message.CompletedLoadScrapeTargets,
	dataSources: Message.CompletedLoadDataSources,
} as const

/** One status answer as the page's own message, under the key its read went out with. */
const answerMessage = (
	model: Model,
	name: keyof Statuses,
	answers: StatusAnswers,
): ReadonlyArray<Message> => {
	const answer = answers[name]
	if (answer === undefined) return []
	const key = model.statuses[name].key ?? ""
	const result = "ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)
	// oxlint-disable-next-line typescript/no-explicit-any -- each slot's answer matches its own message
	const done: (fields: { key: string; result: Result.Result<any, any> }) => Message = DONE[name]
	return [done({ key, result })]
}

export type FoldkitGiven = Readonly<{
	integration?: string
	statuses: StatusAnswers
	grants?: ReadonlyArray<Policy.Permission>
	/** Messages sent after the answers (a click, a card's own message). */
	after?: ReadonlyArray<Message>
}>

/** The page entered at `integration`, its reads answered as `statuses` has them, then `after` sent. */
export const foldkitModelOf = (given: FoldkitGiven): Model => {
	const search = given.integration === undefined ? {} : { integration: given.integration }
	const entered = init({ search }, foldkitContext).model
	const session = update(
		entered,
		Message.CompletedLoadSession({
			grants: given.grants ?? Policy.allPermissions,
			hasDataSources: true,
		}),
		foldkitContext,
	).model
	const messages = [
		Message.CompletedReadClock({ nowMs: INTEGRATIONS_NOW }),
		...Arr.flatMap(Rec.keys(DONE), (name) => answerMessage(session, name, given.statuses)),
		...(given.after ?? []),
	]
	return Arr.reduce(messages, session, (model, message) => update(model, message, foldkitContext).model)
}

/** The Model with a connect start in flight and the shared disconnect dialog settled as `dialog` says. */
export const withDetailState = (
	model: Model,
	options: Readonly<{ isStarting?: boolean; dialog?: "open" | "pending"; attempt?: ConnectProvider }>,
): Model => ({
	...model,
	connect: {
		...model.connect,
		isStarting: options.isStarting === true,
		active:
			options.attempt === undefined ? model.connect.active : { provider: options.attempt, attempt: 1 },
	},
	// Settled open, as the kit's dialog baselines draw it: `ClickedDisconnect` would catch its opening
	// transition (`data-starting-style`), a frame no one sees.
	disconnect:
		options.dialog === undefined
			? model.disconnect
			: {
					dialog: FoldkitDialog.init("integration-disconnect", "alert-dialog", { isOpen: true }),
					isPending: options.dialog === "pending",
				},
})

/** `messages` sent to the Foldkit page in order. */
export const sendAll = (model: Model, messages: ReadonlyArray<Message>): Model =>
	Arr.reduce(messages, model, (current, message) => update(current, message, foldkitContext).model)
