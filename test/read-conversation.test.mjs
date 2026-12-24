import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { executeBridgeTool } from '../lib/bridge-service.mjs';

import { normalizeOpenCodeMessages, paginateConversationMessages, unwrapAntigravityUserInput } from '../lib/conversation-reader.mjs';

test('readers preserve filtering and report unavailable history accurately', () => {
  assert.equal(unwrapAntigravityUserInput('<ADDITIONAL_METADATA>hidden</ADDITIONAL_METADATA>'), '');
  assert.equal(unwrapAntigravityUserInput('<USER_REQUEST>a</USER_REQUEST><USER_REQUEST>b</USER_REQUEST>'), 'a\n\nb');
  const page = paginateConversationMessages([{ role: 'user', text: 'last' }], { fileWindowTruncated: true });
  assert.equal(page.has_more, false);
  assert.equal(page.next_before_index, null);
  assert.equal(page.truncated, true);
  assert.throws(() => normalizeOpenCodeMessages({ error: 'unexpected' }), { reason: 'protocol_incompatible' });
  assert.deepEqual(normalizeOpenCodeMessages([]).messages, []);
});

const ROOT = fileURLToPath(new URL('../', import.meta.url));

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJsonl(filePath, records) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, records.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function startMcp(env) {
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'mcp.mjs')], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  child.stdout.on('data', chunk => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }) + '\n', err => {
      if (err) { pending.delete(id); reject(err); }
    });
  });
  const notify = (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }) + '\n');
  };
  const close = () => new Promise(resolve => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.stdin.end();
    setTimeout(() => { try { child.kill(); } catch {} }, 1000).unref();
  });
  return { rpc, notify, close };
}

test('read_conversation reads Antigravity transcripts cleanly with filtering and pagination', async t => {
  const root = makeTempDir('mab-read-ag-');
  const stateDir = makeTempDir('mab-state-ag-');
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const convId = '11111111-2222-3333-4444-555555555555';
  const transcriptPath = path.join(root, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  writeJsonl(transcriptPath, [
    {
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-24T10:00:00Z',
      content: '<USER_REQUEST>\n<voice_instructions>ignore</voice_instructions>\n你好，请帮我检查代码。\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>model</USER_SETTINGS_CHANGE>',
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'CANCELED',
      created_at: '2026-12-24T10:00:02Z',
      content: '已取消的草稿',
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-24T10:00:03Z',
      tool_calls: [{ name: 'read_file' }],
    },
    {
      step_index: 3,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-24T10:00:04Z',
      content: 'noisy tool output',
    },
    {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-24T10:00:05Z',
      content: '检查完毕，没有发现严重问题。',
    },
    {
      step_index: 5,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-24T10:00:06Z',
      content: 'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-24T10:00:06Z content=来自 Codex 的协作消息\n</SYSTEM_MESSAGE>',
    },
    {
      step_index: 6,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-24T10:00:07Z',
      content: '<SYSTEM_MESSAGE>\ninternal housekeeping notice\n</SYSTEM_MESSAGE>',
    },
    {
      step_index: 7,
      type: 'CHECKPOINT',
      status: 'DONE',
      created_at: '2026-12-24T10:00:08Z',
      content: '# Resuming from a compaction',
    },
  ]);

  const env = { ANTIGRAVITY_APP_DATA_DIR: root, MULTI_AGENT_BRIDGE_STATE_DIR: stateDir };
  const page1 = await executeBridgeTool('read_conversation', { app: 'antigravity', target_id: convId, limit: 2 }, { env, stateDir });
  assert.equal(page1.app, 'antigravity');
  assert.equal(page1.target_id, convId);
  assert.equal(page1.total_messages, 3);
  assert.equal(page1.has_more, true);
  assert.equal(page1.next_before_index, 1);
  assert.equal(page1.truncated, false);
  assert.deepEqual(page1.messages.map(m => [m.index, m.role, m.phase ?? null]), [
    [1, 'assistant', null],
    [2, 'system', 'peer_message'],
  ]);
  assert.equal(page1.messages[1].text.includes('来自 Codex 的协作消息'), true);
  assert.equal(page1.messages[1].text.includes('The following is a <SYSTEM_MESSAGE>'), false);

  const page2 = await executeBridgeTool('read_conversation', {
    app: 'antigravity',
    target_id: convId,
    limit: 2,
    before_index: page1.next_before_index,
  }, { env, stateDir });
  assert.equal(page2.has_more, false);
  assert.equal(page2.next_before_index, null);
  assert.equal(page2.messages.length, 1);
  assert.equal(page2.messages[0].text, '你好，请帮我检查代码。');

  const withSystem = await executeBridgeTool('read_conversation', {
    app: 'antigravity',
    target_id: convId,
    limit: 10,
    include_system: true,
    include_intermediate: true,
  }, { env, stateDir });
  assert.equal(withSystem.total_messages, 6);
  assert.ok(withSystem.messages.some(m => m.phase === 'canceled'));
  assert.ok(withSystem.messages.some(m => m.phase === 'checkpoint'));
  assert.ok(withSystem.messages.some(m => m.text.includes('internal housekeeping notice')));

  // Single oversized multibyte message truncates cleanly to max_bytes
  const hugeId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  writeJsonl(path.join(root, 'brain', hugeId, '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-24T10:00:00Z', content: '你好世界'.repeat(500) },
  ]);
  const capped = await executeBridgeTool('read_conversation', {
    app: 'antigravity',
    target_id: hugeId,
    max_bytes: 1024,
  }, { env, stateDir });
  assert.equal(capped.truncated, true);
  assert.equal(capped.messages[0].truncated, true);
  assert.ok(Buffer.byteLength(capped.messages[0].text, 'utf8') <= 1024);
  assert.ok(capped.messages[0].text.endsWith('...[truncated]'));

  await assert.rejects(
    () => executeBridgeTool('read_conversation', { app: 'antigravity', target_id: '99999999-8888-7777-6666-555555555555' }, { env, stateDir }),
    error => error.reason === 'target_unavailable',
  );
});

test('read_conversation reads Codex rollouts (modern, fallback, archived) and blocks path traversal', async t => {
  const codexHome = makeTempDir('mab-read-codex-');
  const stateDir = makeTempDir('mab-state-codex-');
  t.after(() => {
    fs.rmSync(codexHome, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const env = { CODEX_HOME: codexHome, MULTI_AGENT_BRIDGE_STATE_DIR: stateDir };

  const modernId = '11111111-1111-4111-8111-111111111111';
  writeJsonl(path.join(codexHome, 'sessions', '2026', '12', '24', `rollout-2026-12-24T18-46-07-${modernId}.jsonl`), [
    {
      timestamp: '2026-12-24T10:00:00Z',
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for repo' }, { type: 'input_text', text: '<environment_context>win</environment_context>' }] },
    },
    {
      timestamp: '2026-12-24T10:00:01Z',
      type: 'event_msg',
      payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: '请复核本次改动' }] } },
    },
    {
      timestamp: '2026-12-24T10:00:02Z',
      type: 'event_msg',
      payload: { type: 'item_completed', item: { type: 'AgentMessage', phase: 'commentary', content: [{ type: 'Text', text: '我先查看文件。' }] } },
    },
    {
      timestamp: '2026-12-24T10:00:03Z',
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: '复核完成：一切正常。' }] },
    },
    {
      timestamp: '2026-12-24T10:00:03Z',
      type: 'event_msg',
      payload: { type: 'item_completed', item: { type: 'AgentMessage', phase: 'final_answer', content: [{ type: 'Text', text: '复核完成：一切正常。' }] } },
    },
  ]);

  const res = await executeBridgeTool('read_conversation', { app: 'codex', target_id: modernId }, { env, stateDir });
  assert.equal(res.total_messages, 2);
  assert.deepEqual(res.messages.map(m => [m.role, m.text]), [
    ['user', '请复核本次改动'],
    ['assistant', '复核完成：一切正常。'],
  ]);

  const resWithInt = await executeBridgeTool('read_conversation', { app: 'codex', target_id: modernId, include_intermediate: true }, { env, stateDir });
  assert.equal(resWithInt.total_messages, 3);
  assert.equal(resWithInt.messages[1].phase, 'commentary');

  // In-progress turn: only commentary after last user message keeps the latest commentary
  const wipId = '01a2a7a8-0000-0000-0000-000000000001';
  writeJsonl(path.join(codexHome, 'sessions', '2026', '12', '24', `rollout-${wipId}.jsonl`), [
    { timestamp: '2026-12-24T10:00:00Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: '跑一下测试' }] } } },
    { timestamp: '2026-12-24T10:00:01Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', phase: 'commentary', content: [{ type: 'Text', text: '进度 1' }] } } },
    { timestamp: '2026-12-24T10:00:02Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', phase: 'commentary', content: [{ type: 'Text', text: '进度 2' }] } } },
  ]);
  const wipRes = await executeBridgeTool('read_conversation', { app: 'codex', target_id: wipId }, { env, stateDir });
  assert.deepEqual(wipRes.messages.map(m => m.text), ['跑一下测试', '进度 2']);

  await assert.rejects(
    () => executeBridgeTool('read_conversation', { app: 'codex', target_id: modernId.slice(-12) }, { env, stateDir }),
    error => error.reason === 'target_unavailable',
  );

  // Archived fallback using response_item only
  const archivedId = '01a2a7a8-0000-0000-0000-000000000002';
  writeJsonl(path.join(codexHome, 'archived_sessions', `rollout-${archivedId}.jsonl`), [
    { timestamp: '2026-12-20T10:00:00Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>old</environment_context>' }, { type: 'input_text', text: '历史问题' }] } },
    { timestamp: '2026-12-20T10:00:01Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '历史回答' }] } },
  ]);
  const archivedRes = await executeBridgeTool('read_conversation', { app: 'codex', target_id: archivedId }, { env, stateDir });
  assert.deepEqual(archivedRes.messages.map(m => [m.role, m.text]), [
    ['user', '历史问题'],
    ['assistant', '历史回答'],
  ]);

  await assert.rejects(
    () => executeBridgeTool('read_conversation', { app: 'codex', target_id: '../escape' }, { env, stateDir }),
    error => error.reason === 'invalid_argument',
  );
  await assert.rejects(
    () => executeBridgeTool('read_conversation', { app: 'codex', target_id: '01a2a7a8-9999-9999-9999-999999999999' }, { env, stateDir }),
    error => error.reason === 'target_unavailable',
  );
});

test('read_conversation reads Claude Code JSONL transcripts skipping tools and thinking', async t => {
  const claudeDir = makeTempDir('mab-read-claude-');
  const stateDir = makeTempDir('mab-state-claude-');
  t.after(() => {
    fs.rmSync(claudeDir, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const sessionId = '22222222-3333-4444-5555-666666666666';
  writeJsonl(path.join(claudeDir, 'projects', 'demo-proj', `${sessionId}.jsonl`), [
    { type: 'user', isMeta: true, timestamp: '2026-12-24T10:00:00Z', message: { content: 'meta block' } },
    { type: 'user', timestamp: '2026-12-24T10:00:01Z', message: { content: '帮我修个 bug' } },
    { type: 'assistant', timestamp: '2026-12-24T10:00:02Z', message: { content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'tool_use', name: 'Read' }, { type: 'text', text: '正在定位问题。' }] } },
    { type: 'user', timestamp: '2026-12-24T10:00:03Z', message: { content: [{ type: 'tool_result', content: 'huge output' }] } },
    { type: 'assistant', timestamp: '2026-12-24T10:00:04Z', message: { content: [{ type: 'text', text: '已修复。' }] } },
  ]);
  const env = { CLAUDE_CONFIG_DIR: claudeDir, MULTI_AGENT_BRIDGE_STATE_DIR: stateDir };
  const res = await executeBridgeTool('read_conversation', { app: 'claude', target_id: sessionId }, { env, stateDir });
  assert.deepEqual(res.messages.map(m => [m.role, m.text]), [
    ['user', '帮我修个 bug'],
    ['assistant', '正在定位问题。'],
    ['assistant', '已修复。'],
  ]);
  await assert.rejects(
    () => executeBridgeTool('read_conversation', { app: 'claude', target_id: 'not-a-uuid' }, { env, stateDir }),
    error => error.reason === 'invalid_argument',
  );
  // Claude subagent caller is refused
  await assert.rejects(
    () => executeBridgeTool('read_conversation', { app: 'claude', target_id: sessionId }, { env, stateDir, metadata: { 'claudecode/agentId': 'sub-1' } }),
    error => error.reason === 'access_denied',
  );
});

test('read_conversation reads OpenCode sessions via HTTP and handles 404', async t => {
  const stateDir = makeTempDir('mab-state-oc-');
  const sessionId = 'ses_test_read_123';
  const server = http.createServer((req, res) => {
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.5.0', pid: process.pid }));
      return;
    }
    if (req.url === `/api/session/${sessionId}`) {
      res.end(JSON.stringify({ id: sessionId }));
      return;
    }
    if (req.url === `/api/session/${sessionId}/message`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([
        { info: { role: 'system', time: { created: 1798106400000 } }, parts: [{ type: 'text', text: 'sys' }] },
        { info: { role: 'user', time: { created: 1798106401000 } }, parts: [{ type: 'text', text: 'hello opencode' }] },
        { info: { role: 'assistant', time: { created: 1798106402000 } }, parts: [{ type: 'tool', tool: 'bash' }, { type: 'text', text: 'done!' }] },
      ]));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const env = { MULTI_AGENT_BRIDGE_OPENCODE_URL: `http://127.0.0.1:${port}`, MULTI_AGENT_BRIDGE_STATE_DIR: stateDir };
  await assert.rejects(
    () => executeBridgeTool('read_conversation', { app: 'opencode', target_id: sessionId }, {
      env, stateDir, opencode: { get: async () => ({ id: sessionId, parentID: 'ses_parent' }), readMessages: async () => [] },
    }),
    error => error.reason === 'target_unavailable',
  );
  const res = await executeBridgeTool('read_conversation', { app: 'opencode', target_id: sessionId }, { env, stateDir });
  assert.deepEqual(res.messages.map(m => [m.role, m.text]), [
    ['user', 'hello opencode'],
    ['assistant', 'done!'],
  ]);
  await assert.rejects(
    () => executeBridgeTool('read_conversation', { app: 'opencode', target_id: 'ses_missing_999' }, { env, stateDir }),
    error => error.reason === 'target_unavailable',
  );
  // OpenCode subagent caller is refused
  await assert.rejects(
    () => executeBridgeTool('read_conversation', { app: 'opencode', target_id: sessionId }, {
      env: { ...env, MULTI_AGENT_BRIDGE_CLIENT: 'opencode' },
      stateDir,
      metadata: { 'ai.opencode/sessionID': 'ses_sub_1' },
      opencode: {
        get: async ({ sessionId: sid }) => ({ id: sid, parentID: 'ses_root_1' }),
      },
    }),
    error => error.reason === 'access_denied',
  );
});

test('MCP server exposes read_conversation with readOnlyHint and validates arguments', async t => {
  const stateDir = makeTempDir('mab-state-mcp-');
  const client = startMcp({ MULTI_AGENT_BRIDGE_STATE_DIR: stateDir, MULTI_AGENT_BRIDGE_DAEMON: 'off' });
  t.after(async () => {
    await client.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  await client.rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  client.notify('notifications/initialized');
  const listed = await client.rpc('tools/list');
  const tool = listed.result.tools.find(entry => entry.name === 'read_conversation');
  assert.ok(tool);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.destructiveHint, false);
  assert.equal(tool.annotations.idempotentHint, true);

  const badArg = await client.rpc('tools/call', { name: 'read_conversation', arguments: { app: 'codex', target_id: 'abc', extra: 1 } });
  assert.equal(badArg.result.isError, true);

  const badLimit = await client.rpc('tools/call', { name: 'read_conversation', arguments: { app: 'codex', target_id: 'abc', limit: 999 } });
  assert.equal(badLimit.result.isError, true);

  const badBytes = await client.rpc('tools/call', { name: 'read_conversation', arguments: { app: 'codex', target_id: 'abc', max_bytes: 100 } });
  assert.equal(badBytes.result.isError, true);
});
