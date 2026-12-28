/** What the page says for each next step, and what the person can do there. The one place with these words. */
import type {
	V2Migration,
	V2MigrationNextStep,
	V2MigrationPullRequest,
	V2MigrationTool,
} from "@maple/domain/http/v2"
import type { MigrationNextStepCode, MigrationTurn } from "@maple/domain/migration/next-step"
import { holdsHistory } from "@maple/domain/migration/shared-data"
import { countLabel } from "@maple/ui/lib/format"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import type { IconName } from "@maple/views/kit/icon.helpers"
import type { Tone } from "@maple/ui/lib/tone"
import { Array as Arr, Option, String as Str } from "effect"
import { AppRoute, hrefOf } from "../../route"
import { liveServices, plannedServices, usageOf } from "./derive"
import {
	activeToolNames,
	type Clock,
	listOf,
	momentLabel,
	openPullRequestLabel,
	pullRequestRepository,
	pullRequestNumber,
	totalUsageLabel,
} from "./format"
import { type PromptTask, promptSentence } from "./prompt"

export type NowAction = Readonly<
	| { _tag: "Copy"; label: string; sentence: string }
	| { _tag: "Link"; label: string; href: string; isExternal: boolean }
	| { _tag: "SkipTool"; label: string; tool: string; name: string }
	| { _tag: "SkipService"; label: string; service: string }
	| { _tag: "MarkMerged"; label: string; url: string }
	| { _tag: "Continue"; label: string }
	| { _tag: "Start"; label: string }
	| { _tag: "Resume"; label: string }
	| { _tag: "FinishReview"; label: string }
	| { _tag: "TurnOnAlerts"; itemIds: ReadonlyArray<string> }
	| { _tag: "LeaveAlertsOff"; label: string }
>

/** One line under the title: one of several things to do, or one of several that are waited for. */
export type NowRow = Readonly<{
	title: string
	detail: string
	action?: NowAction | undefined
	/** What to press once it was done elsewhere, or the way around it. */
	other?: NowAction | undefined
	/** Nothing is left to do here. */
	done?: string | undefined
}>

export type NowText = Readonly<{
	title: string
	detail: string | null
	/** Beside whose turn it is: a count or a time. */
	note: string | null
	/** The one that moves the migration on. */
	main: NowAction | null
	/** The ways around it. */
	others: ReadonlyArray<NowAction>
	rows: ReadonlyArray<NowRow>
	/** Stuck: how to reach us. */
	offersHelp: boolean
}>

const TURN = {
	person: { label: "Your turn", tone: "live", icon: "UserIcon" },
	agent: { label: "Your agent is working", tone: "done", icon: "LoaderIcon" },
	maple: { label: "Maple is working", tone: "done", icon: "LoaderIcon" },
	wait: { label: "Waiting", tone: "neutral", icon: "ClockIcon" },
	problem: { label: "Needs a fix", tone: "warn", icon: "AlertWarningIcon" },
	done: { label: "Done", tone: "info", icon: "CircleCheckIcon" },
} as const satisfies {
	readonly [Turn in MigrationTurn]: { label: string; tone: Tone; icon: IconName }
}

/** The one ending that is not `done`: a person stopped it. */
const STOPPED_TURN = { label: "Stopped", tone: "neutral", icon: "CircleXmarkIcon" } as const

/** Whose turn it is. Once everything is in Maple, removing the old tools is only an offer. */
export const turnOf = ({ turn, code }: Pick<V2MigrationNextStep, "turn" | "code">) => {
	if (code === "stopped") return STOPPED_TURN
	return TURN[code === "offer_removal" ? "done" : turn]
}

const copy = (label: string, task: PromptTask): NowAction => ({
	_tag: "Copy",
	label,
	sentence: promptSentence(task),
})

const openPullRequest = (pullRequest: V2MigrationPullRequest): NowAction => ({
	_tag: "Link",
	label: openPullRequestLabel(pullRequest.url),
	href: pullRequest.url,
	isExternal: true,
})

const addCard: NowAction = {
	_tag: "Link",
	label: "Add card",
	href: hrefOf(AppRoute.Settings({ search: { tab: "billing" } })),
	isExternal: false,
}

const pullRequestsOf = (migration: V2Migration | null, purpose: V2MigrationPullRequest["purpose"]) =>
	Arr.filter(migration?.pull_requests ?? [], (entry) => entry.purpose === purpose)

/** The one that waits for a merge, else the last one there was. */
const latestPullRequest = (
	pullRequests: ReadonlyArray<V2MigrationPullRequest>,
): V2MigrationPullRequest | null =>
	Option.getOrNull(
		Option.orElse(
			Arr.findLast(pullRequests, (entry) => entry.state === "open"),
			() => Arr.last(pullRequests),
		),
	)

const pullRequestName = (pullRequest: V2MigrationPullRequest | null): string => {
	const number = pullRequest === null ? null : pullRequestNumber(pullRequest.url)
	return number === null ? "the pull request" : `pull request ${number}`
}

/** Maple hears of a merge on hosts it can read; for the others, the person says so. */
const markMerged = ({ url }: V2MigrationPullRequest): NowAction => ({
	_tag: "MarkMerged",
	label: "I merged it",
	url,
})

/** A closed one was replaced by another, so nobody has to look at it. */
const notClosed = (pullRequests: ReadonlyArray<V2MigrationPullRequest>) =>
	Arr.filter(pullRequests, (entry) => entry.state !== "closed")
const isOnlyOne = (pullRequests: ReadonlyArray<V2MigrationPullRequest>): boolean =>
	notClosed(pullRequests).length === 1

/** Each one with its repository, so it is clear which are left. */
const pullRequestRows = (pullRequests: ReadonlyArray<V2MigrationPullRequest>): ReadonlyArray<NowRow> =>
	Arr.map(notClosed(pullRequests), (entry) => ({
		title: pullRequestRepository(entry.url),
		detail: pullRequestNumber(entry.url) ?? entry.title ?? "",
		...(entry.state === "merged"
			? { done: "Merged" }
			: { action: openPullRequest(entry), other: markMerged(entry) }),
	}))

const leaveOut = ({ id, name }: V2MigrationTool): NowAction => ({
	_tag: "SkipTool",
	label: `Leave ${name} out`,
	tool: id,
	name,
})

const createToken = ({ name, access_url }: V2MigrationTool): NowAction | null =>
	access_url === null
		? null
		: { _tag: "Link", label: `Create token in ${name}`, href: access_url, isExternal: true }

/** What the agent said is missing, as a sentence. */
const accessNote = (tool: V2MigrationTool | undefined): string => {
	const note = tool?.note ?? "Create a read-only token."
	return /[.…]$/u.test(note) ? note : `${note}.`
}

const accessRow = (tool: V2MigrationTool): NowRow => {
	const create = createToken(tool)
	return {
		title: tool.name,
		detail: tool.note ?? "Your agent has no access yet.",
		action: create ?? leaveOut(tool),
		other: create === null ? undefined : leaveOut(tool),
	}
}

/** "12 of 15 services send live data". */
export const servicesLiveLabel = (migration: V2Migration): string => {
	const live = liveServices(migration).length
	const planned = plannedServices(migration).length
	return `${live} of ${countLabel(planned, "service")} ${live === 1 || planned === 1 ? "sends" : "send"} live data`
}

/** Nothing arrived yet, each with the way to go on without it. The last service can't be left out. */
const missingRows = (migration: V2Migration): ReadonlyArray<NowRow> => {
	const planned = plannedServices(migration)
	return Arr.map(
		Arr.filter(planned, (service) => service.live_since === null),
		({ name }) => ({
			title: name,
			detail: "Nothing received yet",
			other:
				planned.length === 1
					? undefined
					: ({ _tag: "SkipService", label: "Leave out", service: name } as const),
		}),
	)
}

/** While it still has a history to go on to. */
const continueActions = (migration: V2Migration | null): NowAction | null =>
	migration?.scope === "both" && migration.next_step.step === "live"
		? { _tag: "Continue", label: "Continue to history" }
		: null

/** "Import your history for about $108", without a price while a size is unknown. */
const importTitle = (migration: V2Migration | null): string => {
	if (migration === null) return "Import your history"
	const { total, hasUnknown } = usageOf(migration)
	return hasUnknown ? "Import your history" : `Import your history for ${totalUsageLabel(total)}`
}

const goToOverview: NowAction = {
	_tag: "Link",
	label: "Go to Overview",
	href: hrefOf(AppRoute.Home({ search: {} })),
	isExternal: false,
}

type Text = Partial<NowText> & Pick<NowText, "title">

/** `code` alone when there is no migration yet. */
const textOf = (code: MigrationNextStepCode, migration: V2Migration | null, clock: Clock): Text => {
	const subject = migration?.next_step.subject ?? null
	const until = migration?.next_step.until ?? null
	const tools = migration === null ? [] : activeToolNames(migration)
	const live = migration === null ? [] : liveServices(migration)
	const sends = pullRequestsOf(migration, "send")
	const removals = pullRequestsOf(migration, "remove")
	const send = latestPullRequest(sends)
	const remove = latestPullRequest(removals)
	const sendName = pullRequestName(send)
	const oldTools = tools.length === 0 ? "your old tools" : listOf(tools)
	const hasHistory = migration !== null && holdsHistory(migration)
	const untilLabel =
		until === null ? null : formatTimestampInTimezone(until, { timeZone: clock.timeZone, style: "range" })
	switch (code) {
		case "copy_prompt":
			return {
				title: "Paste this prompt into your coding agent",
				detail: "It does the rest with you.",
				main: copy("Copy prompt", { _tag: "Move" }),
			}
		case "waiting_for_agent":
			return {
				title: "Waiting for your agent",
				detail: "Paste the prompt into its chat. This page continues by itself when it connects.",
				others: [copy("Copy again", { _tag: "Move" })],
			}
		case "code_expired":
			return {
				title: "The code has expired",
				detail: "It was valid for 1 hour. Nothing was read or changed.",
				main: copy("Copy new prompt", { _tag: "Move" }),
			}
		case "agent_quiet": {
			const seen = migration?.agent_last_seen_at ?? null
			return {
				title:
					seen === null
						? "Your agent is quiet"
						: `Your agent has been quiet since ${momentLabel(seen, clock)}`,
				detail: "Its chat may be waiting for an answer. If it is closed, a new prompt continues here.",
				main: copy("Copy prompt to continue", { _tag: "Continue" }),
			}
		}
		case "agent_stuck":
			return {
				title: migration?.blocker?.title ?? "Your agent is stuck",
				detail: migration?.blocker?.detail ?? null,
				main: copy("Copy prompt to continue", { _tag: "Continue" }),
				offersHelp: true,
			}
		case "answer_questions":
			return {
				title: "Answer your agent's questions",
				detail: "It asks in its chat what to move, and which repositories to look in.",
			}
		case "finding_tools":
			return {
				title: `Your agent is looking for ${tools.length > 0 ? "more" : "your"} tools`,
				detail: "Nothing is changed.",
			}
		case "needs_access": {
			const blocked = Arr.filter(migration?.tools ?? [], (tool) => tool.state === "needs_access")
			if (blocked.length > 1)
				return {
					title: `Give your agent access to ${blocked.length} tools`,
					detail: "Create a read-only token in each. Your agent tells you which file to put them in.",
					rows: Arr.map(blocked, accessRow),
				}
			const tool = blocked[0]
			return {
				title: `Give your agent access to ${tool?.name ?? subject ?? "your tool"}`,
				detail: `${accessNote(tool)} Your agent tells you which file to put it in.`,
				main: tool === undefined ? null : createToken(tool),
				others: tool === undefined ? [] : [leaveOut(tool)],
			}
		}
		case "reading_tools": {
			const read = Arr.filter(migration?.tools ?? [], (tool) => tool.state === "read").length
			return {
				title: `Your agent is reading ${subject ?? "your tools"}`,
				detail: "It counts what the tool holds. If it needs access, it asks you in its chat.",
				note: `${read} of ${countLabel(tools.length, "tool")} read`,
			}
		}
		case "writing_adapter":
			return {
				title: `Your agent is writing a script for ${subject ?? "your tool"}`,
				detail: "We have no ready script for it, so your agent follows our spec. Maple tests a sample before it accepts the rest.",
			}
		case "no_tool_found":
			return {
				title: "No observability tool found",
				detail: "Run the prompt where your backend code is, or tell your agent which tool you use.",
				main: copy("Copy prompt", { _tag: "Move" }),
			}
		case "preparing_pull_request":
			return {
				title: "Your agent is preparing the pull request",
				detail: "It adds Maple next to your current tools. Nothing is sent until you merge it.",
			}
		case "pull_request_closed":
			return {
				title: `${Str.capitalize(sendName)} was closed without merging`,
				detail: "Nothing was sent or imported. Your agent can open a new one with changes.",
				main: copy("Copy prompt", { _tag: "FixPullRequest" }),
			}
		case "merge_pull_request": {
			const isOne = isOnlyOne(sends)
			return {
				title: "Merge to send live data to Maple",
				detail: "Your current tools keep receiving everything.",
				main: isOne && send !== null ? openPullRequest(send) : null,
				others: isOne && send !== null ? [markMerged(send)] : [],
				rows: isOne ? [] : pullRequestRows(sends),
			}
		}
		case "waiting_for_data":
			return {
				title: "Waiting for the first data",
				detail: "The pull request is merged. Data arrives once your services are deployed.",
			}
		case "nothing_arrived": {
			const merged = Option.getOrNull(Arr.findLast(sends, (entry) => entry.state === "merged"))
			return {
				title: "Nothing has arrived since the merge",
				detail: `${Str.capitalize(pullRequestName(merged))} was merged. Was it deployed to production? Your agent can look for the reason.`,
				main: copy("Copy prompt to fix it", { _tag: "FixArrival" }),
			}
		}
		case "services_going_live":
			return {
				title: migration === null ? "Your services go live" : servicesLiveLabel(migration),
				detail:
					continueActions(migration) === null
						? "The others join when they first send something."
						: "You can go on with the history. The others join when they first send something.",
				main: continueActions(migration),
				rows: migration === null ? [] : missingRows(migration),
			}
		case "choose_history":
			return {
				title: importTitle(migration),
				detail: "Same rates as live data. The price includes the first month of storage.",
				main: { _tag: "Start", label: "Start import" },
			}
		case "add_card":
			return {
				title: "The import needs a card",
				detail: "It is larger than your plan or trial covers. Fewer days also work.",
				main: addCard,
			}
		case "uploading":
		case "importing":
			return {
				title: "Importing your history",
				detail: "You can close this page, but keep your agent running. We email you when it is done.",
			}
		case "waiting_for_last_day":
			return {
				title: "Waiting for the last day of history",
				detail: "Your agent sends it once it is over. Keep it running.",
				note: untilLabel === null ? null : `until ${untilLabel}`,
			}
		case "import_paused":
			return {
				title: "The import is paused",
				detail: "Tell your agent when it should go on.",
			}
		case "import_failed":
			return {
				title: migration?.import_error ?? "The import stopped",
				detail: "What is in Maple stays there. The import continues where it stopped.",
				main: { _tag: "Resume", label: "Try again" },
				offersHelp: true,
			}
		case "service_silent": {
			const name = subject ?? "One service"
			return {
				title: `${name} sends nothing`,
				detail:
					live.length === 0
						? null
						: `${countLabel(live.length, "other service")} ${live.length === 1 ? "is" : "are"} live.`,
				main: copy("Copy prompt to fix it", { _tag: "FixService", service: name }),
				others: [
					...Arr.fromNullishOr(continueActions(migration)),
					...(subject === null
						? []
						: [{ _tag: "SkipService", label: "Leave it out", service: subject } as const]),
				],
				offersHelp: true,
			}
		}
		case "waiting_to_check":
			return {
				title: hasHistory
					? "Checking starts after an hour of live data"
					: "Checking starts after a full day",
				detail: hasHistory
					? "Then your agent compares the last 7 days, and the live hour on its own. We email you when it is time."
					: "Both tools need the same 24 hours before they can be compared. We email you when it is time.",
				note: untilLabel === null ? null : `until ${untilLabel}`,
			}
		case "waiting_for_rest":
			return {
				title: "The rest is checked after a full day",
				detail: "What is left shows data without imported history, so both tools need 24 hours of it first. We email you when it is time.",
				note: untilLabel === null ? null : `until ${untilLabel}`,
			}
		case "start_check":
			return {
				title:
					migration?.check_started_at == null
						? "Ask your agent to check everything"
						: "Ask your agent to check the rest",
				detail: "It compares your dashboards and alerts in Maple with your old tools.",
				main: copy("Copy prompt", { _tag: "Check" }),
			}
		case "checking":
			return {
				title: "Comparing Maple with your old tools",
				detail: "Your agent repairs what differs, and asks you only about the rest.",
			}
		case "turn_on_alerts": {
			const ready = migration?.alerts_to_turn_on ?? []
			const [only, ...others] = ready
			return {
				title:
					only !== undefined && others.length === 0
						? `Turn on “${only.name}” in Maple`
						: `Turn on ${countLabel(ready.length, "alert")} in Maple`,
				detail:
					ready.length === 1
						? "It fires when your old one does, so you may get both. You can also turn it on later under Alerts."
						: "They fire when your old ones do, so you may get both. You can also turn them on later under Alerts.",
				main: { _tag: "TurnOnAlerts", itemIds: Arr.map(ready, ({ id }) => id) },
				others: [{ _tag: "LeaveAlertsOff", label: "Not now" }],
			}
		}
		case "review_check":
			return {
				title: "A few things need a look",
				detail: "None of them stop you from using Maple. Skip what you don't need.",
				main: { _tag: "FinishReview", label: "Finish" },
			}
		case "offer_removal":
			return {
				title: "You run on Maple",
				detail: `${oldTools} still ${tools.length === 1 ? "receives" : "receive"} everything, until you remove ${tools.length === 1 ? "it" : "them"}.`,
				main: goToOverview,
				rows: [
					{
						title: `Remove your old ${tools.length === 1 ? "tool" : "tools"}`,
						detail: "Optional. Your agent opens the pull requests.",
						action: copy("Copy prompt", { _tag: "Remove" }),
					},
				],
			}
		case "merge_removal": {
			const isOne = isOnlyOne(removals)
			return {
				title: `Merge to remove your old ${tools.length === 1 ? "tool" : "tools"}`,
				detail: "Mute the alerts there first. They can fire when the data stops.",
				note: "Optional",
				main: isOne && remove !== null ? openPullRequest(remove) : null,
				others: isOne && remove !== null ? [markMerged(remove)] : [],
				rows: isOne ? [] : pullRequestRows(removals),
			}
		}
		case "finished": {
			const isRemoved =
				Arr.some(removals, (entry) => entry.state === "merged") &&
				!Arr.some(removals, (entry) => entry.state === "open")
			return {
				title: migration?.scope === "history" ? "Your history is in Maple" : "You run on Maple",
				detail: isRemoved
					? `${oldTools} ${tools.length === 1 ? "is" : "are"} out of your code.`
					: `${oldTools} still ${tools.length === 1 ? "receives" : "receive"} everything.`,
				main: goToOverview,
			}
		}
		case "stopped":
			return {
				title: "This migration was stopped",
				detail: "Everything that is in Maple stays. A new prompt starts another migration.",
				others: [copy("Start a new migration", { _tag: "Move" })],
			}
	}
}

export const nowText = (
	code: MigrationNextStepCode,
	migration: V2Migration | null,
	clock: Clock,
): NowText => ({
	detail: null,
	note: null,
	main: null,
	others: [],
	rows: [],
	offersHelp: false,
	...textOf(code, migration, clock),
})
