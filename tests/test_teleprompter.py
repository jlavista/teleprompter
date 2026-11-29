"""Browser regressions with fake capture devices and fictional scripts only."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
PREFIX = "/teleprompter/"
BROWSER = os.environ.get("TELEPROMPTER_TEST_BROWSER", r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe")
SCRIPT = "PRIVATE TELEPROMPTER TEST. This is a fictional script. Speak clearly and take your time. " * 16
INSTRUMENT = r"""
window.captureCalls = [];
window.testStreams = [];
window.testRecorders = [];
window.failCamera = "";
window.deferCamera = false;
window.failEncoder = false;
window.policyViolations = [];
document.addEventListener("securitypolicyviolation", event => window.policyViolations.push(event.effectiveDirective + ": " + event.blockedURI));
const originalCapture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
navigator.mediaDevices.getUserMedia = async constraints => {
  window.captureCalls.push(constraints);
  if (window.failCamera) throw new DOMException("Synthetic permission failure", window.failCamera);
  if (window.deferCamera) await new Promise(resolve => { window.resolveCameraRequest = resolve; });
  const stream = await originalCapture(constraints);
  window.testStreams.push(stream);
  return stream;
};
const OriginalRecorder = window.MediaRecorder;
window.MediaRecorder = class extends OriginalRecorder {
  constructor(...args) { super(...args); window.testRecorders.push(this); }
  start(...args) {
    if (window.failEncoder) throw new DOMException("Synthetic encoder failure", "NotSupportedError");
    return super.start(...args);
  }
};
"""

COLORED_CAMERA = r"""
navigator.mediaDevices.getUserMedia = async constraints => {
  window.captureCalls.push(constraints);
  const canvas = document.createElement("canvas");
  canvas.width = 320; canvas.height = 180;
  const context = canvas.getContext("2d");
  let frame = 0;
  const draw = () => {
    context.fillStyle = "rgb(225,30,45)"; context.fillRect(0, 0, 160, 180);
    context.fillStyle = "rgb(35,70,235)"; context.fillRect(160, 0, 160, 180);
    context.fillStyle = "white"; context.fillRect((frame++ * 3) % 300, 155, 18, 15);
  };
  draw();
  const timer = setInterval(draw, 33);
  const stream = canvas.captureStream(30);
  let audioContext;
  if (constraints.audio) {
    audioContext = new AudioContext();
    const oscillator = audioContext.createOscillator();
    const gain = audioContext.createGain();
    const destination = audioContext.createMediaStreamDestination();
    gain.gain.value = .05;
    oscillator.connect(gain); gain.connect(destination);
    oscillator.start();
    await audioContext.resume();
    destination.stream.getAudioTracks().forEach(track => stream.addTrack(track));
  }
  const track = stream.getVideoTracks()[0];
  const originalStop = track.stop.bind(track);
  track.stop = () => {
    clearInterval(timer);
    if (audioContext && audioContext.state !== "closed") audioContext.close();
    originalStop();
  };
  window.testStreams.push(stream);
  return stream;
};
"""


class Handler(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        if not self.path.startswith(PREFIX):
            self.send_error(404)
            return
        self.path = "/" + self.path[len(PREFIX):]
        super().do_GET()


class TeleprompterTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.files = Path(cls.temp.name)
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), partial(Handler, directory=str(ROOT)))
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.url = os.environ.get("TELEPROMPTER_TEST_URL", f"http://localhost:{cls.server.server_port}{PREFIX}").rstrip("/") + "/"
        cls.playwright = sync_playwright().start()
        cls.browser = cls.playwright.chromium.launch(
            executable_path=BROWSER,
            args=["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
        )

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.playwright.stop()
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()
        cls.temp.cleanup()

    def setUp(self):
        self.errors, self.requests = [], []
        self.context = None
        self.open()

    def open(self, extra="", viewport=None):
        if self.context:
            self.context.close()
        self.context = self.browser.new_context(
            viewport=viewport or {"width": 1440, "height": 1050},
            permissions=["camera", "microphone"], accept_downloads=True,
        )
        self.context.add_init_script(INSTRUMENT + "\n" + extra)
        self.context.on("request", lambda request: self.requests.append((request.method, request.url, request.post_data)))
        self.page = self.context.new_page()
        self.page.on("pageerror", lambda error: self.errors.append(str(error)))
        self.page.goto(self.url)
        expect(self.page.locator("#app-version")).to_have_text("v2026.11.29.2 (ready)")
        expect(self.page.locator("#notice")).to_be_hidden()
        self.assertEqual(self.page.evaluate("window.captureCalls.length"), 0)

    def tearDown(self):
        try:
            self.assertEqual(self.errors, [])
            self.assertEqual(self.page.evaluate("window.policyViolations"), [])
            for method, url, data in self.requests:
                self.assertEqual(method, "GET")
                self.assertIsNone(data)
                self.assertTrue(url.startswith((self.url, "blob:", "edge:")), url)
                self.assertNotIn("PRIVATE TELEPROMPTER", url)
                self.assertNotIn("private-script.txt", url)
            self.assertEqual(self.context.cookies(), [])
            self.assertEqual(self.page.evaluate("Object.keys(localStorage).length + Object.keys(sessionStorage).length"), 0)
            self.assertEqual(self.page.evaluate("async () => (await indexedDB.databases()).length"), 0)
            self.assertEqual(self.page.evaluate("async () => (await navigator.serviceWorker.getRegistrations()).length"), 0)
        finally:
            self.context.close()

    def script(self, value=SCRIPT):
        self.page.locator("#script-editor").fill(value)
        expect(self.page.locator("#play")).to_be_enabled()

    def set_range(self, selector, value):
        self.page.locator(selector).evaluate("(node, value) => { node.value = String(value); node.dispatchEvent(new Event('input', {bubbles: true})); }", value)

    def wait_until(self, predicate, timeout=10):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self.page.evaluate(predicate):
                return
            self.page.wait_for_timeout(50)
        self.fail("Browser condition did not become true: " + predicate)

    def settings(self, format="webm", countdown="0"):
        panel = self.page.locator("details").filter(has=self.page.locator("#capture-settings"))
        if panel.get_attribute("open") is None:
            panel.locator("summary").click()
        self.page.locator("#video-format").select_option(format)
        self.page.locator("#countdown-seconds").select_option(countdown)

    def enable_camera(self):
        self.page.locator("#camera-toggle").click()
        expect(self.page.locator("#camera-status")).to_contain_text("Camera on", timeout=15000)
        expect(self.page.locator("#record")).to_be_enabled()

    def start_recording(self):
        self.page.locator("#record").click()
        expect(self.page.locator("#camera-status")).to_have_text("RECORDING", timeout=15000)
        expect(self.page.locator("#record")).to_have_text("End Video")
        expect(self.page.locator("#record")).to_be_enabled()

    def finish(self, partial=False):
        expect(self.page.locator("#record")).to_have_text("End Video")
        self.page.locator("#record").click()
        self.wait_for_take(partial)

    def wait_for_take(self, partial=False):
        expect(self.page.locator("#take-badge")).to_have_text("PARTIAL TAKE" if partial else "READY TO DOWNLOAD", timeout=20000)
        expect(self.page.locator("#camera-status")).to_have_text("Camera off")
        self.assertTrue(self.page.evaluate("window.testStreams.every(stream => stream.getTracks().every(track => track.readyState === 'ended'))"))
        self.assertIsNone(self.page.locator("#camera-preview").evaluate("video => video.srcObject"))
        self.assertGreater(self.page.locator("#take-video").evaluate("video => video.videoWidth"), 0)
        expect(self.page.locator("#take-video")).to_be_focused()
        expect(self.page.locator("#take-video")).to_be_in_viewport(ratio=.5)
        expect(self.page.locator("#record")).to_have_text("Record Video")
        self.assertIsNone(self.page.evaluate("document.fullscreenElement"))

    def download_and_play(self, extension="webm"):
        with self.page.expect_download() as pending:
            self.page.locator("#download-video").click()
        download = pending.value
        self.assertTrue(download.suggested_filename.endswith("." + extension), download.suggested_filename)
        path = self.files / download.suggested_filename
        download.save_as(path)
        data = path.read_bytes()
        self.assertGreater(len(data), 500)
        if extension == "webm":
            self.assertEqual(data[:4], b"\x1a\x45\xdf\xa3")
        else:
            self.assertIn(b"ftyp", data[:32])
        probe = self.page.evaluate("""async ({bytes, type}) => {
          const video = document.createElement("video");
          video.muted = true; video.playsInline = true;
          video.style.position = "fixed"; video.style.bottom = "0"; video.style.left = "0"; video.style.width = "160px";
          document.body.append(video);
          const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], {type}));
          try {
            await new Promise((resolve, reject) => {
              const timer = setTimeout(() => reject(new Error("Saved file did not decode")), 10000);
              video.onloadeddata = () => { clearTimeout(timer); resolve(); };
              video.onerror = () => { clearTimeout(timer); reject(new Error("Saved file is not playable")); };
              video.src = url;
            });
            await video.play();
            await new Promise(resolve => setTimeout(resolve, 350));
            const canvas = document.createElement("canvas");
            canvas.width = video.videoWidth; canvas.height = video.videoHeight;
            const context = canvas.getContext("2d");
            context.drawImage(video, 0, 0);
            return {width: video.videoWidth, height: video.videoHeight, time: video.currentTime,
              left: [...context.getImageData(Math.floor(canvas.width / 4), Math.floor(canvas.height / 2), 1, 1).data],
              right: [...context.getImageData(Math.floor(canvas.width * 3 / 4), Math.floor(canvas.height / 2), 1, 1).data]};
          } finally { video.pause(); video.remove(); URL.revokeObjectURL(url); }
        }""", {"bytes": list(data), "type": "video/" + extension})
        self.assertGreater(probe["width"], 0)
        self.assertGreater(probe["height"], 0)
        self.assertGreater(probe["time"], .1)
        return data, probe

    def test_script_import_encodings_download_and_literal_text(self):
        source = self.files / "private-script.txt"
        source.write_text("Hello caf\u00e9.\n\nRead at your own pace.", encoding="utf-8")
        self.page.locator("#script-file").set_input_files(source)
        expect(self.page.locator("#reader-text")).to_have_text(source.read_text(encoding="utf-8"))
        wide = self.files / "wide.txt"
        wide.write_bytes(b"\xff\xfe" + "UTF-16 words.\r\nA second line.".encode("utf-16-le"))
        self.page.locator("#script-file").set_input_files(wide)
        expect(self.page.locator("#script-editor")).to_have_value("UTF-16 words.\nA second line.")
        broken = self.files / "broken.txt"
        broken.write_bytes(b"\xff\x80broken")
        self.page.locator("#script-file").set_input_files(broken)
        expect(self.page.locator("#script-error")).to_contain_text("not valid UTF-8")
        expect(self.page.locator("#script-editor")).to_have_value("UTF-16 words.\nA second line.")
        wrong = self.files / "wrong.pdf"
        wrong.write_bytes(b"%PDF-1.7")
        self.page.locator("#script-file").set_input_files(wrong)
        expect(self.page.locator("#script-error")).to_contain_text(".txt or .md")
        literal = '<img src="https://example.invalid/leak"><script>window.injected = true</script>\nPRIVATE TELEPROMPTER TEST'
        self.script(literal)
        self.assertEqual(self.page.locator("#reader-text").text_content(), literal)
        self.assertEqual(self.page.locator("#reader-text img, #reader-text script").count(), 0)
        with self.page.expect_download() as pending:
            self.page.locator("#download-script").click()
        saved = self.files / "saved-script.txt"
        pending.value.save_as(saved)
        self.assertEqual(saved.read_text(encoding="utf-8"), literal)
        self.page.locator("#script-editor").fill("x" * 100001)
        expect(self.page.locator("#script-error")).to_contain_text("too long")
        self.assertEqual(len(self.page.locator("#script-editor").input_value()), 100001)
        expect(self.page.locator("#play")).to_be_disabled()
        self.assertEqual(self.page.evaluate("window.captureCalls.length"), 0)

    def test_scroll_speed_pause_mirror_fullscreen_and_mobile(self):
        self.page.locator("#sample-script").click()
        self.set_range("#speed", 80)
        self.page.locator("#play").click()
        self.page.wait_for_timeout(600)
        first = float(self.page.locator("#script-position").input_value())
        self.assertGreater(first, 0)
        self.set_range("#speed", 240)
        self.page.wait_for_timeout(600)
        second = float(self.page.locator("#script-position").input_value())
        self.assertGreater(second - first, first * 1.7)
        self.page.locator("#play").click()
        paused = self.page.locator("#script-position").input_value()
        self.page.wait_for_timeout(350)
        self.assertEqual(self.page.locator("#script-position").input_value(), paused)
        self.page.locator("#mirror-script").check()
        self.assertTrue(self.page.locator("#reader-text").evaluate("node => getComputedStyle(node).transform.startsWith('matrix(-1')"))
        self.set_range("#script-position", 500)
        self.set_range("#font-size", 60)
        self.assertAlmostEqual(float(self.page.locator("#script-position").input_value()), 500, delta=3)
        self.page.locator("#restart").click()
        expect(self.page.locator("#script-position")).to_have_value("0")
        if self.page.locator("#fullscreen").is_enabled():
            self.page.locator("#fullscreen").click()
            self.wait_until("document.fullscreenElement?.id === 'stage'")
            self.page.keyboard.press("Escape")
            self.wait_until("document.fullscreenElement === null")
        self.page.locator("#script-editor").focus()
        self.page.keyboard.type("r")
        self.assertEqual(self.page.evaluate("window.captureCalls.length"), 0)
        self.page.locator("#script-editor").blur()
        artifacts = os.environ.get("TELEPROMPTER_TEST_ARTIFACTS")
        if artifacts:
            self.page.screenshot(path=str(Path(artifacts) / "teleprompter-desktop.png"), full_page=True)
        self.open(viewport={"width": 390, "height": 844})
        self.page.locator("#sample-script").click()
        self.page.locator("#mirror-script").check()
        self.assertTrue(self.page.evaluate("document.documentElement.scrollWidth <= window.innerWidth"))
        self.page.locator("#stage").scroll_into_view_if_needed()
        if artifacts:
            self.page.screenshot(path=str(Path(artifacts) / "teleprompter-mobile.png"), full_page=True)
        self.assertEqual(self.page.locator("#mirror-script").is_checked(), True)

    def test_real_webm_recording_pause_resume_and_saved_playback(self):
        self.script()
        self.settings()
        self.enable_camera()
        self.start_recording()
        self.assertEqual(self.page.evaluate("window.captureCalls.length"), 1)
        self.page.wait_for_timeout(850)
        self.page.locator("#pause-recording").click()
        expect(self.page.locator("#camera-status")).to_have_text("RECORDING PAUSED")
        position = self.page.locator("#script-position").input_value()
        clock = self.page.locator("#record-time").text_content()
        self.page.wait_for_timeout(450)
        self.assertEqual(self.page.locator("#script-position").input_value(), position)
        self.assertEqual(self.page.locator("#record-time").text_content(), clock)
        self.page.locator("#pause-recording").click()
        expect(self.page.locator("#camera-status")).to_have_text("RECORDING")
        self.page.wait_for_timeout(850)
        self.set_range("#script-position", 1000)
        expect(self.page.locator("#camera-status")).to_have_text("RECORDING")
        expect(self.page.locator("#stage-status")).to_contain_text("still recording")
        self.finish()
        data, _ = self.download_and_play()
        self.assertIn(b"OpusHead", data)
        self.page.once("dialog", lambda dialog: dialog.accept())
        self.page.locator("#discard-take").click()
        expect(self.page.locator("#take-panel")).to_be_hidden()
        self.assertEqual(self.page.locator("#take-video").get_attribute("src"), None)

    def test_real_mp4_recording_when_supported(self):
        if not self.page.locator("#video-format option[value='mp4']").count():
            self.skipTest("This browser does not advertise MP4 encoding.")
        self.script()
        self.settings(format="mp4", countdown="3")
        if self.page.locator("#fullscreen").is_enabled():
            self.page.locator("#fullscreen").click()
            self.wait_until("document.fullscreenElement?.id === 'stage'")
        self.page.locator("#record").click()
        expect(self.page.locator("#record")).to_have_text("End Video")
        expect(self.page.locator("#countdown-overlay")).to_be_visible()
        self.assertEqual(self.page.evaluate("window.captureCalls.length"), 1)
        self.assertEqual(self.page.evaluate("window.testRecorders.length"), 0)
        expect(self.page.locator("#script-editor")).to_be_disabled()
        expect(self.page.locator("#camera-status")).to_have_text("RECORDING", timeout=15000)
        expect(self.page.locator("#play")).to_have_text("Pause script")
        self.page.wait_for_timeout(1400)
        self.finish()
        self.download_and_play("mp4")

    def test_mirroring_never_changes_saved_camera_orientation(self):
        self.open(COLORED_CAMERA, viewport={"width": 390, "height": 844})
        self.script()
        self.settings(format="auto")
        self.page.locator("#mirror-script").check()
        self.enable_camera()
        self.assertTrue(self.page.locator("#camera-preview").evaluate("node => getComputedStyle(node).transform.startsWith('matrix(-1')"))
        self.start_recording()
        self.page.wait_for_timeout(1400)
        self.finish()
        _, probe = self.download_and_play()
        self.assertEqual((probe["width"], probe["height"]), (320, 180))
        self.assertGreater(probe["left"][0], probe["left"][2] + 100)
        self.assertGreater(probe["right"][2], probe["right"][0] + 100)

    def test_permission_denial_cancellation_late_grant_and_retry(self):
        self.script()
        self.settings()
        self.page.evaluate("window.failCamera = 'NotAllowedError'")
        self.page.locator("#record").click()
        expect(self.page.locator("#notice")).to_contain_text("was not allowed")
        expect(self.page.locator("#play")).to_be_enabled()
        expect(self.page.locator("#record")).to_be_enabled()
        expect(self.page.locator("#record")).to_have_text("Record Video")
        self.page.evaluate("window.failCamera = ''; window.deferCamera = true")
        self.page.locator("#record").click()
        expect(self.page.locator("#record")).to_have_text("End Video")
        expect(self.page.locator("#camera-toggle")).to_have_text("Cancel camera request")
        self.page.evaluate("window.canceledRequest = window.resolveCameraRequest")
        self.page.locator("#record").click()
        expect(self.page.locator("#camera-status")).to_have_text("Camera off")
        expect(self.page.locator("#camera-window")).to_be_hidden()
        self.page.locator("#record").click()
        expect(self.page.locator("#camera-toggle")).to_have_text("Cancel camera request")
        self.page.evaluate("window.canceledRequest()")
        self.wait_until("window.testStreams.length === 1 && window.testStreams[0].getTracks().every(track => track.readyState === 'ended')")
        expect(self.page.locator("#record")).to_have_text("End Video")
        self.assertEqual(self.page.evaluate("window.testRecorders.length"), 0)
        self.page.evaluate("window.resolveCameraRequest()")
        expect(self.page.locator("#camera-status")).to_have_text("RECORDING", timeout=15000)
        self.page.wait_for_timeout(1300)
        self.page.keyboard.press("r")
        self.wait_for_take()

    def test_countdown_cancel_and_encoder_failure_keep_existing_take(self):
        self.settings()
        self.enable_camera()
        self.start_recording()
        self.page.wait_for_timeout(1200)
        self.finish()
        original_url = self.page.locator("#take-video").get_attribute("src")
        self.settings(countdown="3")
        self.enable_camera()
        self.page.once("dialog", lambda dialog: dialog.accept())
        self.page.locator("#record").click()
        expect(self.page.locator("#countdown-overlay")).to_be_visible()
        self.page.keyboard.press("Escape")
        expect(self.page.locator("#countdown-overlay")).to_be_hidden()
        self.assertEqual(self.page.locator("#take-video").get_attribute("src"), original_url)
        self.assertEqual(self.page.evaluate("window.testRecorders.length"), 1)
        self.page.once("dialog", lambda dialog: dialog.accept())
        self.page.locator("#record").click()
        expect(self.page.locator("#countdown-overlay")).to_be_visible()
        self.page.locator("#record").click()
        expect(self.page.locator("#countdown-overlay")).to_be_hidden()
        expect(self.page.locator("#camera-status")).to_have_text("Camera off")
        self.assertEqual(self.page.locator("#take-video").get_attribute("src"), original_url)
        self.assertEqual(self.page.evaluate("window.testRecorders.length"), 1)
        self.assertTrue(self.page.evaluate("window.testStreams.every(stream => stream.getTracks().every(track => track.readyState === 'ended'))"))
        self.settings(countdown="0")
        self.page.evaluate("window.failEncoder = true")
        self.page.once("dialog", lambda dialog: dialog.accept())
        self.page.locator("#record").click()
        expect(self.page.locator("#notice")).to_contain_text("could not start")
        expect(self.page.locator("#camera-status")).to_have_text("Camera off")
        self.assertEqual(self.page.locator("#take-video").get_attribute("src"), original_url)
        self.assertTrue(self.page.evaluate("window.testStreams.every(stream => stream.getTracks().every(track => track.readyState === 'ended'))"))

    def test_silent_capture_device_loss_and_partial_take(self):
        self.settings()
        self.enable_camera()
        self.page.locator("#use-microphone").uncheck()
        self.wait_until("window.captureCalls.length === 2 && window.testStreams.length === 2")
        expect(self.page.locator("#camera-status")).to_contain_text("Camera on")
        self.assertEqual(self.page.evaluate("window.testStreams.at(-1).getAudioTracks().length"), 0)
        self.assertTrue(self.page.evaluate("window.testStreams[0].getTracks().every(track => track.readyState === 'ended')"))
        self.start_recording()
        self.page.wait_for_timeout(1300)
        self.page.evaluate("window.testStreams.at(-1).getVideoTracks()[0].dispatchEvent(new Event('ended'))")
        self.wait_for_take(partial=True)
        expect(self.page.locator("#take-warning")).to_contain_text("disconnected")
        data, _ = self.download_and_play()
        self.assertNotIn(b"OpusHead", data)

    def test_memory_limit_stops_and_preserves_a_playable_take(self):
        self.settings()
        self.enable_camera()
        self.start_recording()
        self.page.wait_for_timeout(1200)
        self.page.evaluate("""async () => {
          const {RECORDING_LIMIT} = await import('./media.js?v=2026.11.29.2');
          const reportedFullBuffer = new Blob([], {type: 'video/webm'});
          Object.defineProperty(reportedFullBuffer, 'size', {value: RECORDING_LIMIT + 1});
          window.testRecorders.at(-1).dispatchEvent(new BlobEvent('dataavailable', {data: reportedFullBuffer}));
        }""")
        self.wait_for_take(partial=True)
        expect(self.page.locator("#take-warning")).to_contain_text("256 MB")
        self.download_and_play()

    def test_unsupported_recording_keeps_practice_available(self):
        self.open("window.MediaRecorder = undefined;")
        self.script()
        expect(self.page.locator("#capture-support")).to_contain_text("cannot record")
        expect(self.page.locator("#record")).to_be_disabled()
        self.page.locator("#play").click()
        self.page.wait_for_timeout(350)
        self.assertGreater(float(self.page.locator("#script-position").input_value()), 0)
        self.open("Object.defineProperty(navigator, 'mediaDevices', {value: undefined});")
        self.script()
        expect(self.page.locator("#camera-toggle")).to_be_disabled()
        expect(self.page.locator("#record")).to_be_disabled()
        expect(self.page.locator("#play")).to_be_enabled()


if __name__ == "__main__":
    unittest.main()
