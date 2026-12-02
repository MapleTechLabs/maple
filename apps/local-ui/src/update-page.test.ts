import { Option, Array as Arr, String as Str } from "effect"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { AsyncData } from "foldkit"
import { fromString } from "foldkit/url"
import { describe, expect, test } from "vitest"
import { FetchSignalPresence, LoadExternal, ProbeServer, WaitBeforeProbe } from "./command"
import { init } from "./main"
import type { Model } from "./model"
import { PageOutMessage } from "./page/contract"
import { Message as ServiceMapMessage } from "./page/service-map/message"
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
	/** /service-map (the last Foldkit page with requests) with its map in flight. */
	const loadingMap = (search = ""): Model => {
		const opened = update(settled(), Message.ChangedUrl({ url: urlOf(`#/service-map${search}`) })).model
		const clocked = PageMessage.GotServiceMapMessage({
			message: ServiceMapMessage.CompletedReadClock({ nowMs: NOW }),
		})
		return updatePageMessage(opened, clocked).model
	}
	const stops = (commands: ReadonlyArray<{ readonly name: string }> | undefined) =>
		Arr.filter(names(commands), (name) => Str.endsWith(".Interrupt")(name))

	test("a new filter stops the list request it supersedes", () => {
		const ranged = update(loadingMap(), Message.ChangedUrl({ url: urlOf("#/service-map?range=6h") }))
		expect(stops(ranged.commands)).toContain("FetchLocalServiceMap.Interrupt")
	})

	test("leaving the page stops what it still has in flight", () => {
		const left = update(loadingMap(), Message.ChangedUrl({ url: urlOf("#/sessions") }))
		expect(stops(left.commands)).toEqual(["FetchLocalServiceMap.Interrupt"])
	})

	test("an answer that lands stops nothing", () => {
		const model = loadingMap()
		const key = model.page._tag === "ServiceMapPage" ? (model.page.data.key ?? "") : ""
		const answer = ServiceMapMessage.FailedFetchServiceMap({
			key,
			failure: toLoadFailure(new Error("down")),
		})
		expect(
			stops(updatePageMessage(model, PageMessage.GotServiceMapMessage({ message: answer })).commands),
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
