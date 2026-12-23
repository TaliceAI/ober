export interface FfmpegInput {
  /** Media file to read. */
  path?: string;
  /** Synthetic source, such as `color=c=red:s=1280x720:d=5`. */
  lavfi?: string;
  /** Options that apply to this input only, such as `-ss 2`. */
  options?: string[];
}

export type FfmpegArgsResult =
  { ok: true; args: string[]; output?: string } | { ok: false; error: string };

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function isSet(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/**
 * Turns `ffmpeg_render` arguments into an ffmpeg command line. ffmpeg applies
 * each option to the next file, so the structured form fixes the order:
 * inputs, filter, maps, output options, output.
 */
export function buildFfmpegArgs(
  call: Record<string, unknown>,
): FfmpegArgsResult {
  const fail = (error: string): FfmpegArgsResult => ({ ok: false, error });

  if (isSet(call.args)) {
    if (isSet(call.inputs) || isSet(call.output)) {
      return fail("Use either args or inputs with output, not both");
    }
    return isStringArray(call.args)
      ? { ok: true, args: call.args }
      : fail("Invalid argument: args must be an array of strings");
  }

  const { inputs, output } = call;
  if (!Array.isArray(inputs) || inputs.length === 0) {
    return fail(
      'Missing argument: inputs must list at least one source, e.g. [{"path": "clip.mp4"}] or [{"lavfi": "color=c=red:s=1280x720:d=5"}]',
    );
  }
  if (typeof output !== "string" || !output || output.startsWith("-")) {
    return fail("Missing or invalid argument: output must be a file path");
  }

  const args = ["-y"];
  for (const [index, item] of inputs.entries()) {
    const { path, lavfi, options } = (item ?? {}) as Record<string, unknown>;
    const hasPath = typeof path === "string" && path !== "";
    const hasLavfi = typeof lavfi === "string" && lavfi !== "";
    if (hasPath === hasLavfi) {
      return fail(`inputs[${index}] needs either path or lavfi`);
    }
    if (isSet(options) && !isStringArray(options)) {
      return fail(`inputs[${index}].options must be an array of strings`);
    }
    args.push(
      ...((options as string[] | undefined) ?? []),
      ...(hasLavfi ? ["-f", "lavfi"] : []),
      "-i",
      (hasLavfi ? lavfi : path) as string,
    );
  }

  if (isSet(call.filter)) {
    if (typeof call.filter !== "string") {
      return fail("Invalid argument: filter must be a string");
    }
    // Models sometimes add shell quotes, which ffmpeg would read literally.
    const filter = call.filter.trim().replace(/^(["'])([^"']*)\1$/, "$2");
    if (filter) args.push("-filter_complex", filter);
  }

  if (isSet(call.map)) {
    if (!isStringArray(call.map)) {
      return fail("Invalid argument: map must be an array of strings");
    }
    args.push(...call.map.flatMap((stream) => ["-map", stream]));
  }

  if (isSet(call.outputOptions)) {
    if (!isStringArray(call.outputOptions)) {
      return fail(
        "Invalid argument: outputOptions must be an array of strings",
      );
    }
    if (call.outputOptions.includes("-i")) {
      return fail("outputOptions cannot contain -i. List the file in inputs");
    }
    args.push(...call.outputOptions);
  }

  return { ok: true, args: [...args, output], output };
}

/** Explains ffmpeg errors that are caused by the order of raw arguments. */
export function ffmpegErrorHint(stderr: string): string | undefined {
  return /Unknown decoder '|cannot be applied to input url|is not a decoding option/.test(
    stderr,
  )
    ? "Hint: ffmpeg applied an output option to an input, because options affect the next file on the command line. Use inputs, filter, outputOptions and output instead of args; they are put in the right order."
    : undefined;
}
