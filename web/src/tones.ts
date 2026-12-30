/** The two notes each phone key makes. */
const ROWS = [697, 770, 852, 941], COLUMNS = [1209, 1336, 1477], KEYS = "123456789*0#";
let audio: AudioContext | null = null;

/** iOS only lets sound start from a finished tap, so the first key of a visit sounds slightly late. */
export const toneReady = () => audio?.state === "running";
export const quiet = () => { void audio?.suspend().catch(() => {}); };

export async function tone(key: string): Promise<void> {
  const at = KEYS.indexOf(key);
  if (at < 0 || !("AudioContext" in window)) return;
  if (!audio) {
    // "ambient" obeys the silent switch and leaves music playing.
    const session = (navigator as { audioSession?: { type: string } }).audioSession;
    if (session) session.type = "ambient";
    audio = new AudioContext();
  }
  await audio.resume();
  const gain = audio.createGain(), now = audio.currentTime;
  gain.gain.setValueAtTime(0.06, now);
  gain.gain.setTargetAtTime(0, now + 0.12, 0.015);
  gain.connect(audio.destination);
  for (const f of [ROWS[Math.floor(at / 3)]!, COLUMNS[at % 3]!]) {
    const o = audio.createOscillator();
    o.frequency.value = f;
    o.connect(gain);
    o.start(now);
    o.stop(now + 0.25);
  }
}
