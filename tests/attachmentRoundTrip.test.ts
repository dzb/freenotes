import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ZipFile } from 'yazl';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AttachmentStore, assetUrlFor, referencedAttachmentPaths } from '../src/main/attachments';
import { exportBackupBundle, importBackupAttachments, cleanupBackupInspection, readBackupBundle } from '../src/main/backupBundle';
import { NotebookDatabase } from '../src/main/database';
import { DEFAULT_SETTINGS } from '../src/shared/settings';
import type { NotebookData } from '../src/shared/types';

const ui = vi.hoisted(() => ({ directory: '', destination: '' }));
vi.mock('electron', () => ({
  app: { getPath: () => ui.directory, getVersion: () => '1.0' },
  BrowserWindow: { getFocusedWindow: () => null },
  dialog: { showSaveDialog: async () => ({ canceled: false, filePath: ui.destination }) },
  net: {}, protocol: {},
}));

describe('attachment and backup round trips', () => {
  let database: NotebookDatabase;
  let store: AttachmentStore;
  let notebook: NotebookData;
  beforeEach(() => {
    ui.directory = fs.mkdtempSync(path.join(os.tmpdir(), 'freenotes-assets-'));
    ui.destination = path.join(ui.directory, 'notebook.zip');
    database = new NotebookDatabase(path.join(ui.directory, 'notes.db'));
    store = new AttachmentStore(ui.directory, database);
    notebook = { version: 1, settings: { ...DEFAULT_SETTINGS },
      folders: [{ id: 'folder', name: 'Work', createdAt: 1 }],
      notes: [{ id: 'note', folderId: 'folder', title: 'Example', content: '', text: '', pinned: false,
        createdAt: 1, updatedAt: 1, deletedAt: null }] };
  });
  afterEach(() => {
    vi.restoreAllMocks();
    database.close();
    fs.rmSync(ui.directory, { recursive: true, force: true });
  });

  it('migrates two complete image sources even when one data URL prefixes another', async () => {
    const html = '<img src="data:image/png;base64,YWJj"><img src="data:image/png;base64,YWJjZGVm">';
    const result = await store.migrateInlineImages(html);
    expect(result.html).toBe(result.attachments.map(a => `<img src="${assetUrlFor(a.relativePath)}">`).join(''));
  });

  it('preserves literal URLs inside a paragraph or a code sample', async () => {
    const html = '<p>data:image/png;base64,YWJj</p><code>freenotes-asset:///attachments/example.png</code>';
    expect(referencedAttachmentPaths(html).size).toBe(0);
    expect(await store.inlineAssets(html)).toBe(html);
    expect(await store.migrateInlineImages(html)).toEqual({ html, attachments: [] });
  });

  it('uses the stored MIME type when inlining images with an uncommon extension', async () => {
    const item = await store.saveBuffer(Buffer.from('bmp'), 'photo.bmp', 'image/bmp');
    const html = await store.inlineAssets(`<img src="${assetUrlFor(item.relativePath)}">`);
    expect(html).toContain('data:image/bmp;base64,');
  });

  it('retains the first asset path when the same bytes arrive with a MIME alias', async () => {
    const data = Buffer.from('same image data');
    const first = await store.saveBuffer(data, 'photo.jpg', 'image/jpeg');
    const repeated = await store.saveBuffer(data, 'copy.jpeg', 'image/jpg');
    expect(repeated.relativePath).toBe(first.relativePath);
    expect(store.listAttachments()).toEqual([first]);
  });

  it('preserves a previous ZIP when the replacement rename fails', async () => {
    fs.writeFileSync(ui.destination, 'previous backup');
    vi.spyOn(fsp, 'rename').mockRejectedValue(new Error('destination is busy'));
    expect((await exportBackupBundle(notebook, store)).ok).toBe(false);
    expect(fs.readFileSync(ui.destination, 'utf8')).toBe('previous backup');
  });

  it('reports an unreadable backup rather than publishing changed attachment bytes as valid', async () => {
    const item = await store.saveBuffer(Buffer.from('original'), 'p.jpg', 'image/jpeg');
    notebook.notes[0].content = `<img src="${assetUrlFor(item.relativePath)}">`;
    fs.writeFileSync(store.resolveRelativePath(item.relativePath), 'modified');
    fs.writeFileSync(ui.destination, 'previous');
    expect((await exportBackupBundle(notebook, store)).ok).toBe(false);
    expect(fs.readFileSync(ui.destination, 'utf8')).toBe('previous');
  });

  it('round-trips the original attachment creation time through a real ZIP', async () => {
    const item = await store.saveBuffer(Buffer.from('image'), 'picture.png', 'image/png');
    const dated = { ...item, createdAt: Date.UTC(2020, 4, 1) };
    database.saveAttachments([dated]);
    notebook.notes[0].content = `<img src="${assetUrlFor(item.relativePath)}">`;
    expect((await exportBackupBundle(notebook, store)).ok).toBe(true);
    const inspection = await readBackupBundle(ui.destination);
    try {
      expect(await importBackupAttachments(inspection, store)).toEqual([dated]);
    } finally {
      await cleanupBackupInspection(inspection);
    }
  });

  it('leaves the live attachment index intact if a restore fails while staging files', async () => {
    const data = Buffer.from('current');
    const current = await store.saveBuffer(data, 'current.png', 'image/png');
    const tempDir = fs.mkdtempSync(path.join(ui.directory, 'inspection-'));
    const extracted = path.join(tempDir, current.relativePath);
    fs.mkdirSync(path.dirname(extracted), { recursive: true });
    fs.writeFileSync(extracted, data);
    const first = { ...current, fileName: 'backup.png', createdAt: 123 };
    const missing = { ...first, relativePath: 'attachments/missing.png' };
    await expect(importBackupAttachments({ data: notebook, attachments: [first, missing], tempDir }, store)).rejects.toThrow();
    expect(store.listAttachments()).toEqual([current]);
  });
  it('rewrites real links while preserving identical literal URLs in the same note', async () => {
    const item = await store.saveBuffer(Buffer.from('image'), 'image.png', 'image/png');
    const url = assetUrlFor(item.relativePath);
    const html = `<a HREF='${url}'>link</a><code>${url}</code>`;
    const inlined = await store.inlineAssets(html);
    expect(inlined).toContain('data:image/png;base64,aW1hZ2U=');
    expect(inlined).toContain(`<code>${url}</code>`);
    expect(referencedAttachmentPaths(html)).toEqual(new Set([item.relativePath]));
  });

  it('keeps concurrent insertions of the same image on one stable path', async () => {
    const bytes = Buffer.from('shared bytes');
    const [first, second] = await Promise.all([
      store.saveBuffer(bytes, 'first.jpg', 'image/jpeg'),
      store.saveBuffer(bytes, 'second.jpeg', 'image/jpg'),
    ]);
    expect(second).toEqual(first);
    expect(store.listAttachments()).toEqual([first]);
  });

  it('exports legacy aliases without replacing the live attachment index', async () => {
    const bytes = Buffer.from('same historical image');
    const item = await store.saveBuffer(bytes, 'photo.jpg', 'image/jpeg');
    const alias = item.relativePath + '.jpeg';
    fs.writeFileSync(store.resolveRelativePath(alias), bytes);
    notebook.notes[0].content = [item.relativePath, alias].map(p => `<img src="${assetUrlFor(p)}">`).join('');
    expect((await exportBackupBundle(notebook, store)).ok).toBe(true);
    expect(store.listAttachments()).toEqual([item]);
    const restored = await readBackupBundle(ui.destination);
    try {
      expect(restored.attachments).toEqual([item]);
      expect(referencedAttachmentPaths(restored.data.notes[0].content)).toEqual(new Set([item.relativePath]));
    } finally {
      await cleanupBackupInspection(restored);
    }
  });

  it('restores a previously exported ZIP with multiple paths for one digest', async () => {
    const bytes = Buffer.from('legacy attachment bytes');
    const item = await store.saveBuffer(bytes, 'photo.jpg', 'image/jpeg');
    const alias = { ...item, relativePath: item.relativePath.replace(/\.jpg$/, '.jpeg'), mimeType: 'image/jpg' };
    const records = [item, alias];
    notebook.notes[0].content = records.map(r => `<img src="${assetUrlFor(r.relativePath)}">`).join('');
    const zip = new ZipFile();
    zip.addBuffer(Buffer.from(JSON.stringify({format: 'freenotes-backup', formatVersion: 2,
      appVersion: '1.0', exportedAt: 1, data: notebook, attachments: records})), 'backup.json');
    for (const record of records) zip.addBuffer(bytes, record.relativePath);
    zip.end();
    await pipeline(zip.outputStream as Readable, fs.createWriteStream(ui.destination));
    const restored = await readBackupBundle(ui.destination);
    try {
      const staged = await importBackupAttachments(restored, store);
      expect(database.replace(restored.data, staged).ok).toBe(true);
      expect(staged).toEqual([item]);
      expect(referencedAttachmentPaths(database.load()!.notes[0].content)).toEqual(new Set([item.relativePath]));
    } finally {
      await cleanupBackupInspection(restored);
    }
  });

});
