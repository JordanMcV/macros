import Foundation
import Observation
import AuthenticationServices
import SwiftUI

@MainActor
@Observable
final class AppModel {
    enum Phase: Equatable {
        case launching
        case signedOut
        case offline
        case signedIn
    }

    private(set) var phase: Phase = .launching
    private(set) var me: AppMe?
    private(set) var reachable = true
    var signInError: String?
    var signingIn = false

    let api: any MacrosAPI
    let tokenStore: TokenStore
    let toasts = ToastCenter()
    let isSample: Bool
    @ObservationIgnored private(set) lazy var diary: DiaryStore = makeDiary()
    @ObservationIgnored private(set) lazy var health = makeHealth()
    var showsHealthOnboarding = false

    init(api: (any MacrosAPI)? = nil, tokenStore: TokenStore = TokenStore(), isSample: Bool = false) {
        self.tokenStore = tokenStore
        self.isSample = isSample
        self.api = api ?? LiveAPI(token: { [tokenStore] in tokenStore.load() })
    }

    private func makeDiary() -> DiaryStore {
        let store = DiaryStore(api: api, toasts: toasts) { [unowned self] in self.today }
        store.onReachability = { [unowned self] in self.noteReachable($0) }
        store.onUnauthenticated = { [unowned self] in self.handleUnauthenticated() }
        store.onDatesChanged = { [unowned self] dates in Task { await self.health.sync(dates: dates) } }
        return store
    }

    private func makeHealth() -> HealthSync {
        var store: any HealthStoring = HealthKitStore()
        var defaults = UserDefaults.standard
        #if DEBUG
        if isSample {
            store = SampleHealthStore()
            defaults = UserDefaults(suiteName: "sample")!
            defaults.set(true, forKey: "health.enabled")
            defaults.set(true, forKey: "health.onboarded")
        }
        #endif
        let health = HealthSync(
            api: api, store: store, defaults: defaults, timeZone: { [unowned self] in self.timeZone },
            today: { [unowned self] in self.today })
        health.onUnauthenticated = { [unowned self] in self.handleUnauthenticated() }
        return health
    }

    var timeZone: TimeZone {
        me.flatMap { TimeZone(identifier: $0.timeZone) } ?? .current
    }

    var today: IsoDate { Dates.isoDate(of: .now, in: timeZone) }

    func start() async {
        #if DEBUG
        switch SampleScreen.current {
        case .signIn: phase = .signedOut; return
        case .offline: phase = .offline; return
        default: break
        }
        #endif
        guard isSample || tokenStore.load() != nil else {
            phase = .signedOut
            return
        }
        await refreshMe()
    }

    func refreshMe() async {
        do {
            let wasSignedIn = phase == .signedIn
            me = try await api.me()
            reachable = true
            phase = .signedIn
            if !wasSignedIn { await didSignIn() }
        } catch APIError.unauthenticated {
            tokenStore.delete()
            phase = .signedOut
        } catch {
            reachable = false
            // A linked app keeps showing what it can; only a first launch needs the server.
            if me == nil { phase = .offline }
        }
    }

    func noteReachable(_ value: Bool) {
        reachable = value
    }

    // Opens /app/link in a browser session that shares Safari's cookies and passkeys, then trades
    // the one-time code for an app token.
    func signIn(using session: WebAuthenticationSession) async {
        signInError = nil
        signingIn = true
        defer { signingIn = false }
        let link = LinkRequest()
        do {
            let callback = try await session.authenticate(
                using: link.url, callbackURLScheme: AppConfig.callbackScheme, preferredBrowserSession: .shared)
            let code = try link.code(from: callback)
            let response = try await LiveAPI.exchange(code: code, verifier: link.verifier)
            guard tokenStore.save(response.token) else {
                signInError = "This iPhone could not store the sign-in. Try again."
                return
            }
            await refreshMe()
        } catch let error as APIError {
            signInError = error == .offline ? "\(ErrorText.offlineTitle). \(ErrorText.offlineMessage)" : ErrorText.describe(error)
        } catch is LinkRequest.CallbackError {
            signInError = "The sign-in did not finish. Try again."
        } catch {
            // The user closed the browser window: nothing to report.
        }
    }

    func signOut() async {
        try? await api.revokeToken()
        tokenStore.delete()
        me = nil
        phase = .signedOut
    }

    func handleUnauthenticated() {
        tokenStore.delete()
        me = nil
        phase = .signedOut
    }

    // MARK: Health

    private func didSignIn() async {
        #if DEBUG
        if SampleScreen.current == .health { showsHealthOnboarding = true; return }
        if isSample {
            await health.refreshAccess()
            await health.syncAll()
            return
        }
        #endif
        if health.needsOnboarding {
            showsHealthOnboarding = true
        } else {
            await health.refreshAccess()
            await health.syncAll()
        }
    }

    // Return to the foreground: entries logged through Claude or the web show up, and reach Health.
    func becameActive() async {
        guard phase == .signedIn else {
            if phase == .offline { await refreshMe() }
            return
        }
        await diary.load(diary.selectedDate)
        guard !isSample else { return }
        await health.refreshAccess()
        await health.syncAll()
    }

    func backgroundRefresh() async {
        BackgroundRefresh.schedule()
        guard phase == .signedIn || tokenStore.load() != nil, !isSample else { return }
        await health.syncAll()
    }
}
