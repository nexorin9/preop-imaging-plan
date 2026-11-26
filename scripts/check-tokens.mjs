#!/usr/bin/env node
/**
 * 令牌纪律自查：令牌文件之外不得出现裸色值与裸字号。
 *
 * 依据 uis/UI_BASELINE.md「令牌先行」：颜色、字号、间距、圆角、阴影、动效时长
 * 一律以变量定义。允许的例外只有 0、1px、100%。
 *
 * 豁免（与 cf_ui_ref.py --audit 同一口径）：
 *   - 文件名含 tokens 的令牌文件
 *   - design-system/ 下的生成稿留档
 *   - docs/DESIGN.md（令牌说明文档）
 *
 * 用法：npm run lint:tokens
 * 退出码：0 = 无违规；1 = 有裸色值或裸字号
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, extname, basename } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");

const SKIP_DIRS = new Set([
  "node_modules", "dist", "build", "coverage", "out", "data", "logs",
  ".git", ".cache", "__pycache__", ".pytest_cache", "design-system",
  "docs", "reports", "tests",
]);

const SCAN_EXT = new Set([
  ".css", ".scss", ".less", ".html", ".htm",
  ".js", ".jsx", ".ts", ".tsx", ".vue", ".svelte",
]);

/** 令牌文件豁免：文件名含 tokens，或位于 design-system/ 下 */
const isTokenFile = (relPath) =>
  basename(relPath).includes("tokens") ||
  relPath.includes("design-system") ||
  basename(relPath) === "DESIGN.md";

const RULES = [
  {
    id: "BARE_COLOR_HEX",
    label: "裸色值（十六进制）",
    re: /#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/g,
  },
  {
    id: "BARE_COLOR_FUNC",
    label: "裸色值（rgb / rgba / hsl）",
    re: /\b(?:rgba?|hsla?)\s*\(/g,
  },
  {
    id: "PX_FONT_SIZE",
    label: "裸字号（px，应用 rem）",
    re: /font-size\s*:\s*\d+px/gi,
  },
];

const violations = [];

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    const rel = relative(PROJECT_ROOT, abs).split("\\").join("/");
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      walk(abs);
      continue;
    }
    if (!SCAN_EXT.has(extname(entry.name))) continue;
    if (isTokenFile(rel)) continue;
    if (statSync(abs).size > 2_000_000) continue;

    const lines = readFileSync(abs, "utf8").split("\n");
    lines.forEach((line, index) => {
      for (const rule of RULES) {
        rule.re.lastIndex = 0;
        const hits = line.match(rule.re);
        if (!hits) continue;
        violations.push({
          file: rel,
          line: index + 1,
          rule: rule.id,
          label: rule.label,
          text: line.trim().slice(0, 120),
        });
      }
    });
  }
}

walk(PROJECT_ROOT);

if (violations.length === 0) {
  console.log("[lint:tokens] 通过：令牌文件之外没有裸色值与裸字号");
  process.exit(0);
}

console.error(`[lint:tokens] 检出 ${violations.length} 处违规：`);
for (const v of violations) {
  console.error(`  ${v.file}:${v.line}  ${v.rule}  ${v.text}`);
}
console.error("处理方式：把色值与字号收进 web/src/styles/tokens.css，组件改用 var(--token)。");
process.exit(1);
