// Downloads the pinned observability tools into .tools/ and verifies SHA-256 before extracting.
// Usage: npm run tools [-- name ...]. Without names it fetches all of them.
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

type Tool = {
  name: string;
  version: string;
  url: string;
  sha256: string;
  /** Leading folders to drop. Windows cannot start a program whose path is longer than about 260 characters. */
  strip?: number;
};

const run = promisify(execFile);
const root = path.resolve(import.meta.dirname, '..');
const toolsDir = path.join(root, '.tools');

if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error(`tools.json only pins Windows x64 builds, but this is ${process.platform}-${process.arch}`);
}

// Speed can differ a thousandfold between connections to the same CDN, and one bad connection used to
// stall the whole download. Small ranges on several connections, each with a deadline, avoid that.
const RANGE_BYTES = 8 * 1024 * 1024;
const CONNECTIONS = 8;
const ATTEMPT_MS = 15_000;
const MAX_FAILURES = 5;

async function downloadRange(url: string, file: FileHandle, position: number, end: number): Promise<void> {
  let failures = 0;
  while (position < end) {
    const resumedFrom = position;
    try {
      const response = await fetch(url, {
        headers: { range: `bytes=${position}-${end - 1}` },
        signal: AbortSignal.timeout(ATTEMPT_MS),
      });
      if (response.status !== 206 || !response.body) throw new Error(`HTTP ${response.status} from ${url}`);
      for await (const chunk of response.body) {
        await file.write(chunk, 0, chunk.length, position);
        position += chunk.length;
      }
    } catch (error) {
      // A slow attempt that still made progress is resumed on a new connection and is not a failure.
      if (position === resumedFrom && ++failures === MAX_FAILURES) throw error;
    }
  }
}

async function download(url: string, target: string): Promise<void> {
  const head = await fetch(url, { method: 'HEAD' });
  const size = Number(head.headers.get('content-length'));
  if (!head.ok || !size) throw new Error(`HTTP ${head.status} from ${url}`);

  const file = await open(target, 'w');
  try {
    let next = 0;
    const worker = async () => {
      while (next < size) {
        const start = next;
        next += RANGE_BYTES;
        await downloadRange(url, file, start, Math.min(start + RANGE_BYTES, size));
      }
    };
    await Promise.all(Array.from({ length: CONNECTIONS }, worker));
  } finally {
    await file.close();
  }
}

async function fetchTool(tool: Tool): Promise<void> {
  const target = path.join(toolsDir, `${tool.name}-${tool.version}`);
  if (existsSync(target)) {
    console.log(`${tool.name} ${tool.version}: already installed`);
    return;
  }

  const archive = `${target}.archive`;
  const staging = `${target}.partial`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });

  await download(tool.url, archive);

  const hash = createHash('sha256');
  await pipeline(createReadStream(archive), hash);
  const actual = hash.digest('hex');
  if (actual !== tool.sha256) {
    await rm(archive);
    throw new Error(`${tool.name}: SHA-256 mismatch, expected ${tool.sha256} but got ${actual}`);
  }
  console.log(`${tool.name} ${tool.version}: checksum OK, extracting`);

  // Windows ships bsdtar, which also reads zip files. The full path avoids Git Bash's tar, which reads "C:" as a remote host.
  const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  await run(tar, ['-xf', archive, '-C', staging, '--strip-components', String(tool.strip ?? 0)]);
  await rename(staging, target); // The final name only ever exists for a complete install.
  await rm(archive);
  console.log(`${tool.name} ${tool.version}: installed`);
}

const pinned: Tool[] = JSON.parse(await readFile(path.join(root, 'scripts', 'tools.json'), 'utf8'));
const names = process.argv.slice(2);
const unknown = names.filter((name) => !pinned.some((tool) => tool.name === name));
if (unknown.length > 0) throw new Error(`Not in tools.json: ${unknown.join(', ')}`);
const tools = names.length > 0 ? pinned.filter((tool) => names.includes(tool.name)) : pinned;
await mkdir(toolsDir, { recursive: true });
const results = await Promise.allSettled(tools.map(fetchTool));
const failures = results.filter((r) => r.status === 'rejected');
for (const failure of failures) console.error(String(failure.reason));
if (failures.length > 0) process.exitCode = 1;
