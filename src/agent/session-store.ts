import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  SESSION_FORMAT_VERSION,
  SessionContext,
  type SessionRecord,
  type SessionWriter,
} from "./context/index.ts";
import { errorMessage } from "./util.ts";

/** Folder inside the project where OBER keeps its own data. */
export const OBER_DATA_DIR = ".ober";

const SESSION_ID_RE = /^ses_[A-Za-z0-9_-]+$/;
const TITLE_SCAN_BYTES = 65_536;

export interface StoredSession {
  id: string;
  updatedAt: number;
  /** The first user message. */
  title: string;
}

/**
 * Saves sessions as append-only JSONL files in `.ober/sessions/` inside the
 * project folder. Lines are written as they happen, so a crash loses at most
 * the last one.
 */
export class SessionStore {
  readonly dir: string;
  private readonly dataDir: string;

  constructor(
    projectDir: string,
    private readonly options: { onError?: (error: Error) => void } = {},
  ) {
    this.dataDir = join(resolve(projectDir), OBER_DATA_DIR);
    this.dir = join(this.dataDir, "sessions");
  }

  /** Starts a session. Its file is created with the first message. */
  create(): SessionContext {
    return new SessionContext({ writer: this.writer() });
  }

  /** Reopens a session; new activity is appended to the same file. */
  load(id: string): SessionContext {
    const path = this.pathOf(id);
    if (!existsSync(path)) {
      throw new Error(`Session "${id}" was not found in ${this.dir}`);
    }
    return new SessionContext({
      sessionId: id,
      records: readRecords(path),
      writer: this.writer(path),
    });
  }

  /** Stored sessions, most recent first. */
  list(): StoredSession[] {
    if (!existsSync(this.dir)) return [];
    this.assertNotLinked();
    return readdirSync(this.dir)
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => name.slice(0, -".jsonl".length))
      .filter((id) => SESSION_ID_RE.test(id))
      .map((id) => {
        const path = this.pathOf(id);
        return {
          id,
          updatedAt: statSync(path).mtimeMs,
          title: readTitle(path),
        };
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private pathOf(id: string): string {
    if (!SESSION_ID_RE.test(id)) throw new Error(`Invalid session id "${id}"`);
    this.assertNotLinked();
    return join(this.dir, `${id}.jsonl`);
  }

  /** A link could lead session data out of the project folder. */
  private assertNotLinked(): void {
    for (const dir of [this.dataDir, this.dir]) {
      if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(`Session storage must not be a symbolic link: ${dir}`);
      }
    }
  }

  private writer(existingPath?: string): SessionWriter {
    let path = existingPath;
    let pending = "";
    let failed = false;
    return {
      write: (record) => {
        if (failed) return;
        pending += `${JSON.stringify(record)}\n`;
        if (record.type === "session") {
          // Nothing is saved for a session without messages.
          return;
        }
        if (!path && record.type !== "entry") return;
        try {
          path ??= this.createFile(pending);
          appendFileSync(path, pending);
          pending = "";
        } catch (err) {
          failed = true;
          this.options.onError?.(
            new Error(
              `This session can no longer be saved: ${errorMessage(err)}`,
            ),
          );
        }
      },
    };
  }

  private createFile(pending: string): string {
    const header = JSON.parse(
      pending.slice(0, pending.indexOf("\n")),
    ) as Extract<SessionRecord, { type: "session" }>;
    const path = this.pathOf(header.id);
    mkdirSync(this.dir, { recursive: true });
    const gitignore = join(this.dataDir, ".gitignore");
    if (!existsSync(gitignore)) writeFileSync(gitignore, "*\n");
    writeFileSync(path, "", { mode: 0o600, flag: "wx" });
    return path;
  }
}

function readRecords(path: string): SessionRecord[] {
  const raw = readFileSync(path);
  // A crash can leave a partial last line. Remove it before appending again.
  const end = raw.lastIndexOf(0x0a) + 1;
  if (end < raw.length) truncateSync(path, end);

  const records = raw
    .subarray(0, end)
    .toString("utf8")
    .split("\n")
    .slice(0, -1)
    .map((line, index) => {
      try {
        return JSON.parse(line) as SessionRecord;
      } catch {
        throw new Error(
          `Session file is damaged at line ${index + 1}: ${path}`,
        );
      }
    });
  const header = records[0];
  if (header?.type !== "session") {
    throw new Error(`Not a session file: ${path}`);
  }
  if (header.version !== SESSION_FORMAT_VERSION) {
    throw new Error(
      `Session format version ${header.version} is not supported: ${path}`,
    );
  }
  return records;
}

function readTitle(path: string): string {
  const buffer = Buffer.alloc(TITLE_SCAN_BYTES);
  const file = openSync(path, "r");
  try {
    const size = readSync(file, buffer, 0, buffer.length, 0);
    for (const line of buffer.toString("utf8", 0, size).split("\n")) {
      const record = JSON.parse(line) as SessionRecord;
      if (record.type !== "entry") continue;
      const message = record.messages[0];
      if (message?.role === "user") {
        return message.content.replace(/\s+/g, " ").trim();
      }
    }
  } catch {
    // Cut off or damaged: the session is still listed.
  } finally {
    closeSync(file);
  }
  return "(untitled)";
}
