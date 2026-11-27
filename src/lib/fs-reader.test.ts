import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearInMemoryMetaCache,
  getAllProjects,
  getCodexAllProjects,
  getGeminiAllProjects,
  type LoadProjectsProgress,
} from './fs-reader';
import {
  openJournalDB,
  SESSION_META_CACHE_STORE_NAME,
} from './journal-db';
import { loadProviderMetaCache } from './meta-cache';

interface MockFileSpec {
  content: string;
  lastModified: number;
  size?: number;
  textSpy: ReturnType<typeof vi.fn<() => Promise<string>>>;
}

type MockTree = { [name: string]: MockFileSpec | MockTree };

function makeFileSpec(content: string, lastModified = 1000, size?: number): MockFileSpec {
  const spec: MockFileSpec = {
    content,
    lastModified,
    size,
    textSpy: vi.fn(async () => spec.content),
  };
  return spec;
}

function isFileSpec(value: MockFileSpec | MockTree): value is MockFileSpec {
  return 'content' in value && typeof value.textSpy === 'function';
}

function createMockFileHandle(spec: MockFileSpec): FileSystemFileHandle {
  return {
    kind: 'file',
    name: '',
    getFile: async () => ({
      lastModified: spec.lastModified,
      size: spec.size ?? spec.content.length,
      text: spec.textSpy,
    } as unknown as File),
  } as unknown as FileSystemFileHandle;
}

function createMockDirHandle(tree: MockTree, name = 'root'): FileSystemDirectoryHandle {
  const dirHandle = {
    kind: 'directory',
    name,
    async *entries() {
      for (const [entryName, value] of Object.entries(tree)) {
        if (isFileSpec(value)) {
          yield [entryName, createMockFileHandle(value)] as const;
        } else {
          yield [entryName, createMockDirHandle(value, entryName)] as const;
        }
      }
    },
    async getDirectoryHandle(childName: string) {
      const value = tree[childName];
      if (!value || isFileSpec(value)) {
        throw new DOMException(`Directory not found: ${childName}`, 'NotFoundError');
      }
      return createMockDirHandle(value, childName);
    },
    async getFileHandle(childName: string) {
      const value = tree[childName];
      if (!value || !isFileSpec(value)) {
        throw new DOMException(`File not found: ${childName}`, 'NotFoundError');
      }
      return createMockFileHandle(value);
    },
  };
  return dirHandle as unknown as FileSystemDirectoryHandle;
}

async function clearMetaCacheStore() {
  const db = await openJournalDB();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(SESSION_META_CACHE_STORE_NAME, 'readwrite');
    tx.objectStore(SESSION_META_CACHE_STORE_NAME).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function claudeJsonl(title: string, timestamp: string, cwd = '/workspace/app') {
  return [
    JSON.stringify({
      type: 'user',
      cwd,
      timestamp,
      message: { content: title },
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp,
      message: { model: 'claude-sonnet', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 5 } },
    }),
  ].join('\n');
}

function codexJsonl(title: string, timestamp: string, cwd = '/workspace/codex-app') {
  return [
    JSON.stringify({
      type: 'session_meta',
      payload: { cwd, model_provider: 'openai' },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp,
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: title }] },
    }),
  ].join('\n');
}

function geminiTranscript(timestamp: string, prompt: string) {
  return [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      created_at: timestamp,
      content: `<USER_REQUEST>${prompt}</USER_REQUEST>`,
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      created_at: timestamp,
      content: 'Done',
    }),
  ].join('\n');
}

describe('fs-reader persistent metadata cache, concurrency, and progress', () => {
  beforeEach(async () => {
    clearInMemoryMetaCache();
    await clearMetaCacheStore();
  });

  it('caches Claude session metadata in IndexedDB across memory cache clears and reports progress', async () => {
    const fileA = makeFileSpec(claudeJsonl('First prompt', '2026-08-01T10:00:00Z'), 1000);
    const fileB = makeFileSpec(claudeJsonl('Second prompt', '2026-08-02T10:00:00Z'), 2000);
    const root = createMockDirHandle({
      '-workspace-app': {
        'session-a.jsonl': fileA,
        'session-b.jsonl': fileB,
      },
    });

    const progressUpdates: LoadProjectsProgress[] = [];
    const coldProjects = await getAllProjects(root, {
      onProgress: (p) => progressUpdates.push(p),
    });

    expect(coldProjects).toHaveLength(1);
    expect(coldProjects[0].sessions.map(s => s.id)).toEqual(['session-b', 'session-a']);
    expect(fileA.textSpy).toHaveBeenCalledTimes(1);
    expect(fileB.textSpy).toHaveBeenCalledTimes(1);
    expect(progressUpdates[0]).toEqual({ loaded: 0, total: 2 });
    expect(progressUpdates[progressUpdates.length - 1]).toEqual({ loaded: 2, total: 2 });

    // Simulate a full page reload by wiping the in-memory cache.
    clearInMemoryMetaCache();
    fileA.textSpy.mockClear();
    fileB.textSpy.mockClear();

    const warmProjects = await getAllProjects(root);
    expect(warmProjects).toEqual(coldProjects);
    expect(fileA.textSpy).not.toHaveBeenCalled();
    expect(fileB.textSpy).not.toHaveBeenCalled();
  });

  it('invalidates only changed Claude files and prunes deleted files from IndexedDB', async () => {
    const fileA = makeFileSpec(claudeJsonl('Alpha', '2026-08-01T10:00:00Z'), 1000);
    const fileB = makeFileSpec(claudeJsonl('Beta', '2026-08-02T10:00:00Z'), 2000);
    const dirTree: MockTree = {
      '-workspace-app': {
        'session-a.jsonl': fileA,
        'session-b.jsonl': fileB,
      },
    };
    const root = createMockDirHandle(dirTree);

    await getAllProjects(root);
    expect((await loadProviderMetaCache('claude')).size).toBe(2);

    // Mutate fileA's mtime & content, and delete fileB.
    clearInMemoryMetaCache();
    fileA.textSpy.mockClear();
    fileA.content = claudeJsonl('Alpha updated', '2026-08-03T10:00:00Z');
    fileA.lastModified = 3000;
    delete (dirTree['-workspace-app'] as MockTree)['session-b.jsonl'];

    const updatedProjects = await getAllProjects(root);
    expect(fileA.textSpy).toHaveBeenCalledTimes(1);
    expect(updatedProjects[0].sessions).toHaveLength(1);
    expect(updatedProjects[0].sessions[0].title).toBe('Alpha updated');

    const cached = await loadProviderMetaCache('claude');
    expect(cached.size).toBe(1);
    expect(cached.has('claude:-workspace-app/session-a.jsonl')).toBe(true);
    expect(cached.has('claude:-workspace-app/session-b.jsonl')).toBe(false);

    // Mutating only size (keeping lastModified) also invalidates.
    clearInMemoryMetaCache();
    fileA.textSpy.mockClear();
    fileA.size = 9999;
    await getAllProjects(root);
    expect(fileA.textSpy).toHaveBeenCalledTimes(1);
  });

  it('caches Codex nested sessions in IndexedDB across reloads', async () => {
    const file1 = makeFileSpec(codexJsonl('Fix build', '2026-08-01T12:00:00Z'), 5000);
    const root = createMockDirHandle({
      '2026': {
        '08': {
          '01': {
            'rollout-1.jsonl': file1,
          },
        },
      },
    });

    const cold = await getCodexAllProjects(root);
    expect(cold).toHaveLength(1);
    expect(cold[0].sessions[0].title).toBe('Fix build');
    expect(file1.textSpy).toHaveBeenCalledTimes(1);

    clearInMemoryMetaCache();
    file1.textSpy.mockClear();

    const warm = await getCodexAllProjects(root);
    expect(warm).toEqual(cold);
    expect(file1.textSpy).not.toHaveBeenCalled();
  });

  it('caches Gemini sessions and invalidates when history.jsonl workspace mapping changes', async () => {
    const historyFile = makeFileSpec(
      JSON.stringify({ conversationId: 'conv-1', workspace: '/Users/dev/proj-one' }),
      100,
    );
    const transcriptFile = makeFileSpec(
      geminiTranscript('2026-08-05T09:00:00Z', 'Hello Antigravity'),
      7000,
    );
    const root = createMockDirHandle({
      'history.jsonl': historyFile,
      brain: {
        scratch: {},
        'conv-1': {
          '.system_generated': {
            logs: {
              'transcript.jsonl': transcriptFile,
            },
          },
        },
      },
    });

    const cold = await getGeminiAllProjects(root);
    expect(cold).toHaveLength(1);
    expect(cold[0].id).toBe('proj-one');
    expect(transcriptFile.textSpy).toHaveBeenCalledTimes(1);

    clearInMemoryMetaCache();
    transcriptFile.textSpy.mockClear();

    const warm = await getGeminiAllProjects(root);
    expect(warm).toEqual(cold);
    expect(transcriptFile.textSpy).not.toHaveBeenCalled();

    // Update workspace mapping while keeping transcript mtime/size untouched.
    clearInMemoryMetaCache();
    historyFile.content = JSON.stringify({ conversationId: 'conv-1', workspace: '/Users/dev/proj-two' });
    const remapped = await getGeminiAllProjects(root);
    expect(remapped[0].id).toBe('proj-two');
    expect(remapped[0].sessions[0].projectId).toBe('proj-two');
    expect(transcriptFile.textSpy).toHaveBeenCalledTimes(1);
  });

  it('stops scanning early when cancelled without pruning persisted entries', async () => {
    const fileA = makeFileSpec(claudeJsonl('First', '2026-08-01T10:00:00Z'), 1000);
    const fileB = makeFileSpec(claudeJsonl('Second', '2026-08-02T10:00:00Z'), 2000);
    const root = createMockDirHandle({
      '-workspace-app': {
        'session-a.jsonl': fileA,
        'session-b.jsonl': fileB,
      },
    });

    await getAllProjects(root);
    expect((await loadProviderMetaCache('claude')).size).toBe(2);

    clearInMemoryMetaCache();
    fileA.textSpy.mockClear();
    fileB.textSpy.mockClear();

    const cancelledResult = await getAllProjects(root, {
      isCancelled: () => true,
    });

    expect(cancelledResult).toEqual([]);
    expect(fileA.textSpy).not.toHaveBeenCalled();
    expect(fileB.textSpy).not.toHaveBeenCalled();
    expect((await loadProviderMetaCache('claude')).size).toBe(2);
  });
});
