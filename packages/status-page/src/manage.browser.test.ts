import { assert, expect, it, onTestFinished } from "vitest"
import { makeIncident, makeSnapshot } from "./fixtures"
import { MANAGE_FIELDS, NEW_INCIDENT, NO_CHANGE, renderManagePage } from "./manage"

/** The form as the edge serves it, in a frame of its own so its inline script runs. */
const openForm = async () => {
	const frame = document.createElement("iframe")
	frame.srcdoc = renderManagePage(
		makeSnapshot({
			incidents: [
				makeIncident("errors", { title: "Elevated errors" }),
				makeIncident("upgrade", {
					kind: "maintenance",
					status: "in_progress",
					title: "Database upgrade",
				}),
			],
		}),
	)
	const loaded = new Promise((resolve) => frame.addEventListener("load", resolve, { once: true }))
	document.body.append(frame)
	onTestFinished(() => frame.remove())
	await loaded
	const page = frame.contentDocument
	const form = page?.querySelector("form")
	assert(page && form)
	const radio = (name: string, value: string) => {
		const input = page.querySelector<HTMLInputElement>(`input[name="${name}"][value="${value}"]`)
		assert(input)
		return input
	}
	return {
		pick: (name: string, value: string) => radio(name, value).click(),
		canPick: (status: string) => !radio(MANAGE_FIELDS.status, status).matches(":disabled"),
		/** What a submit would post as the status. */
		status: () => new FormData(form).get(MANAGE_FIELDS.status),
	}
}

it("offers only the statuses the chosen incident can take", async () => {
	const form = await openForm()
	const offered = () => ({
		incident: form.canPick("identified"),
		maintenance: form.canPick("completed"),
	})
	// A new incident is chosen when the page opens.
	expect(offered()).toEqual({ incident: true, maintenance: false })
	expect(form.status()).toBe(NO_CHANGE)

	form.pick(MANAGE_FIELDS.incidentId, "upgrade")
	expect(offered()).toEqual({ incident: false, maintenance: true })

	form.pick(MANAGE_FIELDS.incidentId, NEW_INCIDENT)
	expect(offered()).toEqual({ incident: true, maintenance: false })
})

it("goes back to no change when the picked status no longer fits, and keeps one that does", async () => {
	const form = await openForm()
	form.pick(MANAGE_FIELDS.status, "identified")
	form.pick(MANAGE_FIELDS.incidentId, "errors")
	expect(form.status()).toBe("identified")

	form.pick(MANAGE_FIELDS.incidentId, "upgrade")
	expect(form.status()).toBe(NO_CHANGE)
})
