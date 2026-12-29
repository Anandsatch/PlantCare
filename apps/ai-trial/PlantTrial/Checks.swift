import Foundation
import FoundationModels

enum Soil: String, CaseIterable, Identifiable {
    case unchecked = "Not checked", dry = "Dry", damp = "Damp", wet = "Wet"
    var id: Self { self }
}

struct Finding: Equatable {
    var label: String
    var confidence: Int
}

struct Answer: Equatable {
    var species: Finding
    var health: Finding
    var seconds: Double
}

struct CheckError: LocalizedError {
    var errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

/// Runs on the phone. The photo never leaves it.
enum AppleCheck {
    /// Why Apple's model can't run here, or nil when it can.
    static var problem: String? {
        switch SystemLanguageModel.default.availability {
        case .available: nil
        case .unavailable(.deviceNotEligible): "This iPhone can’t run Apple Intelligence. It needs an iPhone 15 Pro or newer."
        case .unavailable(.appleIntelligenceNotEnabled): "Turn on Apple Intelligence in Settings, then try again."
        case .unavailable(.modelNotReady): "Apple’s model is still downloading. Try again later."
        case .unavailable: "Apple’s model isn’t available right now."
        }
    }

    static func run(photo: URL, soil: Soil) async throws -> Answer {
        if let problem { throw CheckError(problem) }
        let start = ContinuousClock.now
        let species = try await ask(speciesPrompt, photo: photo, choices: speciesLabels)
        let health = try await ask(healthPrompt(soil), photo: photo, choices: problemLabels)
        return Answer(species: species, health: health, seconds: (ContinuousClock.now - start) / .seconds(1))
    }

    private static let speciesPrompt = """
        You identify houseplants from photos. First describe the leaves, growth habit and flowers you see. \
        Then pick the closest plant. Use not_listed only when no choice fits.
        """

    private static func healthPrompt(_ soil: Soil) -> String {
        let prompt = """
            You check houseplants for problems from photos. First describe the leaves and stems: upright or drooping, \
            any spots, insects or discoloration. Natural leaf patterns are not damage. If the plant looks well, answer \
            healthy. Drooping leaves with wet soil mean overwatering. Drooping leaves with dry soil mean underwatering.
            """
        return soil == .unchecked ? prompt : prompt + " The owner checked the soil today: it is \(soil.rawValue.lowercased())."
    }

    /// The model can only pick one of our codes, so its own wording never shows.
    private static func ask(_ instructions: String, photo: URL, choices: [String: String]) async throws -> Finding {
        let result = DynamicGenerationSchema(name: "Result", properties: [
            .init(name: "what_you_see", schema: .init(type: String.self)),
            .init(name: "answer", schema: .init(name: "Code", anyOf: choices.keys.sorted())),
            .init(name: "confidence", schema: .init(type: Int.self, guides: [.range(0...100)])),
        ])
        let session = LanguageModelSession(
            instructions: instructions + "\nUse the fields of the given format. Put the code in \"answer\"."
        )
        let content = try await session.respond(
            schema: GenerationSchema(root: result, dependencies: []),
            options: GenerationOptions(samplingMode: .greedy)
        ) {
            "Check this photo."
            Attachment(imageURL: photo)
        }.content
        let code = try content.value(String.self, forProperty: "answer")
        return Finding(
            label: choices[code] ?? code,
            confidence: try content.value(Int.self, forProperty: "confidence")
        )
    }
}

/// Asks the PlantCare server, which sends the photo to Google. Each run uses two of its 40 daily photo checks.
enum GoogleCheck {
    static func run(photo: Data, soil: Soil, password: String) async throws -> Answer {
        let start = ContinuousClock.now
        async let species = send("identify", photo: photo, care: nil, password: password)
        async let health = send("diagnose", photo: photo, care: care(soil), password: password)
        let (plant, problem) = try await (species, health)
        return Answer(
            species: Finding(label: plant.species_label ?? "No answer", confidence: plant.confidence),
            health: Finding(label: problem.disease_label ?? "No answer", confidence: problem.confidence),
            seconds: (ContinuousClock.now - start) / .seconds(1)
        )
    }

    private struct Reply: Decodable {
        struct Body: Decodable {
            var species_label: String?
            var disease_label: String?
            var confidence: Int
        }
        var data: Body?
        var kind: String?
    }

    private static func care(_ soil: Soil) -> String? {
        guard soil != .unchecked else { return nil }
        return """
            {"species_slug":"not_listed","indoor":true,"interval_days":null,"watered_days_ago":[],\
            "next_care_in_days":null,"soil_check":{"feel":"\(soil.rawValue.lowercased())","days_ago":0}}
            """
    }

    private static func send(_ action: String, photo: Data, care: String?, password: String) async throws -> Reply.Body {
        guard let host = Bundle.main.object(forInfoDictionaryKey: "PilotHost") as? String, !host.isEmpty,
              let url = URL(string: "https://\(host)/api/\(action)")
        else { throw CheckError("No server address. Set PILOT_HOST in Local.xcconfig and build again.") }
        let boundary = UUID().uuidString
        var body = Data()
        func add(_ text: String) { body.append(Data(text.utf8)) }
        if let care {
            add("--\(boundary)\r\nContent-Disposition: form-data; name=\"care\"\r\n\r\n\(care)\r\n")
        }
        add("--\(boundary)\r\nContent-Disposition: form-data; name=\"image\"; filename=\"plant.jpg\"\r\n")
        add("Content-Type: image/jpeg\r\n\r\n")
        body.append(photo)
        add("\r\n--\(boundary)--\r\n")

        var request = URLRequest(url: url, timeoutInterval: 30)
        request.httpMethod = "POST"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        request.setValue("apple-ai-trial", forHTTPHeaderField: "X-Device-Id")
        request.setValue("Basic " + Data("garden:\(password)".utf8).base64EncodedString(), forHTTPHeaderField: "Authorization")
        let (data, response) = try await URLSession.shared.upload(for: request, from: body)
        switch (response as? HTTPURLResponse)?.statusCode {
        case 401: throw CheckError("Wrong password. Use the one for the PlantCare web app.")
        case 429: throw CheckError("Photo check limit reached. Wait a minute, or try tomorrow.")
        default: break
        }
        guard let reply = try? JSONDecoder().decode(Reply.self, from: data) else {
            throw CheckError("The server didn’t give a usable answer. Try again.")
        }
        if reply.kind == "rejected_off_topic" { throw CheckError("Google didn’t see a plant in this photo.") }
        guard let answer = reply.data else { throw CheckError("Google is busy or unavailable. Try again.") }
        return answer
    }
}
