# Contributing

Issues and pull requests are welcome. Reports of which Android phones work, or don't, are especially useful: include
the model, Android version, chipset and which audio method you used.

- Never include real phone numbers, message texts, account names, setup codes or pairing links.
- The message format is defined in [`shared/PROTOCOL.md`](shared/PROTOCOL.md). A change to it needs matching changes in
  `web/`, `android/bridge-core/` and `shared/test-vectors.json`.
- Before opening a pull request, run `npm run typecheck && npm test`. For Android changes also run, from `android/`,
  `./gradlew test testDebugUnitTest`.
- `android/` is a fork. Fixes that aren't specific to Call Bridge are best sent to
  [Voice SIP Agent](https://github.com/sparkcyf/android-voice-sip-agent) too.

Contributions are accepted under the project's license, GPL-2.0-or-later.
