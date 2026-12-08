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
    }
}

struct MainView: View {
    var body: some View {
        Text("Diary")
    }
}
