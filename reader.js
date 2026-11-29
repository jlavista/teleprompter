export const SCRIPT_LIMITS = Object.freeze({ bytes: 1024 * 1024, characters: 100000 });
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "word" }) : null;

export function validateScript(text) {
  if (text.length > SCRIPT_LIMITS.characters) throw new Error("The script is too long. Keep it below 100,000 characters; no text has been discarded from the editor.");
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(text)) throw new Error("This contains binary or unsupported control characters. Use a plain-text script.");
}

export function countWords(text) {
  if (!text.trim()) return 0;
  if (!segmenter) return text.trim().split(/\s+/u).length;
  let count = 0;
  for (const part of segmenter.segment(text)) if (part.isWordLike) count += 1;
  return Math.max(1, count);
}

export async function readScriptFile(file) {
  if (!/\.(txt|md)$/iu.test(file.name)) throw new Error("Choose a plain-text .txt or .md file. PDF and word-processing files are not supported.");
  if (!file.size) throw new Error("That text file is empty.");
  if (file.size > SCRIPT_LIMITS.bytes) throw new Error("That text file exceeds the 1 MB limit.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le"
    : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  let text;
  try { text = new TextDecoder(encoding, { fatal: true }).decode(bytes); }
  catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new Error("This file is not valid UTF-8 or BOM-marked UTF-16 text. Save it with one of those encodings and try again.");
  }
  text = text.replace(/\r\n?/gu, "\n");
  validateScript(text);
  if (!text.trim()) throw new Error("That file contains no readable script.");
  return text;
}

export function timeLabel(seconds) {
  if (!Number.isFinite(seconds)) return "--:--";
  const total = Math.max(0, Math.ceil(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const tail = `${String(minutes).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
  return hours ? `${hours}:${tail}` : tail;
}

export class Prompter {
  constructor(viewport, content, stage) {
    this.viewport = viewport;
    this.content = content;
    this.stage = stage;
    this.words = 0;
    this.speed = 140;
    this.progress = 0;
    this.playing = false;
    this.distance = 0;
    this.frame = 0;
    this.onChange = () => {};
    this.tick = now => this.advance(now);
    this.manual = () => this.pause();
    this.scrolled = () => {
      if (!this.playing && this.distance > 0) {
        this.progress = Math.min(1, Math.max(0, this.viewport.scrollTop / this.distance));
        this.onChange("position");
      }
    };
    viewport.addEventListener("wheel", this.manual, { passive: true });
    viewport.addEventListener("touchstart", this.manual, { passive: true });
    viewport.addEventListener("pointerdown", this.manual, { passive: true });
    viewport.addEventListener("scroll", this.scrolled, { passive: true });
    this.observer = new ResizeObserver(() => this.measure());
    this.observer.observe(viewport);
    this.observer.observe(content);
  }

  get duration() { return this.words * 60 / this.speed; }
  get remaining() { return this.duration * (1 - this.progress); }

  setText(text) {
    validateScript(text);
    this.pause();
    this.words = countWords(text);
    this.progress = 0;
    this.content.textContent = text;
    this.content.hidden = !this.words;
    this.viewport.scrollTop = 0;
    this.measure();
  }

  setSpeed(speed) {
    if (!Number.isFinite(speed) || speed < 40 || speed > 300) throw new Error("Choose a reading speed between 40 and 300 words per minute.");
    this.speed = speed;
    this.onChange("speed");
  }

  measure() {
    const height = this.viewport.clientHeight;
    const line = parseFloat(getComputedStyle(this.content).lineHeight);
    const guide = height * .36;
    if (Number.isFinite(line)) {
      this.content.style.paddingTop = `${Math.max(0, guide - line / 2)}px`;
      this.content.style.paddingBottom = `${Math.max(0, height - guide - line / 2)}px`;
      this.stage.style.setProperty("--guide-y", `${guide}px`);
      this.stage.style.setProperty("--guide-height", `${line}px`);
    }
    this.distance = Math.max(0, this.viewport.scrollHeight - height);
    this.viewport.scrollTop = this.distance * this.progress;
    this.onChange("layout");
  }

  play() {
    if (!this.words) throw new Error("Add a script before starting the teleprompter.");
    if (this.playing) return;
    if (this.progress >= .9999) this.progress = 0;
    this.playing = true;
    this.lastTime = performance.now();
    this.frame = requestAnimationFrame(this.tick);
    this.onChange("play");
  }

  pause() {
    if (!this.playing) return;
    this.playing = false;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    if (this.distance > 0) this.progress = Math.min(1, Math.max(0, this.viewport.scrollTop / this.distance));
    this.onChange("pause");
  }

  seek(progress) {
    if (!Number.isFinite(progress) || progress < 0 || progress > 1) throw new Error("Choose a position within the script.");
    this.pause();
    this.progress = progress;
    this.viewport.scrollTop = this.distance * progress;
    this.onChange("position");
  }

  advance(now) {
    if (!this.playing) return;
    const seconds = Math.min(.1, Math.max(0, (now - this.lastTime) / 1000));
    this.lastTime = now;
    this.progress = Math.min(1, this.progress + seconds / this.duration);
    this.viewport.scrollTop = this.distance * this.progress;
    if (this.progress >= 1) {
      this.playing = false;
      this.frame = 0;
      this.onChange("end");
      return;
    }
    this.onChange("tick");
    this.frame = requestAnimationFrame(this.tick);
  }

  destroy() {
    this.pause();
    this.observer.disconnect();
    this.viewport.removeEventListener("wheel", this.manual);
    this.viewport.removeEventListener("touchstart", this.manual);
    this.viewport.removeEventListener("pointerdown", this.manual);
    this.viewport.removeEventListener("scroll", this.scrolled);
  }
}
