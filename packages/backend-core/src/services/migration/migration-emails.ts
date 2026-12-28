// What a migration's three emails say. When each is due and that it goes out once is decided in
// `MigrationEmailService`.

import type { MigrationRow } from "@maple/db/tables"
import type { V2MigrationSummary } from "@maple/domain/http/v2"
import type { MigrationFileSignal } from "@maple/domain/migration/model"
import { serviceLiveSince } from "@maple/domain/migration/next-step"
import type { MigrationEmailProps } from "@maple/email/migration"
import { fmtBytes, fmtNum } from "@maple/email/weekly-digest-core"
import { Array as Arr, DateTime, Number as Num, Option } from "effect"
import type { MigrationParts } from "./migration-view"

type Email = Omit<MigrationEmailProps, "orgName">

const GUIDE_URL = "https://maple.dev/migrate.md"

const SIGNAL_ROWS = [
	["logs", "Logs"],
	["traces", "Traces"],
	["metrics", "Metrics"],
	["events", "Product events"],
	["issues", "Errors"],
] as const satisfies ReadonlyArray<readonly [MigrationFileSignal, string]>

const usageText = (usd: number) =>
	usd > 0 && usd < 1 ? "Under $1" : `$${Num.round(usd, 0).toLocaleString("en-US")}`

/** "24 December, 14:40 UTC". */
export const utcTime = (at: number) => {
	const time = DateTime.makeUnsafe(at)
	const day = DateTime.formatUtc(time, { locale: "en-GB", day: "numeric", month: "long" })
	return `${day}, ${DateTime.formatUtc(time, { locale: "en-GB", hour: "2-digit", minute: "2-digit" })} UTC`
}

/** What arrived per signal, by size as it is billed; product events and errors by number. */
const arrivedRows = (parts: MigrationParts) =>
	Arr.getSomes(
		Arr.map(SIGNAL_ROWS, ([signal, label]) => {
			const files = Arr.filter(parts.files, (file) => file.signal === signal && file.imported > 0)
			if (files.length === 0) return Option.none()
			const records = Num.sumAll(Arr.map(files, (file) => file.imported))
			if (signal === "issues") {
				return Option.some({ label, value: records.toLocaleString("en-US") })
			}
			const bytes = Num.sumAll(
				Arr.map(files, (file) =>
					Num.multiply(file.bytes, Num.divideUnsafe(file.imported, file.records)),
				),
			)
			const days = new Set(
				Arr.map(
					Arr.filter(parts.uploadedDays, (day) => day.signal === signal),
					(day) => day.day,
				),
			).size
			const amount = signal === "events" ? fmtNum(records) : fmtBytes(Num.round(bytes, 0))
			return Option.some({ label, value: `${amount}, ${days} ${days === 1 ? "day" : "days"}` })
		}),
	)

/** Null when there was nothing to import. What Maple had already counts as arrived. */
export const historyEmail = (
	parts: MigrationParts,
	summary: V2MigrationSummary,
	next: string | null,
	appUrl: string,
): Email | null => {
	const arrived = arrivedRows(parts)
	if (arrived.length === 0 && !Arr.some(parts.files, (file) => file.cut > 0)) return null
	return {
		title: "Your history is in Maple",
		tone: "ok",
		text: "The import finished. Look around as much as you like.",
		rows: [
			...arrived,
			{ label: "Usage", value: usageText(summary.usage_usd) },
			...(next === null ? [] : [{ label: "Next", value: next }]),
		],
		link: { url: appUrl, label: "Open Maple" },
	}
}

/** Without a code: it would have run out by the time the email is read, and the agent is connected. */
export const checkEmail = (appUrl: string): Email => ({
	title: "One prompt left",
	tone: "accent",
	text: "Maple and your old tools now hold the same data. Paste this into your coding agent to compare every dashboard and alert.",
	prompt: {
		text: `Finish the Maple migration of this project: compare Maple with the old tools and repair what differs.\nFollow ${GUIDE_URL}`,
		note: "If your agent asks for a migration code, copy the prompt from the migration page instead.",
	},
	link: { url: `${appUrl}/migration`, label: "Open the migration" },
})

/** The history is in and the check can start right away. */
export const arrivedAndCheckEmail = (arrived: Email, appUrl: string): Email => ({
	...checkEmail(appUrl),
	title: arrived.title,
	text: "The import finished. Paste this into your coding agent to compare every dashboard and alert with your old tools.",
	rows: arrived.rows,
})

export const importFailedEmail = (migration: MigrationRow, appUrl: string): Email => ({
	title: "The import stopped",
	tone: "problem",
	text: `${migration.importError ?? "Something went wrong."} What is in Maple stays there.`,
	rows: [
		{ label: "To go on", value: "Press Try again on the migration page" },
		{ label: "Then", value: "The import continues where it stopped" },
	],
	link: { url: `${appUrl}/migration`, label: "Open the migration" },
})

export const serviceSilentEmail = (parts: MigrationParts, service: string, appUrl: string): Email => {
	const planned = Arr.filter(parts.services, (row) => !row.skipped)
	const live = Arr.filter(planned, (row) => serviceLiveSince(row.liveSince) !== null).length
	const merged = Arr.findLast(
		parts.pullRequests,
		(pullRequest) => pullRequest.purpose === "send" && pullRequest.state === "merged",
	)
	const number = Option.flatMapNullishOr(merged, ({ url }) => /\/(\d+)\/?$/.exec(url)?.[1])
	const oldTools = Arr.map(
		Option.match(
			Arr.findFirst(planned, (row) => row.service === service),
			{ onNone: () => [], onSome: (row) => row.tools },
		),
		(id) =>
			Option.match(
				Arr.findFirst(parts.tools, (tool) => tool.tool === id),
				{ onNone: () => id, onSome: (tool) => tool.name },
			),
	)
	return {
		title: `${service} sends nothing`,
		tone: "problem",
		text: `${Option.match(number, {
			onNone: () => "",
			onSome: (digits) => `Pull request #${digits} is merged and `,
		})}${live} of ${planned.length} services are live. ${service} is not. The migration waits for it.`,
		rows: [
			{ label: "Most often", value: "The new version is not deployed" },
			{ label: "Or", value: "The ingest key is missing there" },
			...(oldTools.length === 0
				? []
				: [{ label: "Until then", value: `It still sends to ${Arr.join(oldTools, " and ")}` }]),
		],
		link: { url: `${appUrl}/migration`, label: "See how to fix it" },
	}
}
