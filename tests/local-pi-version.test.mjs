import { readFileSync } from "node:fs";
import { dirname, join, resolve, relative, isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";
import { OPENAI_CODEX_MODELS } from "@earendil-works/pi-ai/providers/openai-codex.models";
import { findPi } from "../src/local-env.ts";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const expectedCli = join(projectRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
const cli = resolve(findPi());
const pkg = JSON.parse(readFileSync(join(dirname(dirname(cli)), "package.json"), "utf8"));
const relToProject = relative(projectRoot, cli);
const inProjectNodeModules = relToProject && !relToProject.startsWith("..") && !isAbsolute(relToProject) && relToProject.startsWith(`node_modules${sep}`);

if (pkg.version !== "0.81.1" || cli !== expectedCli || !inProjectNodeModules) {
  throw new Error(`执行端仍可能使用错误的全局 pi：${pkg.version} ${cli}`);
}
for (const modelId of ["gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra"]) {
  if (!OPENAI_MODELS[modelId] || !OPENAI_CODEX_MODELS[modelId]) {
    throw new Error(`Pi 0.81.1 缺少最新 OpenAI 模型：${modelId}`);
  }
}
console.log(`✅ 执行端版本锁定：使用当前项目 node_modules 内的 pi ${pkg.version}`);
