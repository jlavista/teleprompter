import { Prompter, readScriptFile, validateScript, timeLabel } from "./reader.js?v=2026.11.30.2";
import { VideoCapture, supportedFormats, captureIssue } from "./media.js?v=2026.11.30.2";

const $ = id => document.getElementById(id);
const state = {
  disposed: false, importing: false, importId: 0, scriptValid: true, scriptDirty: false,
  scriptName: "", recordRequest: null, countdown: null, finalizing: false, sharePending: false, lastTake: null, previewCancel: null,
  message: "Add a script to begin. Camera access is optional for practice.", transientUrls: new Set(),
};
const reader = new Prompter($("reader-scroll"), $("reader-text"), $("stage"));
const capture = new VideoCapture($("camera-preview"));
const sample = "Welcome to your teleprompter.\n\nTake a breath. Look toward the camera, and speak naturally.\n\nYou can adjust the speed while you read. Make the text larger, narrow the reading area, or mirror the script for teleprompter glass.\n\nPractice first. When you are ready, press Record Video. Your camera starts automatically, and the countdown gives you a moment to get comfortable.\n\nPause the recording if you need a break. Your script pauses with it.\n\nWhen you are finished, press End Video to review and save your take. Nothing leaves your device unless you choose to share your video.";
let lastReaderUpdate = 0;
let wakeLock = null;
let wakePending = false;
let wakeWanted = false;
let wakeAttempt = 0;
let previousPhase = "idle";

function text(id, value) {
  if ($(id).textContent !== value) $(id).textContent = value;
}

function busy() { return capture.busy || !!state.recordRequest || !!state.countdown || state.finalizing || state.sharePending; }
function bytesLabel(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} B`;
}
function showError(error) {
  if (state.disposed) return;
  text("notice", typeof error === "string" ? error : error.message || "The operation failed.");
  $("notice").hidden = false;
}
function clearError() { $("notice").hidden = true; text("notice", ""); }
function status(message) { state.message = message; renderStatus(); }
function run(action) { Promise.resolve().then(action).catch(showError); }

function renderStatus() {
  let message = state.message;
  if (state.countdown) message = "Get ready. Nothing is recorded until the countdown finishes.";
  else if (capture.phase === "starting") message = "Starting the video encoder...";
  else if (capture.phase === "recording") message = reader.playing
    ? "Recording video and scrolling. Press End Video when you finish speaking."
    : reader.progress >= .9999
      ? "End of script. The camera is still recording; press End Video when you finish speaking."
      : "The script is paused, but the camera is still recording.";
  else if (capture.phase === "paused") message = "Recording is paused. Resume recording when you are ready.";
  else if (capture.phase === "stopping" || state.finalizing) message = "Preparing your take. Camera and microphone are off.";
  else if (state.recordRequest) message = "Getting your camera ready. Allow camera access to record, or press End Video to cancel.";
  else if (capture.pending) message = "Opening your camera. You can cancel this request.";
  else if (reader.playing) message = capture.ready ? "Practice mode. Camera preview is on, but nothing is being recorded." : "Practice mode. Camera and microphone are off.";
  text("stage-status", message);
}

function renderCounters() {
  text("record-time", timeLabel(Math.floor(capture.elapsed / 1000)));
  text("record-size", capture.busy ? capture.bytes ? `${bytesLabel(capture.bytes)} / 256 MB` : "Buffering video..." : "");
}

function renderControls() {
  if (state.disposed) return;
  const locked = busy();
  const recording = capture.busy || !!state.recordRequest || !!state.countdown;
  const finishing = capture.phase === "stopping" || state.finalizing;
  const scriptLocked = locked || state.importing;
  for (const id of ["choose-script", "script-file", "script-editor", "sample-script"]) $(id).disabled = scriptLocked;
  $("clear-script").disabled = scriptLocked || !$("script-editor").value;
  $("download-script").disabled = state.importing || !$("script-editor").value.trim();
  $("play").disabled = !reader.words || !state.scriptValid || state.importing || !!state.recordRequest || !!state.countdown || state.finalizing || ["starting", "stopping"].includes(capture.phase);
  text("play", reader.playing ? "Pause script" : "Play script");
  $("restart").disabled = !reader.words || !!state.recordRequest || !!state.countdown || state.finalizing;
  $("script-position").disabled = !reader.words || !!state.recordRequest || !!state.countdown || state.finalizing;
  $("camera-toggle").disabled = !!captureIssue() || state.finalizing || state.sharePending || !!state.countdown || capture.phase === "stopping";
  text("camera-toggle", capture.pending ? "Cancel camera request" : capture.stream ? capture.busy ? "Stop & turn camera off" : "Turn camera off" : "Preview camera");
  $("capture-settings").disabled = locked || capture.pending;
  $("microphone-device").disabled = locked || capture.pending || !$("use-microphone").checked;
  $("record").disabled = finishing || state.sharePending || (!recording && (capture.pending || !state.scriptValid || state.importing || !!captureIssue() || !supportedFormats($("use-microphone").checked).length));
  text("record", finishing ? "Preparing video..." : recording ? "End Video" : "Record Video");
  $("pause-recording").disabled = !["recording", "paused"].includes(capture.phase);
  text("pause-recording", capture.phase === "paused" ? "Resume recording" : "Pause recording");
  $("discard-take").disabled = locked;
  $("take-panel").hidden = !state.lastTake || recording;
  $("share-video").hidden = !state.lastTake?.shareable;
  $("share-video").disabled = locked || !state.lastTake;
  text("share-video", state.sharePending ? "Opening save options..." : "Save / Share video");
  for (const id of ["download-video", "open-video"]) {
    $(id).setAttribute("aria-disabled", String(locked || !state.lastTake));
    $(id).tabIndex = locked || !state.lastTake ? -1 : 0;
  }
  $("camera-window").hidden = !capture.stream || !$("show-preview").checked;
  $("camera-preview").classList.toggle("selfie", $("mirror-preview").checked);
  $("countdown-overlay").hidden = !state.countdown;
  text("camera-status", capture.phase === "recording" ? "RECORDING" : capture.phase === "paused" ? "RECORDING PAUSED"
    : capture.pending ? "Opening camera..." : capture.ready ? `Camera on / ${capture.cameraDescription}` : "Camera off");
  $("capture-dot").className = `capture-dot${capture.phase === "recording" ? " recording" : capture.phase === "paused" ? " paused" : capture.ready ? " on" : ""}`;
  renderCounters();
  renderStatus();
  updateWakeLock();
}

function renderReader() {
  const words = reader.words.toLocaleString();
  text("script-meta", state.scriptValid ? `${state.scriptName ? `${state.scriptName} / ` : ""}${words} ${reader.words === 1 ? "word" : "words"} / approximately ${timeLabel(reader.duration)} at this speed`
    : `${$("script-editor").value.length.toLocaleString()} characters / script needs attention`);
  text("speed-value", `${reader.speed} words/min`);
  text("reading-time", `${timeLabel(reader.remaining)} remaining`);
  if (document.activeElement !== $("script-position")) $("script-position").value = String(Math.round(reader.progress * 1000));
  $("reader-empty").hidden = !!reader.words;
  $("reader-empty").querySelector("p").textContent = state.scriptValid ? "Choose a text file, paste your script, or try the sample." : "The script cannot be displayed. Check the message in the editor.";
  $("reading-guide").hidden = !$("show-guide").checked || !reader.words;
}

reader.onChange = reason => {
  if (state.disposed) return;
  if (reason === "tick" && performance.now() - lastReaderUpdate < 100) return;
  lastReaderUpdate = performance.now();
  renderReader();
  if (reason !== "tick") {
    if (reason === "end") state.message = capture.ready ? "End of script. Camera preview is still on." : "End of script. Play again or record a take.";
    renderControls();
  }
};

function clearTake() {
  state.previewCancel?.();
  state.previewCancel = null;
  if (state.lastTake) URL.revokeObjectURL(state.lastTake.url);
  $("take-video").pause();
  $("take-video").removeAttribute("src");
  $("take-video").load();
  $("download-video").removeAttribute("href");
  $("download-video").removeAttribute("download");
  $("open-video").removeAttribute("href");
  text("save-status", "");
  text("save-error", "");
  $("save-error").hidden = true;
  state.lastTake = null;
  $("take-panel").hidden = true;
}

function previewTake(video) {
  return new Promise(resolve => {
    let timer;
    const finish = warning => {
      clearTimeout(timer);
      video.removeEventListener("loadeddata", ready);
      video.removeEventListener("error", failed);
      state.previewCancel = null;
      resolve(warning);
    };
    const ready = () => finish(video.videoWidth && video.videoHeight ? "" : "The captured file contains no decodable video frames. Try a longer take; the captured data is available for recovery.");
    const failed = () => finish("This browser could not preview the captured file. It may be incomplete or use an unsupported codec. Download the captured data for manual review, or try another format.");
    state.previewCancel = () => finish("Preview canceled.");
    video.addEventListener("loadeddata", ready);
    video.addEventListener("error", failed);
    timer = setTimeout(() => finish("The video preview did not load. Download the captured data for manual review, or try another format."), 15000);
    video.load();
  });
}

async function receiveTake(result) {
  if (state.disposed) return;
  reader.pause();
  state.finalizing = true;
  clearTake();
  const mime = result.blob.type.split(";")[0].trim().toLowerCase();
  const extension = mime.includes("webm") ? "webm" : mime.includes("mp4") ? "mp4" : mime.includes("matroska") ? "mkv" : "bin";
  const filename = `teleprompter-${new Date().toISOString().slice(0, 19).replace(/[T:]/gu, "-")}.${extension}`;
  const file = new File([result.blob], filename, { type: mime || "application/octet-stream" });
  const take = {
    ...result, file, filename, url: URL.createObjectURL(file), downloadRequested: false, shareable: canShareFile(file),
  };
  state.lastTake = take;
  $("take-video").src = take.url;
  $("download-video").href = take.url;
  $("download-video").download = take.filename;
  $("open-video").href = take.url;
  text("save-help", take.shareable
    ? "On iPhone and iPad, Download video and Save / Share video open the same save sheet. Choose Save Video (Photos) or Save to Files if offered. Other devices can also download directly."
    : "Download video saves a file, not directly to Photos. If downloading does not work, use Open video and the player's save/share controls. For iPhone, MP4 works best; open this tool in Safari if needed.");
  text("download-video", "Download video");
  text("take-badge", "PREPARING");
  $("take-badge").classList.remove("warning");
  text("take-warning", result.warning);
  $("take-warning").hidden = !result.warning;
  text("take-meta", `${timeLabel(result.duration / 1000)} recorded / ${bytesLabel(result.blob.size)} / ${extension.toUpperCase()}`);
  renderControls();
  try {
    const previewWarning = await previewTake($("take-video"));
    if (state.disposed || state.lastTake !== take) return;
    const warnings = [result.warning, extension === "bin" ? "The browser reported an unrecognized video container." : "", previewWarning].filter(Boolean);
    text("take-warning", warnings.join(" "));
    $("take-warning").hidden = !warnings.length;
    text("take-badge", previewWarning ? "PREVIEW UNAVAILABLE" : result.warning ? "PARTIAL TAKE" : "READY TO DOWNLOAD");
    $("take-badge").classList.toggle("warning", !!warnings.length);
    if (previewWarning) text("download-video", "Download captured data");
    status(warnings.length ? "The take needs review. Read the notice below before using the captured file." : "Your take is ready. Camera and microphone are off. Review and save the video.");
  } finally {
    state.finalizing = false;
    if (!state.disposed) renderControls();
  }
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
  } catch (error) {
    showError(`Your video is ready, but full screen could not close automatically. Exit full screen to review it. ${error.message}`);
    return;
  }
  if (state.disposed || state.lastTake !== take || busy()) return;
  $("take-panel").scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  $("take-video").focus({ preventScroll: true });
}

function canShareFile(file) {
  return typeof navigator.share === "function" && typeof navigator.canShare === "function" && navigator.canShare({ files: [file] });
}

function downloadUsesShareSheet(take) {
  // Desktop-mode iPadOS identifies as a Mac, but still reports a touchscreen.
  return take.shareable && (/iPhone|iPad|iPod/u.test(navigator.userAgent)
    || (/Macintosh/u.test(navigator.userAgent) && navigator.maxTouchPoints > 1));
}

function showSaveError(message) {
  text("save-error", message);
  $("save-error").hidden = false;
}

async function shareVideo() {
  const take = state.lastTake;
  if (!take || busy()) {
    showSaveError("Wait until the video and any current save operation are ready.");
    return;
  }
  $("save-error").hidden = true;
  text("save-status", "");
  try {
    if (!canShareFile(take.file)) throw new Error("This browser cannot share this file.");
    state.sharePending = true;
    $("take-video").pause();
    renderControls();
    text("save-status", "Choose a save location or sharing app. Keep this tab open until it finishes.");
    await navigator.share({ files: [take.file] });
    if (state.disposed || state.lastTake !== take) return;
    take.downloadRequested = true;
    text("save-status", "Save/share requested. Check the chosen location or app before discarding this video.");
  } catch (error) {
    if (state.disposed || state.lastTake !== take) return;
    if (error.name === "AbortError") {
      text("save-status", "Sharing was canceled or no sharing app was available. Your video is still here.");
    } else {
      text("save-status", downloadUsesShareSheet(take)
        ? "Your video is still here. Try Open video and use the player's save/share controls."
        : "Your video is still here. Try Download video or Open video instead.");
      showSaveError(`Could not save/share the video. ${error.message}`);
    }
  } finally {
    state.sharePending = false;
    if (!state.disposed) renderControls();
  }
}

capture.onChange = () => {
  if (state.disposed) return;
  if (previousPhase !== capture.phase && ["paused", "stopping", "idle"].includes(capture.phase)) reader.pause();
  previousPhase = capture.phase;
  renderControls();
};
capture.onStarted = () => {
  if (state.disposed) return;
  clearTake();
  if ($("start-from-top").checked) reader.seek(0);
  if (reader.words && !document.hidden) reader.play();
};
capture.onTake = result => { receiveTake(result).catch(showError); };
capture.onError = error => {
  if (state.countdown) cancelCountdown();
  showError(error);
  renderControls();
};

function replaceScriptAllowed() {
  return !state.scriptDirty || !$("script-editor").value.trim() || window.confirm("Replace your current script? Download your edits first if you want to keep them.");
}

function applyScript(value, name = "") {
  validateScript(value);
  state.scriptValid = true;
  state.scriptDirty = false;
  state.scriptName = name;
  $("script-editor").value = value;
  $("script-error").hidden = true;
  reader.setText(value);
  status("Script ready. Set your pace, practice, or press Record Video.");
  renderControls();
}

async function importScript(files) {
  if (busy()) throw new Error("Finish the current recording, countdown, or save operation before replacing the script.");
  if (files.length !== 1) throw new Error("Choose one text file at a time.");
  const id = ++state.importId;
  state.importing = true;
  $("script-error").hidden = true;
  renderControls();
  try {
    const value = await readScriptFile(files[0]);
    if (state.disposed || id !== state.importId) return;
    if (!replaceScriptAllowed()) { status("Script unchanged."); return; }
    applyScript(value, files[0].name);
  } catch (error) {
    if (state.disposed || id !== state.importId) return;
    text("script-error", error.message);
    $("script-error").hidden = false;
  } finally {
    if (id === state.importId) {
      state.importing = false;
      renderControls();
    }
  }
}

function editScript() {
  state.importId += 1;
  state.scriptDirty = true;
  state.scriptName = "";
  try {
    validateScript($("script-editor").value);
    state.scriptValid = true;
    $("script-error").hidden = true;
    reader.setText($("script-editor").value.replace(/\r\n?/gu, "\n"));
    status("Script updated. Press Play to practice.");
  } catch (error) {
    state.scriptValid = false;
    reader.setText("");
    text("script-error", error.message);
    $("script-error").hidden = false;
  }
  renderReader();
  renderControls();
}

function saveScript() {
  if (!$("script-editor").value.trim()) throw new Error("Add text before downloading the script.");
  const url = URL.createObjectURL(new Blob([$("script-editor").value], { type: "text/plain;charset=utf-8" }));
  state.transientUrls.add(url);
  const link = document.createElement("a");
  link.href = url;
  link.download = "teleprompter-script.txt";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => { URL.revokeObjectURL(url); state.transientUrls.delete(url); }, 60000);
  state.scriptDirty = false;
  status("Text download requested. Wait for your browser to finish saving it.");
}

function refreshFormats() {
  const previous = $("video-format").value;
  const formats = supportedFormats($("use-microphone").checked);
  const options = [new Option("Automatic (MP4 when supported)", "auto"), ...formats.map(format => new Option(`${format === "webm" ? "WebM" : "MP4"} (.${format})`, format))];
  $("video-format").replaceChildren(...options);
  $("video-format").value = previous === "auto" || formats.includes(previous) ? previous : "auto";
  text("capture-support", captureIssue() || (formats.length
    ? "Record Video enables your camera automatically. Use Preview camera to check your framing first."
    : "This browser cannot record supported video formats. You can still practice with the teleprompter."));
}

async function refreshDevices() {
  if (!navigator.mediaDevices?.enumerateDevices || !capture.ready) return;
  const stream = capture.stream;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    if (state.disposed || capture.stream !== stream) return;
    for (const [id, kind, label] of [["camera-device", "videoinput", "Camera"], ["microphone-device", "audioinput", "Microphone"]]) {
      const select = $(id);
      const selected = select.value;
      const options = [new Option(label === "Camera" ? "Default / front camera" : "Default microphone", "")];
      let number = 0;
      for (const device of devices.filter(item => item.kind === kind && item.deviceId)) {
        options.push(new Option(device.label || `${label} ${++number}`, device.deviceId));
      }
      select.replaceChildren(...options);
      select.value = options.some(option => option.value === selected) ? selected : "";
    }
    text("device-help", "Changing a device, microphone, or quality restarts the preview. Capture settings are locked while recording.");
  } catch (error) {
    if (state.disposed || capture.stream !== stream) return;
    text("device-help", `The device list could not be read. The current camera can still be used. ${error.message}`);
  }
}

async function enableCamera() {
  clearError();
  $("take-video").pause();
  const ready = await capture.enable({
    camera: $("camera-device").value, microphone: $("microphone-device").value,
    audio: $("use-microphone").checked, quality: $("video-quality").value,
  });
  if (ready) {
    status(`Camera preview is on. ${$("use-microphone").checked ? "Microphone audio is enabled." : "Microphone audio is off."} Nothing is recorded until you press Record Video.`);
    await refreshDevices();
  }
  return ready && capture.ready;
}

function toggleCamera() {
  clearError();
  if (capture.pending || capture.stream) {
    const pending = capture.pending;
    state.recordRequest = null;
    capture.disable();
    status(pending ? "Camera request canceled. Any late camera permission will be released." : "Camera and microphone are off.");
  } else return enableCamera();
}

async function startRecording() {
  if (busy()) throw new Error("Finish the current recording, countdown, or save operation first.");
  if (state.importing) throw new Error("Wait for the script to finish loading.");
  if (!state.scriptValid) throw new Error("Fix the script error before recording.");
  const issue = captureIssue();
  if (issue) throw new Error(issue);
  if (!supportedFormats($("use-microphone").checked).length) throw new Error("This browser cannot record supported video formats. You can still practice with the teleprompter.");
  if (state.lastTake && !window.confirm("Start a new take? The current video will be removed from this tab when recording starts. Save it first if you want to keep it.")) return;
  clearError();
  $("take-video").pause();
  reader.pause();
  const seconds = Number($("countdown-seconds").value);
  if (![0, 3, 5, 10].includes(seconds)) throw new Error("Choose an available countdown.");
  const request = {};
  state.recordRequest = request;
  renderControls();
  try {
    if (!capture.ready && !await enableCamera()) return;
    if (state.disposed || state.recordRequest !== request) return;
    if (!seconds) { capture.start($("video-format").value); return; }
    const countdown = { deadline: performance.now() + seconds * 1000, timer: null };
    state.countdown = countdown;
    text("countdown-number", String(seconds));
    countdown.timer = setInterval(() => {
      if (state.countdown !== countdown || state.disposed) return;
      const remaining = Math.ceil((countdown.deadline - performance.now()) / 1000);
      text("countdown-number", String(Math.max(0, remaining)));
      if (remaining <= 0) {
        clearInterval(countdown.timer);
        state.countdown = null;
        run(() => capture.start($("video-format").value));
        renderControls();
      }
    }, 100);
  } finally {
    if (state.recordRequest === request) state.recordRequest = null;
    renderControls();
  }
}

function endRecording() {
  const pending = !!state.recordRequest;
  state.recordRequest = null;
  reader.pause();
  cancelCountdown();
  if (capture.busy) capture.stop();
  else {
    capture.disable();
    status(pending ? "Recording request canceled. Any late camera access will be released." : "Recording canceled. Camera and microphone are off.");
  }
  renderControls();
}

function toggleRecording() {
  clearError();
  if (state.recordRequest || state.countdown || capture.busy) endRecording();
  else return startRecording();
}

function cancelCountdown() {
  if (!state.countdown) return;
  clearInterval(state.countdown.timer);
  state.countdown = null;
  status(capture.ready ? "Recording canceled. Camera preview is still on; nothing was recorded." : "Recording canceled. Camera and microphone are off.");
  renderControls();
}

function pauseRecording() {
  clearError();
  if (capture.phase === "paused") {
    capture.resume();
    if (reader.words && !document.hidden) reader.play();
  } else {
    capture.pause();
    reader.pause();
  }
}

function toggleReader() {
  clearError();
  if (reader.playing) reader.pause();
  else reader.play();
}

async function toggleFullscreen() {
  clearError();
  if (document.fullscreenElement) await document.exitFullscreen();
  else {
    if (!document.fullscreenEnabled || !$("stage").requestFullscreen) throw new Error("Fullscreen is not available in this browser. Use the normal reader or your browser's fullscreen mode.");
    await $("stage").requestFullscreen();
  }
}

async function updateWakeLock() {
  const wanted = !state.disposed && $("keep-awake").checked && !document.hidden && (reader.playing || capture.busy || !!state.recordRequest || !!state.countdown);
  if (wanted === wakeWanted) return;
  wakeWanted = wanted;
  const attempt = ++wakeAttempt;
  if (!wanted) {
    const lock = wakeLock;
    wakeLock = null;
    if (navigator.wakeLock?.request) text("wake-status", "Screen wake lock is inactive.");
    if (lock && !lock.released) {
      try { await lock.release(); }
      catch (error) { text("wake-status", `Screen lock could not be released: ${error.message}`); }
    }
    return;
  }
  if (!navigator.wakeLock?.request) { text("wake-status", "Screen wake lock is not supported. Check your device's sleep settings."); return; }
  if (wakePending) return;
  wakePending = true;
  try {
    const lock = await navigator.wakeLock.request("screen");
    if (attempt !== wakeAttempt || !wakeWanted || state.disposed) {
      await lock.release();
      return;
    }
    wakeLock = lock;
    text("wake-status", "Screen wake lock is active.");
    lock.addEventListener("release", () => {
      if (wakeLock === lock) {
        wakeLock = null;
        text("wake-status", "Screen wake lock was released. Check device sleep settings if needed.");
      }
    });
  } catch (error) {
    text("wake-status", `Screen sleep could not be prevented. Keep the device awake manually. ${error.message}`);
  } finally {
    wakePending = false;
    if (wakeWanted && attempt !== wakeAttempt && !state.disposed) {
      wakeWanted = false;
      updateWakeLock();
    }
  }
}

function applyReadingSettings() {
  $("stage").style.setProperty("--reader-size", `${$("font-size").value}px`);
  $("stage").style.setProperty("--reader-leading", String(Number($("line-spacing").value) / 10));
  $("stage").style.setProperty("--reader-width", `${$("reading-width").value}%`);
  $("stage").dataset.theme = $("reader-theme").value;
  $("reader-text").classList.toggle("mirrored", $("mirror-script").checked);
  text("font-size-value", `${$("font-size").value} px`);
  text("line-spacing-value", (Number($("line-spacing").value) / 10).toFixed(1));
  text("reading-width-value", `${$("reading-width").value}%`);
  reader.measure();
  renderControls();
}

$("choose-script").addEventListener("click", () => $("script-file").click());
$("script-file").addEventListener("change", event => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  if (files.length) run(() => importScript(files));
});
$("script-editor").addEventListener("input", editScript);
$("sample-script").addEventListener("click", () => { if (replaceScriptAllowed()) applyScript(sample); });
$("clear-script").addEventListener("click", () => {
  if (!replaceScriptAllowed()) return;
  applyScript("");
  status("Script cleared. Recordings are kept until you discard them.");
});
$("download-script").addEventListener("click", () => run(saveScript));
for (const eventName of ["dragenter", "dragover"]) document.addEventListener(eventName, event => {
  if (event.dataTransfer?.types.includes("Files")) { event.preventDefault(); $("script-panel").classList.add("drag-over"); }
});
document.addEventListener("dragleave", event => { if (!event.relatedTarget) $("script-panel").classList.remove("drag-over"); });
document.addEventListener("drop", event => {
  $("script-panel").classList.remove("drag-over");
  if (!event.dataTransfer?.files.length) return;
  event.preventDefault();
  run(() => importScript(Array.from(event.dataTransfer.files)));
});
for (const id of ["font-size", "line-spacing", "reading-width", "reader-theme", "mirror-script", "show-guide"]) $(id).addEventListener("input", applyReadingSettings);
$("speed").addEventListener("input", () => run(() => reader.setSpeed(Number($("speed").value))));
$("script-position").addEventListener("input", () => reader.seek(Number($("script-position").value) / 1000));
$("script-position").addEventListener("blur", renderReader);
$("play").addEventListener("click", () => run(() => { toggleReader(); $("reader-scroll").focus({ preventScroll: true }); }));
$("restart").addEventListener("click", () => reader.seek(0));
$("camera-toggle").addEventListener("click", () => run(toggleCamera));
$("record").addEventListener("click", () => run(toggleRecording));
$("pause-recording").addEventListener("click", () => run(pauseRecording));
$("cancel-countdown").addEventListener("click", cancelCountdown);
$("fullscreen").addEventListener("click", () => run(toggleFullscreen));
for (const id of ["camera-device", "microphone-device", "use-microphone", "video-quality"]) $(id).addEventListener("change", () => {
  refreshFormats();
  renderControls();
  if (capture.ready) run(enableCamera);
});
for (const id of ["show-preview", "mirror-preview"]) $(id).addEventListener("change", renderControls);
$("keep-awake").addEventListener("change", updateWakeLock);
$("share-video").addEventListener("click", shareVideo);
$("download-video").addEventListener("click", event => {
  if (!state.lastTake || busy()) { event.preventDefault(); return; }
  if (downloadUsesShareSheet(state.lastTake)) {
    event.preventDefault();
    shareVideo();
    return;
  }
  $("save-error").hidden = true;
  state.lastTake.downloadRequested = true;
  text("save-status", "Download requested. Check Files / Downloads on iPhone. Keep this tab open until saving finishes.");
  status("Video download requested. Keep this tab open until your browser finishes saving it.");
});
$("open-video").addEventListener("click", event => {
  if (!state.lastTake || busy()) { event.preventDefault(); return; }
  $("save-error").hidden = true;
  text("save-status", "Opening the video in a new tab. Use its save/share controls, and keep this original tab open until the video is saved.");
});
$("discard-take").addEventListener("click", () => {
  if (state.lastTake && window.confirm("Discard this take from the browser? Save it first if you want to keep it.")) {
    clearTake();
    status("Take discarded. Press Record Video when you are ready for another recording.");
    renderControls();
  }
});
document.addEventListener("fullscreenchange", () => {
  $("fullscreen").setAttribute("aria-pressed", String(!!document.fullscreenElement));
  text("fullscreen", document.fullscreenElement ? "Exit full screen" : "Full screen");
  reader.measure();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    reader.pause();
    if (state.recordRequest) endRecording();
    if (state.countdown) cancelCountdown();
    status(capture.busy ? "The script paused while the tab was hidden. Recording continues until you stop it." : "The script paused while this tab was hidden.");
  }
  updateWakeLock();
});
document.addEventListener("keydown", event => {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const key = event.key.toLowerCase();
  if (key === "escape") {
    reader.pause();
    if (state.recordRequest) endRecording();
    else cancelCountdown();
    run(() => { if (document.fullscreenElement) return document.exitFullscreen(); });
    return;
  }
  if (event.target.closest("input, textarea, select, video, [contenteditable='true']") || (key === " " && event.target.closest("button, a"))) return;
  if (![" ", "r", "m", "f", "arrowup", "arrowdown", "home", "escape"].includes(key)) return;
  if (event.repeat && !["arrowup", "arrowdown"].includes(key)) return;
  event.preventDefault();
  if (key === " ") { if (!$("play").disabled) run(toggleReader); }
  else if (key === "r") {
    if (!$("record").disabled) run(toggleRecording);
  } else if (key === "m") {
    $("mirror-script").checked = !$("mirror-script").checked;
    applyReadingSettings();
  } else if (key === "f") run(toggleFullscreen);
  else if (key === "home") reader.seek(0);
  else {
    const speed = Math.min(300, Math.max(40, reader.speed + (key === "arrowup" ? 5 : -5)));
    $("speed").value = String(speed);
    reader.setSpeed(speed);
  }
});

const counters = setInterval(renderCounters, 200);
window.addEventListener("beforeunload", event => {
  if (busy() || state.scriptDirty || (state.lastTake && !state.lastTake.downloadRequested)) {
    event.preventDefault();
    event.returnValue = "";
  }
});
window.addEventListener("pagehide", () => {
  state.disposed = true;
  state.recordRequest = null;
  state.importId += 1;
  clearInterval(counters);
  if (state.countdown) clearInterval(state.countdown.timer);
  state.countdown = null;
  state.previewCancel?.();
  capture.dispose();
  reader.destroy();
  clearTake();
  for (const url of state.transientUrls) URL.revokeObjectURL(url);
  state.transientUrls.clear();
  $("script-editor").value = "";
  $("reader-text").textContent = "";
  updateWakeLock();
});
window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });

for (const id of ["font-size", "line-spacing", "reading-width", "reader-theme", "show-guide", "mirror-script", "show-preview", "mirror-preview", "speed"]) $(id).disabled = false;
$("fullscreen").disabled = !document.fullscreenEnabled;
$("keep-awake").disabled = !navigator.wakeLock?.request;
if ($("keep-awake").disabled) {
  $("keep-awake").checked = false;
  text("wake-status", "Screen wake lock is not supported. Check your device's sleep settings.");
}
if (matchMedia("(max-width: 760px)").matches) for (const panel of document.querySelectorAll(".sidebar details")) panel.open = false;
refreshFormats();
applyReadingSettings();
renderReader();
renderControls();
text("app-version", "v2026.11.30.2 (ready)");
