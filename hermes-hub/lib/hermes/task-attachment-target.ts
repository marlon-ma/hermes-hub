import "server-only";

import { lstat, readFile } from "node:fs/promises";

/**
 * Shared by the attachment read and write routes: the validated ids and the
 * runtime → container lookup. Task content lives in the runtime's container;
 * the Hub reaches it over `docker exec` as the runtime user.
 */
export const TASK_ID = /^[A-Za-z0-9_-]{1,128}$/;
// Agents name files in their own language; letters and digits from any
// script are fine. Path separators and dot-segments are rejected by callers.
export const FILE_NAME = /^[\p{L}\p{N}][\p{L}\p{N}._ ()+-]{0,127}$/u;
export const RUNTIME_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTAINER = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

export async function containerForRuntime(runtimeId: string): Promise<string | null> {
  const path = process.env.HERMES_RUNTIME_TARGETS_FILE;
  if (!path) return null;
  try {
    const metadata = await lstat(path);
    if (metadata.isSymbolicLink() || !metadata.isFile() || (metadata.mode & 0o077) !== 0) return null;
    const raw = await readFile(path, "utf8");
    const targets = JSON.parse(raw) as Record<string, { container_ref?: unknown }>;
    const entry = targets[runtimeId];
    const ref = entry && typeof entry.container_ref === "string" ? entry.container_ref : null;
    return ref && CONTAINER.test(ref) ? ref : null;
  } catch {
    return null;
  }
}

export const BOARD_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// Pin every directory below the trusted runtime home. In particular, a named
// board's attachment directory cannot redirect reads into another board.
const ATTACHMENT_OPEN_SCRIPT = String.raw`
import os, re, stat, sys
board, task, name = sys.argv[1:4]
root = sys.argv[4] if len(sys.argv) > 4 else '/opt/data'
if not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,63}', board) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', task): raise ValueError('invalid scope')
if not name or '..' in name or '/' in name or '\\' in name: raise ValueError('invalid name')
fds = []
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
fd = os.open(root, flags); fds.append(fd)
parts = ['kanban'] + ([] if board == 'default' else ['boards', board])
for part in parts:
    fd = os.open(part, flags, dir_fd=fd); fds.append(fd)
`;
export const TASK_ATTACHMENT_READ_SCRIPT = ATTACHMENT_OPEN_SCRIPT + String.raw`
try:
    for part in ['attachments', task]:
        fd = os.open(part, flags, dir_fd=fd); fds.append(fd)
    handle = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd); fds.append(handle)
    if not stat.S_ISREG(os.fstat(handle).st_mode): raise ValueError('not a regular file')
    while True:
        data = os.read(handle, 65536)
        if not data: break
        sys.stdout.buffer.write(data)
finally:
    for handle in reversed(fds): os.close(handle)
`;
export const TASK_ATTACHMENT_WRITE_SCRIPT = ATTACHMENT_OPEN_SCRIPT + String.raw`
try:
    for part in ['attachments', task]:
        try: os.mkdir(part, 0o700, dir_fd=fd)
        except FileExistsError: pass
        fd = os.open(part, flags, dir_fd=fd); fds.append(fd)
    names = os.listdir(fd)
    if name not in names and len(names) >= 100: raise ValueError('too_many')
    data = sys.stdin.buffer.read(25 * 1024 * 1024 + 1)
    if len(data) > 25 * 1024 * 1024: raise ValueError('too_large')
    handle = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=fd); fds.append(handle)
    if not stat.S_ISREG(os.fstat(handle).st_mode): raise ValueError('not a regular file')
    os.ftruncate(handle, 0)
    with os.fdopen(os.dup(handle), 'wb') as output: output.write(data)
finally:
    for handle in reversed(fds): os.close(handle)
`;
