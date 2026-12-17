import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseChunked } from "@discoveryjs/json-ext";
import type { TurnView } from "@codexnest/protocol";
import {
  isDeliveryRecord,
  journalName,
  maxJournalBytes,
  maxPayloadBytes,
  retireDeliveryJournal,
  type DeliveryRecord,
  type DeliveryWatermark,
} from "./delivery-journal";
import type { State } from "./engine";

export type DeliveryEntry = DeliveryRecord extends infer R
  ? R extends DeliveryRecord
    ? Omit<R, "seq">
    : never
  : never;

async function writeBytes(file: FileHandle, bytes: Buffer[]) {
  for (let start = 0; start < bytes.length; start += 1024) {
    const batch = bytes.slice(start, start + 1024);
    const { bytesWritten } = await file.writev(batch);
    if (bytesWritten !== batch.reduce((total, part) => total + part.length, 0))
      throw new Error("Short GeminiNest state write");
  }
}

async function stageAtomic(path: string, bytes: Buffer[]) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const cleanup = async () => {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  };
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await writeBytes(file, bytes);
      await file.sync();
    } finally {
      await file.close();
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
  return async (createOnly = false) => {
    try {
      if (createOnly) await link(temporary, path);
      else await rename(temporary, path);
      const directory = await open(dirname(path), "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } finally {
      await cleanup();
    }
  };
}

function frame(value: object): Buffer[] | undefined {
  const json = JSON.stringify(value);
  const size = Buffer.byteLength(json);
  if (size > maxPayloadBytes) return;
  const payload = Buffer.from(json);
  const header = Buffer.alloc(40);
  header.writeUInt32LE(size);
  header.writeUInt32LE(~size >>> 0, 4);
  createHash("sha256").update(payload).digest().copy(header, 8);
  return [header, payload];
}

/** Construct an immutable snapshot before the first I/O await. Only finished
 * turns are reused: after leaving currentTurnId they receive no ACP mutations. */
export class DeliverySnapshot {
  private readonly turns = new WeakMap<TurnView, Buffer>();

  static async read(path: string): Promise<State | undefined> {
    // The v1 snapshot can exceed V8's string limit even though each turn fits.
    const stream = createReadStream(path, { encoding: "utf8", highWaterMark: 1024 * 1024 });
    try {
      let saved: State | undefined;
      // Only accept a completed root. A truncated stream can yield a partial object.
      const count = await parseChunked(stream, {
        onRootValue: (value) => {
          saved = value;
        },
      });
      if (count !== 1 || saved?.version !== 1) throw new Error("Invalid GeminiNest state");
      return saved;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  stage(path: string, state: State) {
    const { threads, ...root } = state;
    const bytes: Buffer[] = [Buffer.from(JSON.stringify(root).slice(0, -1) + ',"threads":{')];
    let separator = "";
    for (const [id, thread] of Object.entries(threads)) {
      const { detail, ...metadata } = thread;
      const { turns, ...details } = detail;
      bytes.push(
        Buffer.from(
          separator +
            JSON.stringify(id) +
            ":" +
            JSON.stringify(metadata).slice(0, -1) +
            ',"detail":' +
            JSON.stringify(details).slice(0, -1) +
            ',"turns":[',
        ),
      );
      separator = ",";
      for (const [index, turn] of turns.entries()) {
        if (index) bytes.push(comma);
        const immutable = turn.id !== detail.summary.currentTurnId && turn.status !== "inProgress";
        let encoded = immutable ? this.turns.get(turn) : undefined;
        if (!encoded) {
          encoded = Buffer.from(JSON.stringify(turn));
          if (immutable) this.turns.set(turn, encoded);
        }
        bytes.push(encoded);
      }
      bytes.push(endThread);
    }
    bytes.push(endState);
    return stageAtomic(path, bytes);
  }

  async write(path: string, state: State) {
    const publish = await this.stage(path, state);
    await publish();
  }
}
const comma = Buffer.from(",");
const endThread = Buffer.from("]}}");
const endState = Buffer.from("}}\n");

/** The engine orders all calls together with ordinary snapshots. An uncertain
 * write poisons that engine instance. The next owner replays the valid prefix. */
export class DeliveryWriter {
  private size = 0;
  private file?: FileHandle;

  constructor(private readonly stateDir: string) {}

  async start(base: (watermark: DeliveryWatermark) => Promise<void>) {
    if (this.file) return;
    const epoch = randomUUID().replaceAll("-", "");
    await base({ epoch, seq: 0 });
    const path = join(this.stateDir, journalName);
    const header = frame({ format: 1, epoch })!;
    const publish = await stageAtomic(path, header);
    await publish(true);
    this.file = await open(path, "a");
    this.size = header.reduce((sum, part) => sum + part.length, 0);
  }

  get started() {
    return Boolean(this.file);
  }

  encode(entry: DeliveryEntry, watermark: DeliveryWatermark) {
    const record = { ...entry, seq: watermark.seq + 1 };
    if (!isDeliveryRecord(record)) return;
    const bytes = frame(record);
    if (bytes && this.size + bytes[0]!.length + bytes[1]!.length <= maxJournalBytes) return bytes;
  }

  async append(bytes: Buffer[]) {
    const file = this.file!;
    await writeBytes(file, bytes);
    await file.sync();
    this.size += bytes[0]!.length + bytes[1]!.length;
  }

  get needsRetirement() {
    return this.size >= 64 * 1024 * 1024;
  }

  async retire() {
    if (!this.file) return;
    await this.file.close();
    this.file = undefined;
    await retireDeliveryJournal(this.stateDir);
    this.size = 0;
  }
}
