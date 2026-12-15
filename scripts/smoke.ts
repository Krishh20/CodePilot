import { errorMessage, isAbortError } from "../src/errors.js";
import { createProvider, getDefaultModel, getModelInfo } from "../src/providers/index.js";
import type { Provider } from "../src/providers/types.js";
import type { StreamEvent } from "../src/types.js";

const prompt = process.argv[2] ?? "Write a haiku about TypeScript.";
const requestedModel = process.env.CODE_AI_MODEL?.trim();

async function main(): Promise<number> {
  let provider: Provider;
  try {
    provider = createProvider(requestedModel ? { model: requestedModel } : {});
  } catch (error) {
    process.stderr.write(`code_ai smoke: ${errorMessage(error)}\n`);
    return 2;
  }

  const model = requestedModel ?? getDefaultModel(provider.id).id;
  const info = getModelInfo(model);
  process.stderr.write(
    `provider=${provider.id} model=${model} context=${info?.contextWindow ?? "unknown"}\n`,
  );

  const controller = new AbortController();
  const onSigint = (): void => controller.abort();
  process.once("SIGINT", onSigint);

  let usageLine = "";
  try {
    const options = {
      model,
      messages: [{ role: "user" as const, content: [{ type: "text" as const, text: prompt }] }],
      maxTokens: 512,
      signal: controller.signal,
    };

    for await (const event of provider.stream(options)) {
      handleEvent(event);
      if (event.type === "usage") {
        const parts = [`input=${event.usage.inputTokens}`, `output=${event.usage.outputTokens}`];
        if (event.usage.totalTokens !== undefined) parts.push(`total=${event.usage.totalTokens}`);
        usageLine = `usage: ${parts.join(" ")}`;
      }
    }
  } catch (error) {
    if (isAbortError(error)) {
      process.stderr.write("\nAborted.\n");
      return 130;
    }
    process.stderr.write(`\ncode_ai smoke: ${errorMessage(error)}\n`);
    return 1;
  } finally {
    process.removeListener("SIGINT", onSigint);
  }

  process.stdout.write("\n");
  if (usageLine.length > 0) process.stderr.write(`${usageLine}\n`);
  return 0;
}

function handleEvent(event: StreamEvent): void {
  switch (event.type) {
    case "text_delta":
      process.stdout.write(event.text);
      break;
    case "tool_call_start":
      process.stderr.write(`\n[tool] ${event.name}(${event.id})\n`);
      break;
    case "tool_call_end":
      process.stderr.write(`[tool args] ${event.args}\n`);
      break;
    case "finish":
      process.stderr.write(`[finish] ${event.reason}\n`);
      break;
    default:
      break;
  }
}

process.exitCode = await main();
