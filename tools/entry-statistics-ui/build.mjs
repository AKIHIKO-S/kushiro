// 集計の検索・前年比の画面を配布ファイルにまとめる。public/admin/entry-statistics-ui.js はこの処理で生成する。
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";

const cwd = fileURLToPath(new URL(".", import.meta.url));
const css = execFileSync("node_modules/.bin/tailwindcss", ["-i", "ui.css", "--minify"], {cwd, encoding: "utf8"});
await build({
  absWorkingDir: cwd, entryPoints: ["ui.jsx"], outfile: "../../public/admin/entry-statistics-ui.js",
  bundle: true, minify: true, format: "esm", jsx: "automatic", legalComments: "inline",
  banner: {js: "// tools/entry-statistics-ui から生成。再生成は同ディレクトリで npm ci && npm run build。"},
  plugins: [{
    name: "statistics-style",
    setup(builder) {
      builder.onResolve({filter: /^\.\/compiled\.css$/}, () => ({path: "compiled", namespace: "statistics"}));
      builder.onLoad({filter: /^compiled$/, namespace: "statistics"}, () => ({contents: css, loader: "text"}));
    },
  }],
});
