export const RECORDING_LIMIT = 256 * 1024 * 1024;
const profiles = {
  "480": { width: 854, height: 480, bitrate: 1500000 },
  "720": { width: 1280, height: 720, bitrate: 2500000 },
  "1080": { width: 1920, height: 1080, bitrate: 5000000 },
};

function candidates(audio) {
  return audio
    ? ["video/webm;codecs=vp8,opus", "video/webm;codecs=vp9,opus", "video/webm", "video/mp4;codecs=avc1.42E01E,mp4a.40.2", "video/mp4"]
    : ["video/webm;codecs=vp8", "video/webm;codecs=vp9", "video/webm", "video/mp4;codecs=avc1.42E01E", "video/mp4"];
}

export function supportedFormats(audio = true) {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") return [];
  return ["webm", "mp4"].filter(format => candidates(audio).some(type => type.startsWith(`video/${format}`) && MediaRecorder.isTypeSupported(type)));
}

export function captureIssue() {
  if (!globalThis.isSecureContext) return "Camera recording needs HTTPS or localhost. You can still use the script reader.";
  if (!navigator.mediaDevices?.getUserMedia) return "Camera access is unavailable in this browser. You can still use the script reader.";
  return "";
}

function cameraError(error) {
  if (error.name === "NotAllowedError" || error.name === "SecurityError") return "Camera or microphone access was not allowed. Enable permission in your browser and try again. You can uncheck microphone audio to request video only.";
  if (error.name === "NotFoundError" || error.name === "OverconstrainedError") return "The selected camera or microphone is unavailable. Reconnect it, select a default device, or uncheck microphone audio.";
  if (error.name === "NotReadableError" || error.name === "AbortError") return "The camera or microphone could not start. Close other apps using the device and try again.";
  return `Camera setup failed: ${error.message || error.name}`;
}

function stopTracks(stream) {
  for (const track of stream?.getTracks() || []) {
    track.onended = null;
    track.stop();
  }
}

export class VideoCapture {
  constructor(preview) {
    this.preview = preview;
    this.stream = null;
    this.pending = false;
    this.phase = "idle";
    this.captureId = 0;
    this.session = null;
    this.disposed = false;
    this.lastElapsed = 0;
    this.profile = profiles["720"];
    this.onChange = () => {};
    this.onStarted = () => {};
    this.onTake = () => {};
    this.onError = () => {};
  }

  get ready() { return !this.pending && !!this.stream?.getVideoTracks().some(track => track.readyState === "live"); }
  get busy() { return this.phase !== "idle"; }
  get elapsed() {
    const session = this.session;
    return session ? session.elapsed + (session.startedAt === null ? 0 : performance.now() - session.startedAt) : this.lastElapsed;
  }
  get bytes() { return this.session?.bytes || 0; }
  get cameraDescription() {
    const track = this.stream?.getVideoTracks()[0];
    if (!track) return "";
    const settings = track.getSettings();
    return settings.width && settings.height ? `${settings.width} x ${settings.height}` : track.label || "Camera";
  }

  releaseCamera() {
    this.captureId += 1;
    this.pending = false;
    stopTracks(this.stream);
    this.stream = null;
    this.preview.pause();
    this.preview.srcObject = null;
  }

  async enable({ camera, microphone, audio, quality }) {
    if (this.disposed) throw new Error("This workspace has closed. Reload the app.");
    if (this.busy) throw new Error("Stop the current recording before changing capture devices.");
    const issue = captureIssue();
    if (issue) throw new Error(issue);
    const profile = profiles[quality];
    if (!profile) throw new Error("Choose a supported video quality.");
    this.releaseCamera();
    const id = this.captureId;
    this.profile = profile;
    this.pending = true;
    this.onChange();
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: profile.width }, height: { ideal: profile.height }, frameRate: { ideal: 30 },
          ...(camera ? { deviceId: { exact: camera } } : { facingMode: { ideal: "user" } }),
        },
        audio: audio ? {
          echoCancellation: true, noiseSuppression: true,
          ...(microphone ? { deviceId: { exact: microphone } } : {}),
        } : false,
      });
      if (this.disposed || id !== this.captureId) {
        stopTracks(stream);
        return false;
      }
      if (!stream.getVideoTracks().some(track => track.readyState === "live")) throw new Error("The browser did not provide a live video track.");
      if (audio && !stream.getAudioTracks().some(track => track.readyState === "live")) throw new Error("The browser did not provide the requested microphone audio.");
      this.stream = stream;
      for (const track of stream.getTracks()) {
        track.onended = () => {
          if (this.stream !== stream || id !== this.captureId) return;
          const message = `${track.kind === "audio" ? "The microphone" : "The camera"} disconnected or its permission was removed.`;
          if (this.session) this.stop(`${message} This is a partial take.`);
          else this.disable();
          this.onError(message);
        };
      }
      this.preview.srcObject = stream;
      this.preview.muted = true;
      this.onChange();
      await this.preview.play();
      if (this.disposed || id !== this.captureId) {
        stopTracks(stream);
        return false;
      }
      this.pending = false;
      this.onChange();
      return true;
    } catch (error) {
      stopTracks(stream);
      if (this.disposed || id !== this.captureId) return false;
      this.releaseCamera();
      this.onChange();
      throw new Error(cameraError(error));
    }
  }

  disable() {
    if (this.session) this.stop();
    this.releaseCamera();
    this.onChange();
  }

  start(format) {
    if (!this.ready) throw new Error("Enable a camera before recording.");
    if (this.busy) throw new Error("A recording is already in progress.");
    if (!["auto", "webm", "mp4"].includes(format)) throw new Error("Choose a supported recording format.");
    const audio = this.stream.getAudioTracks().length > 0;
    const mime = candidates(audio).find(type =>
      (format === "auto" || type.startsWith(`video/${format}`)) &&
      typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(type));
    if (!mime) throw new Error("This browser cannot record that format. Choose Automatic or a supported format.");
    let recorder;
    try {
      recorder = new MediaRecorder(this.stream, { mimeType: mime, videoBitsPerSecond: this.profile.bitrate, audioBitsPerSecond: 128000 });
    } catch (error) {
      throw new Error(`The video encoder could not start. Try another format or lower quality. ${error.message}`);
    }
    const session = {
      recorder, mime, parts: [], bytes: 0, elapsed: 0, startedAt: null, warning: "", watchdog: null,
    };
    this.session = session;
    this.lastElapsed = 0;
    this.phase = "starting";
    recorder.onstart = () => {
      if (this.session !== session || this.disposed || recorder.state !== "recording") return;
      session.startedAt = performance.now();
      this.phase = "recording";
      this.onStarted();
      this.onChange();
    };
    recorder.ondataavailable = event => {
      if (this.session !== session || this.disposed || !event.data.size) return;
      session.parts.push(event.data);
      session.bytes += event.data.size;
      if (session.bytes >= RECORDING_LIMIT && this.phase !== "stopping") {
        this.stop("Recording stopped at the 256 MB browser-memory limit. Download this take before continuing.");
      }
      this.onChange();
    };
    recorder.onerror = event => {
      if (this.session !== session || this.disposed) return;
      const message = `Recording failed: ${event.error?.message || "the browser video encoder stopped unexpectedly."}`;
      this.stop(`${message} Any available footage is a partial take; review it before relying on it.`);
      this.onError(message);
    };
    recorder.onstop = () => this.finish(session);
    try {
      recorder.start(1000);
      this.onChange();
    } catch (error) {
      recorder.onstart = recorder.ondataavailable = recorder.onerror = recorder.onstop = null;
      this.session = null;
      this.phase = "idle";
      this.releaseCamera();
      this.onChange();
      throw new Error(`Recording could not start. Try another format or lower quality. ${error.message}`);
    }
  }

  pause() {
    if (!this.session || this.phase !== "recording") throw new Error("There is no running recording to pause.");
    this.session.recorder.pause();
    this.session.elapsed = this.elapsed;
    this.session.startedAt = null;
    this.phase = "paused";
    this.onChange();
  }

  resume() {
    if (!this.session || this.phase !== "paused") throw new Error("There is no paused recording to resume.");
    this.session.recorder.resume();
    this.session.startedAt = performance.now();
    this.phase = "recording";
    this.onChange();
  }

  stop(warning = "") {
    const session = this.session;
    if (!session) return;
    if (warning) session.warning = warning;
    if (this.phase === "stopping") return;
    session.elapsed = this.elapsed;
    session.startedAt = null;
    this.phase = "stopping";
    if (session.recorder.state !== "inactive") session.recorder.stop();
    this.releaseCamera();
    session.watchdog = setTimeout(() => {
      session.warning = "The browser did not finish the recording normally. This partial take may be incomplete.";
      this.finish(session);
    }, 15000);
    this.onChange();
  }

  finish(session) {
    if (this.session !== session || this.disposed) return;
    clearTimeout(session.watchdog);
    if (this.phase !== "stopping" && !session.warning) session.warning = "The browser ended this recording unexpectedly. This may be a partial take; review it before use.";
    session.elapsed = this.elapsed;
    session.startedAt = null;
    this.lastElapsed = session.elapsed;
    this.session = null;
    this.phase = "idle";
    this.releaseCamera();
    const recorder = session.recorder;
    recorder.onstart = recorder.ondataavailable = recorder.onerror = recorder.onstop = null;
    const type = recorder.mimeType || session.parts[0]?.type || session.mime;
    const blob = new Blob(session.parts, { type });
    session.parts.length = 0;
    if (!blob.size) this.onError("No video was captured. The take may have been too short, or the encoder could not produce video. Try recording again.");
    else this.onTake({ blob, duration: session.elapsed, warning: session.warning });
    this.onChange();
  }

  dispose() {
    this.disposed = true;
    const session = this.session;
    if (session) {
      clearTimeout(session.watchdog);
      session.recorder.onstart = session.recorder.ondataavailable = session.recorder.onerror = session.recorder.onstop = null;
      if (session.recorder.state !== "inactive") session.recorder.stop();
      session.parts.length = 0;
    }
    this.session = null;
    this.phase = "idle";
    this.releaseCamera();
  }
}
