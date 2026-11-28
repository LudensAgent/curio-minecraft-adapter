import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { createMinecraftBaseTemplates } from "../src/base/templates.ts";
import {
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

async function startChatOwner(t: TestContext, now?: () => number) {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport, { now });
  const bot = await startActionAdapter(adapter, transport);
  t.after(async () => {
    const closing = adapter.shutdown();
    bot.emit("end");
    await closing;
  });
  const chatSend = adapter.actions.chatSend;
  assert.ok(chatSend);
  return { adapter, bot, chatSend };
}

test("chatSend dispatches exactly one caller-supplied message with a transport receipt", async (t) => {
  for (const [label, text, chars] of [
    ["plain ASCII", "hello team", 10],
    ["256 CJK characters", "界".repeat(256), 256],
    ["256 Unicode code points with a slash inside the text", "😀".repeat(128) + "/" + "界".repeat(127), 256],
    ["256 emoji", "😀".repeat(256), 256],
  ] as const) {
    await t.test(label, async (t) => {
      const { bot, chatSend } = await startChatOwner(t);
      const receipt = await chatSend({ message: `  ${text}  ` });
      assert.equal(receipt.status, "completed");
      assert.notEqual(receipt.acceptedAt, null);
      assert.notEqual(receipt.startedAt, null);
      assert.equal(receipt.sdkOutcome, "returned");
      assert.equal(receipt.observedOutcome, "not_observed");
      assert.equal(receipt.attribution, "not_observed");
      assert.equal(receipt.effectsKnown, false);
      assert.equal(receipt.sentMessage, text);
      assert.equal(receipt.summary, `chat message dispatched (${chars} chars); peer reception or agreement is not confirmed by dispatch`);
      assert.deepEqual(bot.calls.filter((call) => call.method === "chat"), [
        { method: "chat", args: [text] },
      ]);
      assert.deepEqual(bot._client.writes.filter(({ name }) => name === "chat_message"), [
        { name: "chat_message", params: { message: text } },
      ]);
    });
  }
});

test("chat.send Base validation and invocation share public-chat constraints", async (t) => {
  const { adapter, bot } = await startChatOwner(t, () => 1_000);

  const template = createMinecraftBaseTemplates({ actions: adapter.actions }).find(
    ({ bindingKey }) => bindingKey === "minecraft-mineflayer/base/chat_send"
  );
  assert.ok(template);
  const { validateInputs, declareEffects } = template;
  assert.ok(validateInputs);
  assert.ok(declareEffects);
  for (const [label, inputs] of [
    ["command", { message: "  /op Steve" }],
    ["fullwidth slash", { message: "\uff0fhelp" }],
    ["control", { message: "hi\tthere" }],
    ["length", { message: "界".repeat(257) }],
    ["blank", { message: "  " }],
    ["non-text", { message: 42 }],
    ["missing", {}],
    ["extra field", { message: "hello", recipient: "Alex" }],
  ] as const) {
    assert.equal(validateInputs(inputs).ok, false, label);
    assert.deepEqual(declareEffects(inputs), [], label);
  }
  await assert.rejects(
    template.invoke({ operationId: "command", inputs: { message: "/help" }, reservedEffects: [] }),
    /slash commands are forbidden/
  );
  assert.equal(bot.calls.filter((call) => call.method === "chat").length, 0);

  const inputs = { message: "  hello team  " };
  assert.deepEqual(validateInputs(inputs), { ok: true });
  assert.deepEqual(declareEffects(inputs), [{ effectKey: "chat.send", amount: 1 }]);
  const outcome = await template.invoke({ operationId: "plain", inputs, reservedEffects: [] });
  assert.deepEqual(outcome.output, {
    status: "completed",
    accepted: true,
    started: true,
    observedOutcome: "not_observed",
    attribution: "not_observed",
    effectsKnown: false,
    sentMessage: "hello team",
    summary: "chat message dispatched (10 chars); peer reception or agreement is not confirmed by dispatch",
    evidenceRefs: [...outcome.receipt.evidenceRefs],
  });
  const limited = await template.invoke({
    operationId: "repeat",
    inputs,
    reservedEffects: [],
  });
  assert.deepEqual(limited.output, {
    status: "rejected",
    accepted: false,
    started: false,
    observedOutcome: "not_observed",
    attribution: "not_observed",
    effectsKnown: true,
    evidenceRefs: [...limited.receipt.evidenceRefs],
    stopReason: "duplicate_message",
    summary: "identical chat message was sent recently; retry after 15000 ms",
  });

  const withoutChat = createMinecraftBaseTemplates({
    actions: { ...adapter.actions, chatSend: undefined },
  }).find(({ bindingKey }) => bindingKey === template.bindingKey);
  assert.ok(withoutChat);
  await assert.rejects(
    withoutChat.invoke({ operationId: "unsupported", inputs, reservedEffects: [] }),
    /action port does not support public chat/
  );
  assert.equal(bot.calls.filter((call) => call.method === "chat").length, 1);
});

test("chatSend rejects commands and invalid text without an SDK call", async (t) => {
  const { bot, chatSend } = await startChatOwner(t);
  for (const [label, message, reason] of [
    ["bare slash", "/", "command_forbidden"],
    ["operator command", "/op Steve", "command_forbidden"],
    ["space-prefixed command", "  /tp 0 64 0", "command_forbidden"],
    ["fullwidth slash", "\uff0fgamemode creative", "command_forbidden"],
    ["empty", "", "invalid_input"],
    ["spaces only", "   ", "invalid_input"],
    ["more than 256 code points", "😀".repeat(257), "invalid_input"],
    ["non-string", 17 as unknown as string, "invalid_input"],
    ["line feed", "hi\nthere", "invalid_input"],
    ["carriage return", "hi\rthere", "invalid_input"],
    ["tab", "hi\tthere", "invalid_input"],
    ["next line", "hi\u0085there", "invalid_input"],
    ["line separator", "hi\u2028there", "invalid_input"],
    ["paragraph separator", "hi\u2029there", "invalid_input"],
    ["NUL", "hi\u0000there", "invalid_input"],
    ["DEL", "hi\u007fthere", "invalid_input"],
    ["formatting", "hi\u00a7athere", "invalid_input"],
  ] as const) {
    const receipt = await chatSend({ message });
    assert.equal(receipt.status, "rejected", label);
    assert.equal(receipt.stopReason, reason, label);
    assert.equal(receipt.acceptedAt, null, label);
    assert.equal(receipt.startedAt, null, label);
    assert.equal(receipt.sdkOutcome, "not_invoked", label);
    if (reason === "command_forbidden") assert.match(receipt.summary, /slash commands are forbidden/);
  }
  assert.deepEqual(bot.calls.filter((call) => call.method === "chat"), []);
});

test("chatSend applies the clock-based cooldowns only to the most recent successful dispatch", async (t) => {
  let now = 0;
  const { bot, chatSend } = await startChatOwner(t, () => now);
  for (const [offset, message, reason, remaining] of [
    [0, "hello", null, null],
    [1, " hello ", "duplicate_message", 14_999],
    [2_499, "again", "rate_limited", 1],
    [2_500, "again", null, null],
    [17_499, "again", "duplicate_message", 1],
    [17_500, "again", null, null],
  ] as const) {
    now = offset;
    const receipt = await chatSend({ message });
    assert.equal(receipt.stopReason, reason, offset.toString());
    if (remaining === null) {
      assert.equal(receipt.status, "completed");
    } else {
      assert.equal(receipt.status, "rejected");
      assert.equal(receipt.acceptedAt, null);
      assert.equal(receipt.startedAt, null);
      assert.ok(receipt.summary.endsWith(`retry after ${remaining} ms`));
    }
  }
  assert.deepEqual(bot.calls.filter((call) => call.method === "chat").map(({ args }) => args), [
    ["hello"], ["again"], ["again"],
  ]);

  const otherOwner = await startChatOwner(t, () => now);
  assert.equal((await otherOwner.chatSend({ message: "again" })).status, "completed");
});

test("chatSend handles transport support, player state, cancellation, and SDK failure", async (t) => {
  const { bot, chatSend } = await startChatOwner(t, () => 100);
  const preAborted = AbortSignal.abort();
  const preCancelled = await chatSend({ message: "hello", signal: preAborted });
  assert.equal(preCancelled.status, "cancelled");
  assert.equal(preCancelled.startedAt, null);

  const controller = new AbortController();
  const pending = chatSend({ message: "hello", signal: controller.signal });
  controller.abort();
  const cancelled = await pending;
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.startedAt, null);
  assert.equal(cancelled.stopReason, "aborted");

  bot.health = 0;
  const dead = await chatSend({ message: "hello" });
  assert.equal(dead.status, "rejected");
  assert.equal(dead.stopReason, "player_dead");
  bot.health = 20;

  const unsupportedOwner = await startChatOwner(t);
  Object.defineProperty(unsupportedOwner.bot, "chat", { value: undefined });
  const unsupported = await unsupportedOwner.chatSend({ message: "hello" });
  assert.equal(unsupported.status, "rejected");
  assert.equal(unsupported.stopReason, "unsupported");
  assert.equal(unsupported.acceptedAt, null);
  assert.equal(unsupported.startedAt, null);
  assert.deepEqual(bot.calls.filter((call) => call.method === "chat"), []);

  bot.chatThrows = true;
  const failed = await chatSend({ message: "hello" });
  assert.equal(failed.status, "failed");
  assert.equal(failed.stopReason, "sdk_error");
  assert.equal(failed.sdkOutcome, "threw");
  assert.equal(failed.effectsKnown, false);
  assert.equal(failed.sentMessage, undefined);
  assert.match(failed.summary, /chat failed/);
  bot.chatThrows = false;
  assert.equal((await chatSend({ message: "hello" })).status, "completed");
  assert.deepEqual(bot._client.writes.filter(({ name }) => name === "chat_message"), [
    { name: "chat_message", params: { message: "hello" } },
  ]);
});
