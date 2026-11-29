# JustTools / Teleprompter

A private, browser-only teleprompter with adjustable scrolling, mirrored text, camera and microphone recording, and downloadable video.

**Website:** https://jlavista.github.io/teleprompter/

**Source:** https://github.com/jlavista/teleprompter

Part of [JustTools](https://jlavista.github.io/just-tools/). This repository contains only the standalone Teleprompter application.

## Run locally

From this folder:

```powershell
python -m http.server 8007 --bind 127.0.0.1
```

Open <http://localhost:8007/>. Camera access requires **HTTPS or localhost** and browser permission. Serve the files over HTTP rather than opening `index.html` through `file://`.

There is no build step, account, backend, or runtime dependency. The static files also support GitHub Pages project URLs: all application assets use relative paths.

## Read and record

1. Choose or drop one `.txt` or `.md` file, paste a script, or select **Try a sample**. Markdown is displayed as literal text, not rendered HTML.
2. Set the approximate reading speed, text size, line spacing, width, and colors. **Play script** lets you practice without granting camera or microphone access.
3. Enable **Mirror script for glass** when using a reflective teleprompter screen. **Full screen** keeps the reading and recording controls available.
4. Select the main red **Record Video** button. It enables the camera and microphone automatically and changes to **End Video**. Allow browser permission when prompted. The default three-second countdown gives you time to prepare, then recording and script scrolling start together.
5. Select **End Video**. The app turns off the camera and microphone, exits full screen if needed, and scrolls to the recorded video for review. Choose **Download video** to keep it.

Microphone audio is enabled by default; uncheck it before recording for silent video. Device names become available after permission. The optional **Preview camera** button lets you check framing without recording. **Play script** remains available as a secondary control for practice.

Recording captures the original camera stream and optional microphone audio. It does **not** capture the page, script, reading guide, or controls. Mirroring the script or the separate selfie preview does not transform the saved camera video.

### Reading controls

- Approximate speed: 40-300 words per minute, initially 140.
- Text size: 24-96 pixels, with adjustable spacing and reading width.
- Light or dark reading colors, optional reading guide, and optional screen wake lock.
- Play/pause, restart, and a script-position slider.
- Text download for keeping edits.

Reading speed is estimated from the word count and rendered scroll distance. It is not speech recognition or word-by-word tracking. Changing the layout preserves the approximate position.

### Recording controls

- Camera and microphone selection, optional audio, and preferred 480p, 720p, or 1080p capture. Actual dimensions depend on the camera.
- Automatic format selection, or WebM/MP4 when the browser advertises native encoding support.
- No countdown, or a 3-, 5-, or 10-second countdown.
- Optional rewind when recording starts, live timer, and captured-data size.
- Recording pause/resume pauses/resumes the script too.
- One main Record Video / End Video button, with automatic camera setup and navigation to the finished take.
- Preview and download of the last take, with confirmation before replacing or discarding it.

**Pausing or finishing the script does not stop video recording.** Scrolling the text manually or moving its position slider pauses only the script. Hiding the tab pauses the script and cancels an unfinished camera-start request or countdown, but does not request a stop for an active recording. Keep the page visible and the device awake for reliable capture; browsers and operating systems can suspend background recording.

**End Video** also cancels a pending camera request or countdown and turns off capture without creating an empty take. The separate **Cancel countdown** button leaves the camera preview on; use **Turn camera off** to release it. A canceled start or failed encoder startup does not discard the previous take. A new take replaces it only after confirmation and actual recording startup.

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| Space | Play/pause script |
| R | Record Video / End Video, including canceling a pending start |
| M | Mirror script |
| F | Enter/exit full screen |
| Up / Down | Increase/decrease speed by 5 words/minute |
| Home | Return to the beginning |
| Escape | Pause script, cancel a pending camera start or countdown, and exit full screen |

Shortcuts do not intercept typing, select/range controls, or native video controls. Space on a focused button keeps its normal button action.

## Privacy and saving

Scripts, camera video, and microphone audio are processed locally. The app has no uploads, analytics, external fonts, runtime CDNs, cookies, service worker, or browser-storage persistence. The web host receives ordinary requests for application files, not script or recording contents.

Camera and microphone access is requested only when you select Record Video or Preview camera. The live preview is muted to prevent feedback. Closing the workspace releases capture tracks, video URLs, and the screen wake lock.

**Download anything you want to keep before reloading or leaving.** The app keeps only one take in memory and does not restore work later. It requests a navigation warning for active recording and unsaved work, but browsers do not guarantee that warning. Clicking a download link requests a save; wait for the browser to finish and check the downloaded file.

## Browser support and limits

- Use a current browser with JavaScript modules and `ResizeObserver`. Recording additionally requires `getUserMedia`, `MediaRecorder`, a supported video encoder, and a secure context.
- Fullscreen and screen wake lock depend on browser/device support. Missing capture support does not prevent script practice.
- Import limit: 1 MiB, displayed as 1 MB, and 100,000 characters measured by JavaScript string length. UTF-8 and BOM-marked UTF-16 LE/BE are supported. PDF, Word documents, legacy encodings, binary data, and empty files are rejected with an explanation.
- Invalid imports preserve the existing script. Overlong pasted text remains in the editor for correction or download; it is not silently truncated.
- Video is encoded natively, without conversion. Available codecs and compatibility with other players vary by browser. The file extension follows the actual recording MIME type; MP4 is not guaranteed to be available.
- A take stops after approximately 256 MiB of returned video chunks. This is a best-effort safety limit, **not a hard bound on browser memory**: the browser can buffer data before delivering chunks. Use shorter takes on memory-constrained devices.
- Device loss, encoder errors, memory-limit stops, or abnormal finalization are reported. Recoverable footage is marked as a partial take, which may be incomplete.
- If the captured file cannot be previewed, the app retains its bytes and offers **Download captured data** with a warning, rather than claiming a usable video was produced.

## Browser regressions

The tests use fictional text and isolated Chromium/Edge sessions with synthetic camera and microphone devices. They never open the user's browser profile or actual capture devices. Real native video encoding, downloading, decoding, microphone inclusion, and saved-frame orientation are exercised.

From this folder, with Python and the dependencies in `tests\requirements.txt` available:

```powershell
python -m unittest discover -s .\tests -v
```

The default browser executable is Microsoft Edge on Windows. To use another installed Chromium-based browser, set `TELEPROMPTER_TEST_BROWSER` to its executable path. Optional `TELEPROMPTER_TEST_ARTIFACTS` selects an existing folder for desktop/mobile screenshots.

To run the same regressions against the published application:

```powershell
$env:TELEPROMPTER_TEST_URL = 'https://jlavista.github.io/teleprompter/'
python -m unittest discover -s .\tests -v
```

The suite also covers script import errors, literal markup, reading controls, fullscreen, responsive layout, countdown behavior, previous-take preservation, permission cancellation and late grants, partial recordings, capture cleanup, unsupported APIs, network activity, and absence of browser storage. MP4 recording is skipped when the browser does not advertise MP4 support.
