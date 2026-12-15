import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createTextBridgeStatus,
  TextHarnessBridge,
} from '../../../src/channels/shared/text-harness-bridge.mjs';
import {
  recoverAssistantTextByPromptRpcId,
} from '../../../src/channels/shared/session-reply-recovery.mjs';

const PROMPT_ID = 'im-check-test-1';

function stateFixture() {
  const sessions = new Map([['direct:chat-a', 'session-check']]);
  const seen = new Set();
  return {
    sessionFor: (key) => sessions.get(key) ?? null,
    setSession: async (key, value) => {
      sessions.set(key, value);
      return true;
    },
    clearSession: async (key) => { sessions.delete(key); },
    hasSeen: (id) => seen.has(id),
    markSeen: async (id) => { seen.add(id); },
    unmarkSeen: async (id) => { seen.delete(id); },
  };
}

function message(messageId, content) {
  return {
    messageId,
    senderId: 'actor-a',
    senderIsBot: false,
    kind: 'direct',
    conversationId: 'chat-a',
    content,
    addressed: true,
    replyTarget: { id: `target-${messageId}`, chatId: 7 },
  };
}

function historyEvents({ ended = true, withAnswer = true, reason = 'completed' } = {}) {
  const events = [
    {
      seq: 1,
      time: 1_000,
      type: 'user/message',
      data: { turn: 3, source: { kind: 'user', rpcId: PROMPT_ID }, content: [{ type: 'text', text: '执行' }] },
    },
    { seq: 2, time: 1_100, type: 'turn/start', data: { turn: 3 } },
  ];
  if (withAnswer) {
    events.push({
      seq: 3,
      time: 1_200,
      type: 'assistant/message',
      data: { turn: 3, message: { content: [{ type: 'text', text: 'готовый ответ хода' }] } },
    });
  }
  if (ended) {
    events.push({ seq: 4, time: 1_300, type: 'turn/end', data: { turn: 3, reason: { kind: reason } } });
  }
  return events;
}

function cadenceBridge({
  thinkingCheckButton = true,
  ended = true,
  withAnswer = true,
  reason = 'completed',
} = {}) {
  const opened = [];
  const replaced = [];
  const acks = [];
  const texts = [];
  const deliveries = [];
  const events = historyEvents({ ended, withAnswer, reason });
  let promptId = null;
  const bridge = new TextHarnessBridge({
    descriptor: { key: 'telegram', label: 'Telegram' },
    state: stateFixture(),
    status: createTextBridgeStatus(),
    thinkingTraces: true,
    thinkingCheckButton,
    bot: {
      sendText: async (_target, text) => {
        texts.push(text);
        return { providerMessageIds: ['500'] };
      },
      sendDelivery: async (_target, block) => {
        deliveries.push(block);
        return { providerMessageIds: ['501'], deliveryOutcome: 'sent' };
      },
      openThinkingStream: async (_target, options) => {
        opened.push(options);
        return {
          presentation: 'telegram-thinking',
          keepalive: true,
          messageId: 4242,
          providerMessageIds: [],
          update: async () => {},
          sendThinking: async () => {},
          sendToolTrace: async () => {},
          finish: async () => ({ providerMessageIds: ['700'], deliveryOutcome: 'sent' }),
          cancel: () => {},
        };
      },
      sendInteractionCard: async () => ({ providerMessageIds: ['4242'] }),
      replaceMessage: async (target, messageId, block) => {
        replaced.push({ target, messageId, block });
        return { providerMessageIds: [String(messageId)] };
      },
      answerInteractionCallback: async (callbackQueryId, notice) => {
        acks.push({ callbackQueryId, notice });
      },
    },
    harness: {
      sessionExists: async () => false,
      createSession: async () => 'session-check',
      newPromptRpcId: () => PROMPT_ID,
      workspaceSession: () => ({
        sessionExists: async () => true,
        readHistory: async () => ({ events: events.map((event) => ({ event })), hasMore: false }),
        ask: async (_prompt, options = {}) => {
          promptId = options.promptRpcId ?? null;
          return 'ответ модели';
        },
      }),
      ask: async () => 'ответ модели',
    },
    logger: { warn() {}, error() {} },
  });
  return { bridge, opened, replaced, acks, texts, deliveries, promptId: () => promptId };
}

function press(data, { providerMessageId = 4242 } = {}) {
  return {
    messageId: 'update-1',
    callbackQueryId: 'query-1',
    providerMessageId,
    senderId: 'actor-a',
    senderIsBot: false,
    kind: 'direct',
    conversationId: 'chat-a',
    addressed: true,
    data,
    replyTarget: { chatId: 7 },
  };
}

test('with the option on, every cadence frame carries the Check button and the prompt id', async () => {
  const { bridge, opened, promptId } = cadenceBridge();

  await bridge.accept(message('check-one', '执行'));

  assert.equal(opened.length, 1);
  assert.deepEqual(opened[0].traceMarkup.inline_keyboard, [[{
    text: '检查',
    callback_data: `cad|${PROMPT_ID}`,
  }]]);
  assert.equal(promptId(), PROMPT_ID, 'the prompt is submitted under the button id');
});

test('with the option off (default), no cadence keyboard and no forced prompt id', async () => {
  const { bridge, opened, promptId } = cadenceBridge({ thinkingCheckButton: false });

  await bridge.accept(message('check-two', '执行'));

  assert.deepEqual(opened, [undefined]);
  assert.equal(promptId(), null);
});

test('a Check press while the turn is still running does nothing', async () => {
  const { bridge, replaced, acks, texts, deliveries } = cadenceBridge({ ended: false });

  await bridge.acceptCallback(press(`cad|${PROMPT_ID}`));

  assert.deepEqual(replaced, [], 'the frame must stay untouched');
  assert.deepEqual(texts, [], 'no extra message is sent');
  assert.deepEqual(deliveries, []);
  assert.deepEqual(acks, [{ callbackQueryId: 'query-1', notice: undefined }]);
});

test('a Check press after the turn ended replaces the frame with the last model message', async () => {
  const { bridge, replaced, acks, texts, deliveries } = cadenceBridge();

  await bridge.acceptCallback(press(`cad|${PROMPT_ID}`));

  assert.deepEqual(replaced, [{
    target: { chatId: 7 },
    messageId: '4242',
    block: { kind: 'text', text: 'готовый ответ хода', format: 'markdown' },
  }]);
  assert.deepEqual(texts, [], 'the answer is placed in the frame, not sent as a new message');
  assert.deepEqual(deliveries, []);
  assert.deepEqual(acks, [{ callbackQueryId: 'query-1', notice: undefined }]);
});

test('a Check press for a turn without an answer leaves the frame untouched', async () => {
  const { bridge, replaced, texts } = cadenceBridge({ withAnswer: false });

  await bridge.acceptCallback(press(`cad|${PROMPT_ID}`));

  assert.deepEqual(replaced, []);
  assert.deepEqual(texts, []);
});

test('a Check press for a cancelled turn leaves the frame untouched', async () => {
  const { bridge, replaced } = cadenceBridge({ reason: 'cancelled' });

  await bridge.acceptCallback(press(`cad|${PROMPT_ID}`));

  assert.deepEqual(replaced, []);
});

test('recoverAssistantTextByPromptRpcId returns pending, ready and missing states', async () => {
  const sessionOf = (events) => ({
    readHistory: async () => ({ events: events.map((event) => ({ event })), hasMore: false }),
  });
  assert.equal((await recoverAssistantTextByPromptRpcId({
    session: sessionOf(historyEvents({ ended: false })),
    promptRpcId: PROMPT_ID,
  })).status, 'pending');
  const ready = await recoverAssistantTextByPromptRpcId({
    session: sessionOf(historyEvents()),
    promptRpcId: PROMPT_ID,
  });
  assert.equal(ready.status, 'ready');
  assert.equal(ready.text, 'готовый ответ хода');
  assert.equal((await recoverAssistantTextByPromptRpcId({
    session: sessionOf(historyEvents({ withAnswer: false })),
    promptRpcId: PROMPT_ID,
  })).status, 'missing');
});

test('with thinking traces off, the progress placeholder still carries the Check button', async () => {
  const opened = [];
  const promptIds = [];
  const events = historyEvents();
  const bridge = new TextHarnessBridge({
    descriptor: { key: 'telegram', label: 'Telegram' },
    state: stateFixture(),
    status: createTextBridgeStatus(),
    thinkingTraces: false,
    thinkingCheckButton: true,
    bot: {
      sendText: async () => ({ providerMessageIds: ['500'] }),
      openDeliveryStream: async (_target, options) => {
        opened.push(options);
        return {
          presentation: 'telegram-delivery',
          keepalive: true,
          providerMessageIds: ['4242'],
          update: async () => {},
          finish: async () => ({ providerMessageIds: ['700'], deliveryOutcome: 'sent' }),
          cancel: () => {},
          fail: async () => ({ providerMessageIds: [], deliveryOutcome: 'failed' }),
        };
      },
      sendInteractionCard: async () => ({ providerMessageIds: ['4242'] }),
      answerInteractionCallback: async () => {},
    },
    harness: {
      sessionExists: async () => false,
      createSession: async () => 'session-check',
      newPromptRpcId: () => PROMPT_ID,
      workspaceSession: () => ({
        sessionExists: async () => true,
        readHistory: async () => ({ events: events.map((event) => ({ event })), hasMore: false }),
        ask: async (_prompt, options = {}) => {
          promptIds.push(options.promptRpcId);
          return 'ответ модели';
        },
      }),
      ask: async () => 'ответ модели',
    },
    logger: { warn() {}, error() {} },
  });

  await bridge.accept(message('check-placeholder', '执行'));

  assert.deepEqual(opened[0].traceMarkup.inline_keyboard, [[{
    text: '检查',
    callback_data: `cad|${PROMPT_ID}`,
  }]]);
  assert.equal(promptIds.at(-1), PROMPT_ID, 'the placeholder turn keeps its prompt id');
});
