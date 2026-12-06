// 字体防闪烁与预加载优化：
// 1. 将 @fontsource/newsreader 和 @fontsource/noto-serif-sc 的 font-display 从 swap 改为 block，
//    消除 Windows 等无系统宋体设备上每次打开页面「黑体 → 宋体」闪烁跳变（FOUT）。
// 2. 构建完成（astro:build:done）后，扫描每页标题实际用到的中文字符对应的 Noto Serif SC 分片，
//    并在 <head> 中注入：
//    - Newsreader 的静态 <link rel="preload">（全平台共用）
//    - 非 Apple 设备（Windows/Linux/Android）的按页精准分片预加载脚本，
//      让字体与 CSS 并行下载（消除 HTML → CSS → 排版 → 字体 瀑布流），同时 macOS/iOS 仍保持 0 字节开销。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function parseUnicodeRange(raw) {
  const ranges = [];
  for (const part of raw.split(',')) {
    const s = part.trim().replace(/^U\+/i, '');
    if (!s) continue;
    if (s.includes('-')) {
      const [a, b] = s.split('-');
      ranges.push([parseInt(a, 16), parseInt(b, 16)]);
    } else if (s.includes('?')) {
      ranges.push([parseInt(s.replace(/\?/g, '0'), 16), parseInt(s.replace(/\?/g, 'F'), 16)]);
    } else {
      const v = parseInt(s, 16);
      if (!Number.isNaN(v)) ranges.push([v, v]);
    }
  }
  return ranges;
}

function resolveCssUrl(rawUrl, cssRelDir) {
  if (rawUrl.startsWith('/') || /^https?:\/\//i.test(rawUrl)) return rawUrl;
  return '/' + path.posix.normalize(path.posix.join(cssRelDir, rawUrl));
}

function decodeHtml(s) {
  return s
    .replace(/<[^>]+>/g, '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function extractHeadingCodePoints(html) {
  const chunks = [];
  // h1–h4（跳过仅给读屏的 sr-only 标题）
  for (const m of html.matchAll(/<h[1-4]\b([^>]*)>([\s\S]*?)<\/h[1-4]>/gi)) {
    if (/\bsr-only\b/.test(m[1])) continue;
    chunks.push(m[2]);
  }
  // 使用 --font-heading 的可视化卡片标题与封面
  for (const m of html.matchAll(/<span\b[^>]*\b(?:viz-card-title|viz-cover)\b[^>]*>([\s\S]*?)<\/span>/gi)) {
    chunks.push(m[1]);
  }
  // 首页时间线第一条（.first .tl-title 使用 --font-heading）
  const firstTl = html.match(/<a\b[^>]*\btl-title\b[^>]*>([\s\S]*?)<\/a>/i);
  if (firstTl) chunks.push(firstTl[1]);

  const cps = new Set();
  for (const raw of chunks) {
    const text = decodeHtml(raw);
    for (const ch of text) {
      const cp = ch.codePointAt(0);
      if (cp !== undefined && cp >= 0x80) cps.add(cp);
    }
  }
  return cps;
}

function walkFiles(dir, ext, skipDirs, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (!skipDirs.has(ent.name)) walkFiles(p, ext, skipDirs, out);
    } else if (ent.name.endsWith(ext)) {
      out.push(p);
    }
  }
  return out;
}

export function fontOptimizeIntegration() {
  return {
    name: 'font-optimize',
    hooks: {
      'astro:config:setup': ({ updateConfig }) => {
        updateConfig({
          vite: {
            plugins: [
              {
                name: 'font-display-block',
                enforce: 'pre',
                transform(code, id) {
                  const norm = id.replace(/\\/g, '/');
                  if (
                    norm.includes('.css') &&
                    (norm.includes('@fontsource/noto-serif-sc') || norm.includes('@fontsource/newsreader'))
                  ) {
                    return code.replace(/font-display\s*:\s*swap/g, 'font-display: block');
                  }
                },
              },
            ],
          },
        });
      },

      'astro:build:done': ({ dir, logger }) => {
        const distDir = fileURLToPath(dir);
        const cssFiles = walkFiles(distDir, '.css', new Set(['viz-raw']));

        const newsreaderUrls = new Set();
        const cjkSlices = []; // { url, ranges: [start, end][] }
        const seenCjk = new Set();

        for (const cssPath of cssFiles) {
          const cssRelDir = path.relative(distDir, path.dirname(cssPath)).replace(/\\/g, '/');
          let css = fs.readFileSync(cssPath, 'utf8');
          let cssChanged = false;

          // 兜底确保构建产物里的 Newsreader / Noto Serif SC 也是 font-display:block
          const updatedCss = css.replace(/@font-face\s*\{([^}]*)\}/g, (block, body) => {
            const famMatch = body.match(/font-family\s*:\s*([^;]+)/i);
            const fam = famMatch ? famMatch[1].trim().replace(/^['"]|['"]$/g, '') : '';
            if (fam !== 'Newsreader' && fam !== 'Noto Serif SC') return block;

            const urlMatch = body.match(/url\(\s*['"]?([^'")\s]+\.woff2)['"]?\s*\)/i);
            if (urlMatch) {
              const resolved = resolveCssUrl(urlMatch[1], cssRelDir);
              if (fam === 'Newsreader') {
                newsreaderUrls.add(resolved);
              } else if (!seenCjk.has(resolved)) {
                const rangeMatch = body.match(/unicode-range\s*:\s*([^;]+)/i);
                if (rangeMatch) {
                  seenCjk.add(resolved);
                  cjkSlices.push({ url: resolved, ranges: parseUnicodeRange(rangeMatch[1]) });
                }
              }
            }

            if (/font-display\s*:\s*swap/i.test(body)) {
              cssChanged = true;
              return block.replace(/font-display\s*:\s*swap/gi, 'font-display:block');
            }
            return block;
          });

          if (cssChanged) fs.writeFileSync(cssPath, updatedCss);
        }

        if (newsreaderUrls.size === 0 && cjkSlices.length === 0) return;

        const htmlFiles = walkFiles(distDir, '.html', new Set(['viz-raw']));
        let patchedPages = 0;

        for (const htmlPath of htmlFiles) {
          const html = fs.readFileSync(htmlPath, 'utf8');
          const cps = extractHeadingCodePoints(html);

          const matchedCjk = [];
          if (cps.size > 0) {
            for (const slice of cjkSlices) {
              let hit = false;
              for (const cp of cps) {
                for (const [a, b] of slice.ranges) {
                  if (cp >= a && cp <= b) {
                    hit = true;
                    break;
                  }
                }
                if (hit) break;
              }
              if (hit) matchedCjk.push(slice.url);
            }
          }

          const tags = [];
          for (const url of newsreaderUrls) {
            tags.push(`<link rel="preload" href="${url}" as="font" type="font/woff2" crossorigin>`);
          }
          if (matchedCjk.length > 0) {
            // 提取公共目录前缀减小 HTML 体积；仅非 Apple 设备预加载，macOS/iOS 仍使用系统宋体零下载
            const slash = matchedCjk[0].lastIndexOf('/') + 1;
            const prefix = matchedCjk[0].slice(0, slash);
            const allSamePrefix = matchedCjk.every((u) => u.startsWith(prefix));
            const base = allSamePrefix ? prefix : '';
            const list = allSamePrefix ? matchedCjk.map((u) => u.slice(slash)) : matchedCjk;
            tags.push(
              `<script>(function(p,u){if(/Mac|iPhone|iPad|iPod/i.test(navigator.platform||navigator.userAgent))return;var h=document.head;for(var i=0;i<u.length;i++){var l=document.createElement('link');l.rel='preload';l.as='font';l.type='font/woff2';l.crossOrigin='';l.href=p+u[i];h.appendChild(l);}})(${JSON.stringify(base)},${JSON.stringify(list)});</script>`,
            );
          }

          if (tags.length === 0) continue;
          const inject = tags.join('\n');
          // 插在第一条 stylesheet 之前，让浏览器在解析 CSS 的同时并行拉取字体
          const styleIdx = html.search(/<link\b[^>]*rel=["']stylesheet["']/i);
          const insertAt = styleIdx >= 0 ? styleIdx : html.indexOf('</head>');
          if (insertAt < 0) continue;

          fs.writeFileSync(htmlPath, html.slice(0, insertAt) + inject + '\n' + html.slice(insertAt));
          patchedPages++;
        }

        logger.info(
          `字体防闪烁优化完成：处理了 ${patchedPages} 个页面（Newsreader ${newsreaderUrls.size} 片，Noto Serif SC 索引 ${cjkSlices.length} 片）`,
        );
      },
    },
  };
}
