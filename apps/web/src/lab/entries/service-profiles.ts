// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { AppRoute, nativeShellLab, serviceLabPage } from "../service-lab-page"
import {
	PROFILES_NO_MATCH,
	PROFILES_NOW,
	PROFILES_PROFILE,
	PROFILES_SERVICE,
} from "../service-profiles-fixture"

// `/lab/service-profiles?item=...`: the service page's Profiles tab (Effect UI) over one hour of
// `checkout-api`, in the real shell. `filtered` and `no-match` carry filters in the URL; the four
// `empty` items are a service that sent no profiles, by what the plan does with them; `failed` is a
// failed read. Reads are answered from the fixture, nothing leaves the tab.

const ITEMS = [
	"loaded",
	"filtered",
	"no-match",
	"empty",
	"empty-on-plan",
	"empty-not-on-plan",
	"empty-used-up",
	"failed",
] as const
type Item = (typeof ITEMS)[number]

const FILTERS = { profilePod: "checkout-api-7d9f8b6c4-k2xqp", profileThread: "worker-1" }

const searchOf = (item: Item) =>
	item === "filtered" ? FILTERS : item === "no-match" ? { ...FILTERS, profileAttr: "host.name=node-3" } : {}

const profileOf = (item: Item) =>
	item === "failed"
		? "failed"
		: item === "no-match"
			? PROFILES_NO_MATCH
			: item === "loaded" || item === "filtered"
				? PROFILES_PROFILE
				: null

const accessOf = (item: Item) =>
	item === "empty-on-plan"
		? "allowed"
		: item === "empty-not-on-plan"
			? "not_on_plan"
			: item === "empty-used-up"
				? "used_up"
				: "unknown"

export const lab = nativeShellLab("Service profiles", {
	path: "/lab/service-profiles",
	items: ITEMS,
	route: AppRoute.Service({ serviceName: PROFILES_SERVICE, search: { tab: "profiles" } }),
	orgId: "org_lab_service_profiles",
	page: (item) =>
		serviceLabPage(
			PROFILES_SERVICE,
			{ timePreset: "1h", tab: "profiles", ...searchOf(item) },
			{
				overview: { points: [], releases: [], environments: ["production"] },
				profile: profileOf(item),
			},
			PROFILES_NOW,
			{ profilesAccess: accessOf(item) },
		),
})
