import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { NotFoundError, type IBlobStorageService, type UploadStreamOptions } from '@cloudpulse/domain';

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/**
 * Local filesystem/in-memory Blob Storage adapter for development and testing.
 * Explicitly NOT Azure Blob Storage.
 */
export class LocalBlobStorageService implements IBlobStorageService {
  private readonly memoryStore = new Map<string, Buffer>();

  constructor(private readonly baseDir?: string) {}

  private resolveSafePath(container: string, blobPath: string): string {
    const safeContainer = container.replace(/[^a-zA-Z0-9_-]/g, '_');
    const normalizedPath = blobPath.replace(/^\/+/, '');
    const target = resolve(this.baseDir!, safeContainer, normalizedPath);
    const root = resolve(this.baseDir!, safeContainer);
    if (!target.startsWith(root)) {
      throw new Error('Invalid blob path traversal');
    }
    return target;
  }

  private memKey(container: string, blobPath: string): string {
    return `${container}/${blobPath}`;
  }

  async upload(options: UploadStreamOptions): Promise<{ blobPath: string; sizeBytes: number }> {
    const buffer = Buffer.isBuffer(options.data)
      ? options.data
      : await streamToBuffer(options.data);

    if (this.baseDir) {
      const fullPath = this.resolveSafePath(options.container, options.blobPath);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, buffer);
    } else {
      this.memoryStore.set(this.memKey(options.container, options.blobPath), Buffer.from(buffer));
    }

    return { blobPath: options.blobPath, sizeBytes: buffer.byteLength };
  }

  async downloadBuffer(container: string, blobPath: string): Promise<Buffer> {
    if (this.baseDir) {
      const fullPath = this.resolveSafePath(container, blobPath);
      if (!existsSync(fullPath)) {
        throw new NotFoundError(`Local blob not found: ${container}/${blobPath}`);
      }
      return readFileSync(fullPath);
    }

    const buf = this.memoryStore.get(this.memKey(container, blobPath));
    if (!buf) {
      throw new NotFoundError(`Local blob not found: ${container}/${blobPath}`);
    }
    return Buffer.from(buf);
  }

  async deleteIfExists(container: string, blobPath: string): Promise<void> {
    if (this.baseDir) {
      const fullPath = this.resolveSafePath(container, blobPath);
      if (existsSync(fullPath)) {
        rmSync(fullPath, { force: true });
      }
    } else {
      this.memoryStore.delete(this.memKey(container, blobPath));
    }
  }

  async generateReadSasUrl(
    container: string,
    blobPath: string,
    expiresInSeconds: number,
    downloadFilename?: string,
  ): Promise<string> {
    const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
    const params = new URLSearchParams({
      container,
      path: blobPath,
      exp: String(exp),
      ...(downloadFilename ? { filename: downloadFilename } : {}),
    });
    return `/api/v1/jobs/local-blob?${params.toString()}`;
  }
}

export function localBlobPathJoin(baseDir: string, container: string, blobPath: string): string {
  return join(baseDir, container, blobPath);
}
