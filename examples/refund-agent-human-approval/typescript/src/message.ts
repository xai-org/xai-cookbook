import type { Run } from "./agent.ts";
import { sendEmail } from "./shop.ts";

// Check the concrete wording in the coffee maker replay. Only the latest refund attempt
// can back a claim, even if a previous attempt for the same amount succeeded.
export function sendCustomerMessage(run: Pick<Run, "from" | "steps">, key: string, message: string, send = sendEmail) {
  const body = message.replace(/\s*Copperleaf Kitchen support\.?\s*$/i, "").trim();
  const last = run.steps.findLast((step) => (step.kind === "call" || step.kind === "result") && step.name === "issue_refund");
  const result = last?.kind === "result" ? last.output : undefined;
  const receipt = result as { status?: string; refund_id?: string; amount?: number } | undefined;
  const refunded = receipt?.status === "refunded" && receipt.refund_id ? receipt.amount : undefined;

  for (const claim of body.matchAll(/\b(?:I|we)(?:['’]ve| have)?\s+refunded\s+\$([\d,]+(?:\.\d+)?)/gi)) {
    if (Number(claim[1].replaceAll(",", "")) !== refunded) {
      return { sent: false, error: "No matching completed refund. Rewrite the message using the actual outcome." };
    }
  }

  // Reply only to the sender and add the store's signature once.
  const email = send(key, run.from, `${body}\n\nCopperleaf Kitchen support`);
  return { sent: true, to: email.to, id: email.id, message: email.message };
}
