// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { AppRoute, nativeShellLab, serviceLabPage } from "../service-lab-page"
import { PROFILES_NOW, PROFILES_PROFILE, PROFILES_SERVICE } from "../service-profiles-fixture"

// `/lab/service-profiles?item=loaded|empty|failed`: the service page's Profiles tab (Effect UI) over
// one hour of `checkout-api`, in the real shell; `empty` is a service that sent no profiles, `failed`
// a failed read. Reads are answered from the fixture, nothing leaves the tab.

const ITEMS = ["loaded", "empty", "failed"] as const

export const lab = nativeShellLab("Service profiles", {
	path: "/lab/service-profiles",
	items: ITEMS,
	route: AppRoute.Service({ serviceName: PROFILES_SERVICE, search: { tab: "profiles" } }),
	orgId: "org_lab_service_profiles",
	page: (item) =>
		serviceLabPage(
			PROFILES_SERVICE,
			{ timePreset: "1h", tab: "profiles" },
			{
				overview: { points: [], releases: [], environments: ["production"] },
				profile: item === "failed" ? "failed" : item === "empty" ? null : PROFILES_PROFILE,
			},
			PROFILES_NOW,
			true,
		),
})
