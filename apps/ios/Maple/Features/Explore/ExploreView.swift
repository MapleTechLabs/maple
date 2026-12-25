import MapleAPI
import SwiftUI

/// The web sidebar's Analyze group on the phone: traces, logs and read-only
/// dashboards under one tab. The hub owns the stack, the segment and the traces
/// and logs models, so their filters survive a switch to another segment.
struct ExploreView: View {
	@Environment(AppNavigation.self) private var navigation
	@Environment(SessionController.self) private var session
	@Environment(EnvironmentController.self) private var environments
	@State private var models: ExploreModels?

	private var scope: SessionController.DataScope {
		.init(generation: session.dataGeneration, environment: environments.selected)
	}

	var body: some View {
		@Bindable var navigation = navigation
		NavigationStack(path: $navigation.explorePath) {
			ZStack {
				Token.background.ignoresSafeArea()
				VStack(spacing: 0) {
					TabRootHeader(title: "Explore")
					UnderlineTabs(
						options: ExploreSegment.allCases.map { ($0, $0.title) },
						selection: $navigation.exploreSegment
					)
					.padding(.top, 12)
					// Keyed on the scope so an org or environment switch starts each
					// segment from a fresh query rather than showing stale rows.
					Group {
						switch navigation.exploreSegment {
						case .traces: if let models, models.scope == scope { TracesExploreView(model: models.traces) }
						case .logs: if let models, models.scope == scope { LogsExploreView(model: models.logs) }
						case .dashboards: DashboardsListView()
						}
					}
					.id(scope)
				}
			}
			.tabRootChrome()
			.mapleDestinations()
		}
		.task(id: scope) {
			if models?.scope != scope { models = ExploreModels(session: session, scope: scope) }
		}
	}
}

@MainActor
private final class ExploreModels {
	let traces: TracesExploreModel
	let logs: LogsExploreModel
	let scope: SessionController.DataScope

	init(session: SessionController, scope: SessionController.DataScope) {
		let api = session.api.scoped(toEnvironment: scope.environment)
		traces = TracesExploreModel(api: api, session: session)
		logs = LogsExploreModel(api: api, session: session)
		self.scope = scope
	}
}
