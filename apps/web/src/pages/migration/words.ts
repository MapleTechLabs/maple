/** What the page says for each next step, and what the person can do there. The one place with these words. */
import type { V2Migration, V2MigrationPullRequest, V2MigrationTool } from "@maple/domain/http/v2"
import type { MigrationNextStepCode, MigrationTurn } from "@maple/domain/migration/next-step"
import { countLabel } from "@maple/ui/lib/format"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import type { IconName } from "@maple/views/kit/icon.helpers"
import type { Tone } from "@maple/ui/lib/tone"
import { Array as Arr, Option, String as Str } from "effect"
import { AppRoute, hrefOf } from "../../route"
import { liveServices, plannedServices } from "./derive"
import {
	activeToolNames,
	type Clock,
	listOf,
	momentLabel,
	openPullRequestLabel,
	pullRequestLabel,
	pullRequestNumber,
} from "./format"
import { type PromptTask, promptSentence } from "./prompt"

export type NowAction = Readonly<
	| { _tag: "Copy"; label: string; sentence: string }
	| { _tag: "Link"; label: string; href: string; isExternal: boolean }
	| { _tag: "SkipTool"; label: string; tool: string; name: string }
	| { _tag: "SkipService"; label: string; service: string }
	| { _tag: "MarkMerged"; label: string; url: string }
	| { _tag: "Resume"; label: string }
	| { _tag: "Finish"; label: string }
	| { _tag: "TurnOnAlerts"; itemIds: ReadonlyArray<string> }
	| { _tag: "ReviewAlerts"; label: string }
>

/** One of several things to do, under the title. */
export type NowRow = Readonly<{
	icon: IconName
	title: string
	detail: string
	action: NowAction
	/** What to press once it was done elsewhere. */
	other?: NowAction | undefined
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

export const TURN = {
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
export const STOPPED_TURN = { label: "Stopped", tone: "neutral", icon: "CircleXmarkIcon" } as const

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

const pullRequestRow = (pullRequest: V2MigrationPullRequest, title: string, detail: string): NowRow => ({
	icon: "PullRequestIcon",
	title,
	detail,
	action: openPullRequest(pullRequest),
	other: markMerged(pullRequest),
})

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
		icon: "KeyIcon",
		title: tool.name,
		detail: tool.note ?? "Your agent has no access yet.",
		action: create ?? leaveOut(tool),
		other: create === null ? undefined : leaveOut(tool),
	}
}

const cardRow: NowRow = {
	icon: "CreditCardIcon",
	title: "Add a card",
	detail: "The history is larger than what your plan or trial takes. A shorter history also works.",
	action: addCard,
}

/** "1 of 4 services is live". */
export const servicesLiveLabel = (migration: V2Migration): string => {
	const live = liveServices(migration).length
	const planned = plannedServices(migration).length
	return `${live} of ${countLabel(planned, "service")} ${live === 1 || planned === 1 ? "is" : "are"} live`
}

type Text = Partial<NowText> & Pick<NowText, "title">

const KEEP_BOTH: NowAction = { _tag: "Finish", label: "Keep both and finish" }

const NOTHING_TO_DO = "Nothing for you to do. You can close this page."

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
	const keep = tools.length === 1 ? "keeps" : "keep"
	const untilLabel =
		until === null ? null : formatTimestampInTimezone(until, { timeZone: clock.timeZone, style: "range" })
	switch (code) {
		case "copy_prompt":
			return {
				title: "Paste this prompt into your coding agent",
				detail: "Any agent that can run commands in your project works: Claude Code, Codex, Cursor and others.",
				main: copy("Copy prompt", { _tag: "Move" }),
			}
		case "waiting_for_agent":
			return {
				title: "Waiting for your agent",
				detail: "Paste the prompt into its chat. This page continues by itself when it connects. The code works for 1 hour.",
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
		case "finding_tools":
			return {
				title: `Your agent is looking for ${tools.length > 0 ? "more" : "your"} tools`,
				detail: "It searches your code for the observability tools you use. Nothing is changed.",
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
			const open = Arr.filter(sends, (entry) => entry.state === "open")
			const needsCard = migration?.needs_card === true
			if (send === null || (open.length <= 1 && !needsCard))
				return {
					title: `Merge ${sendName} to start`,
					detail: "It sends telemetry to Maple as well. Your current tools keep running.",
					main: send === null ? null : openPullRequest(send),
					others: send === null ? [] : [markMerged(send)],
				}
			return open.length <= 1
				? {
						title: "The plan is ready. Two steps start the import",
						detail: `${oldTools} ${keep} receiving everything.`,
						rows: [
							cardRow,
							pullRequestRow(send, `Merge ${sendName}`, "Merging accepts this plan."),
						],
					}
				: {
						title: `Merge ${open.length}${open.length < sends.length ? " more" : ""} pull requests to start`,
						detail: `They send telemetry to Maple as well. ${oldTools} ${keep} receiving everything.`,
						rows: [
							...(needsCard ? [cardRow] : []),
							...Arr.map(open, (entry) =>
								pullRequestRow(
									entry,
									pullRequestLabel(entry.url),
									entry.title ?? "Merging accepts this plan.",
								),
							),
						],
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
				detail: "Each one is imported up to the moment it goes live. Nothing for you to do.",
			}
		case "add_card":
			return {
				title: "New data arrives, the import needs a card",
				detail: "The history is larger than what your plan or trial takes. A shorter history below also works. Imported data is billed at Maple's normal rates, same as live data.",
				main: addCard,
			}
		case "uploading":
			return {
				title: "Your agent is sending your history",
				detail: "Newest days first. Keep its chat open until it is done.",
			}
		case "waiting_for_last_day":
			return {
				title: "Waiting for the last day of history",
				detail: "Your agent sends it once it is complete in your old tools. Keep its chat open.",
				note: untilLabel === null ? null : `until ${untilLabel}`,
			}
		case "importing":
			return { title: "Importing your history, newest days first", detail: NOTHING_TO_DO }
		case "import_paused":
			return {
				title: "The import is paused",
				detail: "New data keeps arriving.",
				main: { _tag: "Resume", label: "Continue import" },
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
				others:
					subject === null
						? []
						: [{ _tag: "SkipService", label: "Go on without it", service: subject }],
				offersHelp: true,
			}
		}
		case "waiting_to_check":
			return {
				title: "Your history is in Maple",
				detail: "Checking needs a full day of data in both tools.",
				note: untilLabel === null ? null : `until ${untilLabel}`,
			}
		case "start_check":
			return {
				title: "Tell your agent to finish",
				detail: "Both tools now hold the same 24 hours, so everything can be compared.",
				main: copy("Copy prompt", { _tag: "Check" }),
			}
		case "checking":
			return {
				title: "Comparing Maple with your old tools",
				detail: "Your agent repairs what differs. What it can't repair is left for you to decide.",
			}
		case "turn_on_alerts": {
			const ready = migration?.alerts_to_turn_on ?? []
			const alerts = ready.length
			return {
				title: `${countLabel(alerts, "alert")} ${alerts === 1 ? "is ready. Turn it" : "are ready. Turn them"} on`,
				detail: "Each one matches your old alert, or you accepted the difference. The old alerts keep running too.",
				main: { _tag: "TurnOnAlerts", itemIds: Arr.map(ready, ({ id }) => id) },
				others: [{ _tag: "ReviewAlerts", label: "Review the list" }],
			}
		}
		case "offer_removal":
			return {
				title: `Remove ${oldTools} from your code`,
				detail: "Optional. Your agent opens a second pull request. Everything runs in both places until you merge it.",
				main: copy("Copy prompt", { _tag: "Remove" }),
				others: [KEEP_BOTH],
			}
		case "merge_removal": {
			const open = Arr.filter(removals, (entry) => entry.state === "open")
			const isOne = open.length <= 1
			return {
				title: `Remove ${oldTools} with ${isOne ? pullRequestName(remove) : `${open.length} pull requests`}`,
				detail: "Take your time. Everything runs in both places until you merge.",
				note: "Optional",
				main: remove === null || !isOne ? null : openPullRequest(remove),
				others: remove === null || !isOne ? [KEEP_BOTH] : [KEEP_BOTH, markMerged(remove)],
				rows: isOne
					? []
					: Arr.map(open, (entry) =>
							pullRequestRow(
								entry,
								pullRequestLabel(entry.url),
								entry.title ?? `Removes ${oldTools}.`,
							),
						),
			}
		}
		case "finished": {
			const isRemoved =
				Arr.some(removals, (entry) => entry.state === "merged") &&
				!Arr.some(removals, (entry) => entry.state === "open")
			return {
				title: "You run on Maple",
				detail: isRemoved
					? `${oldTools} ${tools.length === 1 ? "is" : "are"} out of your code.`
					: `${oldTools} still ${tools.length === 1 ? "runs" : "run"} next to Maple.`,
				main: {
					_tag: "Link",
					label: "Go to Overview",
					href: hrefOf(AppRoute.Home({ search: {} })),
					isExternal: false,
				},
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
