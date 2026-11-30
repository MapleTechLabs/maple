import { Option, Result, Array as Arr, String as Str } from "effect"
import * as LogsExplorer from "@maple/views/logs/explorer"
import { AsyncData } from "foldkit"
import { fromString } from "foldkit/url"
import { describe, expect, test } from "vitest"
import { FetchSignalPresence, LoadExternal, ProbeServer, WaitBeforeProbe } from "./command"
import { init } from "./main"
import type { Model } from "./model"
import { PageOutMessage } from "./page/contract"
import { Message as LogsMessage } from "./page/logs/message"
import { PageMessage } from "./page/registry"
import { update } from "./update"
import { foldPageOut, updatePageMessage } from "./update-page"
import { Message } from "./message"
import { ProbeOutcome } from "./server/state"

const flags = {
	env: { apiBase: "", port: "4318", otlpEndpoint: "http://127.0.0.1:4318", isHosted: false },
	rememberedRange: "1h",
	isSidebarOpen: true,
	isMobile: false,
	theme: "dark" as const,
	timeFormat: { locale: "en-US", timeZone: "UTC" },
	hasSavedResults: false,
}
const url = Option.getOrThrow(fromString("http://localhost/#/traces"))

/** Settled: the first probe answered and a fresh presence read is on hand. */
const settled = (): Model => ({
	...init(flags, url).model,
	probe: { isInFlight: false, version: 1 },
	presence: AsyncData.Success({ data: { signals: {}, nowMs: 1_000 } }),
})
const names = (commands: ReadonlyArray<{ readonly name: string }> | undefined) =>
	Arr.map(commands ?? [], ({ name }) => name)
const argsOf = (commands: ReadonlyArray<{ readonly args?: unknown }> | undefined) =>
	Arr.map(commands ?? [], ({ args }) => args)

describe("refresh in place", () => {
	test("re-probes the server, and the next empty state reads the presence again", () => {
		const refreshed = foldPageOut(settled(), PageOutMessage.RefetchedInPlace())
		expect(names(refreshed.commands)).toEqual([ProbeServer.name])
		const requested = foldPageOut(refreshed.model, PageOutMessage.RequestedSignalPresence())
		expect(names(requested.commands)).toEqual([FetchSignalPresence.name])
		expect(argsOf(requested.commands)).toEqual([{ apiBase: "", lastReadAtMs: null }])
	})

	test("without a refresh, a fresh presence read is offered for reuse", () => {
		const requested = foldPageOut(settled(), PageOutMessage.RequestedSignalPresence())
		expect(argsOf(requested.commands)).toEqual([{ apiBase: "", lastReadAtMs: 1_000 }])
	})
})

describe("superseded requests", () => {
	const urlOf = (hash: string) => Option.getOrThrow(fromString(`http://localhost/${hash}`))
	const NOW = Date.parse("2026-10-01T12:00:30Z")
	/** /logs with its list, volume and attribute keys in flight. */
	const loadingLogs = (): Model => {
		const opened = update(settled(), Message.ChangedUrl({ url: urlOf("#/logs") })).model
		const clocked = PageMessage.GotLogsMessage({
			message: LogsMessage.CompletedReadClock({ nowMs: NOW }),
		})
		return updatePageMessage(opened, clocked).model
	}
	const stops = (commands: ReadonlyArray<{ readonly name: string }> | undefined) =>
		Arr.filter(names(commands), (name) => Str.endsWith(".Interrupt")(name))

	test("a new search stops the list request it supersedes, not the reads it leaves alone", () => {
		const searched = update(loadingLogs(), Message.ChangedUrl({ url: urlOf("#/logs?search=timeout") }))
		expect(stops(searched.commands)).toEqual(["FetchLogsFirstPage.Interrupt"])
	})

	test("leaving the page stops what it still has in flight", () => {
		const left = update(loadingLogs(), Message.ChangedUrl({ url: urlOf("#/traces") }))
		expect(stops(left.commands)).toEqual([
			"FetchLogsFirstPage.Interrupt",
			"FetchLogsVolume.Interrupt",
			"FetchLogAttributeKeys.Interrupt",
		])
	})

	test("an answer that lands stops nothing", () => {
		const model = loadingLogs()
		const key = model.page._tag === "LogsPage" ? (model.page.explorer.firstPage.key ?? "") : ""
		const answer = LogsMessage.GotExplorerMessage({
			message: LogsExplorer.Message.CompletedFetchFirstPage({
				key,
				result: Result.succeed({ logs: [], cursor: null }),
			}),
		})
		expect(
			stops(updatePageMessage(model, PageMessage.GotLogsMessage({ message: answer })).commands),
		).toEqual([])
	})
})

describe("signed-out self-hosted server", () => {
	const rejected = (model: Model, status: number) =>
		update(
			model,
			Message.CompletedProbeServer({
				outcome: ProbeOutcome.Rejected({ status, detail: "" }),
				checkedAtMs: 1,
			}),
		)

	test("a 401 probe sends the bundled UI to the sign-in page", () => {
		const signedOut = rejected(settled(), 401)
		expect(names(signedOut.commands)).toEqual([LoadExternal.name])
		expect(argsOf(signedOut.commands)).toEqual([{ href: "/login" }])
	})

	test("the hosted UI and other rejections keep probing", () => {
		const hosted = { ...settled(), env: { ...flags.env, isHosted: true } }
		expect(names(rejected(hosted, 401).commands)).toEqual([WaitBeforeProbe.name])
		expect(names(rejected(settled(), 403).commands)).toEqual([WaitBeforeProbe.name])
	})
})
