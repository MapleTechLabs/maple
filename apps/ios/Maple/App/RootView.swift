import ClerkKit
import ClerkKitUI
import SwiftUI

/// The auth gate.
///
/// The tabs exist **only** in `.ready`. Building them and hiding them would let
/// their `.task` modifiers fire requests with an org-less token, which the API
/// answers with a 401 — so the gate is structural, not cosmetic.
struct RootView: View {
	@Environment(Clerk.self) private var clerk
	@Environment(SessionController.self) private var session
	@Environment(AppNavigation.self) private var navigation
	@Environment(DestinationOpener.self) private var opener

	var body: some View {
		Group {
			switch session.phase {
			case .loading:
				// A bare canvas rather than a spinner while Clerk restores the
				// session — DESIGN.md bans default spinners, and this resolves in
				// milliseconds from the keychain.
				Token.background.ignoresSafeArea()

			case .signedOut:
				AuthView()
				#if DEBUG
					// `MAPLE_DEBUG_SIGNIN_TICKET`: a Clerk sign-in token minted by
					// `scripts/measure-latency.sh`, so the harness can sign in unattended.
					.task {
						guard let ticket = ProcessInfo.processInfo.environment["MAPLE_DEBUG_SIGNIN_TICKET"] else { return }
						_ = try? await clerk.auth.signInWithTicket(ticket)
					}
				#endif

			case .needsOrganization:
				OrganizationPickerView(mode: .gate)

			case .ready:
				MainTabView()
			}
		}
		// `Clerk` is @Observable, so touching these identities here means the
		// task re-runs when the user signs in or the active org changes —
		// no manual subscription needed.
		.task(id: clerkStateKey) {
			await session.refresh()
			// A destination that arrived before the session could place it — a
			// cold launch from a notification tap — is answered here, now that
			// the memberships are known.
			await opener.sessionDidSettle()
		}
		// The first refresh can end without the list; a later read answers what waited for it.
		.onChange(of: session.membershipsLoaded) { _, loaded in
			guard loaded else { return }
			Task { await opener.sessionDidSettle() }
		}
		// The stacks live in `AppNavigation` and outlive the tabs, so they are
		// dropped here: all of them when a session ends, Overview's on a switch.
		.onChange(of: session.phase, initial: true) { old, phase in
			switch phase {
			case .signedOut:
				// Not on the way in from `.loading`: nothing was signed in to end.
				if old != .loading { navigation.reset() }
			case .ready(let organizationId):
				navigation.show(organizationId: organizationId)
			case .loading, .needsOrganization:
				break
			}
		}
		.background(Token.background)
		.tint(Token.primary)
		// Clerk draws `AuthView` itself; this is what stops sign-in from being
		// the one screen in system colours and San Francisco.
		.environment(\.clerkTheme, .maple)
		.animation(.default, value: session.phase)
		// A widget tap arrives here whatever the phase is; the tabs may not
		// exist yet, and `AppNavigation` holds the destination until they do.
		.onOpenURL { url in
			#if DEBUG
				if DebugRoute.open(url, navigation: navigation, session: session) { return }
			#endif
			Task { await opener.open(url, source: .widget) }
		}
		.onAppear {
			// The first frame — the end of `app.launch`. The phase rides along
			// because "slow launch" means something different when it ended on
			// the sign-in screen than when it ended on a loaded Home.
			Telemetry.Launch.firstFrame(phase: session.phase.telemetryName)
			// Widgets migrated by an update resolve their organization on the
			// next timeline build; this makes that build happen now.
			WidgetPublisher.shared.reloadIfNewBuild(
				version: Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "unknown"
			)
			Typo.assertAvailable()
			// After the font check, so a missing face is reported as a missing
			// face rather than as a silently system-font navigation bar.
			NavigationAppearance.apply()
		}
	}

	/// Everything about Clerk's state that should re-derive the phase.
	private var clerkStateKey: String {
		[
			clerk.user?.id ?? "anonymous",
			clerk.session?.lastActiveOrganizationId ?? "no-org",
		].joined(separator: "|")
	}
}

/// Four tabs mirroring the web sidebar: Overview, Services (Monitor), Triage,
/// Explore (Analyze), plus search. Editing and settings stay on the web.
struct MainTabView: View {
	@Environment(AppNavigation.self) private var navigation
	@Environment(SessionController.self) private var session
	@Environment(DestinationOpener.self) private var opener
	@Environment(EnvironmentController.self) private var environments
	@Environment(\.scenePhase) private var scenePhase
	private let push = PushRegistrar.shared
	private let widgets = WidgetPublisher.shared
	private let liveActivities = LiveActivityController.shared

	var body: some View {
		@Bindable var navigation = navigation
		TabView(selection: $navigation.tab) {
			Tab("Overview", image: PixelIcon.house.assetName, value: AppTab.home) {
				HomeView()
			}
			Tab("Services", image: PixelIcon.layers.assetName, value: AppTab.services) {
				ServicesListView()
			}
			Tab("Triage", image: PixelIcon.bell.assetName, value: AppTab.alerts) {
				AlertsHubView()
			}
			Tab("Explore", image: PixelIcon.chartLine.assetName, value: AppTab.explore) {
				ExploreView()
			}
			// iOS 26 draws a search-role tab as its own circle beside the bar.
			Tab(value: AppTab.search, role: .search) {
				SearchView()
			}
		}
		// Foreground only: a background app has no screen to load for.
		.task(id: "\(scenePhase == .active)|\(session.currentOrganizationId ?? "")") {
			guard scenePhase == .active else { return }
			await session.keepTokenWarm()
		}
		// One PUT per change in (token, org, permission, preferences): the key
		// folds all four, so a token arriving after launch or an org switch
		// re-registers exactly once.
		.task(id: push.syncKey(orgId: session.currentOrganizationId)) {
			await push.refreshAuthorization()
			guard let orgId = session.currentOrganizationId else { return }
			await push.sync(api: session.api, orgId: orgId)
		}
		// The Home Screen widget's data. Keyed on the org so a switch republishes
		// immediately rather than leaving the previous org's counts on the Home
		// Screen until the next background refresh.
		// Live Activities: the observation tasks have to be running before a push
		// can start one, and the push-to-start token only reaches the server
		// through the registration above — hence both, keyed on the org.
		.task(id: session.currentOrganizationId) {
			guard let orgId = session.currentOrganizationId else { return }
			liveActivities.configure(api: session.api, organizationId: orgId)
		}
		// The environment picker's options, keyed on the organization rather
		// than on `dataGeneration`: environments are an organization's facts,
		// and re-reading them every time the user *changes* the environment
		// would be a request per selection to learn nothing new.
		//
		// Unscoped `session.api` on purpose — this is the list the picker
		// offers, and filtering it by the current choice would leave the user
		// unable to pick anything else.
		.task(id: session.currentOrganizationId) {
			guard let orgId = session.currentOrganizationId else { return }
			await environments.load(organizationId: orgId, api: session.api)
		}
		// The environment joins the key rather than moving into
		// `widgetPublishKey` itself: that property is the session's, and the
		// session has no business knowing about a filter. What matters is that
		// changing the environment republishes at once — a widget following the
		// app would otherwise keep the environment the user just left on the
		// Home Screen until some later trigger.
		.task(id: "\(session.widgetPublishKey)|\(environments.selected ?? "")") {
			guard let orgId = session.currentOrganizationId else { return }
			widgets.configure(
				api: session.api,
				organizationId: orgId,
				memberships: session.widgetOrganizations,
				membershipsVerified: session.membershipsLoaded,
				environment: environments.selected
			)
			// Only a verified list may prune: `membershipsLoaded` is false when
			// Clerk's client payload was the source, and that list can be partial —
			// pruning against it would wipe live organizations' snapshots.
			if session.membershipsLoaded {
				widgets.prune(to: session.memberIds)
			}
			await widgets.refresh(trigger: .organization)
		}
		// Above the tabs, because answering a cross-organization tap changes the
		// tab and the stack in the same frame.
		.overlay(alignment: .top) {
			if let notice = opener.notice {
				OrganizationNoticeView(notice: notice) { opener.dismissNotice() }
					.transition(.move(edge: .top).combined(with: .opacity))
			}
		}
		.animation(.snappy, value: opener.notice)
		// An incident answered on any screen, or a switch of organization: the Pages
		// widget should not go on offering a button that was just pressed in the app.
		.task(id: "\(IncidentChanges.shared.revision)|\(session.currentOrganizationId ?? "")") {
			await PagesWidgetPublisher.refresh(session: session)
		}
		// A switch of organization: the On call and Schedule widgets follow the
		// one on screen, and the last one's rotations must not stay under its name.
		.task(id: session.currentOrganizationId) {
			await OnCallWidgetPublisher.refresh(session: session)
		}
		.onChange(of: scenePhase) { _, phase in
			switch phase {
			case .active:
				// Notification settings are changed in the Settings app, and people come
				// straight back: the reachability warning and the sheet read this.
				Task { await push.refreshAuthorization() }
				// Coming back to the app is the cheapest fresh data there is —
				// the throttle inside `refresh` keeps this from being a request
				// per app switch.
				Task { await widgets.refresh(trigger: .foreground) }
				// And the Lock Screen cards: who has each incident may have changed
				// while the app was away, and no push says so.
				Task { await liveActivities.refreshRunningActivities() }
				Task { await PagesWidgetPublisher.refresh(session: session, reason: .foreground) }
				// Rotations move slowly, but an override made an hour ago is news.
				Task { await OnCallWidgetPublisher.refresh(session: session, reason: .foreground) }
			case .background:
				// Queue the next opportunistic refresh on the way out, which is
				// the only moment iOS accepts one.
				WidgetRefreshScheduler.schedule()
			default:
				break
			}
		}
	}
}
