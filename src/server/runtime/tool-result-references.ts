import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { normalizeContext, type Message, type TranscriptContext } from '@earendil-works/pi-ai';
import { TOOL_RESULT_SPACE_FAILURE } from '../../shared/context-recovery.js';

export const TOOL_RESULT_REFERENCE = /^loom-result:([a-f0-9]{24}):([a-f0-9]{64})$/;
const MIN_RESULT_CHARS = 4_096;
const MAX_RESULT_BYTES = 16 * 1024 * 1024;
const PAGE_UNIT = 256;

type ToolResult = Extract<Message, { role: 'toolResult' }>;
type TextPart = Extract<ToolResult['content'][number], { type: 'text' }>;

function key(result: ToolResult): string {
  return `${result.toolCallId}\0${result.toolName}\0${result.timestamp}`;
}

function textPart(result: ToolResult): TextPart | undefined {
  const first = result.content[0];
  return result.content.length === 1 && first?.type === 'text' ? first : undefined;
}

function continuationByte(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

/** References are scoped to an existing conversation and created only under input pressure. */
export function createToolResultReferences(sessionDirectory: string, sessionId: string) {
  const scope = createHash('sha256').update(sessionId).digest('hex').slice(0, 24);
  const directory = join(sessionDirectory, `tool-results-${scope}`);
  const previews = new Map<
    string,
    {
      original: WeakRef<TextPart>;
      length: number;
      digest: string;
      text: string;
    }
  >();

  async function verifyDirectory(create = false) {
    if (create)
      await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
    const stat = await lstat(directory);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      relative(directory, await realpath(directory))
    )
      throw new Error(TOOL_RESULT_SPACE_FAILURE);
  }

  function project(transcript: TranscriptContext): TranscriptContext {
    if (!previews.size) return transcript;
    let changed = false;
    const messages = transcript.messages.map((message) => {
      if (message.role !== 'toolResult') return message;
      const preview = previews.get(key(message));
      const part = textPart(message);
      if (!preview || !part || part.text.length !== preview.length) return message;
      if (preview.original.deref()?.text !== part.text) {
        // Pi can recreate message objects while loading the same saved turn.
        // Check content before applying a reference to a reconstructed result.
        if (createHash('sha256').update(part.text).digest('hex') !== preview.digest) return message;
        preview.original = new WeakRef(part);
      }
      changed = true;
      return { ...message, content: [{ type: 'text' as const, text: preview.text }] };
    });
    return changed ? normalizeContext({ messages }) : transcript;
  }

  async function compactLargest(
    transcript: TranscriptContext,
    signal?: AbortSignal,
  ): Promise<boolean> {
    let largest: { message: ToolResult; part: TextPart } | undefined;
    for (const message of transcript.messages) {
      if (message.role !== 'toolResult') continue;
      const part = textPart(message);
      if (
        !part ||
        part.text.length < MIN_RESULT_CHARS ||
        part.text.length > MAX_RESULT_BYTES ||
        (part.text.length > MAX_RESULT_BYTES / 3 && Buffer.byteLength(part.text) > MAX_RESULT_BYTES)
      )
        continue;
      if (previews.get(key(message))?.original.deref()?.text === part.text) continue;
      if (!largest || part.text.length > largest.part.text.length) largest = { message, part };
    }
    if (!largest) return false;

    signal?.throwIfAborted();
    const text = largest.part.text;
    const bytes = Buffer.byteLength(text);
    if (bytes > MAX_RESULT_BYTES) return false;
    const digest = createHash('sha256').update(text).digest('hex');
    const filename = join(directory, `${digest}.txt`);
    try {
      await verifyDirectory(true);
      const existing = await lstat(filename).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.size !== bytes))
        throw new Error(TOOL_RESULT_SPACE_FAILURE);
      if (!existing) {
        const staging = join(directory, `.${randomUUID()}.tmp`);
        try {
          await writeFile(staging, text, { mode: 0o600, flag: 'wx', signal });
          await rename(staging, filename);
        } finally {
          await unlink(staging).catch(() => {});
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      throw new Error(TOOL_RESULT_SPACE_FAILURE, { cause: error });
    }
    signal?.throwIfAborted();
    const reference = `loom-result:${scope}:${digest}`;
    previews.set(key(largest.message), {
      original: new WeakRef(largest.part),
      length: text.length,
      digest,
      text: [
        `A large tool result is available as ${reference} (${bytes} UTF-8 bytes).`,
        'Use read_file with this exact path to retrieve more. Its offset is a 1-based byte position. Follow the returned next offset.',
        'Beginning of saved result',
        text.slice(0, 768),
        'End of saved result',
        text.slice(-256),
      ].join('\n'),
    });
    return true;
  }

  async function read(
    reference: string,
    offset = 1,
    limit = 8,
    signal?: AbortSignal,
  ): Promise<string> {
    const match = TOOL_RESULT_REFERENCE.exec(reference);
    if (match?.[1] !== scope || !Number.isSafeInteger(offset) || offset < 1)
      throw new Error('This saved tool result is unavailable in the current conversation.');
    try {
      signal?.throwIfAborted();
      await verifyDirectory();
      const filename = join(directory, `${match[2]}.txt`);
      const stat = await lstat(filename);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_RESULT_BYTES)
        throw new Error('Invalid saved tool result');
      const size = Math.min(16, Math.max(1, limit)) * PAGE_UNIT;
      const buffer = Buffer.alloc(size + 4);
      const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset - 1);
        signal?.throwIfAborted();
        if (!bytesRead) return 'End of saved tool result.';
        let start = 0;
        while (start < bytesRead && continuationByte(buffer[start])) start++;
        let end = Math.min(bytesRead, size);
        while (end > start && end < bytesRead && continuationByte(buffer[end])) end--;
        const next = offset + end;
        const range = `Bytes ${offset + start}–${next - 1} of ${stat.size}.`;
        const more = next <= stat.size ? ` Next offset: ${next}.` : ' End of result.';
        return `${range}${more}\n${buffer.toString('utf8', start, end)}`;
      } finally {
        await handle.close();
      }
    } catch (error) {
      signal?.throwIfAborted();
      throw new Error('This saved tool result is unavailable in the current conversation.', {
        cause: error,
      });
    }
  }

  return { project, compactLargest, read };
}

export type ToolResultReferences = ReturnType<typeof createToolResultReferences>;
