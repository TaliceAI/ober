/**
 * Skill guide injected when the Strudel plugin is enabled so less capable
 * models can write valid, musical Strudel scripts reliably on the first try.
 */
export const STRUDEL_SKILL = `### Skill: Strudel Music Generation

Write a \`.strudel\` file with \`write_file\`, then render it to WAV with \`strudel_render\`.

#### Rules (follow every time)
1. **Always set tempo first**: \`setcpm(BPM / 4)\` (1 cycle = 1 bar of 4/4). Example: 120 BPM → \`setcpm(120/4)\`. Duration in seconds = \`cycles * (60 / cpm)\`.
   - At 120 BPM (\`cpm = 30\`): 1 cycle = 2s, 8 cycles = 16s, 15 cycles = 30s, 30 cycles = 60s.
2. **Start every playable layer with \`$:\`** (do NOT use \`stack()\` as the top-level unless you wrap everything in one \`$:\`).
3. **Use only valid built-in sounds/banks**:
   - Drums: \`s("bd cp hh oh sd cr").bank("RolandTR909")\` or \`"RolandTR808"\`
   - Synths: \`"sawtooth"\`, \`"triangle"\`, \`"square"\`, \`"sine"\`, \`"supersaw"\`
   - Keys/Instruments (soundfonts/samples): \`"piano"\`, \`"gm_epiano1"\`, \`"gm_synth_bass_1"\`, \`"gm_pad_warm"\`, \`"gm_strings"\`, \`"crackle"\`
4. **Control song length with \`cycles\`** matching the video duration, and use \`.mask("<0!4 1!8 ...>")\` to arrange intro, groove, break, drop, and outro sections cleanly.
5. **Keep levels balanced to avoid clipping**:
   - Drums: \`.gain(0.45)\` to \`0.85\`
   - Bass/synths/chords: \`.gain(0.25)\` to \`0.55\`
   - Use \`.orbit(1)\` for kick, \`.orbit(2)\` for pads/chords, \`.orbit(3)\` for bass, \`.orbit(4)\` for hats/perc. Use \`.duckorbit("2:3").duckdepth(0.6)\` on the kick for subtle sidechain pump.
6. **Always end with valid JS expressions** — no Markdown fences, no prose inside the \`.strudel\` file. Comment lines start with \`//\`.
7. **Always verify output** with \`probe_media\` (if FFmpeg is enabled) to confirm exact duration, sample rate, and audio stream.

#### Mini-template (copy & adapt)
\`\`\`js
// 120 BPM = 30 cpm (1 cycle = 2 seconds; 16 cycles = 32 seconds)
setcpm(120 / 4)

// Drums
$: s("bd*4").bank("RolandTR909").gain(0.75).duckorbit("2:3").duckdepth(0.5).orbit(1)
$: s("~ cp ~ cp").bank("RolandTR909").mask("<0!4 1!12>").room(0.2).gain(0.35).orbit(4)
$: s("hh*8").bank("RolandTR909").gain("[0.12 0.06]*4").orbit(4)

// Bass
$: note("<c2 c2 ab1 g1>").struct("x ~ x ~ ~ x ~ x")
  .s("sawtooth").lpf(500).lpq(3).decay(0.18).sustain(0.25).release(0.05)
  .gain(0.4).orbit(3)

// Chords
$: chord("<Cm7 Fm7 Abmaj7 G7>/2").voicing()
  .s("gm_epiano1").lpf(1800).room(0.35).gain(0.3).orbit(2)
\`\`\`

#### Common mistakes to avoid
- Do NOT forget \`setcpm(...)\` — without it the tempo defaults to 0.5 cps (120 BPM) and duration math is easy to get wrong.
- Do NOT write \`note("c4").sound("piano").lpf(sine)\` without \`.range(min, max)\` on \`sine\` (it outputs 0–1 Hz otherwise!). Always write \`.lpf(sine.range(300, 1800).slow(4))\`.
- Do NOT use \`slider()\` or editor visuals (they are no-ops in headless rendering).
- Do NOT put the output WAV path outside the project folder; use e.g. \`audio/music.wav\`.
- Optional warm/lo-fi mastering: if FFmpeg is enabled, you can run \`ffmpeg_render\` with \`-af "highpass=f=30,acompressor=threshold=-20dB:ratio=3:attack=8:release=90:makeup=1.6,volume=5dB,asoftclip=type=tanh,lowpass=f=12500,alimiter=limit=0.89:level=false"\` on the rendered WAV.`;
