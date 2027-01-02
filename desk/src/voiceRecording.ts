/** Small browser-only voice capture. Transcription stays in the guest's local Whisper runtime. */
export const DESK_VOICE_MAX_BYTES = 8 * 1024 * 1024;
export const DESK_VOICE_MAX_MS = 120_000;

export type VoiceSample = "listening" | "speaking" | "silence-ended" | "no-speech" | "too-long";

/** Audio level detector; requires two loud frames to reject one-off noise spikes. */
export class SpeechSilenceDetector {
  private loudFrames = 0;
  private spoken = false;
  private lastSpeechAt = 0;
  constructor(private readonly startedAt: number) {}

  sample(level: number, now: number): VoiceSample {
    if (now - this.startedAt >= DESK_VOICE_MAX_MS) return "too-long";
    if (Number.isFinite(level) && level >= 0.02) {
      this.loudFrames += 1;
      if (this.loudFrames >= 2) this.spoken = true;
      if (this.spoken) this.lastSpeechAt = now;
    } else {
      this.loudFrames = 0;
    }
    if (!this.spoken && now - this.startedAt >= 12_000) return "no-speech";
    if (this.spoken && now - this.lastSpeechAt >= 1_000) return "silence-ended";
    return this.spoken ? "speaking" : "listening";
  }
}

function abortError(): Error {
  const error = new Error("Recording cancelled");
  error.name = "AbortError";
  return error;
}

/** Record once, then release the mic before any network request. Never stores the audio. */
export async function recordVoiceUntilSilence(signal: AbortSignal): Promise<Blob> {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined"
    || typeof AudioContext === "undefined") {
    throw new Error("Voice recording is not supported by this browser.");
  }
  if (signal.aborted) throw abortError();
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  let context: AudioContext | null = null;
  let clock: number | null = null;
  let recorder: MediaRecorder | null = null;
  let stoppedBySilence = false;
  const stopTracks = () => stream.getTracks().forEach((track) => track.stop());
  const onAbort = () => { if (recorder?.state === "recording") recorder.stop(); };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal.aborted) throw abortError();
    context = new AudioContext();
    if (context.state === "suspended") await context.resume();
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    context.createMediaStreamSource(stream).connect(analyser);
    // Keep the analyser live without playing microphone audio to speakers.
    const muted = context.createGain();
    muted.gain.value = 0;
    analyser.connect(muted);
    muted.connect(context.destination);
    const samples = new Float32Array(analyser.fftSize);
    const choices = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm", "audio/ogg;codecs=opus"];
    const format = choices.find((item) => MediaRecorder.isTypeSupported(item));
    recorder = format ? new MediaRecorder(stream, { mimeType: format }) : new MediaRecorder(stream);
    const chunks: Blob[] = [];
    const result = new Promise<Blob>((resolve, reject) => {
      recorder!.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
      recorder!.onerror = () => reject(new Error("Recording failed."));
      recorder!.onstop = () => {
        if (signal.aborted) { reject(abortError()); return; }
        if (!stoppedBySilence) { reject(new Error("No complete voice message was recorded.")); return; }
        const audio = new Blob(chunks, { type: recorder!.mimeType || format || "" });
        if (audio.size === 0) reject(new Error("Recording contained no audio."));
        else if (audio.size > DESK_VOICE_MAX_BYTES) reject(new Error("Recording is too large."));
        else if (!/^(audio\/webm|audio\/mp4|audio\/ogg|audio\/wav|audio\/mpeg)(;|$)/.test(audio.type))
          reject(new Error("This browser's audio format is not supported."));
        else resolve(audio);
      };
    });
    recorder.start(250);
    const detector = new SpeechSilenceDetector(Date.now());
    clock = window.setInterval(() => {
      if (signal.aborted || recorder?.state !== "recording") return;
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
      const level = Math.sqrt(sum / samples.length);
      const next = detector.sample(level, Date.now());
      if (next === "silence-ended") {
        stoppedBySilence = true;
        recorder.stop();
      } else if (next === "too-long" || next === "no-speech") recorder.stop();
    }, 50);
    return await result;
  } finally {
    if (clock !== null) window.clearInterval(clock);
    signal.removeEventListener("abort", onAbort);
    if (recorder?.state === "recording") recorder.stop();
    stopTracks();
    if (context) void context.close().catch(() => undefined);
  }
}
