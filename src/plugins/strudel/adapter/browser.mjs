// Runs inside headless Chrome: loads the sounds, evaluates the song, renders it.
import * as S from "@strudel/web";
import { registerSoundfonts } from "@strudel/soundfonts";

const CDN = "https://strudel.b-cdn.net";

// Roughly the sound set of strudel.cc, plus all of dirt-samples.
async function loadSounds() {
  await S.samples("github:tidalcycles/dirt-samples");
  // Loaded second, so these win where names overlap (as on strudel.cc).
  await Promise.all([
    S.registerZZFXSounds(),
    registerSoundfonts(),
    S.samples(`${CDN}/piano.json`, `${CDN}/piano/`),
    S.samples(`${CDN}/vcsl.json`, `${CDN}/VCSL/`),
    S.samples(
      `${CDN}/tidal-drum-machines.json`,
      `${CDN}/tidal-drum-machines/machines/`,
    ),
    S.samples(`${CDN}/uzu-drumkit.json`, `${CDN}/uzu-drumkit/`),
    S.samples(`${CDN}/uzu-wavetables.json`, `${CDN}/uzu-wavetables/`),
    S.samples(`${CDN}/mridangam.json`, `${CDN}/mrid/`),
  ]);
  await S.aliasBank(`${CDN}/tidal-drum-machines-alias.json`);
}

// Editor-only features of strudel.cc: visuals do nothing, sliders keep their value.
function stubEditorFeatures() {
  for (const name of [
    "scope",
    "tscope",
    "fscope",
    "spectrum",
    "pianoroll",
    "punchcard",
    "wordfall",
    "spiral",
    "pitchwheel",
  ]) {
    for (const method of [name, `_${name}`]) {
      S.Pattern.prototype[method] = function () {
        return this;
      };
    }
  }
  globalThis.sliderWithID = (_id, value) => S.pure(value);
}

/** Returns the rendered WAV as base64. */
globalThis.renderSong = async (code, from, cycles, sampleRate) => {
  let evalError;
  const repl = await S.initStrudel({
    prebake: loadSounds,
    onEvalError: (e) => {
      evalError = e;
    },
  });
  stubEditorFeatures();
  const pattern = await repl.evaluate(code, false);
  if (evalError) throw evalError;
  if (!pattern) throw new Error("the script produced no pattern");

  // renderPatternAudio ends by clicking a download link: grab the blob, ignore the click.
  let blob;
  URL.createObjectURL = (b) => {
    blob = b;
    return "#";
  };
  HTMLAnchorElement.prototype.click = () => {};
  // @strudel/web 1.4.0: webaudioRepl closes its own context, so start from a fresh one.
  S.setAudioContext(new AudioContext());
  await S.renderPatternAudio(
    pattern,
    repl.scheduler.cps,
    from,
    from + cycles,
    sampleRate,
    128,
    false,
    "out",
  );

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(",")[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
};
