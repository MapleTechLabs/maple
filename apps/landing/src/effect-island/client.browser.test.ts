import { assert, describe, expect, it, vi } from "vitest"
import { PricingCalculator } from "../components/PricingCalculator"
import { defaultValues, estimateVendor, formatCurrency } from "../lib/vendor-pricing"
import { hydrateIsland, serverRendered } from "./testing"

const props = { competitor: "datadog", compact: true }
const datadogTotal = (element: HTMLElement) => element.querySelectorAll("dd")[1]?.textContent

describe("island client entry", () => {
	it("adopts the server markup, reprices on input and tears down on unmount", async () => {
		const element = await serverRendered(PricingCalculator, props)
		const hosts = element.querySelector<HTMLInputElement>("input[type=range]")
		assert(hosts !== null)
		await hydrateIsland(element, PricingCalculator, props)
		// The server's slider is the live one: nothing was rebuilt.
		expect(element.querySelector("input[type=range]")).toBe(hosts)
		expect(datadogTotal(element)).toBe(
			`${formatCurrency(estimateVendor("datadog", defaultValues("datadog")).total)}/mo`,
		)

		const values = { ...defaultValues("datadog"), hosts: 200 }
		hosts.value = "200"
		hosts.dispatchEvent(new Event("input", { bubbles: true }))
		const repriced = `${formatCurrency(estimateVendor("datadog", values).total)}/mo`
		await vi.waitFor(() => expect(datadogTotal(element)).toBe(repriced))

		// Unmounting tears the live tree down.
		element.dispatchEvent(new Event("astro:unmount"))
		await vi.waitFor(() => expect(hosts.isConnected).toBe(false))
	})

	it("mounts fresh when the page has no server state (client:only)", async () => {
		const element = document.body.appendChild(document.createElement("astro-island"))
		await hydrateIsland(element, PricingCalculator, props)
		expect(datadogTotal(element)).toBe(
			`${formatCurrency(estimateVendor("datadog", defaultValues("datadog")).total)}/mo`,
		)
		element.dispatchEvent(new Event("astro:unmount"))
	})
})
