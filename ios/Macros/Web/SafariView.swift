import SafariServices
import SwiftUI

// The web pages the app does not have yet (Reports, Goals, Foods, Account) open in an in-app
// Safari view. It keeps its own sign-in, so the web asks for the passkey once.
struct SafariView: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> SFSafariViewController {
        let configuration = SFSafariViewController.Configuration()
        configuration.barCollapsingEnabled = false
        let controller = SFSafariViewController(url: url, configuration: configuration)
        controller.dismissButtonStyle = .close
        return controller
    }

    func updateUIViewController(_ controller: SFSafariViewController, context: Context) {}
}

struct WebPage: Identifiable {
    let path: String
    var id: String { path }
    var url: URL { AppConfig.webURL(path) }
}

struct OpenWebAction {
    var open: (String) -> Void = { _ in }

    func callAsFunction(_ path: String) { open(path) }
}

extension EnvironmentValues {
    @Entry var openWeb = OpenWebAction()
}

// A tab that shows a web page, with a button to load it again from the start.
struct WebTab: View {
    let title: String
    let path: String
    @State private var reload = UUID()

    var body: some View {
        SafariView(url: AppConfig.webURL(path))
            .id(reload)
            .ignoresSafeArea(edges: .top)
            .accessibilityLabel(title)
    }
}
