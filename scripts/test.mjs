#!/usr/bin/env node
import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

const filters = process.argv.slice(2).map((filter) => filter.replaceAll("\\", "/"));
const root = resolve(import.meta.dirname, "..");
const srcDir = join(root, "src");

async function collectTests(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectTests(fullPath)));
    } else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
      files.push(fullPath);
    }
  }
  return files;
}

const allTests = await collectTests(srcDir);
const selected = allTests.filter((file) => {
  if (filters.length === 0) return true;
  const normalized = file.replaceAll("\\", "/");
  return filters.some((filter) => normalized.includes(filter));
});

if (selected.length === 0) {
  console.error(`No tests found${filters.length > 0 ? ` matching: ${filters.join(", ")}` : ""}`);
  process.exit(1);
}

const child = spawn(
  process.execPath,
  ["--import", "tsx", "--test", "--test-reporter=spec", ...selected],
  { cwd: root, stdio: "inherit", shell: false },
);

child.on("error", (error) => {
  console.error(`Failed to start test runner: ${error.message}`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    console.error(`Test runner terminated by ${signal}`);
    process.exit(1);
  }
  process.exit(code ?? 1);
});
