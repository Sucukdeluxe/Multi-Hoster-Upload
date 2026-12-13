const fs = require('node:fs/promises');
const path = require('node:path');
const { constants } = require('node:fs');
const { createHash } = require('node:crypto');
const { McpAccessError, resolveGrantedFile, isProtectedPath, samePath } = require('./mcp-access');

const MAX_CONCURRENT_HASHES = 4;

function createMcpFiles({ getGrants, trashFile, getProtectedPaths = () => [] }) {
  let hashing = 0;
  const guard = context => {
    if (context.signal?.aborted || Date.now() >= context.deadline) throw new McpAccessError('REQUEST_EXPIRED');
  };
  const metadata = stat => ({ size: stat.size, modifiedAt: stat.mtime.toISOString(), directory: stat.isDirectory(), file: stat.isFile() });
  return {
    mhu_files_roots: async () => getGrants().map(({ id, label, readOnly, allowTransfer }) => ({ id, label, readOnly: readOnly !== false, allowTransfer: allowTransfer === true })),
    mhu_files_stat: async (args, context) => {
      guard(context);
      const target = await resolveGrantedFile(getGrants(), args.rootId, args.relativePath, { protectedPaths: getProtectedPaths });
      return { ...metadata(target.stat), relativePath: args.relativePath };
    },
    mhu_files_list: async (args, context) => {
      const target = await resolveGrantedFile(getGrants(), args.rootId, args.relativePath || '', { protectedPaths: getProtectedPaths });
      if (!target.stat.isDirectory()) throw new McpAccessError('NOT_A_DIRECTORY');
      const protectedList = typeof getProtectedPaths === 'function' ? getProtectedPaths() : [];
      const hasProtected = Array.isArray(protectedList) && protectedList.length > 0;
      const names = [];
      for await (const entry of await fs.opendir(target.path)) {
        guard(context);
        if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) continue;
        if (hasProtected && await isProtectedPath(path.join(target.path, entry.name), protectedList)) continue;
        names.push({ name: entry.name, directory: entry.isDirectory() });
        if (names.length > 100000) throw new McpAccessError('DIRECTORY_TOO_LARGE');
      }
      names.sort((a, b) => a.name.localeCompare(b.name));
      const offset = args.offset || 0;
      const limit = args.limit || 100;
      return { total: names.length, offset, items: names.slice(offset, offset + limit), nextOffset: offset + limit < names.length ? offset + limit : null };
    },
    mhu_files_hash: async (args, context) => {
      guard(context);
      const target = await resolveGrantedFile(getGrants(), args.rootId, args.relativePath, { regularFile: true, protectedPaths: getProtectedPaths });
      if (target.stat.size > 32 * 1024 ** 3) throw new McpAccessError('FILE_TOO_LARGE');
      if (hashing >= MAX_CONCURRENT_HASHES) throw new McpAccessError('TOO_MANY_REQUESTS');
      hashing++;
      let file;
      try {
        file = await fs.open(target.path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
        const initial = await file.stat();
        if (initial.ino !== target.stat.ino || initial.dev !== target.stat.dev || initial.size !== target.stat.size || !initial.isFile()) throw new McpAccessError('FILE_CHANGED');
        const algorithm = args.algorithm || 'sha256';
        const hash = createHash(algorithm);
        const buffer = Buffer.alloc(256 * 1024);
        let offset = 0;
        while (offset < initial.size) {
          guard(context);
          const count = Math.min(buffer.length, initial.size - offset);
          const { bytesRead } = await file.read(buffer, 0, count, offset);
          if (!bytesRead) throw new McpAccessError('FILE_CHANGED');
          hash.update(buffer.subarray(0, bytesRead));
          offset += bytesRead;
        }
        const final = await file.stat();
        if (initial.size !== final.size || initial.mtimeMs !== final.mtimeMs || initial.ctimeMs !== final.ctimeMs || initial.ino !== final.ino || initial.dev !== final.dev) throw new McpAccessError('FILE_CHANGED');
        return { algorithm, digest: hash.digest('hex'), size: final.size };
      } finally {
        hashing--;
        if (file) await file.close().catch(() => {});
      }
    },
    mhu_files_delete: async (args, context) => {
      guard(context);
      const target = await resolveGrantedFile(getGrants(), args.rootId, args.relativePath, { regularFile: true, write: true, protectedPaths: getProtectedPaths });
      const checked = await fs.lstat(target.path);
      if (checked.isSymbolicLink() || checked.ino !== target.stat.ino || checked.dev !== target.stat.dev) throw new McpAccessError('FILE_CHANGED');
      const current = await resolveGrantedFile(getGrants(), args.rootId, args.relativePath, { regularFile: true, write: true, protectedPaths: getProtectedPaths });
      if (!samePath(current.path, target.path) || current.stat.ino !== checked.ino || current.stat.dev !== checked.dev) throw new McpAccessError('FILE_CHANGED');
      guard(context);
      if (typeof trashFile !== 'function') throw new McpAccessError('TOOL_UNAVAILABLE');
      await trashFile(path.normalize(target.path));
      return { trashed: true, relativePath: args.relativePath };
    }
  };
}

module.exports = { createMcpFiles };
