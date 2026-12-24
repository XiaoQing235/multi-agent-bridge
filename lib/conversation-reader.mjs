// Bounded, read-only local conversation transcript reader for Antigravity, Codex, Claude Code, and OpenCode.
// Pure Node.js >= 20 ESM, zero external dependencies. Never follows symlinks outside expected data roots.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { throwIfStopped } from './call-time.mjs';
import { isLocalAbsolutePath } from './child-env.mjs';
import { failure } from './outcome.mjs';
import { codexHome } from './providers/codex/settings.mjs';

export const DEFAULT_READ_LIMIT = 20;
export const MAX_READ_LIMIT = 100;
export const DEFAULT_READ_MAX_BYTES = 24_576;
export const MIN_READ_MAX_BYTES = 1_024;
export const MAX_READ_MAX_BYTES = 65_536;
export const DEFAULT_MAX_SCAN_BYTES = 8 * 1024 * 1024;

const SURFACE_DIRS = ['antigravity', 'antigravity-ide', 'antigravity-cli'];
const TRUNCATION_SUFFIX = '\n...[truncated]';
const SYSTEM_BOILERPLATE_RE = /^The following is a <SYSTEM_MESSAGE> not actually sent by the user\. It is provided by the system as important information to pay attention to\.\s*/i;
const CODEX_BOILERPLATE_PREFIXES = [
  '# AGENTS.md instructions for ',
  '<environment_context>',
  '<permissions instructions>',
  '<collaboration_mode>',
  '<INSTRUCTIONS>',
  '<app-context>',
];

function isContained(parentReal, childReal) {
  const rel = path.relative(parentReal, childReal);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function readEnvValue(env, name, platform) {
  if (!env || typeof env !== 'object') return '';
  if (typeof env[name] === 'string' && env[name].trim()) return env[name].trim();
  if (platform === 'win32') {
    const upper = name.toUpperCase();
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === upper && typeof env[key] === 'string' && env[key].trim()) {
        return env[key].trim();
      }
    }
  }
  return '';
}

function resolveProfileHome(env, platform) {
  const candidate = [
    readEnvValue(env, 'USERPROFILE', platform),
    readEnvValue(env, 'HOME', platform),
  ].find(value => value && isLocalAbsolutePath(value, platform));
  return candidate ? path.normalize(candidate) : os.homedir();
}

function safeRealDirectory(dirPath) {
  try {
    const stat = fs.lstatSync(dirPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    return fs.realpathSync(dirPath);
  } catch {
    return null;
  }
}

export function cleanText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\0/g, '').toWellFormed().replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

function normalizeTimestamp(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed.toWellFormed().slice(0, 64) : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    try {
      return new Date(value < 1e12 ? value * 1000 : value).toISOString();
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function truncateUtf8(rawText, maxBytes) {
  const text = cleanText(rawText);
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false };
  }
  const suffixBytes = Buffer.byteLength(TRUNCATION_SUFFIX, 'utf8');
  if (maxBytes <= suffixBytes) {
    let out = '';
    let used = 0;
    for (const ch of text) {
      const len = Buffer.byteLength(ch, 'utf8');
      if (used + len > maxBytes) break;
      out += ch;
      used += len;
    }
    return { text: out, truncated: true };
  }
  const budget = maxBytes - suffixBytes;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const len = Buffer.byteLength(ch, 'utf8');
    if (used + len > budget) break;
    out += ch;
    used += len;
  }
  return { text: out + TRUNCATION_SUFFIX, truncated: true };
}

export function readTailJsonlLines(filePath, rootRealPath, { maxScanBytes = DEFAULT_MAX_SCAN_BYTES, signal } = {}) {
  throwIfStopped(signal);
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw failure('The conversation transcript file could not be inspected.', 'target_unavailable');
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw failure('The conversation transcript path is not a regular file.', 'target_unavailable');
  }
  let fileReal;
  try {
    fileReal = fs.realpathSync(filePath);
  } catch {
    throw failure('The conversation transcript path could not be verified.', 'target_unavailable');
  }
  if (!isContained(rootRealPath, fileReal)) {
    throw failure('The conversation transcript path escapes its data directory.', 'target_unavailable');
  }

  const fd = fs.openSync(fileReal, 'r');
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) {
      throw failure('The conversation transcript path is not a regular file.', 'target_unavailable');
    }
    const size = opened.size;
    const fileWindowTruncated = size > maxScanBytes;
    const readSize = fileWindowTruncated ? maxScanBytes : size;
    const startOffset = fileWindowTruncated ? size - readSize : 0;
    const buffer = Buffer.alloc(readSize);
    let totalRead = 0;
    while (totalRead < readSize) {
      throwIfStopped(signal);
      const bytesRead = fs.readSync(fd, buffer, totalRead, readSize - totalRead, startOffset + totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    let slice = buffer.subarray(0, totalRead);
    if (fileWindowTruncated) {
      const nlIndex = slice.indexOf(0x0a);
      if (nlIndex < 0) {
        return { records: [], fileWindowTruncated: true, warnings: [] };
      }
      slice = slice.subarray(nlIndex + 1);
    }
    let text = slice.toString('utf8');
    if (startOffset === 0 && text.charCodeAt(0) === 0xfeff) {
      text = text.slice(1);
    }
    const lines = text.split(/\r?\n/);
    const records = [];
    let malformed = 0;
    for (const line of lines) {
      throwIfStopped(signal);
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          records.push(parsed);
        }
      } catch {
        malformed++;
      }
    }
    const warnings = [];
    if (malformed > 0) {
      warnings.push('Some malformed transcript lines were skipped.');
    }
    return { records, fileWindowTruncated, warnings };
  } finally {
    fs.closeSync(fd);
  }
}

export function paginateConversationMessages(
  allMessages,
  {
    limit = DEFAULT_READ_LIMIT,
    maxBytes = DEFAULT_READ_MAX_BYTES,
    beforeIndex,
    fileWindowTruncated = false,
    warnings = [],
  } = {},
) {
  const safeLimit = Math.max(1, Math.min(MAX_READ_LIMIT, Number.isInteger(limit) ? limit : DEFAULT_READ_LIMIT));
  const safeMaxBytes = Math.max(MIN_READ_MAX_BYTES, Math.min(MAX_READ_MAX_BYTES, Number.isInteger(maxBytes) ? maxBytes : DEFAULT_READ_MAX_BYTES));

  const indexed = allMessages.map((msg, index) => {
    const entry = {
      index,
      role: msg.role,
      text: cleanText(msg.text),
    };
    if (msg.timestamp) entry.timestamp = msg.timestamp;
    if (msg.phase) entry.phase = msg.phase;
    return entry;
  });

  const end = beforeIndex === undefined
    ? indexed.length
    : Math.max(0, Math.min(beforeIndex, indexed.length));

  const selected = [];
  let usedBytes = 0;
  let outputTruncated = false;

  for (let i = end - 1; i >= 0; i--) {
    if (selected.length >= safeLimit) break;
    const msg = indexed[i];
    const msgBytes = Buffer.byteLength(msg.text, 'utf8');
    if (usedBytes + msgBytes > safeMaxBytes) {
      if (selected.length === 0) {
        const sliced = truncateUtf8(msg.text, safeMaxBytes);
        selected.push({ ...msg, text: sliced.text, truncated: true });
        outputTruncated = true;
      } else {
        outputTruncated = true;
      }
      break;
    }
    selected.push(msg);
    usedBytes += msgBytes;
  }

  selected.reverse();
  const firstIndex = selected.length > 0 ? selected[0].index : end;
  const hasMore = firstIndex > 0;
  const nextBeforeIndex = firstIndex > 0 ? firstIndex : null;
  const outWarnings = [...warnings];
  if (fileWindowTruncated) {
    outWarnings.push('Older messages beyond the local scan window were omitted.');
  }

  return {
    messages: selected,
    total_messages: indexed.length,
    has_more: hasMore,
    next_before_index: nextBeforeIndex,
    truncated: outputTruncated || fileWindowTruncated,
    warnings: outWarnings,
  };
}

export function unwrapAntigravityUserInput(raw) {
  const cleaned = cleanText(raw);
  if (!cleaned) return '';
  const stripped = cleaned
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/<voice_instructions>[\s\S]*?<\/voice_instructions>/gi, '');
  const requests = Array.from(stripped.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi), m => cleanText(m[1]));
  return requests.length ? requests.filter(Boolean).join('\n\n') : cleanText(stripped);
}

export function extractAntigravitySystemMessage(raw) {
  const cleaned = cleanText(raw);
  if (!cleaned) return { isPeerMessage: false, text: '' };
  const isPeerMessage = cleaned.includes('[Message]');
  let text = cleaned.replace(SYSTEM_BOILERPLATE_RE, '');
  const wrapped = /^<SYSTEM_MESSAGE>([\s\S]*?)<\/SYSTEM_MESSAGE>$/i.exec(text.trim());
  if (wrapped) {
    text = wrapped[1];
  }
  return { isPeerMessage, text: cleanText(text) };
}

function candidateAntigravityRoots({ env = process.env, platform = process.platform } = {}) {
  const rawAppData = readEnvValue(env, 'ANTIGRAVITY_APP_DATA_DIR', platform);
  if (rawAppData && isLocalAbsolutePath(rawAppData, platform)) {
    return [path.normalize(rawAppData)];
  }
  const home = resolveProfileHome(env, platform);
  return SURFACE_DIRS.map(surface => path.join(home, '.gemini', surface));
}

export function readAntigravityConversation({
  conversationId,
  env = process.env,
  platform = process.platform,
  limit,
  maxBytes,
  beforeIndex,
  includeSystem = false,
  includeIntermediate = false,
  signal,
  maxScanBytes = DEFAULT_MAX_SCAN_BYTES,
} = {}) {
  throwIfStopped(signal);
  let loaded = null;
  for (const rootDir of candidateAntigravityRoots({ env, platform })) {
    const rootReal = safeRealDirectory(rootDir);
    if (!rootReal) continue;
    const logsDir = path.join(rootDir, 'brain', conversationId, '.system_generated', 'logs');
    for (const filename of ['transcript.jsonl', 'transcript_full.jsonl']) {
      const candidate = path.join(logsDir, filename);
      const result = readTailJsonlLines(candidate, rootReal, { maxScanBytes, signal });
      if (result) {
        loaded = result;
        break;
      }
    }
    if (loaded) break;
  }
  if (!loaded) {
    throw failure('Antigravity conversation transcript was not found on this machine.', 'target_unavailable');
  }

  const messages = [];
  for (const entry of loaded.records) {
    throwIfStopped(signal);
    const type = entry.type;
    const timestamp = normalizeTimestamp(entry.created_at ?? entry.timestamp);
    if (type === 'USER_INPUT') {
      const text = unwrapAntigravityUserInput(entry.content);
      if (text) messages.push({ role: 'user', text, timestamp });
    } else if (type === 'PLANNER_RESPONSE') {
      if (typeof entry.content !== 'string' || !entry.content.trim()) continue;
      if (entry.status === 'CANCELED' && !includeIntermediate) continue;
      const text = cleanText(entry.content);
      if (text) {
        messages.push({
          role: 'assistant',
          text,
          timestamp,
          ...(entry.status === 'CANCELED' ? { phase: 'canceled' } : {}),
        });
      }
    } else if (type === 'SYSTEM_MESSAGE') {
      const extracted = extractAntigravitySystemMessage(entry.content);
      if (!extracted.text) continue;
      if (extracted.isPeerMessage) {
        messages.push({ role: 'system', text: extracted.text, timestamp, phase: 'peer_message' });
      } else if (includeSystem) {
        messages.push({ role: 'system', text: extracted.text, timestamp });
      }
    } else if (type === 'CHECKPOINT' && includeSystem) {
      const text = cleanText(entry.content);
      if (text) messages.push({ role: 'system', text, timestamp, phase: 'checkpoint' });
    }
  }

  return {
    app: 'antigravity',
    target_id: conversationId,
    ...paginateConversationMessages(messages, {
      limit,
      maxBytes,
      beforeIndex,
      fileWindowTruncated: loaded.fileWindowTruncated,
      warnings: loaded.warnings,
    }),
  };
}

function isCodexBoilerplateText(text) {
  return CODEX_BOILERPLATE_PREFIXES.some(prefix => text.startsWith(prefix));
}

function extractTextParts(content, { skipCodexBoilerplate = false } = {}) {
  if (typeof content === 'string') {
    const cleaned = cleanText(content);
    if (!cleaned || (skipCodexBoilerplate && isCodexBoilerplateText(cleaned))) return '';
    return cleaned;
  }
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (typeof part.text !== 'string') continue;
    if (part.type !== undefined && !['text', 'Text', 'input_text', 'output_text'].includes(part.type)) continue;
    const cleaned = cleanText(part.text);
    if (!cleaned) continue;
    if (skipCodexBoilerplate && isCodexBoilerplateText(cleaned)) continue;
    parts.push(cleaned);
  }
  return parts.join('\n\n').trim();
}

function findCodexRolloutFile(baseDir, baseReal, threadId, maxDepth, signal) {
  const exactName = `${threadId}.jsonl`;
  const rolloutPrefix = /^rollout-(?:\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-)?/;

  function walk(dirPath, depth) {
    throwIfStopped(signal);
    const dirReal = safeRealDirectory(dirPath);
    if (!dirReal || (dirReal !== baseReal && !isContained(baseReal, dirReal))) return null;
    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return null;
    }
    const dirs = [];
    const files = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) dirs.push(entry.name);
      else if (entry.isFile()) files.push(entry.name);
    }
    files.sort((a, b) => b.localeCompare(a));
    for (const name of files) {
      if (name.replace(rolloutPrefix, '') === exactName) {
        return path.join(dirPath, name);
      }
    }
    if (depth >= maxDepth) return null;
    dirs.sort((a, b) => b.localeCompare(a));
    for (const name of dirs) {
      const found = walk(path.join(dirPath, name), depth + 1);
      if (found) return found;
    }
    return null;
  }

  return walk(baseDir, 0);
}

function filterCodexIntermediate(messages, includeIntermediate) {
  if (includeIntermediate) return messages;
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      lastUserIndex = i;
      break;
    }
  }
  const trailingAssistant = [];
  for (let i = lastUserIndex + 1; i < messages.length; i++) {
    if (messages[i].role === 'assistant') trailingAssistant.push(i);
  }
  const allTrailingCommentary = trailingAssistant.length > 0 &&
    trailingAssistant.every(idx => messages[idx].phase === 'commentary');
  const keepIdx = allTrailingCommentary ? trailingAssistant.at(-1) : -1;

  return messages.filter((msg, idx) => {
    if (msg.role === 'assistant' && msg.phase === 'commentary' && idx !== keepIdx) {
      return false;
    }
    return true;
  });
}

export function readCodexConversation({
  threadId,
  env = process.env,
  platform = process.platform,
  limit,
  maxBytes,
  beforeIndex,
  includeSystem = false,
  includeIntermediate = false,
  signal,
  maxScanBytes = DEFAULT_MAX_SCAN_BYTES,
} = {}) {
  throwIfStopped(signal);
  if (typeof threadId !== 'string' || !threadId || /[\s/\\\0]/.test(threadId) || threadId.includes('..')) {
    throw failure('Invalid Codex thread ID.', 'invalid_argument');
  }
  const home = resolveProfileHome(env, platform);
  const baseDir = codexHome({ env, homeDir: home });
  const baseReal = safeRealDirectory(baseDir);
  if (!baseReal) {
    throw failure('Codex conversation transcript was not found locally.', 'target_unavailable');
  }

  const rolloutPath =
    findCodexRolloutFile(path.join(baseDir, 'sessions'), baseReal, threadId, 4, signal) ??
    findCodexRolloutFile(path.join(baseDir, 'archived_sessions'), baseReal, threadId, 2, signal);
  if (!rolloutPath) {
    throw failure('Codex conversation transcript was not found locally.', 'target_unavailable');
  }

  const loaded = readTailJsonlLines(rolloutPath, baseReal, { maxScanBytes, signal });
  if (!loaded) {
    throw failure('Codex conversation transcript was not found locally.', 'target_unavailable');
  }

  const fromItems = [];
  const fromResponses = [];
  const fromLegacy = [];

  for (const record of loaded.records) {
    throwIfStopped(signal);
    const type = record.type;
    const payload = record.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) continue;
    const timestamp = normalizeTimestamp(record.timestamp);
    const pt = payload.type;

    if (type === 'event_msg' && pt === 'item_completed') {
      const item = payload.item;
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      if (item.type === 'UserMessage') {
        const text = extractTextParts(item.content, { skipCodexBoilerplate: !includeSystem });
        if (text) fromItems.push({ role: 'user', text, timestamp });
      } else if (item.type === 'AgentMessage') {
        const text = extractTextParts(item.content);
        if (text) {
          const phase = typeof item.phase === 'string' && item.phase.trim() ? item.phase.trim() : undefined;
          fromItems.push({ role: 'assistant', text, timestamp, ...(phase ? { phase } : {}) });
        }
      }
    } else if (type === 'response_item' && pt === 'message') {
      const role = payload.role;
      if (role === 'user') {
        const text = extractTextParts(payload.content, { skipCodexBoilerplate: !includeSystem });
        if (text) fromResponses.push({ role: 'user', text, timestamp });
      } else if (role === 'assistant') {
        const text = extractTextParts(payload.content);
        if (text) {
          const phase = typeof payload.phase === 'string' && payload.phase.trim() ? payload.phase.trim() : undefined;
          fromResponses.push({ role: 'assistant', text, timestamp, ...(phase ? { phase } : {}) });
        }
      } else if (role === 'developer' && includeSystem) {
        const text = extractTextParts(payload.content);
        if (text) fromResponses.push({ role: 'system', text, timestamp, phase: 'developer' });
      }
    } else if (type === 'event_msg' && (pt === 'user_message' || pt === 'agent_message')) {
      const raw = typeof payload.message === 'string' ? payload.message : payload.text;
      const text = extractTextParts(raw, { skipCodexBoilerplate: pt === 'user_message' && !includeSystem });
      if (text) {
        fromLegacy.push({ role: pt === 'user_message' ? 'user' : 'assistant', text, timestamp });
      }
    }
  }

  let rawMessages;
  if (fromItems.length > 0) {
    rawMessages = includeSystem && fromResponses.some(m => m.role === 'system')
      ? fromResponses
      : fromItems;
  } else if (fromResponses.length > 0) {
    rawMessages = fromResponses;
  } else {
    rawMessages = fromLegacy;
  }

  const messages = filterCodexIntermediate(rawMessages, includeIntermediate);
  return {
    app: 'codex',
    target_id: threadId,
    ...paginateConversationMessages(messages, {
      limit,
      maxBytes,
      beforeIndex,
      fileWindowTruncated: loaded.fileWindowTruncated,
      warnings: loaded.warnings,
    }),
  };
}

function findClaudeTranscriptFile(projectsDir, projectsReal, sessionId, signal) {
  let entries;
  try {
    entries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const filename = `${sessionId}.jsonl`;
  for (const entry of entries) {
    throwIfStopped(signal);
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const subDir = path.join(projectsDir, entry.name);
    const subReal = safeRealDirectory(subDir);
    if (!subReal || !isContained(projectsReal, subReal)) continue;
    const candidate = path.join(subDir, filename);
    try {
      const stat = fs.lstatSync(candidate);
      if (stat.isFile() && !stat.isSymbolicLink()) return candidate;
    } catch { /* absent */ }
  }
  return null;
}

function extractClaudeTextContent(content) {
  if (typeof content === 'string') return cleanText(content);
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      const cleaned = cleanText(part.text);
      if (cleaned) parts.push(cleaned);
    }
  }
  return parts.join('\n\n').trim();
}

export function readClaudeConversation({
  sessionId,
  env = process.env,
  platform = process.platform,
  limit,
  maxBytes,
  beforeIndex,
  includeSystem = false,
  signal,
  maxScanBytes = DEFAULT_MAX_SCAN_BYTES,
} = {}) {
  throwIfStopped(signal);
  const home = resolveProfileHome(env, platform);
  const claudeDir = path.resolve(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'));
  const projectsDir = path.join(claudeDir, 'projects');
  const projectsReal = safeRealDirectory(projectsDir);
  if (!projectsReal) {
    throw failure('Claude Code conversation transcript was not found locally.', 'target_unavailable');
  }
  const transcriptPath = findClaudeTranscriptFile(projectsDir, projectsReal, sessionId, signal);
  if (!transcriptPath) {
    throw failure('Claude Code conversation transcript was not found locally.', 'target_unavailable');
  }
  const loaded = readTailJsonlLines(transcriptPath, projectsReal, { maxScanBytes, signal });
  if (!loaded) {
    throw failure('Claude Code conversation transcript was not found locally.', 'target_unavailable');
  }

  const messages = [];
  for (const record of loaded.records) {
    throwIfStopped(signal);
    if (record.type !== 'user' && record.type !== 'assistant') continue;
    if (record.isMeta === true && !includeSystem) continue;
    const text = extractClaudeTextContent(record.message?.content);
    if (!text) continue;
    messages.push({
      role: record.isMeta === true ? 'system' : record.type,
      text,
      timestamp: normalizeTimestamp(record.timestamp),
    });
  }

  return {
    app: 'claude',
    target_id: sessionId,
    ...paginateConversationMessages(messages, {
      limit,
      maxBytes,
      beforeIndex,
      fileWindowTruncated: loaded.fileWindowTruncated,
      warnings: loaded.warnings,
    }),
  };
}

export function normalizeOpenCodeMessages(
  rawPayload,
  {
    sessionId,
    limit,
    maxBytes,
    beforeIndex,
    includeSystem = false,
  } = {},
) {
  const list = Array.isArray(rawPayload)
    ? rawPayload
    : Array.isArray(rawPayload?.messages)
      ? rawPayload.messages
      : Array.isArray(rawPayload?.data)
        ? rawPayload.data
        : null;
  if (!list) throw failure('OpenCode returned an incompatible message list.', 'protocol_incompatible');
  const messages = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rawRole = entry.info?.role ?? entry.role;
    const role = rawRole === 'user' || rawRole === 'assistant' || rawRole === 'system'
      ? rawRole
      : null;
    if (!role) continue;
    if (role === 'system' && !includeSystem) continue;
    let text = '';
    if (Array.isArray(entry.parts)) {
      const parts = [];
      for (const part of entry.parts) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'text' && typeof part.text === 'string') {
          const cleaned = cleanText(part.text);
          if (cleaned) parts.push(cleaned);
        }
      }
      text = parts.join('\n\n').trim();
    } else if (typeof entry.content === 'string') {
      text = cleanText(entry.content);
    } else if (typeof entry.text === 'string') {
      text = cleanText(entry.text);
    }
    if (!text) continue;
    const timestamp = normalizeTimestamp(
      entry.info?.time?.created ?? entry.time?.created ?? entry.timestamp ?? entry.created_at,
    );
    messages.push({ role, text, timestamp });
  }
  return {
    app: 'opencode',
    target_id: sessionId,
    ...paginateConversationMessages(messages, { limit, maxBytes, beforeIndex }),
  };
}
