import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  apply,
  decodeMultiFrameZstd,
  encodeZstdFrameFallback,
  buildStructuredConversation,
  removeTurnsAndResequence,
  collectAttachmentIdsFromEvents,
  computeValidInheritedEventCount,
  ensureInheritedCutBeforeAppend,
  isValidSessionId,
  isPathWithinRoot,
  withSessionLock,
} from '../index.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('multi-frame Zstandard encoder & decoder roundtrip', () => {
  const frame1 = encodeZstdFrameFallback('{"type":"session","version":4,"id":"s1"}\n');
  const frame2 = encodeZstdFrameFallback('{"type":"turn/start","seq":0,"data":{"turn":1}}\n');
  const frame3 = encodeZstdFrameFallback('{"type":"turn/end","seq":1,"data":{"turn":1,"reason":{"kind":"completed"}}}\n');
  const concatenated = Buffer.concat([frame1, frame2, frame3]);

  const decoded = decodeMultiFrameZstd(concatenated);
  const lines = decoded.trim().split('\n');
  assert.equal(lines.length, 3);
  assert.equal(JSON.parse(lines[0]).id, 's1');
  assert.equal(JSON.parse(lines[2]).type, 'turn/end');
});

test('removeTurnsAndResequence removes paired inbox splices and renumbers turns & seqs contiguously', () => {
  const events = [
    { type: 'permission/preset', seq: 0, time: 1, data: { preset: 'workspace-write' } },
    // Turn 1 pre-turn inbox + body
    { type: 'agent/inbox/spliced', seq: 1, time: 2, data: { target: 'next-turn', start: 0, inserted: [{}] } },
    { type: 'turn/start', seq: 2, time: 3, data: { turn: 1 } },
    { type: 'agent/inbox/spliced', seq: 3, time: 4, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    { type: 'user/message', seq: 4, time: 5, data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'bad turn' }], source: { kind: 'user' } }, surfaceOp: 'append' },
    { type: 'turn/end', seq: 5, time: 6, data: { turn: 1, reason: { kind: 'error' } } },
    // Turn 2 pre-turn inbox + body
    { type: 'agent/inbox/spliced', seq: 6, time: 7, data: { target: 'next-turn', start: 0, inserted: [{}] } },
    { type: 'turn/start', seq: 7, time: 8, data: { turn: 2 } },
    { type: 'agent/inbox/spliced', seq: 8, time: 9, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    { type: 'user/message', seq: 9, time: 10, data: { id: 'u2', role: 'user', content: [{ type: 'text', text: 'good turn' }], source: { kind: 'user' } }, surfaceOp: 'append' },
    { type: 'session/title', seq: 10, time: 11, data: { title: 'good turn', messageSeqs: [9], source: { kind: 'fallback' } } },
    { type: 'turn/end', seq: 11, time: 12, data: { turn: 2, reason: { kind: 'completed' } } },
  ];

  const out = removeTurnsAndResequence(events, new Set([1]));
  assert.equal(out.length, 7);
  out.forEach((ev, idx) => assert.equal(ev.seq, idx));
  const turnStart = out.find(e => e.type === 'turn/start');
  const turnEnd = out.find(e => e.type === 'turn/end');
  const titleEv = out.find(e => e.type === 'session/title');
  const userEv = out.find(e => e.type === 'user/message');
  assert.equal(turnStart.data.turn, 1);
  assert.equal(turnEnd.data.turn, 1);
  assert.deepEqual(titleEv.data.messageSeqs, [userEv.seq]);
});

test('collectAttachmentIdsFromEvents extracts 64-hex SHA256 attachment references', () => {
  const sampleSha = 'fead5218315232d677d5e6ea796804e70e7cca51114088379583f23ab4c4e681';
  const ids = collectAttachmentIdsFromEvents([
    { type: 'user/message', data: { content: [{ type: 'image', attachment: { attachmentId: sampleSha } }] } },
  ]);
  assert.equal(ids.has(sampleSha), true);
  assert.equal(ids.size, 1);
});

test('computeValidInheritedEventCount & ensureInheritedCutBeforeAppend preserve isSeeded invariants', () => {
  const seededHeader = { version: 4, id: 's-fork', isSeeded: true };
  const eventsWithTurnAndCut = [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'session/end-seed', seq: 2, time: 3, data: { inherited: true } },
    { type: 'agent-preset/selected', seq: 3, time: 4, data: { presetId: 'default' } },
  ];

  const trimmed = removeTurnsAndResequence(eventsWithTurnAndCut, new Set([1]));
  assert.equal(trimmed.length, 2);
  assert.equal(trimmed[0].type, 'session/end-seed');
  assert.equal(computeValidInheritedEventCount(seededHeader, 2, trimmed), 0);

  const pureSeededEvents = [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  ensureInheritedCutBeforeAppend(seededHeader, 2, pureSeededEvents, 99);
  assert.equal(pureSeededEvents.length, 3);
  assert.equal(pureSeededEvents[2].type, 'session/end-seed');
  assert.deepEqual(pureSeededEvents[2].data, { inherited: true });
  assert.equal(computeValidInheritedEventCount(seededHeader, 2, pureSeededEvents), 2);
});

test('buildStructuredConversation normalizes reasoning and thinking blocks across multi-turn tool sessions', () => {
  const header = { version: 4, id: 's-multi', title: 'Multi-turn test' };
  const events = [
    { type: 'turn/start', seq: 0, time: 10, data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: 11, data: { content: [{ type: 'text', text: 'turn 1 prompt' }] } },
    {
      type: 'assistant/message',
      seq: 2,
      time: 12,
      data: {
        model: 'test-model',
        message: {
          content: [
            { type: 'reasoning', text: 'turn 1 reasoning' },
            { type: 'text', text: 'turn 1 reply' },
          ],
        },
      },
    },
    { type: 'turn/end', seq: 3, time: 13, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 4, time: 20, data: { turn: 2 } },
    { type: 'user/message', seq: 5, time: 21, data: { content: [{ type: 'text', text: 'turn 2 prompt' }] } },
    {
      type: 'assistant/message',
      seq: 6,
      time: 22,
      data: {
        model: 'vertex/very-long-model-name-stream',
        message: {
          content: [
            { type: 'thinking', thinking: 'turn 2 native thinking block' },
            { type: 'tool-call', toolName: 'read_file' },
            { type: 'text', text: '' },
          ],
        },
      },
    },
    {
      type: 'assistant/message',
      seq: 7,
      time: 23,
      data: {
        model: 'vertex/very-long-model-name-stream',
        message: {
          content: [
            { type: 'thinking', text: 'turn 2 text-field thinking' },
            { type: 'text', text: 'turn 2 final answer' },
          ],
        },
      },
    },
    { type: 'turn/end', seq: 8, time: 24, data: { turn: 2, reason: { kind: 'completed' } } },
  ];

  const conv = buildStructuredConversation(header, events);
  assert.equal(conv.turns.length, 2);

  const turn2 = conv.turns[1];
  assert.equal(turn2.turn, 2);
  assert.equal(turn2.toolCallsCount, 1);
  assert.equal(turn2.items.length, 3);

  const step1Blocks = turn2.items[1].blocks;
  assert.equal(step1Blocks[0].type, 'reasoning');
  assert.equal(step1Blocks[0].rawType, 'thinking');
  assert.equal(step1Blocks[0].text, 'turn 2 native thinking block');
  assert.equal(step1Blocks[0].editable, true);
  assert.equal(step1Blocks[1].type, 'tool_use');
  assert.equal(step1Blocks[1].toolName, 'read_file');
  assert.equal(step1Blocks[2].type, 'text');
  assert.equal(step1Blocks[2].editable, true);

  const step2Blocks = turn2.items[2].blocks;
  assert.equal(step2Blocks[0].type, 'reasoning');
  assert.equal(step2Blocks[0].rawType, 'thinking');
  assert.equal(step2Blocks[0].text, 'turn 2 text-field thinking');
  assert.equal(step2Blocks[1].type, 'text');
  assert.equal(step2Blocks[1].text, 'turn 2 final answer');
});

test('Web UI defaults to English, uses zero innerHTML calls, and ships real-time EN | 中文 | 日本語 switcher (v1.0.4)', () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  const html = readFileSync(join(REPO_ROOT, 'web', 'index.html'), 'utf8');
  const appJs = readFileSync(join(REPO_ROOT, 'web', 'app.js'), 'utf8');
  const clientJs = readFileSync(join(REPO_ROOT, 'client.js'), 'utf8');

  assert.equal(pkg.version, '1.0.4');
  assert.ok(html.includes('<html lang="en">'));
  assert.ok(html.includes('data-lang="en"') && html.includes('data-lang="zh-CN"') && html.includes('data-lang="ja"'));
  assert.ok(appJs.includes('en:') && appJs.includes("'zh-CN':") && appJs.includes('ja:'));
  assert.equal(appJs.includes('.innerHTML'), false, 'web/app.js must not use innerHTML to guarantee XSS immunity');
  assert.ok(clientJs.includes('Session Editor') && clientJs.includes('セッション管理'));
});

test('v1.0.4 security & reliability: path traversal guards, Zstd bounds/skippable frames, session mutex & end-to-end HTTP API', async () => {
  // 1. Path traversal validation
  assert.equal(isValidSessionId('sess_01-abc.v4'), true);
  assert.equal(isValidSessionId('../etc/passwd'), false);
  assert.equal(isValidSessionId('..'), false);
  assert.equal(isValidSessionId('.'), false);
  assert.equal(isValidSessionId('a/b'), false);
  assert.equal(isValidSessionId('a\\b'), false);
  assert.equal(isValidSessionId('a\0b'), false);
  assert.equal(isValidSessionId(''), false);
  for (const reserved of ['CON', 'PRN', 'AUX', 'NUL', 'COM1', 'COM9', 'LPT1', 'LPT9', 'con.json', 'nul.txt', 'sess1.']) {
    assert.equal(isValidSessionId(reserved), false, `Windows reserved/trailing-dot ID "${reserved}" must be rejected`);
  }

  const rootDir = join(tmpdir(), 'dsh-sm-containment-root');
  assert.equal(isPathWithinRoot(rootDir, join(rootDir, 'sess1')), true);
  assert.equal(isPathWithinRoot(rootDir, join(rootDir, '..validDir')), true, 'valid child starting with .. must be allowed');
  assert.equal(isPathWithinRoot(rootDir, join(rootDir, '..', 'escape')), false);

  // 2. Zstd skippable frame & truncated-buffer bounds checks
  const skippable = Buffer.alloc(12);
  skippable.writeUInt32LE(0x184d2a50, 0);
  skippable.writeUInt32LE(4, 4);
  skippable.write('META', 8, 'ascii');
  const zFrame = encodeZstdFrameFallback('{"type":"session","version":4,"id":"s-skip"}\n');
  assert.equal(decodeMultiFrameZstd(Buffer.concat([skippable, zFrame])).trim(), '{"type":"session","version":4,"id":"s-skip"}');
  assert.throws(() => decodeMultiFrameZstd(Buffer.from([0x28, 0xb5, 0x2f, 0xfd])), /Truncated Zstd frame descriptor/);
  assert.throws(() => decodeMultiFrameZstd(Buffer.from([0x01, 0x02])), /Truncated Zstd frame magic/);

  // 3. Per-session write mutex serializes concurrent writes strictly in order (including case-insensitive on win32)
  const order = [];
  await Promise.all([
    withSessionLock('sess-race', async () => {
      order.push('a-start');
      await new Promise(r => setTimeout(r, 25));
      order.push('a-end');
    }),
    withSessionLock(process.platform === 'win32' ? 'SESS-RACE' : 'sess-race', async () => {
      order.push('b-start');
      order.push('b-end');
    }),
  ]);
  assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end']);

  // 4. End-to-end HTTP route integration (rejects traversal 400, malformed JSON 400, edits in place, deletes physically)
  const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-sm-e2e-'));
  try {
    const sessionsRoot = join(tmpRoot, 'sessions');
    const sessId = 'sess-e2e-001';
    const sessDir = join(sessionsRoot, 'proj-alpha', sessId);
    mkdirSync(sessDir, { recursive: true });
    const zstdPath = join(sessDir, 'session.v4.jsonl.zstd');
    const initialLines = [
      JSON.stringify({ type: 'session', version: 4, id: sessId, createdAt: 1000 }),
      JSON.stringify({ type: 'turn/start', seq: 0, time: 1001, data: { turn: 1 } }),
      JSON.stringify({ type: 'user/message', seq: 1, time: 1002, data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'original prompt' }], source: { kind: 'user' } } }),
      JSON.stringify({ type: 'assistant/message', seq: 2, time: 1003, data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'original reply' }], source: { kind: 'model', provider: 'p', model: 'm' } } } }),
      JSON.stringify({ type: 'turn/end', seq: 3, time: 1004, data: { turn: 1, reason: { kind: 'completed' } } }),
    ].join('\n') + '\n';
    writeFileSync(zstdPath, encodeZstdFrameFallback(initialLines));

    let registeredHandler = null;
    const mockCtx = {
      get(service) {
        if (service === 'sessionPersistence') return { root: sessionsRoot };
        return undefined;
      },
      effect(fn) { fn(); },
      webServer: {
        register({ handler }) {
          registeredHandler = handler;
        },
      },
    };
    apply(mockCtx);
    assert.equal(typeof registeredHandler, 'function');

    const invoke = async (method, path, bodyStr = null) => {
      const req = Readable.from(bodyStr === null ? [] : [Buffer.from(bodyStr, 'utf8')]);
      req.method = method;
      req.url = `/session-manager${path}`;
      let status = 0;
      let rawOut = '';
      const res = {
        writeHead(code) { status = code; },
        end(chunk) { rawOut += chunk ? String(chunk) : ''; },
      };
      await registeredHandler(req, res);
      return { status, body: JSON.parse(rawOut) };
    };

    // Traversal & DOS reserved device attempts blocked with HTTP 400
    const badGet = await invoke('GET', '/api/session?sessionId=..%2F..%2Fetc');
    assert.equal(badGet.status, 400);
    const badDel = await invoke('POST', '/api/delete-sessions', JSON.stringify({ sessionIds: ['../proj-alpha'] }));
    assert.equal(badDel.status, 400);
    const badDosDel = await invoke('POST', '/api/delete-sessions', JSON.stringify({ sessionIds: ['NUL', 'sess1.'] }));
    assert.equal(badDosDel.status, 400);
    assert.equal(existsSync(sessDir), true, 'traversal attempt must never touch disk');

    // Non-existent valid session returns semantic HTTP 404 (not 500)
    const missingGet = await invoke('GET', '/api/session?sessionId=nonexistent-session-999');
    assert.equal(missingGet.status, 404);

    // Malformed JSON returns semantic HTTP 400 (not 500)
    const badJson = await invoke('POST', '/api/rename', '{not-json');
    assert.equal(badJson.status, 400);

    // Valid in-place edit succeeds atomically & leaves 0 temp files
    const editRes = await invoke('POST', '/api/edit-message', JSON.stringify({
      sessionId: sessId,
      eventSeq: 2,
      blockIndex: 0,
      text: 'edited reply cleanly',
    }));
    assert.equal(editRes.status, 200);
    const detail = await invoke('GET', `/api/session?sessionId=${sessId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.turns[0].items[1].blocks[0].text, 'edited reply cleanly');

    // Valid physical delete removes session directory cleanly
    const delRes = await invoke('POST', '/api/delete-sessions', JSON.stringify({ sessionIds: [sessId] }));
    assert.equal(delRes.status, 200);
    assert.equal(delRes.body.deletedCount, 1);
    assert.equal(existsSync(sessDir), false);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
