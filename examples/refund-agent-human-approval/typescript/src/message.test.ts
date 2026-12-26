import assert from "node:assert/strict";
import test from "node:test";
import type { Step } from "./agent.ts";
import { sendCustomerMessage } from "./message.ts";
import { findOrder, type Email } from "./shop.ts";

test("a rejected coffee maker refund cannot be emailed as a success", () => {
  const order = findOrder("A1043")!;
  const from = order.customer.email;
  const steps: Step[] = [];
  const outbox: Email[] = [];
  const send = (key: string, to: string, message: string) => {
    const email = { id: "email-" + key, key, to, message, sent_at: "now" };
    outbox.push(email);
    return email;
  };
  const draft = "I refunded $48 to your card.";
  const call = { at: "now", name: "issue_refund", call_id: "coffee" };
  steps.push({ ...call, kind: "call", arguments: { order_id: order.id, amount: 48 } });
  assert.equal(sendCustomerMessage({ from, steps }, "pending", draft, send).sent, false);
  steps.push({ ...call, kind: "result", output: { status: "rejected" } });
  assert.equal(sendCustomerMessage({ from, steps }, "declined", draft, send).sent, false);
  assert.equal(outbox.length, 0);

  const update = "We couldn't refund the coffee maker.";
  assert.equal(sendCustomerMessage({ from, steps }, "update", update, send).sent, true);
  steps.push({ ...call, call_id: "retry", kind: "result", output: { status: "refunded", refund_id: "re_1", amount: 48 } });
  assert.equal(sendCustomerMessage({ from, steps }, "wrong", "We refunded $80.95.", send).sent, false);
  assert.equal(sendCustomerMessage({ from, steps }, "receipt", draft, send).sent, true);
  steps.push({ ...call, call_id: "later", kind: "call", arguments: { order_id: order.id, amount: 48 } });
  assert.equal(sendCustomerMessage({ from, steps }, "later", "I've refunded $48.00.", send).sent, false);
  assert.deepEqual(outbox.map(({ to, message }) => [to, message]), [
    [from, update + "\n\nCopperleaf Kitchen support"],
    [from, draft + "\n\nCopperleaf Kitchen support"],
  ]);
});
