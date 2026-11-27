import { Project, Provider, SessionMeta, TokenUsage, Message, ContentBlock, ConversationData } from '@/types';
import {
  buildCodexMessages,
  codexMessageText,
  parseCodexSessionMeta,
} from '@/lib/codex-shared';
import { extractClaudeTitle } from '@/lib/claude-title';
import {
  type CachedSessionMetaRecord,
  loadProviderMetaCache,
  makeMetaCacheKey,
  META_CACHE_SCHEMA_VERSION,
  saveProviderMetaCache,
} from '@/lib/meta-cache';

const READ_CONCURRENCY = 6;

export interface LoadProjectsProgress {
  loaded: number;
  total: number;
}

export interface LoadProjectsOptions {
  onProgress?: (progress: LoadProjectsProgress) => void;
  isCancelled?: () => boolean;
}

interface MemoryMetaEntry {
  mtimeMs: number;
  size: number;
  workspaceKey?: string;
  meta: SessionMeta;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
  isCancelled?: () => boolean,
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!isCancelled?.()) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= items.length) break;
        await worker(items[index]);
      }
    }),
  );
}

async function resolveCachedMeta(params: {
  provider: Provider;
  memCache: Map<string, MemoryMetaEntry>;
  persistedCache: Map<string, CachedSessionMetaRecord>;
  validKeys: Set<string>;
  dirtyUpdates: CachedSessionMetaRecord[];
  memKey: string;
  file: File;
  workspaceKey?: string;
  parse: (content: string) => SessionMeta;
}): Promise<SessionMeta> {
  const {
    provider,
    memCache,
    persistedCache,
    validKeys,
    dirtyUpdates,
    memKey,
    file,
    workspaceKey,
    parse,
  } = params;
  const cacheKey = makeMetaCacheKey(provider, memKey);
  validKeys.add(cacheKey);

  const memHit = memCache.get(memKey);
  if (
    memHit
    && memHit.mtimeMs === file.lastModified
    && memHit.size === file.size
    && memHit.workspaceKey === workspaceKey
  ) {
    return memHit.meta;
  }

  const persistedHit = persistedCache.get(cacheKey);
  if (
    persistedHit
    && persistedHit.mtimeMs === file.lastModified
    && persistedHit.size === file.size
    && persistedHit.workspaceKey === workspaceKey
  ) {
    memCache.set(memKey, {
      mtimeMs: file.lastModified,
      size: file.size,
      workspaceKey,
      meta: persistedHit.meta,
    });
    return persistedHit.meta;
  }

  const meta = parse(await file.text());
  memCache.set(memKey, {
    mtimeMs: file.lastModified,
    size: file.size,
    workspaceKey,
    meta,
  });
  dirtyUpdates.push({
    cacheKey,
    provider,
    schemaVersion: META_CACHE_SCHEMA_VERSION,
    mtimeMs: file.lastModified,
    size: file.size,
    workspaceKey,
    meta,
  });
  return meta;
}

function emptyUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 };
}

function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheCreateTokens: a.cacheCreateTokens + b.cacheCreateTokens,
  };
}

function parseLines(content: string) {
  return content.split('\n').filter(Boolean).map(line => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
}

function parseSessionMeta(projectId: string, sessionId: string, content: string): SessionMeta {
  const lines = parseLines(content);

  const title = extractClaudeTitle(lines, sessionId);
  let cwd = '';
  let model = '';
  let startTime = '';
  let endTime = '';
  let messageCount = 0;
  let toolCallCount = 0;
  let tokenUsage = emptyUsage();

  for (const line of lines) {
    if (line.type === 'user') {
      if (!cwd && line.cwd) cwd = line.cwd;
      if (!startTime && line.timestamp) startTime = line.timestamp;
      if (line.timestamp) endTime = line.timestamp;

      const content = line.message?.content;
      if (typeof content === 'string' && content.trim()) {
        messageCount++;
      } else if (Array.isArray(content)) {
        if (content.some((c: { type: string }) => c.type === 'text')) messageCount++;
      }
    }

    if (line.type === 'assistant') {
      if (line.timestamp) endTime = line.timestamp;
      messageCount++;

      const usage = line.message?.usage;
      if (usage) {
        tokenUsage = addUsage(tokenUsage, {
          inputTokens: usage.input_tokens || 0,
          outputTokens: usage.output_tokens || 0,
          cacheReadTokens: usage.cache_read_input_tokens || 0,
          cacheCreateTokens: usage.cache_creation_input_tokens || 0,
        });
      }

      if (!model && line.message?.model && line.message.model !== '<synthetic>') {
        model = line.message.model;
      }

      const c = line.message?.content;
      if (Array.isArray(c)) {
        toolCallCount += c.filter((b: { type: string }) => b.type === 'tool_use').length;
      }
    }
  }

  return { id: sessionId, provider: 'claude', projectId, title, startTime, endTime, messageCount, toolCallCount, tokenUsage, cwd, model };
}

// Cache parsed session metadata keyed by "<dir>/<file>", invalidated by the
// File's lastModified and size. getFile() is cheap; reading + parsing text() is
// not, so this lets polling and reloads skip unchanged files.
const metaCache = new Map<string, MemoryMetaEntry>();
const codexMetaCache = new Map<string, MemoryMetaEntry>();
const geminiMetaCache = new Map<string, MemoryMetaEntry>();

export function clearInMemoryMetaCache(): void {
  metaCache.clear();
  codexMetaCache.clear();
  geminiMetaCache.clear();
}

export async function getAllProjects(
  dirHandle: FileSystemDirectoryHandle,
  options?: LoadProjectsOptions,
): Promise<Project[]> {
  const persistedPromise = loadProviderMetaCache('claude');
  const entries: Array<{
    dirName: string;
    fileName: string;
    sessionId: string;
    fileHandle: FileSystemFileHandle;
  }> = [];

  for await (const [dirName, projectHandle] of dirHandle.entries()) {
    if (options?.isCancelled?.()) return [];
    if (projectHandle.kind !== 'directory') continue;

    for await (const [fileName, fileHandle] of (projectHandle as FileSystemDirectoryHandle).entries()) {
      if (options?.isCancelled?.()) return [];
      if (fileHandle.kind !== 'file' || !fileName.endsWith('.jsonl')) continue;
      entries.push({
        dirName,
        fileName,
        sessionId: fileName.replace(/\.jsonl$/, ''),
        fileHandle: fileHandle as FileSystemFileHandle,
      });
    }
  }

  const persistedCache = await persistedPromise;
  if (options?.isCancelled?.()) return [];

  const total = entries.length;
  let loaded = 0;
  options?.onProgress?.({ loaded: 0, total });

  const sessionsByDir = new Map<string, SessionMeta[]>();
  const validKeys = new Set<string>();
  const dirtyUpdates: CachedSessionMetaRecord[] = [];

  await runWithConcurrency(
    entries,
    READ_CONCURRENCY,
    async (entry) => {
      const file = await entry.fileHandle.getFile();
      if (options?.isCancelled?.()) return;

      const fileKey = `${entry.dirName}/${entry.fileName}`;
      const meta = await resolveCachedMeta({
        provider: 'claude',
        memCache: metaCache,
        persistedCache,
        validKeys,
        dirtyUpdates,
        memKey: fileKey,
        file,
        parse: (content) => parseSessionMeta(entry.dirName, entry.sessionId, content),
      });

      const list = sessionsByDir.get(entry.dirName) ?? [];
      list.push(meta);
      sessionsByDir.set(entry.dirName, list);

      loaded += 1;
      options?.onProgress?.({ loaded, total });
    },
    options?.isCancelled,
  );

  if (options?.isCancelled?.()) return [];
  await saveProviderMetaCache('claude', dirtyUpdates, validKeys);

  const projects: Project[] = [];
  for (const [dirName, sessions] of sessionsByDir) {
    if (sessions.length === 0) continue;

    sessions.sort((a, b) => b.endTime.localeCompare(a.endTime));

    const cwd = sessions[0]?.cwd || dirName.replace(/^-/, '/').replace(/-/g, '/');
    const name = cwd ? cwd.split('/').filter(Boolean).pop() || dirName : dirName;
    const totalTokens = sessions.reduce((acc, s) => addUsage(acc, s.tokenUsage), emptyUsage());

    projects.push({ id: dirName, provider: 'claude', name, cwd, sessions, totalTokens });
  }

  return projects.sort((a, b) => {
    const aLatest = a.sessions[0]?.endTime || '';
    const bLatest = b.sessions[0]?.endTime || '';
    return bLatest.localeCompare(aLatest);
  });
}

export async function getSession(
  dirHandle: FileSystemDirectoryHandle,
  projectId: string,
  sessionId: string,
  since?: number,
): Promise<ConversationData | { unchanged: true } | null> {
  let projectHandle: FileSystemDirectoryHandle;
  try {
    projectHandle = await dirHandle.getDirectoryHandle(projectId);
  } catch {
    return null;
  }

  let fileHandle: FileSystemFileHandle;
  try {
    fileHandle = await projectHandle.getFileHandle(`${sessionId}.jsonl`);
  } catch {
    return null;
  }

  const file = await fileHandle.getFile();
  const mtimeMs = file.lastModified;
  if (since != null && mtimeMs <= since) return { unchanged: true };

  const content = await file.text();
  const lines = parseLines(content);

  const sessionMeta = parseSessionMeta(projectId, sessionId, content);
  const messages: Message[] = [];

  for (const line of lines) {
    if (line.type !== 'user' && line.type !== 'assistant') continue;

    const rawContent = line.message?.content;
    let blocks: ContentBlock[] = [];

    if (typeof rawContent === 'string') {
      if (rawContent.trim()) blocks = [{ type: 'text', text: rawContent }];
    } else if (Array.isArray(rawContent)) {
      blocks = rawContent.map((c: Record<string, unknown>) => {
        if (c.type === 'text') return { type: 'text' as const, text: String(c.text || '') };
        if (c.type === 'thinking') return { type: 'thinking' as const, thinking: String(c.thinking || '') };
        if (c.type === 'redacted_thinking') return { type: 'thinking' as const, thinking: '' };
        if (c.type === 'tool_use') return {
          type: 'tool_use' as const,
          id: String(c.id || ''),
          name: String(c.name || ''),
          input: (c.input as Record<string, unknown>) || {},
        };
        if (c.type === 'tool_result') return {
          type: 'tool_result' as const,
          tool_use_id: String(c.tool_use_id || ''),
          content: c.content as string | ContentBlock[],
          isError: Boolean(c.is_error),
        };
        if (c.type === 'image') return {
          type: 'image' as const,
          source: (c.source as { type: string; url?: string; media_type?: string; data?: string }) || { type: 'base64' },
        };
        return { type: 'text' as const, text: JSON.stringify(c) };
      });
    }

    if (blocks.length === 0) continue;

    const usage = line.message?.usage;
    messages.push({
      uuid: line.uuid || '',
      parentUuid: line.parentUuid || null,
      type: line.type,
      timestamp: line.timestamp || '',
      content: blocks,
      isSidechain: line.isSidechain || false,
      usage: usage ? {
        inputTokens: usage.input_tokens || 0,
        outputTokens: usage.output_tokens || 0,
        cacheReadTokens: usage.cache_read_input_tokens || 0,
        cacheCreateTokens: usage.cache_creation_input_tokens || 0,
      } : undefined,
    });
  }

  return { session: sessionMeta, messages, mtimeMs };
}

function extractMessageText(line: Record<string, unknown>): string {
  const rawContent = (line.message as Record<string, unknown>)?.content;
  if (typeof rawContent === 'string') return rawContent;
  if (Array.isArray(rawContent)) {
    return rawContent.map((c: Record<string, unknown>) => {
      if (c.type === 'text') return String(c.text || '');
      if (c.type === 'thinking') return String(c.thinking || '');
      return '';
    }).filter(Boolean).join(' ');
  }
  return '';
}

export interface SearchResult {
  session: SessionMeta;
  projectName: string;
  excerpt: string;
  messageUuid: string;
}

export async function searchSessions(
  dirHandle: FileSystemDirectoryHandle,
  query: string
): Promise<SearchResult[]> {
  if (!query.trim()) return [];

  const lowerQuery = query.toLowerCase();
  const results: SearchResult[] = [];

  for await (const [dirName, projectHandle] of dirHandle.entries()) {
    if (projectHandle.kind !== 'directory') continue;

    for await (const [fileName, fileHandle] of (projectHandle as FileSystemDirectoryHandle).entries()) {
      if (fileHandle.kind !== 'file' || !fileName.endsWith('.jsonl')) continue;

      const file = await (fileHandle as FileSystemFileHandle).getFile();
      const content = await file.text();

      const sessionId = fileName.replace(/\.jsonl$/, '');
      const session = parseSessionMeta(dirName, sessionId, content);
      const cwd = session.cwd || dirName.replace(/^-/, '/').replace(/-/g, '/');
      const projectName = cwd ? cwd.split('/').filter(Boolean).pop() || dirName : dirName;

      const lines = content.split('\n').filter(Boolean);
      for (const rawLine of lines) {
        let parsed: Record<string, unknown>;
        try { parsed = JSON.parse(rawLine); } catch { continue; }
        if (parsed.type !== 'user' && parsed.type !== 'assistant') continue;

        const text = extractMessageText(parsed);
        const idx = text.toLowerCase().indexOf(lowerQuery);
        if (idx === -1) continue;

        const uuid = String(parsed.uuid || '');
        const start = Math.max(0, idx - 80);
        const end = Math.min(text.length, idx + query.length + 80);
        const excerpt = (start > 0 ? '...' : '') + text.slice(start, end) + (end < text.length ? '...' : '');

        results.push({ session, projectName, excerpt, messageUuid: uuid });
        break;
      }

      if (results.length >= 50) return results;
    }
  }

  return results;
}

async function walkCodexJsonl(
  dirHandle: FileSystemDirectoryHandle,
  prefix = '',
): Promise<Array<{ id: string; handle: FileSystemFileHandle }>> {
  const files: Array<{ id: string; handle: FileSystemFileHandle }> = [];
  for await (const [name, handle] of dirHandle.entries()) {
    const id = prefix ? `${prefix}/${name}` : name;
    if (handle.kind === 'directory') {
      files.push(...await walkCodexJsonl(handle as FileSystemDirectoryHandle, id));
    } else if (handle.kind === 'file' && name.endsWith('.jsonl')) {
      files.push({ id, handle: handle as FileSystemFileHandle });
    }
  }
  return files;
}

async function getCodexFileHandleById(
  dirHandle: FileSystemDirectoryHandle,
  sessionId: string,
): Promise<FileSystemFileHandle | null> {
  const parts = sessionId.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some(part => part === '..' || part.includes('\\'))) return null;

  let current = dirHandle;
  for (const part of parts.slice(0, -1)) {
    try {
      current = await current.getDirectoryHandle(part);
    } catch {
      return null;
    }
  }

  try {
    return await current.getFileHandle(parts[parts.length - 1]);
  } catch {
    return null;
  }
}

export async function getCodexAllProjects(
  dirHandle: FileSystemDirectoryHandle,
  options?: LoadProjectsOptions,
): Promise<Project[]> {
  const [sessionFiles, persistedCache] = await Promise.all([
    walkCodexJsonl(dirHandle),
    loadProviderMetaCache('codex'),
  ]);
  if (options?.isCancelled?.()) return [];

  const total = sessionFiles.length;
  let loaded = 0;
  options?.onProgress?.({ loaded: 0, total });

  const byProject = new Map<string, SessionMeta[]>();
  const validKeys = new Set<string>();
  const dirtyUpdates: CachedSessionMetaRecord[] = [];

  await runWithConcurrency(
    sessionFiles,
    READ_CONCURRENCY,
    async (sessionFile) => {
      const file = await sessionFile.handle.getFile();
      if (options?.isCancelled?.()) return;

      const session = await resolveCachedMeta({
        provider: 'codex',
        memCache: codexMetaCache,
        persistedCache,
        validKeys,
        dirtyUpdates,
        memKey: sessionFile.id,
        file,
        parse: (content) => parseCodexSessionMeta(sessionFile.id, content, file.lastModified),
      });

      const sessions = byProject.get(session.projectId) || [];
      sessions.push(session);
      byProject.set(session.projectId, sessions);

      loaded += 1;
      options?.onProgress?.({ loaded, total });
    },
    options?.isCancelled,
  );

  if (options?.isCancelled?.()) return [];
  await saveProviderMetaCache('codex', dirtyUpdates, validKeys);

  const projects: Project[] = [];
  for (const [projectId, sessions] of byProject) {
    sessions.sort((a, b) => b.endTime.localeCompare(a.endTime));
    const cwd = sessions[0]?.cwd || '';
    const name = cwd ? cwd.split('/').filter(Boolean).pop() || projectId : projectId;
    const totalTokens = sessions.reduce((acc, s) => addUsage(acc, s.tokenUsage), emptyUsage());
    projects.push({ id: projectId, provider: 'codex', name, cwd, sessions, totalTokens });
  }

  return projects.sort((a, b) => (b.sessions[0]?.endTime || '').localeCompare(a.sessions[0]?.endTime || ''));
}

export async function getCodexSession(
  dirHandle: FileSystemDirectoryHandle,
  projectId: string,
  sessionId: string,
  since?: number,
): Promise<ConversationData | { unchanged: true } | null> {
  const fileHandle = await getCodexFileHandleById(dirHandle, sessionId);
  if (!fileHandle) return null;

  const file = await fileHandle.getFile();
  const mtimeMs = file.lastModified;
  if (since != null && mtimeMs <= since) return { unchanged: true };

  const content = await file.text();
  const session = parseCodexSessionMeta(sessionId, content, mtimeMs);
  if (projectId && session.projectId !== projectId) return null;

  return { session, messages: buildCodexMessages(content, session.endTime), mtimeMs };
}

export async function searchCodexSessions(
  dirHandle: FileSystemDirectoryHandle,
  query: string,
): Promise<SearchResult[]> {
  if (!query.trim()) return [];

  const lowerQuery = query.toLowerCase();
  const results: SearchResult[] = [];

  for (const project of await getCodexAllProjects(dirHandle)) {
    for (const session of project.sessions) {
      const data = await getCodexSession(dirHandle, project.id, session.id);
      if (!data || 'unchanged' in data) continue;
      for (const message of data.messages) {
        const text = codexMessageText(message);
        const idx = text.toLowerCase().indexOf(lowerQuery);
        if (idx === -1) continue;
        const start = Math.max(0, idx - 80);
        const end = Math.min(text.length, idx + query.length + 80);
        const excerpt = (start > 0 ? '...' : '') + text.slice(start, end) + (end < text.length ? '...' : '');
        results.push({ session, projectName: project.name, excerpt, messageUuid: message.uuid });
        break;
      }
      if (results.length >= 50) return results;
    }
  }

  return results;
}


// --- Gemini Parser ---

export function parseGeminiSession(projectId: string, sessionId: string, rawData: string, mtimeMs: number): ConversationData {
  const lines = rawData.split('\n').filter(Boolean);
  const messages: Message[] = [];
  let parentUuid: string | null = null;
  
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      const isUser = parsed.source === 'USER_EXPLICIT' || parsed.type === 'USER_INPUT';
      const isModel = parsed.source === 'MODEL';
      if (!isUser && !isModel) continue; 
      
      const uuid = `${sessionId}-${parsed.step_index}`;
      const blocks: ContentBlock[] = [];
      
      if (parsed.thinking) {
        blocks.push({ type: 'thinking', thinking: parsed.thinking });
      }
      if (parsed.content) {
        let text = parsed.content;
        if (isUser) {
           const m = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
           if (m) text = m[1];
        }
        blocks.push({ type: 'text', text });
      }
      if (parsed.tool_calls && Array.isArray(parsed.tool_calls)) {
        for (let i=0; i<parsed.tool_calls.length; i++) {
          const tc = parsed.tool_calls[i];
          blocks.push({
            type: 'tool_use',
            id: `call_${parsed.step_index}_${i}`,
            name: tc.name,
            input: tc.args || {}
          });
        }
      }
      
      if (blocks.length > 0) {
         messages.push({
           uuid,
           parentUuid,
           type: isUser || parsed.type === 'TOOL_RESPONSE' ? 'user' : 'assistant',
           timestamp: parsed.created_at || new Date().toISOString(),
           content: blocks,
           isSidechain: false,
         });
         parentUuid = uuid;
      }
    } catch(e) {}
  }
  
  const startTime = messages[0]?.timestamp || new Date().toISOString();
  const endTime = messages[messages.length-1]?.timestamp || startTime;

  const sessionMeta: SessionMeta = {
    id: sessionId,
    provider: 'gemini',
    projectId: projectId,
    title: `Session ${sessionId.substring(0, 8)}`,
    startTime,
    endTime,
    messageCount: messages.length,
    toolCallCount: messages.reduce((acc, m) => acc + m.content.filter(b => b.type === 'tool_use').length, 0),
    tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
    cwd: '~/.gemini/antigravity-cli',
    model: 'Gemini (Antigravity)',
  };

  return { session: sessionMeta, messages, mtimeMs };
}

export async function getGeminiAllProjects(
  dirHandle: FileSystemDirectoryHandle,
  options?: LoadProjectsOptions,
): Promise<Project[]> {
  const persistedPromise = loadProviderMetaCache('gemini');
  const sessionToWorkspace = new Map<string, string>();
  try {
    const historyHandle = await dirHandle.getFileHandle('history.jsonl');
    const file = await historyHandle.getFile();
    const content = await file.text();
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed.conversationId && parsed.workspace) {
          sessionToWorkspace.set(parsed.conversationId, parsed.workspace);
        }
      } catch {}
    }
  } catch {}

  if (options?.isCancelled?.()) return [];

  let brainHandle: FileSystemDirectoryHandle;
  try {
    brainHandle = await dirHandle.getDirectoryHandle('brain');
  } catch {
    return [];
  }

  const sessionDirs: Array<{ name: string; handle: FileSystemDirectoryHandle }> = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for await (const [name, handle] of (brainHandle as any).entries()) {
    if (options?.isCancelled?.()) return [];
    if (handle.kind === 'directory' && name !== 'scratch') {
      sessionDirs.push({ name, handle: handle as FileSystemDirectoryHandle });
    }
  }

  const persistedCache = await persistedPromise;
  if (options?.isCancelled?.()) return [];

  const total = sessionDirs.length;
  let loaded = 0;
  options?.onProgress?.({ loaded: 0, total });

  const byProject = new Map<string, SessionMeta[]>();
  const validKeys = new Set<string>();
  const dirtyUpdates: CachedSessionMetaRecord[] = [];

  await runWithConcurrency(
    sessionDirs,
    READ_CONCURRENCY,
    async (entry) => {
      try {
        const sysHandle = await entry.handle.getDirectoryHandle('.system_generated');
        const logsHandle = await sysHandle.getDirectoryHandle('logs');
        const transcriptHandle = await logsHandle.getFileHandle('transcript.jsonl');
        const file = await transcriptHandle.getFile();
        if (options?.isCancelled?.()) return;

        const workspacePath = sessionToWorkspace.get(entry.name) || 'ungrouped';
        const projectId = workspacePath === 'ungrouped'
          ? 'ungrouped'
          : workspacePath.split(/[\\/]/).pop() || 'ungrouped';

        const session = await resolveCachedMeta({
          provider: 'gemini',
          memCache: geminiMetaCache,
          persistedCache,
          validKeys,
          dirtyUpdates,
          memKey: entry.name,
          file,
          workspaceKey: projectId,
          parse: (content) => parseGeminiSession(projectId, entry.name, content, file.lastModified).session,
        });

        if (!byProject.has(projectId)) byProject.set(projectId, []);
        byProject.get(projectId)!.push(session);
      } catch {
        // Not a valid session or missing transcript
      } finally {
        if (!options?.isCancelled?.()) {
          loaded += 1;
          options?.onProgress?.({ loaded, total });
        }
      }
    },
    options?.isCancelled,
  );

  if (options?.isCancelled?.()) return [];
  await saveProviderMetaCache('gemini', dirtyUpdates, validKeys);

  const projects: Project[] = [];
  for (const [projectId, sessions] of byProject.entries()) {
    sessions.sort((a, b) => new Date(b.startTime).getTime() - new Date(a.startTime).getTime());
    projects.push({
      id: projectId,
      name: projectId,
      provider: 'gemini',
      cwd: '~/.gemini/antigravity-cli',
      totalTokens: sessions.reduce((sum, s) => ({
        inputTokens: sum.inputTokens + (s.tokenUsage?.inputTokens || 0),
        outputTokens: sum.outputTokens + (s.tokenUsage?.outputTokens || 0),
        cacheReadTokens: sum.cacheReadTokens + (s.tokenUsage?.cacheReadTokens || 0),
        cacheCreateTokens: sum.cacheCreateTokens + (s.tokenUsage?.cacheCreateTokens || 0)
      }), { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 }),
      sessions,
    });
  }

  projects.sort((a, b) => {
    if (a.sessions.length === 0) return 1;
    if (b.sessions.length === 0) return -1;
    return new Date(b.sessions[0].startTime).getTime() - new Date(a.sessions[0].startTime).getTime();
  });

  return projects;
}

export async function getGeminiSession(
  dirHandle: FileSystemDirectoryHandle,
  projectId: string,
  sessionId: string,
  since?: number,
): Promise<ConversationData | { unchanged: true } | null> {
  try {
    const brainHandle = await dirHandle.getDirectoryHandle('brain');
    const sessionHandle = await brainHandle.getDirectoryHandle(sessionId);
    const sysHandle = await sessionHandle.getDirectoryHandle('.system_generated');
    const logsHandle = await sysHandle.getDirectoryHandle('logs');
    const transcriptHandle = await logsHandle.getFileHandle('transcript.jsonl');
    
    const file = await transcriptHandle.getFile();
    const mtimeMs = file.lastModified;
    if (since != null && mtimeMs <= since) return { unchanged: true };
    
    const content = await file.text();
    return parseGeminiSession(projectId, sessionId, content, mtimeMs);
  } catch {
    return null;
  }
}
