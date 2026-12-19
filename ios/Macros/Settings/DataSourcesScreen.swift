import SwiftUI

// The food datasets and the app, each with its licence. Settings pushes it. The text matches the
// "Data sources" section of the web Account page.
struct DataSourcesScreen: View {
    private static let repository = "https://github.com/JordanMcV/macros"

    var body: some View {
        List {
            Section("Packaged foods") {
                SourceLink(title: "Source", value: "Open Food Facts", url: "https://world.openfoodfacts.org")
                SourceLink(
                    title: "Licence", value: "Open Database License",
                    url: "https://opendatacommons.org/licenses/odbl/1-0/")
            }
            Section {
                LabeledContent("Source", value: "CoFID Labelling dataset 2021")
                LabeledContent("Publisher", value: "Quadram Institute Bioscience")
                SourceLink(
                    title: "Licence", value: "CC BY-NC-SA 4.0",
                    url: "https://creativecommons.org/licenses/by-nc-sa/4.0/")
            } header: {
                Text("Generic foods")
            } footer: {
                Text(
                    "macros changed the data: starch is left out, missing kcal or kJ values are derived, trace values count as 0, whitespace in names is tidied, and values are rounded for display."
                )
            }
            Section("macros") {
                SourceLink(title: "Source code", value: "GitHub", url: Self.repository)
                SourceLink(title: "Licence", value: "MIT", url: Self.repository + "/blob/main/LICENSE")
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Color.appBackground)
        .navigationTitle("Data sources")
        .navigationBarTitleDisplayMode(.large)
    }
}

private struct SourceLink: View {
    let title: String
    let value: String
    let url: String

    var body: some View {
        Link(destination: URL(string: url)!) {
            HStack(spacing: 8) {
                Text(title).foregroundStyle(Color.primary)
                Spacer()
                Text(value).multilineTextAlignment(.trailing)
                Image(systemName: "arrow.up.right.square")
                    .foregroundStyle(.tertiary)
                    .accessibilityHidden(true)
            }
        }
    }
}
