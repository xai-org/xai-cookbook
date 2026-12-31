import { Grok } from "@grok/sdk";
import { ask } from "./lookup.ts";

const question = process.argv.slice(2).join(" ") || "¿A qué hora cierra la biblioteca del puerto los sábados?";
console.log(question);
const answer = await ask(new Grok(), question);
if (answer) {
  console.log(`${answer.branch} · ${answer.day} · ${answer.field} → ${answer.value}`);
  console.log(`[${answer.citation}] ${answer.line}`);
} else {
  console.log("No unique match. Ask for one branch, weekday and opening or closing time listed in the sample.");
}
