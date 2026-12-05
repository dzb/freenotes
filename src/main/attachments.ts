import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { net, protocol } from 'electron';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import type { AttachmentRecord, NotebookData } from '../shared/types';
import type { NotebookDatabase } from './database';

export const ATTACHMENT_SCHEME = 'freenotes-asset';

const MIME_EXTENSIONS: Record<string, string> = {
  'image/avif': 'avif',
  'image/gif': 'gif',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/svg+xml': 'svg',
  'image/webp': 'webp',
};

const EXTENSION_MIMES: Record<string, string> = {
  avif: 'image/avif',
  gif: 'image/gif',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  svg: 'image/svg+xml',
  webp: 'image/webp',
};

const DATA_URL_PATTERN = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i;

export function registerAttachmentScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: ATTACHMENT_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
  ]);
}

export function mimeTypeForPath(filePath: string): string {
  const extension = path.extname(filePath).slice(1).toLowerCase();
  return EXTENSION_MIMES[extension] ?? 'application/octet-stream';
}

function extensionForMime(mimeType: string, fileName: string): string {
  return MIME_EXTENSIONS[mimeType] ?? (path.extname(fileName).slice(1).toLowerCase() || 'bin');
}

export function assetUrlFor(relativePath: string): string {
  return `${ATTACHMENT_SCHEME}:///${relativePath.split('/').map(encodeURIComponent).join('/')}`;
}

interface UrlAttribute {
  value: string;
  start: number;
  end: number;
}

function urlAttributes(html: string): UrlAttribute[] {
  if (!/freenotes-asset:|data:image\//i.test(html)) return [];
  const fragment = parseFragment(html, { sourceCodeLocationInfo: true });
  const urls: UrlAttribute[] = [];
  const visit = (node: DefaultTreeAdapterTypes.ChildNode) => {
    if (!('tagName' in node)) return;
    const name = node.tagName === 'img' ? 'src' : node.tagName === 'a' ? 'href' : undefined;
    if (name) {
      const attribute = node.attrs.find(attr => attr.name === name);
      const location = node.sourceCodeLocation?.attrs?.[name];
      if (attribute && location) {
        const raw = html.slice(location.startOffset, location.endOffset);
        const assignment = /^[^=]+=\s*/.exec(raw);
        if (assignment) urls.push({
          value: attribute.value.trim(),
          start: location.startOffset + assignment[0].length,
          end: location.endOffset,
        });
      }
    }
    for (const child of node.childNodes) visit(child);
  };
  for (const child of fragment.childNodes) visit(child);
  return urls.sort((left, right) => left.start - right.start);
}

function replaceUrls(html: string, urls: UrlAttribute[], values: Map<string, string>): string {
  let end = 0;
  const pieces: string[] = [];
  for (const url of urls) {
    const replacement = values.get(url.value);
    if (replacement === undefined) continue;
    pieces.push(html.slice(end, url.start), '"', replacement.replaceAll('&', '&amp;').replaceAll('"', '&quot;'), '"');
    end = url.end;
  }
  return pieces.join('') + html.slice(end);
}

function assetPath(value: string): string | undefined {
  if (!value.toLowerCase().startsWith(ATTACHMENT_SCHEME + '://')) return;
  try {
    const url = new URL(value);
    const relativePath = decodeURIComponent(url.hostname + url.pathname).replace(/^\/+/, '');
    if (relativePath.startsWith('attachments/')) return relativePath;
  } catch {
    // Keep invalid attributes untouched.
  }
}

export function referencedAttachmentPaths(html: string): Set<string> {
  const paths = new Set<string>();
  for (const { value } of urlAttributes(html)) {
    const relativePath = assetPath(value);
    if (relativePath) paths.add(relativePath);
  }
  return paths;
}

export function replaceAssetPaths(html: string, aliases: Map<string, string>): string {
  const urls = urlAttributes(html);
  const replacements = new Map<string, string>();
  for (const { value } of urls) {
    const relativePath = assetPath(value);
    const canonical = relativePath && aliases.get(relativePath);
    if (canonical) replacements.set(value, assetUrlFor(canonical));
  }
  return replaceUrls(html, urls, replacements);
}

export class AttachmentStore {
  readonly attachmentsDir: string;
  private pendingSaves = new Map<string, Promise<AttachmentRecord>>();

  constructor(
    private readonly userDataDir: string,
    private readonly database: NotebookDatabase,
  ) {
    this.attachmentsDir = path.join(userDataDir, 'attachments');
    fs.mkdirSync(this.attachmentsDir, { recursive: true });
  }

  resolveRelativePath(relativePath: string): string {
    const normalized = path.posix.normalize(relativePath.replaceAll('\\', '/'));
    if (!normalized.startsWith('attachments/') || normalized.includes('..')) {
      throw new Error('附件路径无效。');
    }
    const resolved = path.resolve(this.userDataDir, normalized);
    if (resolved !== this.attachmentsDir && !resolved.startsWith(`${this.attachmentsDir}${path.sep}`)) {
      throw new Error('附件路径超出允许范围。');
    }
    return resolved;
  }

  private async writeBufferAtomically(targetPath: string, data: Uint8Array): Promise<void> {
    await fsp.mkdir(path.dirname(targetPath), { recursive: true });
    const tempPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const handle = await fsp.open(tempPath, 'w', 0o600);
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fsp.rename(tempPath, targetPath);
    } catch (error) {
      await fsp.rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  listAttachments(): AttachmentRecord[] {
    return this.database.getAllAttachments();
  }

  async describeUnindexedAttachment(relativePath: string): Promise<AttachmentRecord> {
    const filePath = this.resolveRelativePath(relativePath);
    const data = await fsp.readFile(filePath);
    const sha256 = createHash('sha256').update(data).digest('hex');
    const attachment: AttachmentRecord = {
      id: sha256,
      relativePath,
      fileName: path.basename(filePath),
      mimeType: mimeTypeForPath(filePath),
      byteSize: data.byteLength,
      sha256,
      createdAt: Date.now(),
    };
    return attachment;
  }

  private makeRecord(data: Uint8Array, fileName: string, mimeType: string): AttachmentRecord {
    if (!mimeType.startsWith('image/')) throw new Error('只支持图片附件。');
    if (!data.byteLength) throw new Error('附件内容为空。');
    const sha256 = createHash('sha256').update(data).digest('hex');
    const extension = extensionForMime(mimeType, fileName);
    return {
      id: sha256,
      relativePath: `attachments/${sha256.slice(0, 2)}/${sha256}.${extension}`,
      fileName: fileName.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim() || `image.${extension}`,
      mimeType,
      byteSize: data.byteLength,
      sha256,
      createdAt: Date.now(),
    };
  }

  async stageAttachment(record: AttachmentRecord, data: Uint8Array, repairExisting = false): Promise<void> {
    if (record.id !== record.sha256 || data.byteLength !== record.byteSize ||
        createHash('sha256').update(data).digest('hex') !== record.sha256) {
      throw new Error('附件内容与索引不符。');
    }
    const targetPath = this.resolveRelativePath(record.relativePath);
    try {
      const existing = await fsp.readFile(targetPath);
      if (createHash('sha256').update(existing).digest('hex') === record.sha256) return;
      if (!repairExisting) throw new Error('现有附件文件与待保存的内容不一致。');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await this.writeBufferAtomically(targetPath, data);
  }

  async saveBuffer(data: Uint8Array, fileName: string, mimeType: string): Promise<AttachmentRecord> {
    const candidate = this.makeRecord(data, fileName, mimeType);
    const pending = this.pendingSaves.get(candidate.id);
    if (pending) return pending;
    const record = this.database.getAttachmentById(candidate.id) ?? candidate;
    const save = this.stageAttachment(record, data, true).then(() => {
      this.database.saveAttachments([record]);
      return record;
    });
    this.pendingSaves.set(record.id, save);
    try {
      return await save;
    } finally {
      this.pendingSaves.delete(record.id);
    }
  }

  async migrateInlineImages(
    html: string,
    known = new Map(this.listAttachments().map(record => [record.id, record])),
  ): Promise<{ html: string; attachments: AttachmentRecord[] }> {
    const urls = urlAttributes(html);
    const replacements = new Map<string, string>();
    const attachments = new Map<string, AttachmentRecord>();
    for (const { value } of urls) {
      if (replacements.has(value)) continue;
      const match = DATA_URL_PATTERN.exec(value);
      if (!match) continue;
      const mimeType = match[1].toLowerCase();
      const bytes = Buffer.from(match[2], 'base64');
      if (!bytes.length) continue;
      const candidate = this.makeRecord(bytes, `image.${extensionForMime(mimeType, '')}`, mimeType);
      const record = known.get(candidate.id) ?? candidate;
      await this.stageAttachment(record, bytes);
      known.set(record.id, record);
      attachments.set(record.id, record);
      replacements.set(value, assetUrlFor(record.relativePath));
    }
    return { html: replaceUrls(html, urls, replacements), attachments: [...attachments.values()] };
  }

  async inlineAssets(html: string): Promise<string> {
    const urls = urlAttributes(html);
    const byPath = new Map(this.listAttachments().map(record => [record.relativePath, record]));
    const replacements = new Map<string, string>();
    for (const { value } of urls) {
      const relativePath = assetPath(value);
      if (!relativePath || replacements.has(value)) continue;
      const filePath = this.resolveRelativePath(relativePath);
      const data = await fsp.readFile(filePath);
      const mimeType = byPath.get(relativePath)?.mimeType ?? mimeTypeForPath(filePath);
      replacements.set(value, `data:${mimeType};base64,${data.toString('base64')}`);
    }
    return replaceUrls(html, urls, replacements);
  }
}

export function registerAttachmentProtocol(store: AttachmentStore): void {
  protocol.handle(ATTACHMENT_SCHEME, async (request) => {
    try {
      const url = new URL(request.url);
      const relativePath = decodeURIComponent(`${url.hostname}${url.pathname}`).replace(/^\/+/, '');
      const filePath = store.resolveRelativePath(relativePath);
      return await net.fetch(pathToFileURL(filePath).toString());
    } catch (error) {
      console.warn('[freenotes] Failed to serve attachment:', request.url, error);
      return new Response('Not found', { status: 404 });
    }
  });
}

export async function migrateNotebookInlineImages(
  data: NotebookData,
  store: AttachmentStore,
  restoredAttachments: AttachmentRecord[] = [],
): Promise<{ data: NotebookData; attachments: AttachmentRecord[] }> {
  const known = new Map([...store.listAttachments(), ...restoredAttachments].map(record => [record.id, record]));
  const attachmentMap = new Map<string, AttachmentRecord>();
  const notes = [];
  for (const note of data.notes) {
    const migrated = await store.migrateInlineImages(note.content, known);
    notes.push({ ...note, content: migrated.html });
    for (const attachment of migrated.attachments) {
      attachmentMap.set(attachment.relativePath, attachment);
    }
  }
  return {
    data: { ...data, notes },
    attachments: [...attachmentMap.values()],
  };
}
