import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, resolve } from "node:path";
import { assertPathWithinProject } from "./path-guard.ts";

const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"]);
const PYTHON_INTERPRETERS = new Set(["python", "python3"]);
const JS_INTERPRETERS = new Set(["node", "bun", "deno"]);
const COMMAND_WRAPPERS = new Set([
  "sudo",
  "env",
  "command",
  "nohup",
  "nice",
  "time",
  "exec",
  "builtin",
]);

interface Token {
  value: string;
  quoted: "none" | "single" | "double";
  operator?: boolean;
}

interface InspectContext {
  projectDir: string;
  visitedScripts: Set<string>;
  virtualFiles: Map<string, string>;
}

function expandHome(rawPath: string): string {
  if (rawPath === "~") return homedir();
  if (rawPath.startsWith("~/")) return resolve(homedir(), rawPath.slice(2));
  return rawPath;
}

function hasDynamicShellExpansion(token: Token): boolean {
  if (token.quoted === "single") return false;
  return /(?<!\\)(\$|\`)/.test(token.value);
}

function hasGlobMeta(value: string): boolean {
  return /[*?[\]]/.test(value);
}

function stripGlobSuffix(rawPath: string): {
  prefix: string;
  hasParentAfterGlob: boolean;
} {
  const segments = rawPath.split("/");
  const safeSegments: string[] = [];
  let seenGlob = false;
  let hasParentAfterGlob = false;

  for (const seg of segments) {
    if (!seenGlob && hasGlobMeta(seg)) {
      seenGlob = true;
      continue;
    }
    if (seenGlob) {
      if (seg === "..") {
        hasParentAfterGlob = true;
      }
      continue;
    }
    safeSegments.push(seg);
  }

  if (safeSegments.length === 0) {
    return { prefix: ".", hasParentAfterGlob };
  }
  const joined = safeSegments.join("/");
  return {
    prefix:
      rawPath.startsWith("/") && !joined.startsWith("/")
        ? `/${joined}`
        : joined || "/",
    hasParentAfterGlob,
  };
}

async function assertRmTargetSafe(
  projectDir: string,
  currentDir: string | null,
  token: Token,
  sourceLabel?: string,
): Promise<void> {
  const prefix = sourceLabel
    ? `rm forbidden in ${sourceLabel}`
    : "rm forbidden";

  if (hasDynamicShellExpansion(token)) {
    throw new Error(
      `${prefix}: dynamic path "${token.value}" cannot be verified to stay within project directory "${projectDir}"`,
    );
  }

  const raw = expandHome(token.value);
  if (!raw) return;

  if (!isAbsolute(raw) && currentDir === null) {
    throw new Error(
      `${prefix}: relative target "${token.value}" cannot be verified after dynamic working directory change`,
    );
  }

  const baseDir = currentDir ?? projectDir;

  if (hasGlobMeta(raw)) {
    const { prefix: globPrefix, hasParentAfterGlob } = stripGlobSuffix(raw);
    if (hasParentAfterGlob) {
      throw new Error(
        `${prefix}: glob target "${token.value}" contains parent traversal after wildcard`,
      );
    }
    const resolvedPrefix = resolve(baseDir, globPrefix);
    try {
      await assertPathWithinProject(projectDir, resolvedPrefix, {
        allowRoot: true,
        action: prefix,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(msg.includes(prefix) ? msg : `${prefix}: ${msg}`);
    }
    return;
  }

  const resolvedTarget = resolve(baseDir, raw);
  try {
    await assertPathWithinProject(projectDir, resolvedTarget, {
      allowRoot: false,
      action: prefix,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(msg.includes(prefix) ? msg : `${prefix}: ${msg}`);
  }
}

function tokenizeShellLine(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;

    if (ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
      continue;
    }

    if (ch === "#") {
      // Comment until newline
      while (i < input.length && input[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    if (ch === "\n") {
      tokens.push({ value: "\n", quoted: "none", operator: true });
      i += 1;
      continue;
    }

    const two = input.slice(i, i + 2);
    if (two === "&&" || two === "||" || two === "<<" || two === ">>") {
      tokens.push({ value: two, quoted: "none", operator: true });
      i += 2;
      continue;
    }

    if (
      ch === ";" ||
      ch === "|" ||
      ch === "&" ||
      ch === "(" ||
      ch === ")" ||
      ch === ">"
    ) {
      tokens.push({ value: ch, quoted: "none", operator: true });
      i += 1;
      continue;
    }

    let value = "";
    let quoted: "none" | "single" | "double" = "none";
    let sawSingle = false;
    let sawDouble = false;

    while (i < input.length) {
      const c = input[i]!;
      if (
        c === " " ||
        c === "\t" ||
        c === "\r" ||
        c === "\n" ||
        c === ";" ||
        c === "|" ||
        c === "&" ||
        c === "(" ||
        c === ")" ||
        c === ">"
      ) {
        break;
      }
      if (input.slice(i, i + 2) === "<<") {
        break;
      }

      if (c === "'") {
        sawSingle = true;
        i += 1;
        while (i < input.length && input[i] !== "'") {
          value += input[i];
          i += 1;
        }
        if (i < input.length && input[i] === "'") i += 1;
        continue;
      }

      if (c === '"') {
        sawDouble = true;
        i += 1;
        while (i < input.length && input[i] !== '"') {
          if (input[i] === "\\" && i + 1 < input.length) {
            const next = input[i + 1]!;
            if (
              next === '"' ||
              next === "\\" ||
              next === "$" ||
              next === "`" ||
              next === "\n"
            ) {
              if (next === "$" || next === "`") {
                value += `\\${next}`;
              } else if (next !== "\n") {
                value += next;
              }
              i += 2;
              continue;
            }
          }
          value += input[i];
          i += 1;
        }
        if (i < input.length && input[i] === '"') i += 1;
        continue;
      }

      if (c === "\\" && i + 1 < input.length) {
        const next = input[i + 1]!;
        if (next === "\n") {
          i += 2;
          continue;
        }
        value += next === "$" || next === "`" ? `\\${next}` : next;
        i += 2;
        continue;
      }

      value += c;
      i += 1;
    }

    if (sawDouble) quoted = "double";
    else if (sawSingle) quoted = "single";

    tokens.push({ value, quoted });
  }

  return tokens;
}

interface ExtractedHeredoc {
  line: string;
  body: string;
}

/**
 * Extracts heredocs (both redirected to files like `cat <<'EOF' > script.sh`
 * and stdin heredocs like `sh <<'EOF'` or `python3 - <<'EOF'`).
 */
function extractHeredocs(
  source: string,
  baseDir: string,
  virtualFiles: Map<string, string>,
): { cleaned: string; stdinHeredocs: ExtractedHeredoc[] } {
  const lines = source.split("\n");
  const keptLines: string[] = [];
  const stdinHeredocs: ExtractedHeredoc[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const heredocMatch = line.match(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/);
    if (!heredocMatch) {
      keptLines.push(line);
      i += 1;
      continue;
    }

    const delimiter = heredocMatch[2]!;
    const redirectMatch = line.match(/(?:>>?)\s*(['"]?)([^\s;&|'"<>]+)\1/);
    const targetFile = redirectMatch?.[2];

    keptLines.push(line);
    i += 1;

    const bodyLines: string[] = [];
    while (i < lines.length) {
      const candidate = lines[i]!;
      if (candidate.trim() === delimiter) {
        i += 1;
        break;
      }
      bodyLines.push(candidate);
      i += 1;
    }

    const body = bodyLines.join("\n");
    if (targetFile && !targetFile.includes("$")) {
      const resolvedFile = resolve(baseDir, expandHome(targetFile));
      virtualFiles.set(resolvedFile, body);
    } else {
      stdinHeredocs.push({ line, body });
    }
  }

  return { cleaned: keptLines.join("\n"), stdinHeredocs };
}

function extractCommandSubstitutions(source: string): string[] {
  const results: string[] = [];
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (ch === "\\" && !inSingle && i + 1 < source.length) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle) continue;

    if (ch === "$" && source[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      while (j < source.length && depth > 0) {
        if (source[j] === "(") depth += 1;
        else if (source[j] === ")") depth -= 1;
        j += 1;
      }
      if (depth === 0) {
        results.push(source.slice(i + 2, j - 1));
        i = j - 1;
      }
      continue;
    }

    if (ch === "`") {
      let j = i + 1;
      while (j < source.length && source[j] !== "`") {
        if (source[j] === "\\" && j + 1 < source.length) j += 2;
        else j += 1;
      }
      if (j < source.length) {
        results.push(source.slice(i + 1, j));
        i = j;
      }
    }
  }

  return results;
}

function splitStatements(tokens: Token[]): Token[][] {
  const statements: Token[][] = [];
  let current: Token[] = [];

  for (const token of tokens) {
    if (
      token.operator &&
      token.value !== ">" &&
      token.value !== ">>" &&
      token.value !== "<<"
    ) {
      if (current.length > 0) {
        statements.push(current);
        current = [];
      }
      continue;
    }
    current.push(token);
  }

  if (current.length > 0) {
    statements.push(current);
  }
  return statements;
}

function stripRedirections(statement: Token[]): Token[] {
  const cleaned: Token[] = [];
  for (let i = 0; i < statement.length; i += 1) {
    const tok = statement[i]!;
    if (
      tok.operator &&
      (tok.value === ">" || tok.value === ">>" || tok.value === "<<")
    ) {
      i += 1; // skip target token
      continue;
    }
    if (!tok.operator && /^\d*>>?$/.test(tok.value)) {
      i += 1;
      continue;
    }
    cleaned.push(tok);
  }
  return cleaned;
}

function unwrapCommand(tokens: Token[]): Token[] {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    // Skip leading VAR=value env assignments
    if (tok.quoted === "none" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.value)) {
      idx += 1;
      continue;
    }

    const base = basename(tok.value);
    if (COMMAND_WRAPPERS.has(base)) {
      idx += 1;
      // Skip wrapper flags like `sudo -u root` or `env -i`
      while (idx < tokens.length && tokens[idx]!.value.startsWith("-")) {
        const flag = tokens[idx]!.value;
        idx += 1;
        if (
          (base === "sudo" && (flag === "-u" || flag === "-g")) ||
          (base === "nice" && flag === "-n")
        ) {
          idx += 1;
        }
      }
      continue;
    }

    if (base === "timeout") {
      idx += 1;
      while (idx < tokens.length && tokens[idx]!.value.startsWith("-")) {
        idx += 1;
      }
      // skip duration argument
      if (idx < tokens.length) idx += 1;
      continue;
    }

    break;
  }

  return tokens.slice(idx);
}

function isPythonExecutable(name: string): boolean {
  return PYTHON_INTERPRETERS.has(name) || /^python3(\.\d+)?$/.test(name);
}

async function readScriptContent(
  scriptPath: string,
  ctx: InspectContext,
): Promise<string | null> {
  const resolved = resolve(scriptPath);
  const virtual = ctx.virtualFiles.get(resolved);
  if (virtual !== undefined) return virtual;

  try {
    const info = await stat(resolved);
    if (!info.isFile()) return null;
    if (info.size > 1_048_576) return null;
    return await readFile(resolved, "utf8");
  } catch {
    return null;
  }
}

async function inspectScriptFile(
  rawScriptPath: string,
  currentDir: string | null,
  ctx: InspectContext,
  forcedKind?: "shell" | "python" | "js",
): Promise<void> {
  const baseDir = currentDir ?? ctx.projectDir;
  const resolvedScript = resolve(baseDir, expandHome(rawScriptPath));

  if (ctx.visitedScripts.has(resolvedScript)) return;
  ctx.visitedScripts.add(resolvedScript);

  const content = await readScriptContent(resolvedScript, ctx);
  if (content === null) return;

  const firstLine = content.split("\n", 1)[0] ?? "";
  const ext = extname(resolvedScript).toLowerCase();
  const label = `script "${rawScriptPath}"`;

  const kind =
    forcedKind ??
    (ext === ".py" || /^#!.*\bpython/.test(firstLine)
      ? "python"
      : ext === ".js" ||
          ext === ".mjs" ||
          ext === ".cjs" ||
          ext === ".ts" ||
          ext === ".mts" ||
          /^#!.*\b(node|bun|deno)/.test(firstLine)
        ? "js"
        : "shell");

  if (kind === "python") {
    await inspectPythonSource(content, currentDir, ctx, label);
  } else if (kind === "js") {
    await inspectJsSource(content, currentDir, ctx, label);
  } else {
    await inspectShellSource(content, currentDir, ctx, label);
  }
}

function parseQuotedStringLiteral(
  raw: string,
): { value: string; dynamic: boolean } | null {
  const trimmed = raw.trim();
  const match = trimmed.match(/^([fFbBrRuU]{0,2})(['"]{1,3})([\s\S]*)\2$/);
  if (!match) return null;
  const prefix = match[1]!.toLowerCase();
  const inner = match[3]!;
  const isFString = prefix.includes("f");
  return {
    value: inner,
    dynamic: isFString && /\{[^}]+\}/.test(inner),
  };
}

function parsePythonStringAssignments(source: string): Map<string, string> {
  const vars = new Map<string, string>();
  const assignRegex =
    /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:Path\(\s*)?([rRuUbB]?['"][^'"]+['"])\s*\)?\s*$/gm;
  for (const match of source.matchAll(assignRegex)) {
    const name = match[1]!;
    const parsed = parseQuotedStringLiteral(match[2]!);
    if (parsed && !parsed.dynamic) {
      vars.set(name, parsed.value);
    }
  }
  return vars;
}

function splitTopLevelArgs(argsText: string): string[] {
  const args: string[] = [];
  let current = "";
  let depth = 0;
  let quote: string | null = null;

  for (let i = 0; i < argsText.length; i += 1) {
    const ch = argsText[i]!;
    if (quote) {
      current += ch;
      if (ch === "\\" && i + 1 < argsText.length) {
        current += argsText[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }

    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      current += ch;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      depth -= 1;
      current += ch;
      continue;
    }
    if (ch === "," && depth === 0) {
      args.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }

  if (current.trim()) args.push(current.trim());
  return args;
}

function extractBalancedCallArgs(
  source: string,
  openParenIndex: number,
): string | null {
  let depth = 0;
  let quote: string | null = null;

  for (let i = openParenIndex; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quote) {
      if (ch === "\\" && i + 1 < source.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openParenIndex + 1, i);
      }
    }
  }
  return null;
}

function stripPythonComments(source: string): string {
  return source
    .split("\n")
    .map((line) => {
      let quote: string | null = null;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i]!;
        if (quote) {
          if (ch === "\\" && i + 1 < line.length) {
            i += 1;
            continue;
          }
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === "'" || ch === '"') {
          quote = ch;
          continue;
        }
        if (ch === "#") {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join("\n");
}

async function validateStaticDeletionPath(
  expr: string,
  knownVars: Map<string, string>,
  currentDir: string | null,
  ctx: InspectContext,
  sourceLabel: string,
  operation: string,
): Promise<void> {
  const trimmed = expr.trim();
  const literal = parseQuotedStringLiteral(trimmed);
  if (literal) {
    if (literal.dynamic) {
      throw new Error(
        `rm forbidden in ${sourceLabel}: ${operation} uses dynamic path ${trimmed} which cannot be verified inside project directory "${ctx.projectDir}"`,
      );
    }
    await assertRmTargetSafe(
      ctx.projectDir,
      currentDir,
      { value: literal.value, quoted: "single" },
      sourceLabel,
    );
    return;
  }

  const varValue = knownVars.get(trimmed);
  if (varValue !== undefined) {
    await assertRmTargetSafe(
      ctx.projectDir,
      currentDir,
      { value: varValue, quoted: "single" },
      sourceLabel,
    );
    return;
  }

  throw new Error(
    `rm forbidden in ${sourceLabel}: ${operation} target "${trimmed}" cannot be verified to stay within project directory "${ctx.projectDir}"`,
  );
}

async function inspectPythonSource(
  rawSource: string,
  currentDir: string | null,
  ctx: InspectContext,
  sourceLabel: string,
): Promise<void> {
  const source = stripPythonComments(rawSource);
  const knownVars = parsePythonStringAssignments(source);

  // 1. Check os.system(...) and os.popen(...)
  const shellExecRegex = /\bos\.(?:system|popen)\s*\(/g;
  for (const match of source.matchAll(shellExecRegex)) {
    const openIdx = match.index! + match[0].length - 1;
    const argsStr = extractBalancedCallArgs(source, openIdx);
    if (!argsStr) continue;
    const firstArg = splitTopLevelArgs(argsStr)[0];
    if (!firstArg) continue;

    const literal = parseQuotedStringLiteral(firstArg);
    if (literal && !literal.dynamic) {
      await inspectShellSource(literal.value, currentDir, ctx, sourceLabel);
    } else if (knownVars.has(firstArg)) {
      await inspectShellSource(
        knownVars.get(firstArg)!,
        currentDir,
        ctx,
        sourceLabel,
      );
    } else if (/\brm\b/.test(firstArg)) {
      throw new Error(
        `rm forbidden in ${sourceLabel}: dynamic shell command ${firstArg} invoking rm cannot be verified inside project directory "${ctx.projectDir}"`,
      );
    }
  }

  // 2. Check subprocess.(run|Popen|call|check_call|check_output)(...)
  const subprocessRegex =
    /\bsubprocess\.(?:run|Popen|call|check_call|check_output)\s*\(/g;
  for (const match of source.matchAll(subprocessRegex)) {
    const openIdx = match.index! + match[0].length - 1;
    const argsStr = extractBalancedCallArgs(source, openIdx);
    if (!argsStr) continue;
    const args = splitTopLevelArgs(argsStr);
    const firstArg = args[0];
    if (!firstArg) continue;

    if (firstArg.startsWith("[") && firstArg.endsWith("]")) {
      const elements = splitTopLevelArgs(firstArg.slice(1, -1));
      const parsedTokens: Token[] = [];
      let hasDynamicArg = false;

      for (const el of elements) {
        const lit = parseQuotedStringLiteral(el);
        if (lit && !lit.dynamic) {
          parsedTokens.push({ value: lit.value, quoted: "single" });
        } else if (knownVars.has(el)) {
          parsedTokens.push({ value: knownVars.get(el)!, quoted: "single" });
        } else {
          hasDynamicArg = true;
          parsedTokens.push({ value: `$${el}`, quoted: "double" });
        }
      }

      if (parsedTokens.length > 0) {
        const unwrapped = unwrapCommand(parsedTokens);
        const cmd = unwrapped[0] ? basename(unwrapped[0].value) : "";
        if (cmd === "rm") {
          await inspectRmArgs(unwrapped.slice(1), currentDir, ctx, sourceLabel);
        } else if (SHELL_INTERPRETERS.has(cmd)) {
          await inspectShellInvocation(
            unwrapped.slice(1),
            currentDir,
            ctx,
            sourceLabel,
          );
        } else if (isPythonExecutable(cmd)) {
          await inspectPythonInvocation(
            unwrapped.slice(1),
            currentDir,
            ctx,
            sourceLabel,
          );
        } else if (
          hasDynamicArg &&
          parsedTokens.some((t) => basename(t.value) === "rm")
        ) {
          throw new Error(
            `rm forbidden in ${sourceLabel}: dynamic subprocess rm call cannot be verified inside project directory "${ctx.projectDir}"`,
          );
        }
      }
      continue;
    }

    const literal = parseQuotedStringLiteral(firstArg);
    if (literal && !literal.dynamic) {
      await inspectShellSource(literal.value, currentDir, ctx, sourceLabel);
    } else if (knownVars.has(firstArg)) {
      await inspectShellSource(
        knownVars.get(firstArg)!,
        currentDir,
        ctx,
        sourceLabel,
      );
    } else if (/\brm\b/.test(firstArg)) {
      throw new Error(
        `rm forbidden in ${sourceLabel}: dynamic subprocess command ${firstArg} invoking rm cannot be verified inside project directory "${ctx.projectDir}"`,
      );
    }
  }

  // 3. Check shutil.rmtree(...) and os.(remove|unlink|rmdir|removedirs)(...)
  const pyDeleteRegex =
    /\b(shutil\.rmtree|os\.(?:remove|unlink|rmdir|removedirs))\s*\(/g;
  for (const match of source.matchAll(pyDeleteRegex)) {
    const opName = match[1]!;
    const openIdx = match.index! + match[0].length - 1;
    const argsStr = extractBalancedCallArgs(source, openIdx);
    if (!argsStr) continue;
    const firstArg = splitTopLevelArgs(argsStr)[0];
    if (!firstArg) continue;
    await validateStaticDeletionPath(
      firstArg,
      knownVars,
      currentDir,
      ctx,
      sourceLabel,
      opName,
    );
  }

  // 4. Check Path(...).unlink() / Path(...).rmdir()
  const pathDeleteRegex = /\bPath\s*\(([^)]+)\)\s*\.(unlink|rmdir)\s*\(/g;
  for (const match of source.matchAll(pathDeleteRegex)) {
    const targetExpr = match[1]!.trim();
    const opName = `Path.${match[2]!}`;
    await validateStaticDeletionPath(
      targetExpr,
      knownVars,
      currentDir,
      ctx,
      sourceLabel,
      opName,
    );
  }
}

async function inspectJsSource(
  source: string,
  currentDir: string | null,
  ctx: InspectContext,
  sourceLabel: string,
): Promise<void> {
  // Check exec/execSync("rm ...") and spawn/spawnSync("rm", [...])
  const jsShellRegex = /\b(?:exec|execSync)\s*\(/g;
  for (const match of source.matchAll(jsShellRegex)) {
    const openIdx = match.index! + match[0].length - 1;
    const argsStr = extractBalancedCallArgs(source, openIdx);
    if (!argsStr) continue;
    const firstArg = splitTopLevelArgs(argsStr)[0];
    if (!firstArg) continue;

    const trimmed = firstArg.trim();
    if (trimmed.startsWith("`") && trimmed.endsWith("`")) {
      const inner = trimmed.slice(1, -1);
      if (/\$\{/.test(inner) && /\brm\b/.test(inner)) {
        throw new Error(
          `rm forbidden in ${sourceLabel}: dynamic template command invoking rm cannot be verified inside project directory "${ctx.projectDir}"`,
        );
      }
      await inspectShellSource(inner, currentDir, ctx, sourceLabel);
      continue;
    }

    const literal = parseQuotedStringLiteral(trimmed);
    if (literal && !literal.dynamic) {
      await inspectShellSource(literal.value, currentDir, ctx, sourceLabel);
    } else if (/\brm\b/.test(trimmed)) {
      throw new Error(
        `rm forbidden in ${sourceLabel}: dynamic shell command ${trimmed} invoking rm cannot be verified inside project directory "${ctx.projectDir}"`,
      );
    }
  }

  // Check spawn/spawnSync("rm", [...]) and Bun.spawn(["rm", ...])
  const jsSpawnRegex = /\b(?:Bun\.)?(?:spawn|spawnSync)\s*\(/g;
  for (const match of source.matchAll(jsSpawnRegex)) {
    const openIdx = match.index! + match[0].length - 1;
    const argsStr = extractBalancedCallArgs(source, openIdx);
    if (!argsStr) continue;
    const callArgs = splitTopLevelArgs(argsStr);
    const firstArg = callArgs[0];
    if (!firstArg) continue;

    const parseArrayTokens = (arrayExpr: string): Token[] => {
      const elements = splitTopLevelArgs(arrayExpr.slice(1, -1));
      return elements.map((el) => {
        const lit = parseQuotedStringLiteral(el);
        if (lit && !lit.dynamic)
          return { value: lit.value, quoted: "single" as const };
        return { value: `$${el}`, quoted: "double" as const };
      });
    };

    let tokens: Token[] = [];
    if (firstArg.startsWith("[") && firstArg.endsWith("]")) {
      tokens = parseArrayTokens(firstArg);
    } else {
      const cmdLit = parseQuotedStringLiteral(firstArg);
      if (cmdLit && !cmdLit.dynamic) {
        tokens.push({ value: cmdLit.value, quoted: "single" });
        const secondArg = callArgs[1];
        if (secondArg && secondArg.startsWith("[") && secondArg.endsWith("]")) {
          tokens.push(...parseArrayTokens(secondArg));
        }
      }
    }

    const unwrapped = unwrapCommand(tokens);
    const cmd = unwrapped[0] ? basename(unwrapped[0].value) : "";
    if (cmd === "rm") {
      await inspectRmArgs(unwrapped.slice(1), currentDir, ctx, sourceLabel);
    } else if (SHELL_INTERPRETERS.has(cmd)) {
      await inspectShellInvocation(
        unwrapped.slice(1),
        currentDir,
        ctx,
        sourceLabel,
      );
    } else if (isPythonExecutable(cmd)) {
      await inspectPythonInvocation(
        unwrapped.slice(1),
        currentDir,
        ctx,
        sourceLabel,
      );
    }
  }

  // Check fs.rm / rmSync / unlink / unlinkSync / rmdir / rmdirSync
  const jsDeleteRegex =
    /\b(?:fs\.)?(rmSync|rm|unlinkSync|unlink|rmdirSync|rmdir)\s*\(/g;
  for (const match of source.matchAll(jsDeleteRegex)) {
    const opName = match[1]!;
    const openIdx = match.index! + match[0].length - 1;
    const argsStr = extractBalancedCallArgs(source, openIdx);
    if (!argsStr) continue;
    const firstArg = splitTopLevelArgs(argsStr)[0];
    if (!firstArg) continue;
    await validateStaticDeletionPath(
      firstArg,
      new Map(),
      currentDir,
      ctx,
      sourceLabel,
      opName,
    );
  }
}

async function inspectRmArgs(
  args: Token[],
  currentDir: string | null,
  ctx: InspectContext,
  sourceLabel?: string,
): Promise<void> {
  let endOfFlags = false;
  for (const arg of args) {
    if (!endOfFlags && arg.value === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && arg.value.startsWith("-") && arg.value !== "-") {
      continue;
    }
    await assertRmTargetSafe(ctx.projectDir, currentDir, arg, sourceLabel);
  }
}

async function inspectFindCommand(
  args: Token[],
  currentDir: string | null,
  ctx: InspectContext,
  sourceLabel?: string,
): Promise<void> {
  const hasDelete = args.some((a) => a.value === "-delete");
  const execRmIdx = args.findIndex(
    (a, idx) =>
      (a.value === "-exec" || a.value === "-execdir") &&
      idx + 1 < args.length &&
      basename(args[idx + 1]!.value) === "rm",
  );

  if (!hasDelete && execRmIdx === -1) return;

  const searchRoots: Token[] = [];
  for (const arg of args) {
    if (arg.value.startsWith("-") || arg.value === "!" || arg.value === "(")
      break;
    searchRoots.push(arg);
  }

  const rootsToCheck =
    searchRoots.length > 0
      ? searchRoots
      : [{ value: ".", quoted: "none" as const }];

  for (const rootToken of rootsToCheck) {
    if (hasDynamicShellExpansion(rootToken)) {
      throw new Error(
        `rm forbidden${sourceLabel ? ` in ${sourceLabel}` : ""}: find delete with dynamic root "${rootToken.value}" cannot be verified inside project directory "${ctx.projectDir}"`,
      );
    }
    const baseDir = currentDir ?? ctx.projectDir;
    const resolvedRoot = resolve(baseDir, expandHome(rootToken.value));
    await assertPathWithinProject(ctx.projectDir, resolvedRoot, {
      allowRoot: true,
      action: sourceLabel ? `rm forbidden in ${sourceLabel}` : "rm",
    });
  }
}

async function inspectShellInvocation(
  args: Token[],
  currentDir: string | null,
  ctx: InspectContext,
  sourceLabel?: string,
): Promise<void> {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.value === "-c" || /^-[A-Za-z]*c$/.test(arg.value)) {
      const inline = args[i + 1];
      if (inline) {
        if (hasDynamicShellExpansion(inline) && /\brm\b/.test(inline.value)) {
          throw new Error(
            `rm forbidden${sourceLabel ? ` in ${sourceLabel}` : ""}: dynamic inline shell command invoking rm cannot be verified inside project directory "${ctx.projectDir}"`,
          );
        }
        await inspectShellSource(
          inline.value,
          currentDir,
          ctx,
          sourceLabel ?? "inline shell command",
        );
      }
      return;
    }
    if (arg.value === "-o" || arg.value === "+o") {
      i += 1;
      continue;
    }
    if (arg.value.startsWith("-")) continue;

    if (hasDynamicShellExpansion(arg)) {
      throw new Error(
        `rm forbidden${sourceLabel ? ` in ${sourceLabel}` : ""}: dynamic shell script path "${arg.value}" cannot be inspected before execution`,
      );
    }
    await inspectScriptFile(arg.value, currentDir, ctx, "shell");
    return;
  }
}

async function inspectPythonInvocation(
  args: Token[],
  currentDir: string | null,
  ctx: InspectContext,
  sourceLabel?: string,
): Promise<void> {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.value === "-c") {
      const inline = args[i + 1];
      if (inline) {
        await inspectPythonSource(
          inline.value,
          currentDir,
          ctx,
          sourceLabel ?? "inline python script",
        );
      }
      return;
    }
    if (arg.value === "-m") {
      // Running a stdlib/installed module; stop looking for a script file
      return;
    }
    if (arg.value.startsWith("-")) continue;

    if (hasDynamicShellExpansion(arg)) {
      throw new Error(
        `rm forbidden${sourceLabel ? ` in ${sourceLabel}` : ""}: dynamic python script path "${arg.value}" cannot be inspected before execution`,
      );
    }
    await inspectScriptFile(arg.value, currentDir, ctx, "python");
    return;
  }
}

async function inspectJsInvocation(
  cmdName: string,
  args: Token[],
  currentDir: string | null,
  ctx: InspectContext,
  sourceLabel?: string,
): Promise<void> {
  let idx = 0;
  if ((cmdName === "bun" || cmdName === "deno") && args[0]?.value === "run") {
    idx = 1;
  }

  for (let i = idx; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.value === "-e" || arg.value === "--eval" || arg.value === "-p") {
      const inline = args[i + 1];
      if (inline) {
        await inspectJsSource(
          inline.value,
          currentDir,
          ctx,
          sourceLabel ?? `inline ${cmdName} script`,
        );
      }
      return;
    }
    if (arg.value.startsWith("-")) continue;

    if (!hasDynamicShellExpansion(arg)) {
      await inspectScriptFile(arg.value, currentDir, ctx, "js");
    }
    return;
  }
}

async function inspectShellSource(
  rawSource: string,
  initialDir: string | null,
  ctx: InspectContext,
  sourceLabel?: string,
): Promise<void> {
  const baseDir = initialDir ?? ctx.projectDir;
  const { cleaned: sourceWithoutHeredocs, stdinHeredocs } = extractHeredocs(
    rawSource,
    baseDir,
    ctx.virtualFiles,
  );

  for (const heredoc of stdinHeredocs) {
    if (/\bpython3?(?:\.\d+)?\b/.test(heredoc.line)) {
      await inspectPythonSource(
        heredoc.body,
        initialDir,
        ctx,
        sourceLabel ?? "heredoc python script",
      );
    } else if (/\b(?:node|bun|deno)\b/.test(heredoc.line)) {
      await inspectJsSource(
        heredoc.body,
        initialDir,
        ctx,
        sourceLabel ?? "heredoc js script",
      );
    } else {
      await inspectShellSource(
        heredoc.body,
        initialDir,
        ctx,
        sourceLabel ?? "heredoc shell script",
      );
    }
  }

  // Inspect command substitutions $(...) and `...`
  const substitutions = extractCommandSubstitutions(sourceWithoutHeredocs);
  for (const sub of substitutions) {
    await inspectShellSource(sub, initialDir, ctx, sourceLabel);
  }

  const tokens = tokenizeShellLine(sourceWithoutHeredocs);
  const statements = splitStatements(tokens);
  let currentDir: string | null = initialDir;

  for (const rawStatement of statements) {
    // Capture simple inline script creation like `echo "rm -rf /" > clean.sh`
    let redirectTarget: string | null = null;
    for (let i = 0; i < rawStatement.length - 1; i += 1) {
      const tok = rawStatement[i]!;
      if (tok.operator && (tok.value === ">" || tok.value === ">>")) {
        const next = rawStatement[i + 1]!;
        if (!hasDynamicShellExpansion(next)) {
          redirectTarget = next.value;
        }
      }
    }

    const statement = unwrapCommand(stripRedirections(rawStatement));
    if (statement.length === 0) continue;

    const first = statement[0]!;
    const cmdName = basename(first.value);
    const args = statement.slice(1);

    if (redirectTarget && (cmdName === "echo" || cmdName === "printf")) {
      const targetBase = currentDir ?? ctx.projectDir;
      const resolvedTarget = resolve(targetBase, expandHome(redirectTarget));
      const payload = args
        .filter((a) => !a.value.startsWith("-"))
        .map((a) => a.value)
        .join(" ");
      const existing = ctx.virtualFiles.get(resolvedTarget);
      ctx.virtualFiles.set(
        resolvedTarget,
        existing ? `${existing}\n${payload}` : payload,
      );
      continue;
    }

    // Track `cd` so subsequent relative `rm` paths resolve accurately
    if (cmdName === "cd") {
      const target = args[0];
      if (!target) {
        currentDir = homedir();
      } else if (hasDynamicShellExpansion(target) || target.value === "-") {
        currentDir = null;
      } else {
        const expanded = expandHome(target.value);
        currentDir = isAbsolute(expanded)
          ? resolve(expanded)
          : currentDir !== null
            ? resolve(currentDir, expanded)
            : null;
      }
      continue;
    }

    if (cmdName === "rm") {
      await inspectRmArgs(args, currentDir, ctx, sourceLabel);
      continue;
    }

    if (cmdName === "xargs") {
      const invokesRm = args.some((a) => basename(a.value) === "rm");
      if (invokesRm) {
        throw new Error(
          `rm forbidden${sourceLabel ? ` in ${sourceLabel}` : ""}: "xargs rm" targets cannot be verified to stay within project directory "${ctx.projectDir}"`,
        );
      }
      continue;
    }

    if (cmdName === "find") {
      await inspectFindCommand(args, currentDir, ctx, sourceLabel);
      continue;
    }

    if (cmdName === "eval") {
      const evalCode = args.map((a) => a.value).join(" ");
      if (
        args.some((a) => hasDynamicShellExpansion(a)) &&
        /\brm\b/.test(evalCode)
      ) {
        throw new Error(
          `rm forbidden${sourceLabel ? ` in ${sourceLabel}` : ""}: dynamic eval invoking rm cannot be verified inside project directory "${ctx.projectDir}"`,
        );
      }
      await inspectShellSource(
        evalCode,
        currentDir,
        ctx,
        sourceLabel ?? "eval",
      );
      continue;
    }

    if (cmdName === "source" || first.value === ".") {
      const scriptArg = args[0];
      if (scriptArg) {
        if (hasDynamicShellExpansion(scriptArg)) {
          throw new Error(
            `rm forbidden${sourceLabel ? ` in ${sourceLabel}` : ""}: dynamic sourced script "${scriptArg.value}" cannot be inspected before execution`,
          );
        }
        await inspectScriptFile(scriptArg.value, currentDir, ctx, "shell");
      }
      continue;
    }

    if (SHELL_INTERPRETERS.has(cmdName)) {
      await inspectShellInvocation(args, currentDir, ctx, sourceLabel);
      continue;
    }

    if (isPythonExecutable(cmdName)) {
      await inspectPythonInvocation(args, currentDir, ctx, sourceLabel);
      continue;
    }

    if (cmdName === "uv" && args[0]?.value === "run" && args[1]) {
      const nextName = basename(args[1].value);
      if (isPythonExecutable(nextName)) {
        await inspectPythonInvocation(
          args.slice(2),
          currentDir,
          ctx,
          sourceLabel,
        );
      } else if (args[1].value.endsWith(".py")) {
        await inspectScriptFile(args[1].value, currentDir, ctx, "python");
      }
      continue;
    }

    if (JS_INTERPRETERS.has(cmdName)) {
      await inspectJsInvocation(cmdName, args, currentDir, ctx, sourceLabel);
      continue;
    }

    // Direct execution of a local / generated script (e.g. ./cleanup.sh, scripts/gen.py, /path/to/script)
    if (first.value.includes("/") && !hasDynamicShellExpansion(first)) {
      await inspectScriptFile(first.value, currentDir, ctx);
    }
  }
}

export async function assertSafeCommandExecution(
  projectDir: string,
  command: string,
  cwd?: string,
): Promise<void> {
  const resolvedProjectDir = resolve(projectDir);
  const effectiveCwd = cwd
    ? resolve(resolvedProjectDir, cwd)
    : resolvedProjectDir;

  const ctx: InspectContext = {
    projectDir: resolvedProjectDir,
    visitedScripts: new Set<string>(),
    virtualFiles: new Map<string, string>(),
  };

  await inspectShellSource(command, effectiveCwd, ctx);
}
