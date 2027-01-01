import PhotosUI
import SwiftUI

struct ContentView: View {
    enum Result: Equatable { case idle, running, done(Answer), failed(String) }

    @State private var photo: Data?
    @State private var picked: PhotosPickerItem?
    @State private var showCamera = false
    @State private var soil = Soil.unchecked
    @State private var useGoogle = true
    @State private var password = Password.load()
    @State private var apple = Result.idle
    @State private var google = Result.idle
    @State private var verdict: Verdict?
    @State private var photoError: String?

    private var running: Bool { apple == .running || google == .running }
    private var compared: Bool {
        if case .done = apple, case .done = google { true } else { false }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    if let photo, let image = UIImage(data: photo) {
                        Image(uiImage: image).resizable().scaledToFit().frame(maxHeight: 260)
                            .frame(maxWidth: .infinity).accessibilityLabel("Selected plant photo")
                    }
                    if UIImagePickerController.isSourceTypeAvailable(.camera) {
                        Button("Take photo", systemImage: "camera") { showCamera = true }
                    }
                    PhotosPicker("Choose photo", selection: $picked, matching: .images)
                    if let photoError { Text(photoError).foregroundStyle(.red) }
                }
                .disabled(running)

                Section {
                    Picker("Soil today", selection: $soil) {
                        ForEach(Soil.allCases) { Text($0.rawValue).tag($0) }
                    }
                    Toggle("Compare with Google", isOn: $useGoogle)
                    if useGoogle {
                        SecureField("PlantCare password", text: $password)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                    }
                } footer: {
                    Text(useGoogle
                        ? "Google gets the photo and your soil answer. Each comparison uses 2 of the 40 photo checks you share with the web app each day."
                        : "Apple’s check runs on this iPhone. The photo stays here.")
                }
                .disabled(running)

                Section {
                    Button(running ? "Checking…" : "Check plant") { Task { await check() } }
                        .frame(maxWidth: .infinity).bold()
                        .disabled(photo == nil || running || (useGoogle && password.isEmpty))
                }

                if apple != .idle { result("Apple, on this iPhone", apple) }
                if google != .idle { result("Google, over the internet", google) }

                if compared {
                    Section("Which was right?") {
                        Picker("Which was right?", selection: Binding(get: { verdict }, set: score)) {
                            ForEach(Verdict.allCases) { Text($0.rawValue).tag(Optional($0)) }
                        }
                        .pickerStyle(.segmented).labelsHidden()
                    }
                }
                Section("Score so far") {
                    ForEach(Verdict.allCases) { item in
                        LabeledContent(item.rawValue, value: String(Tally.count(item)))
                    }
                    .id(verdict)
                }
            }
            .navigationTitle("Plant AI trial")
        }
        .onChange(of: picked) {
            guard let picked else { return }
            Task {
                let data = try? await picked.loadTransferable(type: Data.self)
                use(data.flatMap(UIImage.init(data:)))
                self.picked = nil
            }
        }
        .fullScreenCover(isPresented: $showCamera) {
            Camera { image in
                showCamera = false
                if let image { use(image) }
            }
            .ignoresSafeArea()
        }
    }

    private func result(_ title: String, _ result: Result) -> some View {
        Section(title) {
            switch result {
            case .idle: EmptyView()
            case .running: ProgressView()
            case .failed(let message): Text(message).foregroundStyle(.red)
            case .done(let answer):
                LabeledContent("Plant", value: "\(answer.species.label) (\(answer.species.confidence)%)")
                LabeledContent("Health", value: "\(answer.health.label) (\(answer.health.confidence)%)")
                LabeledContent("Time", value: answer.seconds.formatted(.number.precision(.fractionLength(1))) + " s")
            }
        }
    }

    /// Changing your mind moves the point. A new check starts fresh and keeps earlier points.
    private func score(_ choice: Verdict?) {
        guard let choice, choice != verdict else { return }
        if let verdict { Tally.change(verdict, by: -1) }
        Tally.change(choice, by: 1)
        verdict = choice
    }

    private func use(_ image: UIImage?) {
        guard let jpeg = image?.trialJPEG() else {
            photoError = "Couldn’t read that photo. Try another."
            return
        }
        photoError = nil
        photo = jpeg
        verdict = nil
        apple = .idle
        google = .idle
    }

    private func check() async {
        guard let photo, !running else { return }
        verdict = nil
        apple = .running
        google = useGoogle ? .running : .idle
        let (soil, password, useGoogle) = (soil, password.trimmingCharacters(in: .whitespacesAndNewlines), useGoogle)
        if useGoogle { Password.save(password) }
        async let appleResult = outcome {
            let file = FileManager.default.temporaryDirectory.appending(path: "check.jpg")
            try photo.write(to: file)
            defer { try? FileManager.default.removeItem(at: file) }
            return try await AppleCheck.run(photo: file, soil: soil)
        }
        if useGoogle {
            async let googleResult = outcome {
                try await GoogleCheck.run(photo: photo, soil: soil, password: password)
            }
            google = await googleResult
        }
        apple = await appleResult
    }

    private nonisolated func outcome(_ run: @Sendable () async throws -> Answer) async -> Result {
        do { return .done(try await run()) } catch { return .failed(error.localizedDescription) }
    }
}

private struct Camera: UIViewControllerRepresentable {
    var done: (UIImage?) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(done: done) }
    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }
    func updateUIViewController(_: UIImagePickerController, context: Context) {}

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let done: (UIImage?) -> Void
        init(done: @escaping (UIImage?) -> Void) { self.done = done }
        func imagePickerController(
            _: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) { done(info[.originalImage] as? UIImage) }
        func imagePickerControllerDidCancel(_: UIImagePickerController) { done(nil) }
    }
}
