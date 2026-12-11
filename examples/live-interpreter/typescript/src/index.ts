import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { Grok, type RealtimeConnection } from "@grok/sdk";
import { LANGUAGES, MODEL, PRICE_PER_MINUTE, SAMPLE_RATE, sessionSettings } from "./interpreter.ts";

const TTS_PRICE_PER_CHARACTER = 15 / 1_000_000;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { from: { type: "string", default: "en" }, to: { type: "string", default: "es-MX" } },
});
const { from, to } = values;
if (!(from in LANGUAGES) || !(to in LANGUAGES) || from === to) {
  console.error(`Usage: npm start -- [--from en] [--to es-MX] [what to say]\nLanguages: ${Object.keys(LANGUAGES).join(", ")}`);
  process.exit(1);
}
const text = positionals.join(" ") || "Hi! Could you tell me where the nearest train station is? I'm meeting a friend there at six.";

const client = new Grok();

// A session needs someone talking, so this records the text with text to speech, as raw PCM in the
// session's format, to stand in for a microphone.
console.log(`Recording "${text}" with text to speech`);
const speech = await client.voice.speak({
  text,
  language: from,
  voice_id: "rex",
  output_format: { codec: "pcm", sample_rate: SAMPLE_RATE },
});
const clip = await speech.bytes();

const connection = await connect();
connection.send({ type: "session.update", session: sessionSettings(from, to) });

const translation: Uint8Array[] = [];
let translated = "";
let stoppedAt = 0;
let firstAudioAt = 0;
let billedSeconds = 0;
let streaming = false;
let finished = false;
let failure: string | undefined;
let reported = false;
const stopStreaming = new AbortController();

const timeout = setTimeout(() => {
  failure = "No translation came back within 30 seconds.";
  stopStreaming.abort();
  connection.close();
  // A connection that never started doesn't finish closing either, so don't let one keep the script running.
  setTimeout(() => {
    reportFailure(failure!);
    process.exit(1);
  }, 3000).unref();
}, 30_000);
timeout.unref();

try {
  for await (const event of connection) {
    switch (event.type) {
      case "session.updated":
        // Wait until our settings with instructions are applied before sending audio.
        if (event.session.instructions && !streaming) {
          streaming = true;
          void streamClip(connection, stopStreaming.signal);
        }
        break;
      case "input_audio_buffer.speech_stopped":
        stoppedAt = performance.now();
        break;
      case "conversation.item.input_audio_transcription.completed":
        // grok-transcribe may send partial transcripts marked in_progress alongside completed ones.
        if (!("status" in event) || event.status === "completed") {
          console.log(`${LANGUAGES[from]}: ${event.transcript}`);
        }
        break;
      case "response.output_audio_transcript.delta":
        if (!translated) process.stdout.write(`${LANGUAGES[to]}: `);
        translated += event.delta;
        process.stdout.write(event.delta);
        break;
      case "response.output_audio.delta":
        firstAudioAt ||= performance.now();
        translation.push(Buffer.from(event.delta, "base64"));
        break;
      case "response.done":
        finished = true;
        billedSeconds = event.usage?.billable_audio_seconds ?? 0;
        break;
      case "error":
        console.error(`\n${event.error.message}`);
        break;
      default:
        break;
    }
    if (finished) break;
  }
} catch (error) {
  failure ??= error instanceof Error ? error.message : String(error);
} finally {
  clearTimeout(timeout);
  stopStreaming.abort();
  connection.close();
}

if (failure) {
  reportFailure(failure);
} else if (!finished) {
  reportFailure("The session closed before Grok said anything.");
} else if (!translation.length || !translated) {
  reportFailure("Grok's turn ended without speech.");
} else {
  await mkdir("output", { recursive: true });
  await writeFile("output/original.wav", wav(clip));
  await writeFile("output/translation.wav", wav(Buffer.concat(translation)));
  const seconds = translation.reduce((sum, part) => sum + part.length, 0) / 2 / SAMPLE_RATE;
  console.log(`\n\nGrok started speaking ${((firstAudioAt - stoppedAt) / 1000).toFixed(1)} seconds after the speaker stopped.`);
  console.log(`Saved ${seconds.toFixed(1)} seconds of it to output/translation.wav, next to output/original.wav.`);
  console.log(`Cost: $${((billedSeconds / 60) * PRICE_PER_MINUTE).toFixed(3)} for ${billedSeconds} seconds of speech to speech, and $${(text.length * TTS_PRICE_PER_CHARACTER).toFixed(4)} for the text to speech.`);
}

// Don't let a stalled close handshake keep the script running after the session is done.
setTimeout(() => process.exit(), 3000).unref();

// Opens a server-side realtime session with @grok/sdk. About one connection in ten opens and then
// never starts a session, so each try gets five seconds for session.created.
async function connect(): Promise<RealtimeConnection> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const connection = await client.voice.realtime.connect({
      model: MODEL,
      reasoning: { effort: "none" },
      timeout: 5_000,
    });
    const started = await waitForSessionCreated(connection, 5_000);
    if (started) {
      console.log(`Connected to ${connection.url}\n`);
      return connection;
    }
    connection.close();
    console.log("The session didn't start, so trying again");
  }
  console.error("Couldn't start a session in three tries.");
  process.exit(1);
}

function waitForSessionCreated(connection: RealtimeConnection, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      offCreated();
      offError();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), ms);
    const offCreated = connection.on("session.created", () => finish(true));
    const offError = connection.onError(() => finish(false));
    void connection.closed.then(() => finish(false));
  });
}

// Sends the clip the way a microphone would, 100 ms at a time in real time, then a second and a half
// of silence so server VAD can tell the speaker has stopped.
async function streamClip(connection: RealtimeConnection, signal: AbortSignal): Promise<void> {
  const chunk = (SAMPLE_RATE / 10) * 2;
  const audio = Buffer.concat([clip, Buffer.alloc(chunk * 15)]);
  for (let offset = 0; offset < audio.length && connection.isOpen && !signal.aborted; offset += chunk) {
    connection.send({
      type: "input_audio_buffer.append",
      audio: audio.subarray(offset, offset + chunk).toString("base64"),
    });
    await sleep(100, undefined, { signal }).catch(() => {});
  }
}

function reportFailure(message: string): void {
  if (reported) return;
  reported = true;
  console.error(`\n${message}`);
  process.exitCode = 1;
}

// The session sends raw 16-bit mono PCM. This header in front of it makes a WAV file that any player opens.
function wav(pcm: Uint8Array): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
