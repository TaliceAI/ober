#!/usr/bin/env node
// OBER Strudel render adapter: renders a .strudel script to a WAV file using headless Chrome.
import { existsSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";
import puppeteer from "puppeteer-core";

const USAGE =
  "usage: node render.mjs <song.strudel> [out.wav] [--cycles 8] [--from 0] [--rate 48000] [--chrome <path>] [--verbose]";
const fail = (msg) => {
  console.error(msg);
  process.exit(2);
};

function findDefaultChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const candidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

let args;
try {
  args = parseArgs({
    allowPositionals: true,
    options: {
      cycles: { type: "string", default: "8" },
      from: { type: "string", default: "0" },
      rate: { type: "string", default: "48000" },
      verbose: { type: "boolean", default: false },
      chrome: {
        type: "string",
        default: findDefaultChrome(),
      },
    },
  });
} catch (e) {
  fail(`${e.message}\n${USAGE}`);
}

const {
  values: opts,
  positionals: [input, outArg],
} = args;
const cycles = Number(opts.cycles);
const from = Number(opts.from);
const rate = Number(opts.rate);
if (!input || !(cycles > 0) || !(from >= 0) || !(rate > 0)) fail(USAGE);
const output = outArg ?? `${path.basename(input, path.extname(input))}.wav`;
if (path.resolve(output) === path.resolve(input)) {
  fail("output would overwrite the input");
}
if (!existsSync(opts.chrome)) {
  fail(
    `Chrome executable not found at "${opts.chrome}". Set CHROME_PATH or pass --chrome.`,
  );
}
const code = await readFile(input, "utf8").catch((e) => fail(e.message));

// Bundle browser.mjs so that everything shares the one engine inside @strudel/web.
const here = path.dirname(fileURLToPath(import.meta.url));
const {
  outputFiles: [bundle],
} = await build({
  absWorkingDir: here,
  entryPoints: ["browser.mjs"],
  bundle: true,
  write: false,
  format: "esm",
  logLevel: "error",
  alias: {
    "@strudel/core": "@strudel/web",
    "@strudel/webaudio": "@strudel/web",
  },
});

const server = http.createServer((req, res) => {
  if (req.url === "/") {
    res.setHeader("content-type", "text/html");
    res.end(
      '<!doctype html><meta charset="utf-8"><script type="module" src="/bundle.js"></script>',
    );
  } else if (req.url === "/bundle.js") {
    res.setHeader("content-type", "text/javascript");
    res.end(bundle.contents);
  } else {
    res.writeHead(req.url === "/favicon.ico" ? 204 : 404).end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

let browser;
try {
  browser = await puppeteer.launch({
    executablePath: opts.chrome,
    headless: true,
    protocolTimeout: 0,
    downloadBehavior: { policy: "deny" }, // never write to ~/Downloads
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
  const page = await browser.newPage();
  const errors = new Set();
  page.on("console", (m) => {
    const text = m
      .text()
      .replace(/%c/g, "")
      .replace(/ background-color:.*$/s, "");
    if (m.type() === "error" || /\berror\b|not found/i.test(text)) {
      errors.add(text);
    } else if (opts.verbose) {
      console.error(text);
    }
  });
  page.on("pageerror", (e) => errors.add(e.message));

  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  console.error(`rendering ${cycles} cycles of ${input} ...`);
  try {
    const wav = await page.evaluate(
      (...a) => globalThis.renderSong(...a),
      code,
      from,
      cycles,
      rate,
    );
    await mkdir(path.dirname(path.resolve(output)), { recursive: true });
    await writeFile(output, Buffer.from(wav, "base64"));
    console.error(`wrote ${output}`);
  } catch (e) {
    errors.add(e.message);
  }
  if (errors.size) {
    console.error(`problems:\n${[...errors].map((e) => `  ${e}`).join("\n")}`);
    process.exitCode = 1;
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  await browser?.close();
  server.close();
}
// Everything is written and closed; don't let a leftover handle keep the process alive.
process.exit();
