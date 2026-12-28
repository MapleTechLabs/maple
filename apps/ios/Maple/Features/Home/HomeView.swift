import MapleAPI
import SwiftUI

/// The pulse. Everything above the fold answers "is anything wrong right now";
/// everything below it is the shortest path to "why".
struct HomeView: View {
	@Environment(SessionController.self) private var session
	@Environment(EnvironmentController.self) private var environments
	@Environment(AppNavigation.self) private var navigation
	@Environment(\.scenePhase) private var scenePhase
	@State private var model: HomeModel?
	@State private var showsNotificationSettings = false

	private var scope: SessionController.DataScope {
		.init(generation: session.dataGeneration, environment: environments.selected)
	}

	var body: some View {
		@Bindable var navigation = navigation
		NavigationStack(path: $navigation.homePath) {
			ZStack {
				Token.background.ignoresSafeArea()
				LoadableView(
					loader: model?.loader,
					emptyTitle: "Nothing yet",
					emptyMessage: "No services have reported telemetry.",
					header: {
						TabRootHeader(title: "Overview", status: status)
							.overlay(alignment: .topTrailing) { notificationsButton }
					},
					skeleton: { HomeSkeleton() }
				) { snapshot in
					if let model {
						HomeContent(
							snapshot: snapshot,
							onCall: model.onCall,
							viewerUserId: session.currentUserId,
							responder: model.responder
						) { incidentId in
							Task { await model.acknowledge(incidentId) }
						}
					}
				}
			}
			.incidentActionAlert(model?.responder)
			// Hidden on the root; it names the back button on pushed screens.
			.navigationTitle("Overview")
			.tabRootChrome()
			.sheet(isPresented: $showsNotificationSettings) {
				NotificationSettingsView().environment(session)
			}
			.mapleDestinations()
			.mapleScreen(Screen.home)
		}
		.task(id: scope) {
			// A new org or environment means a new model: the old board is
			// dropped rather than left on screen until the new one arrives, and
			// any refresh still running against the old scope has nowhere to
			// write.
			let model =
				if let model, model.scope == scope { model }
				else {
					HomeModel(
						api: session.api.scoped(toEnvironment: scope.environment),
						session: session,
						scope: scope
					)
				}
			self.model = model
			await model.start()
			// Home is a status board: keep it current while it's on screen.
			// `.task` is cancelled when the tab goes away, so this never runs
			// off-tab; the scene-phase check keeps it from running off-screen.
			while !Task.isCancelled {
				try? await Task.sleep(for: .seconds(60))
				guard !Task.isCancelled, scenePhase == .active else { continue }
				await model.loader.load(.refresh)
			}
		}
		// An incident answered elsewhere in the app, or from a banner.
		.task(id: IncidentChanges.shared.revision) {
			guard let model else { return }
			await model.responder.reloadIfAnswered(model.loader)
		}
		.onChange(of: scenePhase) { _, phase in
			// Coming back from the background: the board is as old as the
			// absence, so refresh unless it is genuinely fresh.
			guard phase == .active, let model, let loadedAt = model.state.value?.loadedAt,
				Date().timeIntervalSince(loadedAt) > 30
			else { return }
			Task { await model.loader.load(.refresh) }
		}
	}
}

extension HomeView {
	/// The header's status line, once there is a board to describe.
	private var status: TabRootStatus? {
		guard let snapshot = model?.state.value else { return nil }
		let line = snapshot.statusLine
		let dot: Color? =
			switch snapshot.status {
			case .noData: nil
			case .healthy: Token.success
			case .degraded: Token.severityWarn
			case .critical: Token.destructive
			}
		return TabRootStatus(dot: dot, lead: line.lead, detail: line.detail)
	}

	/// Trailing on the title row: the header's pill row is 52pt and the title
	/// sits 8pt under it, so the bell centres on the 34pt title line.
	private var notificationsButton: some View {
		Button {
			showsNotificationSettings = true
		} label: {
			PixelIcon.bell.image
				.resizable()
				.frame(width: 18, height: 18)
				.foregroundStyle(Token.foreground)
				.frame(width: 44, height: 44)
				.contentShape(.rect)
		}
		.accessibilityLabel("Notification settings")
		.padding(.top, 52 + 8 - 5)
		.padding(.trailing, 6)
	}
}

private struct HomeContent: View {
	let snapshot: HomeSnapshot
	/// Nil until its own read answers, and when that read failed.
	let onCall: OnCallOverview?
	let viewerUserId: String?
	let responder: IncidentResponder
	let acknowledge: (String) -> Void
	@Environment(AppNavigation.self) private var navigation

	var body: some View {
		VStack(alignment: .leading, spacing: 28) {
			if let onCall {
				VStack(spacing: 8) {
					OnCallShiftCard(overview: onCall)
					PageReachabilityCard(overview: onCall)
				}
				.transition(.opacity)
			}

			OverviewStats(snapshot: snapshot)

			if !snapshot.incidents.isEmpty {
				TitledSection(
					SectionHeader(title: "Open alerts", count: snapshot.incidentsLabel, link: "Triage") {
						navigation.open(.incidents)
					}
				) {
					VStack(spacing: 8) {
						ForEach(snapshot.incidents) { card in
							IncidentCardView(
								card: card,
								viewerUserId: viewerUserId,
								isAcknowledging: responder.isPending(.acknowledge, on: card.id),
								isBusy: responder.pending != nil
							) { acknowledge(card.id) }
						}
					}
				}
			}

			TitledSection(
				SectionHeader(
					title: "Needs attention",
					count: snapshot.attention.isEmpty ? nil : "\(snapshot.attention.count)",
					link: "All services"
				) {
					navigation.servicesPath = []
					navigation.tab = .services
				}
			) {
				if snapshot.attention.isEmpty {
					Text(
						snapshot.services.isEmpty
							? "No services reported in the last hour."
							: "All \(snapshot.services.count) services within thresholds."
					)
					.font(Typo.small)
					.foregroundStyle(Token.mutedForeground)
				} else {
					TableCard(columns: ["Service", "Errors", "P95"]) {
						ForEach(snapshot.attention.prefix(6), id: \.name) { service in
							NavigationLink(value: Route.service(name: service.name, window: .lastHour)) {
								AttentionRow(service: service)
							}
							.buttonStyle(RowButtonStyle())
						}
					}
				}
			}
		}
		.padding(.horizontal, 16)
		.padding(.top, 20)
		.padding(.bottom, 24)
		// The card arrives after the board; it eases in instead of shoving it.
		.animation(.easeOut(duration: 0.2), value: onCall != nil)
	}
}

/// An open incident: severity rail, rule name and age, the services it covers
/// with a severity badge, then the breach beside what the rule saw against its
/// threshold. Under that, who has it: a page waiting on this person carries its
/// own Acknowledge, outside the link so the two taps cannot blur.
struct IncidentCardView: View {
	let card: IncidentCard
	let viewerUserId: String?
	let isAcknowledging: Bool
	/// Another card's action is still running.
	let isBusy: Bool
	let acknowledge: () -> Void

	private var incident: AlertIncident { card.incident }

	var body: some View {
		VStack(alignment: .leading, spacing: 0) {
			NavigationLink(value: Route.incident(id: card.id)) {
				summary
					.padding(.leading, 16)
					.padding(.trailing, 14)
					.padding(.vertical, 14)
					.contentShape(.rect)
			}
			.buttonStyle(.plain)
			response
		}
		.severityRail(incident.severity.tint)
		.hairlineCard()
	}

	/// A page waiting on this person: who is next, and the button that answers it.
	@ViewBuilder private var response: some View {
		if card.needsViewer {
			Hairline()
				.padding(.leading, 16)
				.padding(.trailing, 14)
			HStack(alignment: .center, spacing: 12) {
				VStack(alignment: .leading, spacing: 3) {
					Text("Paged to you")
						.font(Typo.tiny)
						.foregroundStyle(Token.mutedForeground)
					if case .unacknowledged(let next?) = incident.responseState {
						HStack(spacing: 4) {
							Text("\(next.headline(viewerUserId: viewerUserId)) in")
								.lineLimit(1)
							PageCountdown(next: next)
						}
						.font(Typo.tiny)
						.foregroundStyle(Token.foreground)
					}
				}
				Spacer(minLength: 0)
				AcknowledgeButton(
					ruleName: incident.ruleName,
					isPending: isAcknowledging,
					isBusy: isBusy,
					action: acknowledge
				)
			}
			.padding(.leading, 16)
			.padding(.trailing, 14)
			.padding(.vertical, 12)
		}
	}

	private var summary: some View {
		VStack(alignment: .leading, spacing: 10) {
			HStack(alignment: .firstTextBaseline, spacing: 8) {
				Text(incident.ruleName)
					.font(Typo.bodyMedium)
					.foregroundStyle(Token.foreground)
					.lineLimit(1)
				Spacer(minLength: 4)
				Text(Format.duration(from: incident.firstTriggeredAt))
					.font(Typo.tiny)
					.tabularNumbers()
					.foregroundStyle(Token.mutedForeground)
			}

			HStack(spacing: 6) {
				if let first = card.serviceNames?.first {
					ServiceDot(serviceName: first)
				}
				if !serviceLabel.isEmpty {
					Text(serviceLabel)
						.font(Typo.tiny)
						.foregroundStyle(Token.mutedForeground)
						.lineLimit(1)
				}
				MapleBadge(text: incident.severity.label, tint: incident.severity.tint, outlined: true)
					.padding(.leading, serviceLabel.isEmpty ? 0 : 2)
			}

			HStack(alignment: .bottom, spacing: 12) {
				VStack(alignment: .leading, spacing: 4) {
					Text(card.display.label)
						.font(Typo.micro)
						.foregroundStyle(Token.mutedForeground)
					Text(incident.breach(unit: card.display.unit))
						.font(Typo.smallSemibold)
						.tabularNumbers()
						.foregroundStyle(incident.severity.tint)
				}
				Spacer(minLength: 0)
				Sparkline(
					values: card.observations,
					tint: incident.severity.tint,
					reference: incident.threshold,
					fills: false,
					anchorsToZero: false
				)
				.frame(width: 96, height: 28)
			}

			// Inside the link: who has it is part of what the card says, and a tap
			// on it opens the incident like the rest.
			if !card.needsViewer,
				let line = incident.responseLine(pagedViewer: card.pagesViewer, viewerUserId: viewerUserId)
			{
				Text(line)
					.font(Typo.tiny)
					.tabularNumbers()
					.foregroundStyle(Token.mutedForeground)
					.lineLimit(1)
			}
		}
	}

	/// The covered services when the rule was read, then the group the incident fired for.
	private var serviceLabel: String {
		let services = card.serviceNames.map { names in
			if names.isEmpty { "All services" }
			else if names.count <= 2 { names.joined(separator: ", ") }
			else { "\(names[0]), \(names[1]) +\(names.count - 2)" }
		}
		let group = (incident.groupLabel ?? incident.groupKey).flatMap { $0 == "__total__" ? nil : $0 }
		return [services, group].compactMap(\.self).joined(separator: " · ")
	}
}

private struct AttentionRow: View {
	let service: ServiceSummary

	var body: some View {
		TableRow {
			HStack(spacing: 8) {
				ServiceDot(serviceName: service.name)
				Text(service.name)
					.font(Typo.body)
					.foregroundStyle(Token.foreground)
					.lineLimit(1)
				HealthDot(health: service.health)
			}
		} trailing: {
			TableCell(text: Format.errorRate(service.errorRate), tint: Tone.errorRate(service.errorRate))
			TableCell(
				text: Format.latency(service.p95LatencyMs),
				tint: Tone.latency(service.p95LatencyMs, scale: .p95)
			)
		}
	}
}

/// The web overview's lead row: four tiles, each with its change against the
/// previous equally long window, so "is it getting worse" reads before any list.
private struct OverviewStats: View {
	let snapshot: HomeSnapshot
	@Environment(AppNavigation.self) private var navigation

	var body: some View {
		StatGrid(columns: 2) {
			StatTile(
				label: "Requests",
				value: Format.count(snapshot.totalRequests),
				delta: StatDelta(
					current: snapshot.totalRequests,
					previous: snapshot.previousRequests,
					higherIsBetter: true
				)
			)
			StatTile(
				label: "Error rate",
				value: snapshot.services.isEmpty ? "–" : Format.errorRate(snapshot.errorRate),
				delta: snapshot.services.isEmpty
					? nil
					: StatDelta(
						current: snapshot.errorRate,
						previous: snapshot.previousErrorRate,
						higherIsBetter: false,
						style: .points
					)
			)
			StatTile(
				label: "Slowest p95",
				value: snapshot.slowestP95.map(Format.latency) ?? "–",
				delta: snapshot.slowestP95.flatMap { current in
					StatDelta(
						current: current,
						previous: snapshot.previousSlowestP95,
						higherIsBetter: false,
						style: .milliseconds
					)
				}
			)
			Button {
				navigation.open(.errors)
			} label: {
				StatTile(label: "Open issues", value: snapshot.openIssuesLabel ?? "–", note: newIssuesNote)
			}
			.buttonStyle(.plain)
			.accessibilityHint("Opens error issues")
		}
	}

	/// `2 new today` in the warn tint; nothing while the count is loading.
	private var newIssuesNote: (text: String, tint: Color)? {
		guard let newIssues = snapshot.newIssues, let label = snapshot.newIssuesLabel else { return nil }
		return newIssues > 0
			? ("\(label) new today", Token.severityWarn)
			: ("None new today", Token.mutedForeground)
	}
}
