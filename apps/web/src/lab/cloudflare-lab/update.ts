import { Effect } from "effect"
import { Command, type Update } from "foldkit"
import * as ZoneUpdate from "../../page/infra-integrations/cloudflare/zone/update"
import type { Resources } from "../../platform/resources"
import { LAB_CONTEXT, pinZone, withoutReads } from "./fixture"
import { type Flags, type LabPage, Message, type Model } from "./model"

export type Return = Update.Return<Model, Message, Resources>

const initZone = () => ZoneUpdate.init({ zoneName: "maple.dev", search: {} }, LAB_CONTEXT)

/** A remounted page keeps the chart runtime and the resolved theme; its own state starts over. */
const remount = <A extends { chartRuntime: unknown; themeColors: unknown }>(fresh: A, previous: A): A => ({
	...fresh,
	chartRuntime: previous.chartRuntime,
	themeColors: previous.themeColors,
})

export const flags: Effect.Effect<Flags> = Effect.sync(() => ({
	timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
}))

export const init = (flags: Flags): Return => {
	const zone = initZone()
	return {
		model: {
			timeZone: flags.timeZone,
			page: "zone",
			zone: pinZone(zone.model),
		},
		commands: [
			...Command.mapMessages(withoutReads(zone.commands), (message) =>
				Message.GotZoneMessage({ message }),
			),
		],
	}
}

/** The zone page starts fresh. */
const showPage = (model: Model, page: LabPage): Model =>
	page === model.page ? model : { ...model, page, zone: pinZone(remount(initZone().model, model.zone)) }

export const update = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		ClickedLabPage: ({ page }) => ({ model: showPage(model, page) }),
		// The "Zone view" pivot is fixed on Traffic.
		GotZoneMessage: ({ message: inner }) => {
			if (inner._tag === "ClickedTab") return { model }
			const next = ZoneUpdate.update(model.zone, inner, LAB_CONTEXT)
			return {
				model: { ...model, zone: pinZone(next.model) },
				commands: Command.mapMessages(withoutReads(next.commands), (child) =>
					Message.GotZoneMessage({ message: child }),
				),
			}
		},
	})
