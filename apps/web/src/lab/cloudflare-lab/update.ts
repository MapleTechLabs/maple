import { Effect } from "effect"
import { Command, type Update } from "foldkit"
import * as WorkerUpdate from "../../page/infra-integrations/cloudflare/worker/update"
import * as ZoneUpdate from "../../page/infra-integrations/cloudflare/zone/update"
import type { Resources } from "../../platform/resources"
import { LAB_CONTEXT, pinWorker, pinZone, withoutReads } from "./fixture"
import { type Flags, type LabPage, Message, type Model } from "./model"

export type Return = Update.Return<Model, Message, Resources>

const initZone = () => ZoneUpdate.init({ zoneName: "maple.dev", search: {} }, LAB_CONTEXT)
const initWorker = () => WorkerUpdate.init({ scriptName: "maple-api", search: {} }, LAB_CONTEXT)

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
	const worker = initWorker()
	return {
		model: {
			timeZone: flags.timeZone,
			page: "zone",
			zone: pinZone(zone.model),
			worker: pinWorker(worker.model),
		},
		commands: [
			...Command.mapMessages(withoutReads(zone.commands), (message) =>
				Message.GotZoneMessage({ message }),
			),
			...Command.mapMessages(withoutReads(worker.commands), (message) =>
				Message.GotWorkerMessage({ message }),
			),
		],
	}
}

/** The zone and Worker pages start fresh. */
const showPage = (model: Model, page: LabPage): Model => {
	if (page === model.page) return model
	if (page === "zone") return { ...model, page, zone: pinZone(remount(initZone().model, model.zone)) }
	return { ...model, page, worker: pinWorker(remount(initWorker().model, model.worker)) }
}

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
		GotWorkerMessage: ({ message: inner }) => {
			const next = WorkerUpdate.update(model.worker, inner, LAB_CONTEXT)
			return {
				model: { ...model, worker: pinWorker(next.model) },
				commands: Command.mapMessages(withoutReads(next.commands), (child) =>
					Message.GotWorkerMessage({ message: child }),
				),
			}
		},
	})
