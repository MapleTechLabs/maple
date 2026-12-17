import { expect, test } from "vitest"
import { fitPositionerToPopup } from "./auto-resize"

test("a popup without a layout box keeps intrinsic sizing until it can be measured", () => {
	const positioner = document.createElement("div")
	const popup = document.createElement("div")
	positioner.append(popup)
	document.body.append(positioner)
	try {
		popup.hidden = true
		fitPositionerToPopup(positioner, popup, "top")
		expect(positioner.style.getPropertyValue("--positioner-width")).toBe("max-content")
		expect(positioner.style.getPropertyValue("--positioner-height")).toBe("max-content")
		expect(popup.style.position).toBe("")

		popup.hidden = false
		popup.style.width = "84.5px"
		popup.style.height = "22.25px"
		fitPositionerToPopup(positioner, popup, "top")
		expect(positioner.style.getPropertyValue("--positioner-width")).toBe("84.5px")
		expect(positioner.style.getPropertyValue("--positioner-height")).toBe("22.25px")
		expect(popup.style.position).toBe("absolute")
		expect(popup.style.bottom).toBe("0px")
	} finally {
		positioner.remove()
	}
})
