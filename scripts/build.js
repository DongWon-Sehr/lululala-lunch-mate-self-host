// web/ → src/generated/pages.js (HTML bundled into the Function) + dist/ (static assets, _routes.json, _headers). design-v3 4.2.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_MENUS_PER_RESTAURANT, MENU_LIMIT_MESSAGE } from '../src/services/menu.js';

/** The app version lives only in package.json; it is baked into the header at build time. */
export const APP_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

/** Legacy HtmlService template → plain HTML (design 5.2). Returns null when index.html is absent. */
export function assembleIndex(webDir) {
  const indexPath = join(webDir, 'index.html');
  if (!existsSync(indexPath)) return null;
  return readFileSync(indexPath, 'utf8')
    .replace(/<\?!=\s*include\('([\w-]+)'\);?\s*\?>/g, (_, name) => readFileSync(join(webDir, `${name}.html`), 'utf8'))
    .replace(/<\?!=\s*BASE_WEBAPP_URL\s*\?>/g, '/')
    .replace(/<\?!=\s*APP_VERSION\s*\?>/g, APP_VERSION)
    // The menu cap lives in src/services/menu.js only; the screen gets the same number and message.
    .replace(/<\?!=\s*MAX_MENUS_PER_RESTAURANT\s*\?>/g, String(MAX_MENUS_PER_RESTAURANT))
    .replace(/<\?!=\s*MENU_LIMIT_MESSAGE\s*\?>/g, MENU_LIMIT_MESSAGE)
    // HtmlService added these in legacy doGet (setTitle, addMetaTag).
    .replace(/<head>/, '<head>\n    <meta charset="utf-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1" />\n    <title>뉴슐랭 가이드</title>');
}

/** Every page the Function serves; a missing optional file is null (the router answers 503 / short text instead). */
export function buildPages(webDir) {
  const read = (f) => (existsSync(join(webDir, f)) ? readFileSync(join(webDir, f), 'utf8') : null);
  return {
    indexHtml: assembleIndex(webDir),
    loginHtml: read('login.html')?.replace(/<\?!=\s*APP_VERSION\s*\?>/g, APP_VERSION),
    pendingHtml: read('pending.html'),
    privacyHtml: read('privacy.html'),
    errorHtml: read('error.html'),
  };
}

const ROUTES = { version: 1, include: ['/*'], exclude: ['/assets/*'] };
const HEADERS = '/assets/*\n  Cache-Control: public, max-age=2592000\n  X-Content-Type-Options: nosniff\n';

export function build(root = fileURLToPath(new URL('..', import.meta.url))) {
  const pages = buildPages(join(root, 'web'));
  for (const [k, v] of Object.entries(pages)) if (!v) throw new Error(`web/ 조립 실패: ${k} 없음`);
  mkdirSync(join(root, 'src/generated'), { recursive: true });
  writeFileSync(join(root, 'src/generated/pages.js'), `// 생성 파일(npm run build). 고치지 말 것.\nexport default ${JSON.stringify(pages)};\n`);
  const dist = join(root, 'dist');
  rmSync(dist, { recursive: true, force: true });
  cpSync(join(root, 'web/assets'), join(dist, 'assets'), { recursive: true });
  writeFileSync(join(dist, '_routes.json'), JSON.stringify(ROUTES));
  writeFileSync(join(dist, '_headers'), HEADERS);
  return { pages, dist };
}

if (import.meta.main) {
  const { pages } = build();
  console.log(`[build] v${APP_VERSION} index ${Math.round(pages.indexHtml.length / 1024)} KB → src/generated/pages.js, dist/`);
}
