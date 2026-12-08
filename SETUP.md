# Running Focus Blocker in Safari (macOS only)

> **Windows:** Safari doesn't exist on Windows. Skip this file on your PC and use Chrome or Edge (see the [README](README.md)).

Safari extensions ship inside a small Mac app. The Xcode project for that app is already generated in `safari/Focus Blocker/`. It **references** the files in `extension/` instead of copying them, so the Chrome and Safari versions stay one codebase. Edit `extension/`, rebuild in Xcode, and Safari picks up the change.

It was generated with:

```bash
xcrun safari-web-extension-converter extension/ --project-location safari/ --app-name "Focus Blocker" --macos-only --swift --bundle-identifier com.focusblocker.FocusBlocker --no-open --no-prompt
```

One fix was needed after conversion: the converter derived the app's bundle ID from the display name (`com.focusblocker.Focus-Blocker`), which doesn't prefix the extension's ID (`com.focusblocker.FocusBlocker.Extension`), so the build failed. The project now uses `com.focusblocker.FocusBlocker` for the app. I also lowered the app's deployment target from 26.6 to 13.0.

You don't need a paid Apple Developer account. There are two ways to sign it. Pick one.

---

## Prerequisites

- macOS with **Xcode** installed (free from the Mac App Store). Open it once and let it install its components.
  - If command-line builds print `DVTCoreDeviceCore … Symbol not found` or "CoreSimulator is out of date", run `xcodebuild -runFirstLaunch` (or open Xcode and accept the component install). For a Mac-only build these messages are harmless.
- Safari 17 or newer. Older Safari versions are missing some of the `declarativeNetRequest` features this extension uses.

---

## Option A: "Sign to Run Locally" + Allow Unsigned Extensions (no Apple ID needed)

Fastest way to try it. The catch is that Safari forgets the "allow unsigned" setting **every time Safari quits**.

1. Open the project:
   ```bash
   open "safari/Focus Blocker/Focus Blocker.xcodeproj"
   ```
2. In Xcode's left sidebar click the blue **Focus Blocker** project, then for **each** of the two targets (**Focus Blocker** and **Focus Blocker Extension**):
   **Signing & Capabilities** → **Team: None** → **Signing Certificate: Sign to Run Locally**.
3. Make sure the scheme at the top is **Focus Blocker** → **My Mac**, then press **⌘R** (Product → Run).
   The little "Focus Blocker" app opens. Leave it or quit it; the extension is now registered with Safari.
4. Enable unsigned extensions in Safari:
   1. **Safari → Settings → Advanced** → check **Show features for web developers**.
   2. A **Developer** tab appears in Settings. Open it → check **Allow unsigned extensions** (asks for your Mac password).
      On older Safari: **Develop** menu → **Allow Unsigned Extensions**.
5. **Safari → Settings → Extensions** → check **Focus Blocker**.
6. Give it access to websites. It needs this to redirect blocked sites:
   in **Settings → Extensions → Focus Blocker**, set **Other Websites** to **Allow**. Or, when Safari asks, choose **Always Allow on Every Website**.
7. Click the Focus Blocker icon in Safari's toolbar (right-click the toolbar → **Customize Toolbar** if it's hidden).

**After quitting Safari** the extension is turned off again. Repeat step 4.2 (Developer → Allow unsigned extensions) each time you relaunch Safari. Your lists and stats are kept.

---

## Option B: Free Personal Team signing (Apple ID)

Signing with your free Apple ID's "Personal Team" makes it a development-signed build.

1. **Xcode → Settings → Accounts** → **+** → **Apple ID** → sign in. A team named "*Your Name* (Personal Team)" appears.
2. Bundle IDs must be unique to you. In Xcode, select each target → **Signing & Capabilities**:
   - **Focus Blocker**: Team = your Personal Team, Bundle Identifier = e.g. `com.<yourname>.FocusBlocker`
   - **Focus Blocker Extension**: Team = your Personal Team, Bundle Identifier = `com.<yourname>.FocusBlocker.Extension` (it **must** start with the app's ID)
3. Open `safari/Focus Blocker/Focus Blocker/ViewController.swift` and change
   `let extensionBundleIdentifier = "com.focusblocker.FocusBlocker.Extension"` to your new extension ID.
4. **⌘R** to build and run, then do steps 5–7 from Option A (enable it in Safari → Settings → Extensions, allow on every website).
5. If Focus Blocker doesn't show up in Safari's Extensions list, also turn on **Allow unsigned extensions** (Option A, step 4). Safari may still treat a free-team build as unsigned, since it isn't notarized.

### Re-sign every 7 days

Free Personal Team provisioning profiles **expire after 7 days**. When that happens, the extension may disappear from Safari's list or fail to load. To fix it, open the project in Xcode and press **⌘R** again. That re-signs it with a fresh profile, and your settings and stats are kept. A weekly calendar reminder helps.

(The only way to avoid this is a paid Apple Developer Program membership, which gives one-year certificates and Developer ID signing.)

---

## After you change the code

- Edit files in `extension/` as usual, then **⌘R** in Xcode to rebuild. Safari reloads the extension.
- The project references `extension/lib/` and `extension/icons/` as folders, so new files there are included automatically. A **new top-level file** in `extension/` (e.g. `options.html`) has to be added to the Xcode project: drag it into the **Focus Blocker Extension → Resources** group and tick the *Focus Blocker Extension* target.
- Changed `manifest.json` permissions? Rebuild, then re-check website access in Safari → Settings → Extensions.

## What syncs in Safari

| Data | Safari behavior |
| --- | --- |
| Blocklist, allowlist, settings | Stored with `storage.sync` like in Chrome, but **Safari does not sync it with Chrome or Edge**, ever. Whether Safari syncs it between your own Macs isn't something to rely on, so treat Safari as its own copy and set up your list there once. |
| Sessions, stats | Per device (`storage.local`), same as Chrome. |

So with Chrome on Mac + Windows plus Safari on the Mac, you have **two independent lists**: one shared by the Chromes (via Chrome sync) and one in Safari.

## Safari-specific notes

- **Website access is required.** Safari only lets an extension redirect pages on sites you've granted it. With access set to "Ask", blocked sites may load normally. Use **Allow** / **Always Allow on Every Website**.
- **Private windows:** Safari → Settings → Extensions → Focus Blocker → check **Allow in Private Browsing**. Otherwise private windows get around it.
- **The blocked page URL** looks like `safari-web-extension://<random-id>/blocked.html`. The ID changes per install, which is why the redirect rules use `extensionPath` instead of a full URL.
- **What I could and couldn't verify:** the Xcode project builds successfully with ad-hoc signing, and the built extension bundle contains every file. I did **not** run the extension inside Safari, because enabling unsigned extensions needs your password and an interactive Safari session. Redirect rules, the alarm timer, the badge and storage use only APIs Apple documents as supported in Safari's MV3 implementation, but please test the first session yourself. A quick check: start a 1-minute custom session, open `youtube.com`, and confirm you land on the blocked page and it unblocks after the timer.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Build error "Embedded binary's bundle identifier is not prefixed with the parent app's bundle identifier" | The extension's bundle ID must be `<app bundle ID>.Extension`. See Option B, step 2. |
| "Signing for 'Focus Blocker' requires a development team" | Pick your Personal Team (Option B) or choose Sign to Run Locally (Option A). |
| "Failed to register bundle identifier" / "not available" | Someone else already registered that ID with Apple. Pick a more unique one (Option B, steps 2–3). |
| Extension missing from Safari → Settings → Extensions | Enable **Allow unsigned extensions** again (resets each time Safari quits), or rebuild with ⌘R (7-day expiry). |
| Sites aren't blocked | Check website access is **Allow** for Focus Blocker, and that a session is running (the badge shows minutes left). |
