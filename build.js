#!/usr/bin/env node
// 构建 + 部署：bundle main.js、拼接 styles.css、拷贝到 vault 插件目录
const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const root = __dirname;
const pluginDir =
  "/Users/kuzen/Library/Mobile Documents/iCloud~md~obsidian/Documents/Obsidian/.obsidian/plugins/pi-sidebar";

// 1. bundle JS
execSync(
  [
    "npx esbuild src/main.js",
    "--bundle",
    "--format=cjs",
    "--platform=node",
    "--external:obsidian",
    "--external:electron",
    "--outfile=main.js",
  ].join(" "),
  { cwd: root, stdio: "inherit" }
);

// 2. styles.css = xterm.css + 自定义样式
const xtermCss = fs.readFileSync(
  path.join(root, "node_modules/@xterm/xterm/css/xterm.css"),
  "utf8"
);
const customCss = fs.readFileSync(path.join(root, "src/styles.css"), "utf8");
fs.writeFileSync(path.join(root, "styles.css"), xtermCss + "\n" + customCss);

// 3. 部署到 vault
for (const f of ["main.js", "styles.css", "manifest.json"]) {
  fs.copyFileSync(path.join(root, f), path.join(pluginDir, f));
}
console.log("✓ 已部署到", pluginDir);
