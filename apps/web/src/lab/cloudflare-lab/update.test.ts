import { AsyncData } from "foldkit"
import { describe, expect, test } from "vitest"
import * as Zone from "../../page/infra-integrations/cloudflare/zone/model"
import { Message } from "./model"
import { init, update } from "./update"
import { Array as Arr } from "effect"

const opened = () => init({ timeZone: "UTC" })

describe("cloudflare lab", () => {
	test("boots on the zone page, sending only the chart runtime and UI Commands", () => {
		const { model, commands } = opened()
		expect(model.page).toBe("zone")
		expect(Arr.filter(commands ?? [], (command) => /Cloudflare/.test(command.name))).toEqual([])
	})

	test("a zone dimension change keeps the fixture breakdown and asks the warehouse nothing", () => {
		const zone = update(
			update(opened().model, Message.ClickedLabPage({ page: "worker" })).model,
			Message.ClickedLabPage({ page: "zone" }),
		).model
		const next = update(
			zone,
			Message.GotZoneMessage({ message: Zone.Message.ClickedDimension({ dimension: "country" }) }),
		)
		expect(next.model.zone.dimension).toBe("country")
		expect(AsyncData.isSuccess(next.model.zone.breakdown.data)).toBe(true)
		expect(Arr.map(next.commands ?? [], (command) => command.name)).toEqual([])
	})
})
