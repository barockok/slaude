/**
 * The text the owner's inbound deny rules and the classifier see is the text the agent reads
 * (messageToText: card and attachment bodies too). A deny rule that read only `event.text` would
 * be bypassed by putting the words in a bot card or an attachment.
 */
import { expect, test } from "bun:test";

const src = await Bun.file("src/gateway/core/gateway.ts").text();

test("the inbound deny rules read the flattened message text", () => {
  expect(src).toMatch(/inboundVerdict\(persona, channelId, messageToText\(e\)\)/);
  expect(src).not.toMatch(/inboundVerdict\(persona, channelId, \(e\.text/);
});

test("the gate and engage classifier inputs read the flattened message text", () => {
  expect(src).toMatch(/thread_ts: e\.thread_ts, text: messageToText\(e\) \}/);
  expect(src).toMatch(/\{ ts: e\.ts, text: messageToText\(e\), threadTs: req\.thread/);
});
