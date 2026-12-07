import { build } from 'esbuild';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const distDir = resolve(rootDir, 'dist');
const strict = process.argv.includes('--strict');

mkdirSync(distDir, { recursive: true });

const nodeTargets = [
  { entry: 'src/server/mcp-server.ts', out: 'dist/mcp-server.mjs', executable: true },
  { entry: 'src/cli/index.ts', out: 'dist/cli.mjs', executable: true },
  { entry: 'src/hook/guard-hook.ts', out: 'dist/guard-hook.mjs', executable: true },
];

const libTargets = [
  { entry: 'src/core/schema.ts', out: 'dist/core/schema.mjs' },
  { entry: 'src/core/config.ts', out: 'dist/core/config.mjs' },
  { entry: 'src/core/keychain.ts', out: 'dist/core/keychain.mjs' },
  { entry: 'src/core/writer.ts', out: 'dist/core/writer.mjs' },
  { entry: 'src/server/web-bridge.ts', out: 'dist/server/web-bridge.mjs' },
];

const nodeCommon = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  sourcemap: false,
  logLevel: 'warning',
  banner: {
    js: [
      'import { createRequire as __blindfillCreateRequire } from "node:module";',
      'const require = __blindfillCreateRequire(import.meta.url);',
    ].join('\n'),
  },
};

let builtCount = 0;
let skipped = [];

for (const t of nodeTargets) {
  const absEntry = resolve(rootDir, t.entry);
  const absOut = resolve(rootDir, t.out);
  if (!existsSync(absEntry)) {
    if (strict) {
      throw new Error(`Missing required entrypoint: ${t.entry}`);
    }
    skipped.push(t.entry);
    continue;
  }
  mkdirSync(dirname(absOut), { recursive: true });
  await build({
    ...nodeCommon,
    entryPoints: [absEntry],
    outfile: absOut,
    banner: {
      js: `#!/usr/bin/env node\n${nodeCommon.banner.js}`,
    },
  });
  if (t.executable) {
    chmodSync(absOut, 0o755);
  }
  console.log(`Built ${t.out}`);
  builtCount++;
}

for (const t of libTargets) {
  const absEntry = resolve(rootDir, t.entry);
  const absOut = resolve(rootDir, t.out);
  if (!existsSync(absEntry)) {
    if (strict) {
      throw new Error(`Missing required module: ${t.entry}`);
    }
    skipped.push(t.entry);
    continue;
  }
  mkdirSync(dirname(absOut), { recursive: true });
  await build({
    ...nodeCommon,
    entryPoints: [absEntry],
    outfile: absOut,
  });
  console.log(`Built ${t.out}`);
  builtCount++;
}

// Build single self-contained dist/ui/form.html
const uiHtmlPath = resolve(rootDir, 'src/ui/index.html');
const uiCssPath = resolve(rootDir, 'src/ui/styles.css');
const uiAppPath = resolve(rootDir, 'src/ui/app.ts');

if (existsSync(uiHtmlPath) && existsSync(uiAppPath)) {
  const uiBundle = await build({
    entryPoints: [uiAppPath],
    bundle: true,
    platform: 'browser',
    target: 'es2022',
    format: 'iife',
    minify: true,
    write: false,
    logLevel: 'warning',
  });
  const jsCode = uiBundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const cssCode = existsSync(uiCssPath)
    ? readFileSync(uiCssPath, 'utf8').replace(/<\/style/gi, '<\\/style')
    : '';
  let html = readFileSync(uiHtmlPath, 'utf8');

  // Replace stylesheet link or placeholder, or inject before </head>
  if (html.includes('<!-- INLINE_CSS -->')) {
    html = html.replace('<!-- INLINE_CSS -->', () => `<style>\n${cssCode}\n</style>`);
  } else if (/<link[^>]*href=["'](?:\.\/)?styles\.css["'][^>]*>/i.test(html)) {
    html = html.replace(
      /<link[^>]*href=["'](?:\.\/)?styles\.css["'][^>]*>/i,
      () => `<style>\n${cssCode}\n</style>`
    );
  } else if (cssCode) {
    html = html.replace('</head>', () => `<style>\n${cssCode}\n</style>\n</head>`);
  }

  // Replace script tag or placeholder, or inject before </body>
  if (html.includes('<!-- INLINE_JS -->')) {
    html = html.replace('<!-- INLINE_JS -->', () => `<script>\n${jsCode}\n</script>`);
  } else if (/<script[^>]*src=["'](?:\.\/)?app\.(?:ts|js)["'][^>]*><\/script>/i.test(html)) {
    html = html.replace(
      /<script[^>]*src=["'](?:\.\/)?app\.(?:ts|js)["'][^>]*><\/script>/i,
      () => `<script>\n${jsCode}\n</script>`
    );
  } else {
    html = html.replace('</body>', () => `<script>\n${jsCode}\n</script>\n</body>`);
  }

  const outHtmlPath = resolve(rootDir, 'dist/ui/form.html');
  mkdirSync(dirname(outHtmlPath), { recursive: true });
  writeFileSync(outHtmlPath, html, 'utf8');
  console.log(`Built dist/ui/form.html (${Buffer.byteLength(html, 'utf8')} bytes)`);
  builtCount++;
} else {
  if (strict) {
    throw new Error('Missing UI source files (src/ui/index.html, src/ui/app.ts)');
  }
  skipped.push('src/ui/*');
}

if (skipped.length > 0) {
  console.log(`Skipped not-yet-present targets: ${skipped.join(', ')}`);
}
console.log(`Build complete (${builtCount} target(s) built).`);
