// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { parityDifference } from "@maple/views/parity/render"
import { badge } from "@maple/views/ui/display"
import { Badge } from "@maple/views/kit/Display"
import { describe, expect, it } from "vitest"
import { navShell, type NavShellSection } from "../../page/kit/nav-shell"
import {
	adminOnlyNote,
	sectionNote,
	settingsSection,
	settingsSections,
	type SettingsSectionOptions,
} from "../../page/kit/settings-section"
import { NavShell } from "./NavShell"
import { AdminOnlyNote, SectionNote, SettingsSection, SettingsSections } from "./SettingsSection"

const SECTIONS: ReadonlyArray<NavShellSection<"general" | "members">> = [
	{
		id: "workspace",
		title: "Workspace",
		items: [
			{ kind: "tab", id: "general", label: "General", icon: "GearIcon" },
			{ kind: "tab", id: "members", label: "Members", icon: "UserIcon", count: { value: 3 } },
		],
	},
	{
		id: "access",
		title: "Access",
		items: [
			{
				kind: "link",
				id: "integrations",
				label: "Integrations",
				icon: "GridIcon",
				href: "/integrations",
				count: { value: 2, tone: "error" },
			},
		],
	},
]

describe("settings kit parity", () => {
	it("nav shell, a tab or a link active, with and without a label", async () => {
		for (const active of ["general", "integrations", "none"]) {
			for (const label of [undefined, "Settings"]) {
				expect(
					await parityDifference(
						(h) => navShell(h, SECTIONS, active, (tab) => tab, label),
						(h) => NavShell(h, SECTIONS, active, (tab) => tab, label),
					),
				).toBeNull()
			}
		}
	})

	it("settings section across its options", async () => {
		const cases: ReadonlyArray<
			Omit<SettingsSectionOptions, "description" | "actions" | "badge" | "footer">
		> = [
			{ id: "a", title: "Plain" },
			{ id: "b", title: "Lead", isLead: true },
			{ id: "c", title: "Bare", framed: false, anchorId: "anchor", className: "mt-2" },
			{ id: "d", title: "Unpadded", padded: false },
		]
		for (const options of cases) {
			expect(
				await parityDifference(
					(h) =>
						settingsSection(
							h,
							{ ...options, description: ["Some words"], footer: h.p([], ["Foot"]) },
							["Body"],
						),
					(h) =>
						SettingsSection(
							h,
							{ ...options, description: ["Some words"], footer: h.p.children("Foot") },
							["Body"],
						),
				),
			).toBeNull()
			expect(
				await parityDifference(
					(h) =>
						settingsSection(
							h,
							{
								...options,
								badge: badge(h, {}, ["Soon"]),
								actions: h.span([], ["Act"]),
								description: [],
							},
							["Body"],
						),
					(h) =>
						SettingsSection(
							h,
							{
								...options,
								badge: Badge(h).children("Soon"),
								actions: h.span.children("Act"),
								description: [],
							},
							["Body"],
						),
				),
			).toBeNull()
		}
	})

	it("sections stack, admin note and section note", async () => {
		expect(
			await parityDifference(
				(h) =>
					settingsSections(h, [
						h.div([], ["A"]),
						adminOnlyNote(h, ["Admins only"], "mt-1"),
						sectionNote(h, "None"),
					]),
				(h) =>
					SettingsSections(h, [
						h.div.children("A"),
						AdminOnlyNote(h, ["Admins only"], "mt-1"),
						SectionNote(h, "None"),
					]),
			),
		).toBeNull()
	})
})
