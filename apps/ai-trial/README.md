# Plant AI trial

A one-screen iPhone app that shows Apple's on-device model and the PlantCare server's answer (Google) for the same plant photo. It is an experiment to decide whether a native PlantCare is worth finishing. It saves only the score and the server password.

Needs Xcode 27, and an iPhone 15 Pro or newer on iOS 27 with Apple Intelligence on.

1. Create `Local.xcconfig` in this folder with the server's address: `PILOT_HOST = example.workers.dev`. Git ignores this file.
2. Open `PlantTrial.xcodeproj`, choose your team under Signing & Capabilities, select your iPhone and press Run.

Apple's check stays on the phone. "Compare with Google" sends the resized photo and the soil answer to the server. It uses two of the server's photo checks each time.

The plant and problem lists come from the server. After they change, run `bun apps/ai-trial/choices.ts`.
