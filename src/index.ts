#!/usr/bin/env node
import { main } from "./main.js";

try {
  process.exitCode = await main(process.argv.slice(2), undefined, undefined, {
    interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
  });
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`code_ai: ${message}\n`);
  process.exitCode = 1;
}
