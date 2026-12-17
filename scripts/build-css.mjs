/**
 * Bundles and minifies public/css/app.css for production.
 *
 * app.css is only an ordered list of @import lines pointing at
 * public/css/partials/*.css — the order of those lines IS the cascade order.
 * Development serves app.css as-is (the browser follows the @imports), so a
 * broken build script can never block local work. This script inlines the
 * partials in exactly that order (lightningcss `bundle`) and minifies the
 * result into app.min.css.
 *
 * It also fails the build if a partial exists that app.css does not import,
 * so a new file can't silently go missing from production.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { bundle } from 'lightningcss';

const CSS_DIR = path.join(process.cwd(), 'public', 'css');
const SOURCE = path.join(CSS_DIR, 'app.css');
const TARGET = path.join(CSS_DIR, 'app.min.css');
const PARTIALS_DIR = path.join(CSS_DIR, 'partials');

const entry = await fs.readFile(SOURCE, 'utf8');
const imported = [...entry.matchAll(/@import\s+url\(['"]?partials\/([^'")]+)['"]?\)/g)].map(
  (m) => m[1],
);
const onDisk = (await fs.readdir(PARTIALS_DIR)).filter((f) => f.endsWith('.css'));
const orphans = onDisk.filter((f) => !imported.includes(f));
if (orphans.length > 0) {
  console.error(`CSS partials not imported by app.css: ${orphans.join(', ')}`);
  process.exit(1);
}

const { code, warnings } = bundle({
  filename: SOURCE,
  minify: true,
  // Matches the browsers a mobile-first African and European audience
  // actually uses (PRD §7).
  targets: {
    chrome: 100 << 16,
    firefox: 100 << 16,
    safari: (15 << 16) | (4 << 8),
    ios_saf: (15 << 16) | (4 << 8),
    android: 100 << 16,
  },
});

for (const warning of warnings) {
  console.warn(`CSS warning: ${warning.message}`);
}

await fs.writeFile(TARGET, code);

let before = 0;
for (const file of imported) {
  before += (await fs.stat(path.join(PARTIALS_DIR, file))).size;
}
const after = code.byteLength;
console.log(
  `CSS bundled ${imported.length} partials and minified: ` +
    `${(before / 1024).toFixed(1)} KB → ${(after / 1024).toFixed(1)} KB ` +
    `(${Math.round((1 - after / before) * 100)}% smaller)`,
);
