import { Array as Arr, Option } from "effect"
import { describe, expect, it } from "vitest"
import { droppedLabel, spanFlagLabels, spanFlagsHex } from "./span-fidelity"

const ids = (flags: number | null | undefined) => Arr.map(spanFlagLabels(flags), (flag) => flag.id)

describe("droppedLabel", () => {
	it("names each kind the SDK dropped, with its count", () => {
		expect(
			droppedLabel({ droppedAttributesCount: 3, droppedEventsCount: 2, droppedLinksCount: 1 }),
		).toEqual(Option.some("3 attributes, 2 events and 1 link"))
		expect(
			droppedLabel({ droppedAttributesCount: 0, droppedEventsCount: 1_200, droppedLinksCount: 0 }),
		).toEqual(Option.some("1,200 events"))
		expect(droppedLabel({ droppedAttributesCount: 1, droppedLinksCount: 4 })).toEqual(
			Option.some("1 attribute and 4 links"),
		)
	})

	it("says nothing for a span that dropped nothing", () => {
		expect(
			droppedLabel({ droppedAttributesCount: 0, droppedEventsCount: 0, droppedLinksCount: 0 }),
		).toEqual(Option.none())
	})

	it("says nothing where nobody counted: unknown is never read as 0 dropped", () => {
		expect(
			droppedLabel({ droppedAttributesCount: null, droppedEventsCount: null, droppedLinksCount: null }),
		).toEqual(Option.none())
		expect(droppedLabel({})).toEqual(Option.none())
		// One known count beside unknown ones still shows.
		expect(droppedLabel({ droppedAttributesCount: null, droppedEventsCount: 5 })).toEqual(
			Option.some("5 events"),
		)
	})
})

describe("spanFlagLabels", () => {
	it("reads the sampled bit and a remote parent", () => {
		expect(ids(0x01)).toEqual(["sampled"])
		// Bits 8 and 9: the parent's remoteness is known, and it is remote.
		expect(ids(0x301)).toEqual(["sampled", "remote-parent"])
		// Recorded with the sampled flag clear, by an SDK that does report flags.
		expect(ids(0x100)).toEqual(["not-sampled"])
		expect(ids(0x300)).toEqual(["not-sampled", "remote-parent"])
	})

	it("gives no label to a parent known to be local, the random bit, or bit 9 without bit 8", () => {
		expect(ids(0x101)).toEqual(["sampled"])
		expect(ids(0x03)).toEqual(["sampled"])
		expect(ids(0x201)).toEqual(["sampled"])
	})

	it("says nothing for unknown flags, and for 0, which an SDK that reports no flags sends", () => {
		expect(ids(null)).toEqual([])
		expect(ids(undefined)).toEqual([])
		expect(ids(0)).toEqual([])
	})
})

describe("spanFlagsHex", () => {
	it("spells the flags as the wire does", () => {
		expect(spanFlagsHex(0x301)).toBe("0x301")
		expect(spanFlagsHex(1)).toBe("0x01")
	})
})
