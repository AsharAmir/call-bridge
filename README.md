# Call Bridge

Use the SIM in a spare Android phone from an iPhone that has none. Calls and texts work both ways, over the internet.
No root, no extra hardware, no paid Apple developer account.

```text
        ANDROID (has the SIM, stays at home)                       iPHONE (anywhere online)

 calls ->  Call Bridge app + Shizuku  <-> sip.linphone.org <->  Linphone
 texts ->  Call Bridge app            <-> your relay       <->  Call Bridge web app (Home Screen)
```

> [!WARNING]
> **Do not rely on this for emergency calls.** Emergency numbers are refused, and nothing works while either phone is offline.

## Status

Early and experimental. On real phones (Galaxy A71 and iPhone 16), calls both ways with sound, texts both ways and pairing
work. **Notifications on a locked iPhone, and recovery after the Android restarts, have not been confirmed yet.**

## What it does

- Rings the iPhone through Linphone when the SIM is called, and answers the SIM only once you pick up.
- Places calls on the SIM from a web app styled after the iPhone's Phone app, with recents, contacts and a keypad that suggests
  contacts as you type. The Android's contacts are used; the iPhone's cannot be read by a web app.
- Sends and receives texts, with sent, delivered and failed status.
- Encrypts texts, call history and contacts end to end. The relay stores only ciphertext. See [SECURITY.md](SECURITY.md).
- Runs the relay on your own free Cloudflare account.

## What you need

- An unrooted Android phone, Android 11 or later, with a SIM, a charger and Wi-Fi. Call audio depends on the model; see
  the [device table](android/README.md).
- An iPhone on iOS 16.4 or later, with [Linphone](https://www.linphone.org/) from the App Store.
- Two free SIP accounts from [subscribe.linphone.org](https://subscribe.linphone.org/). Give the Android's account a
  hard-to-guess name.
- A free Cloudflare account, and a computer with Node.js, the Android SDK and `adb` for setup.

Check that call bridging, automatic answering and SMS forwarding are allowed where you live and by your mobile operator.

## Set up

### 1. Put the relay online

```bash
npm install
npx wrangler login
node relay/make-keys.mjs > relay/.prod.vars      # git-ignored; keep it private
npm run deploy -- --secrets-file relay/.prod.vars
```

The last command prints your relay's address. The setup code you need for pairing is in `relay/.prod.vars`. Later deploys
only need `npm run deploy`. Replacing the VAPID keys turns notifications off until you tap **Repair notifications** on the iPhone.

### 2. Install the Android app

Build it by following [Building from source](android/README.md#building-from-source), then:

1. Install the APK and [Shizuku](https://shizuku.rikka.app/). Start Shizuku and allow Call Bridge to use it.
2. In Call Bridge, open **Settings** and enter the Android's SIP account. Set the iPhone's account as the inbound SIP
   target, and tap **Save & apply**. Only that account may then dial out through the SIM.
3. Set the app's battery use to **Unrestricted** and turn on takeover.

### 3. Set up the iPhone

1. Sign in to Linphone with the iPhone's SIP account. Allow the microphone and notifications.
2. On the Android, open **Texts**, allow the permissions, enter the relay address and setup code, and tap **Pair iPhone**.
3. On the iPhone, open the relay address in Safari, tap Share, then **Add to Home Screen**. It is added as **Phone**.
4. Open **Phone** from the Home Screen and scan the QR code on the Android.
5. On **Status**, tap **Turn on notifications**.

Only one iPhone can be paired at a time; pairing again replaces the old one. After the Android restarts, unlock it once
for texts and start Shizuku again for calls.

## Development

| Folder | What it is |
|---|---|
| `android/` | Android app, a fork of [Voice SIP Agent](https://github.com/sparkcyf/android-voice-sip-agent) |
| `relay/` | Cloudflare Worker and Durable Object that queue encrypted messages and send notifications |
| `web/` | iPhone web app in plain TypeScript |
| `shared/` | The [message format](shared/PROTOCOL.md) both sides follow, with test vectors |

Try it without any phones:

```bash
node relay/make-keys.mjs > relay/.dev.vars       # first time only
npm run dev
```

In a second terminal, `node relay/fake-android.mjs` plays the Android and prints a pairing link to open in a browser.
Text the word `fail` to see a failed send.

Run the checks:

```bash
npm run typecheck && npm test
cd android && ./gradlew test testDebugUnitTest
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Credits and license

The call bridging is the work of [Voice SIP Agent](https://github.com/sparkcyf/android-voice-sip-agent) by sparkcyf, which
builds on [PJSIP](https://github.com/pjsip/pjproject) and [Shizuku](https://github.com/RikkaApps/Shizuku). The exact
version is in [android/UPSTREAM.md](android/UPSTREAM.md); other components are in
[android/THIRD_PARTY_NOTICES.md](android/THIRD_PARTY_NOTICES.md).

Licensed under [GPL-2.0-or-later](LICENSE), without warranty. Not affiliated with Apple, Samsung, Linphone or Cloudflare.
