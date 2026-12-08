import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        Group {
            switch app.phase {
            case .launching:
                ProgressView()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(Color.appBackground)
            case .signedOut:
                SignInView()
            case .offline:
                OfflineView()
            case .signedIn:
                MainView()
            }
        }
        .tint(.tint)
        .fullScreenCover(isPresented: Binding(get: { app.showsHealthOnboarding }, set: { app.showsHealthOnboarding = $0 })) {
            HealthOnboardingView()
        }
    }
}

