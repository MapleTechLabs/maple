// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The database page's filter rail: branch, state and role. */
import type { Html } from "@effect/ui/html"
import { FilterSection } from "@maple/views/kit/filters/FilterSection"
import type { FilterSectionsMessage, FilterSectionsModel } from "@maple/views/kit/filters/FilterSections"
import {
	FilterSidebarBody,
	FilterSidebarEmpty,
	FilterSidebarFrame,
	FilterSidebarHeader,
	FilterSidebarLoading,
} from "@maple/views/kit/filters/FilterSidebar"
import { Array as Arr, Record as Rec } from "effect"
import type { BranchCandidate } from "../../../../page/infra-integrations/planetscale/branch-selection"
import {
	BRANCH_ROLE_LABEL,
	BRANCH_STATE_LABEL,
	branchRoleOf,
	branchStateOf,
	FILTER_SECTION_LABEL,
	hasActiveFilters,
	type PlanetScaleFilters,
} from "../../../../page/infra-integrations/planetscale/filters"
import type { FilterKey } from "./model"

const STATES = ["ready", "provisioning", "excluded", "untracked"] as const
const ROLES = ["production", "development"] as const

const countBy = <K extends string>(
	keys: ReadonlyArray<K>,
	candidates: ReadonlyArray<BranchCandidate>,
	of: (c: BranchCandidate) => K,
) =>
	Arr.filter(
		Arr.map(keys, (name) => ({
			name,
			count: Arr.filter(candidates, (candidate) => of(candidate) === name).length,
		})),
		(option) => option.count > 0,
	)

const isLabelled = <L extends Readonly<Record<string, string>>>(
	labels: L,
	name: string,
): name is Extract<keyof L, string> => Rec.has(labels, name)

export type SidebarInputs<M> = Readonly<{
	candidates: ReadonlyArray<BranchCandidate>
	filters: PlanetScaleFilters
	isLoading: boolean
	sections: FilterSectionsModel
	toSectionsMessage: (message: FilterSectionsMessage) => M
	onToggle: (key: FilterKey, name: string) => M
	onClear: M
}>

export const PlanetscaleSidebar = <M>(h: Html.H<M>, inputs: SidebarInputs<M>) => {
	if (inputs.isLoading) return FilterSidebarLoading(h, 3)
	const { candidates, filters } = inputs
	const hasFilters = hasActiveFilters(filters)
	if (candidates.length === 0 && !hasFilters) return FilterSidebarEmpty(h)
	return FilterSidebarFrame(h, {}).children(
		FilterSidebarHeader(h, hasFilters ? { onClear: inputs.onClear } : {}),
		...FilterSidebarBody(h, "planetscale-filters", [
			FilterSection(h, {
				title: FILTER_SECTION_LABEL.branches,
				options: Arr.map(candidates, (candidate) => ({ name: candidate.name, count: 1 })),
				selected: filters.branches ?? [],
				isSearchable: true,
				defaultOpen: true,
				maxVisible: 8,
				sections: inputs.sections,
				toSectionsMessage: inputs.toSectionsMessage,
				onToggle: (name) => inputs.onToggle("branches", name),
			}),
			FilterSection(h, {
				title: FILTER_SECTION_LABEL.branchStates,
				options: countBy(STATES, candidates, branchStateOf),
				selected: filters.branchStates ?? [],
				sections: inputs.sections,
				toSectionsMessage: inputs.toSectionsMessage,
				onToggle: (name) => inputs.onToggle("branchStates", name),
				getOptionLabel: (name) =>
					isLabelled(BRANCH_STATE_LABEL, name) ? BRANCH_STATE_LABEL[name] : name,
			}),
			FilterSection(h, {
				title: FILTER_SECTION_LABEL.branchRoles,
				options: countBy(ROLES, candidates, branchRoleOf),
				selected: filters.branchRoles ?? [],
				sections: inputs.sections,
				toSectionsMessage: inputs.toSectionsMessage,
				onToggle: (name) => inputs.onToggle("branchRoles", name),
				getOptionLabel: (name) =>
					isLabelled(BRANCH_ROLE_LABEL, name) ? BRANCH_ROLE_LABEL[name] : name,
			}),
		]),
	)
}
