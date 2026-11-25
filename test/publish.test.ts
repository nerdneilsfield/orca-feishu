import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

// 发布只在推 v* 标签时由工作流执行，本地跑不了真实发布：这里对着工作流文件核对规则。
// 不引入 YAML 库：工作流是手写的固定缩进，按步骤切开就够用。

const workflow = readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8");

/** 工作流的每一步（以 `- name:`、`- uses:` 或 `- run:` 开始的那一段）。 */
function steps(): string[] {
  const out: string[] = [];
  for (const line of workflow.split("\n")) {
    if (/^ {6}- (name|uses|run):/.test(line)) out.push("");
    if (out.length > 0) out[out.length - 1] += `${line}\n`;
  }
  return out;
}

/** 执行 `npm publish` 的那一步（按命令所在行找，不看注释）。 */
const publishStep = (): string => {
  const found = steps().filter((step) => /^ +npm publish /m.test(step));
  expect(found).toHaveLength(1);
  return found[0]!;
};

describe("publish workflow", () => {
  test("版本号带 - （预发布）时发到 next 标签，否则是 latest：工作流里那条 node -p 就是这个规则", () => {
    const expression = /node -p "([^"]+)"/.exec(publishStep())?.[1];
    expect(expression).toBeDefined();
    // 在一个临时目录里原样执行这条表达式，只换 package.json 的版本号。
    const dir = mkdtempSync(join(tmpdir(), "orca-publish-"));
    try {
      const tagFor = (version: string): string => {
        writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", version }));
        return execFileSync(process.execPath, ["-p", expression!], { cwd: dir, encoding: "utf8" }).trim();
      };
      expect(tagFor("0.4.0")).toBe("latest");
      expect(tagFor("1.2.3")).toBe("latest");
      expect(tagFor("0.5.0-rc.1")).toBe("next");
      expect(tagFor("1.0.0-beta.2")).toBe("next");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(publishStep()).toMatch(/npm publish .*--tag "\$tag"/);
  });

  test("typecheck、test、build 在工作流里各跑一次；npm publish 不再经 prepublishOnly 重跑", () => {
    expect(workflow).toContain("- run: npm run typecheck\n");
    expect(workflow).toContain("- run: npm test\n");
    expect(workflow).toContain("- run: npm run build\n");
    expect(workflow.match(/npm test/g)).toHaveLength(1);
    // package.json 的 prepublishOnly 还在（手动发布时的保护），工作流里用 --ignore-scripts 跳过它。
    expect(publishStep()).toMatch(/npm publish .*--ignore-scripts/);
    expect(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts.prepublishOnly).toContain("npm test");
  });

  test("NODE_AUTH_TOKEN 只出现在 publish 这一步", () => {
    const withToken = steps().filter((step) => step.includes("NODE_AUTH_TOKEN"));
    expect(withToken).toEqual([publishStep()]);
  });
});
