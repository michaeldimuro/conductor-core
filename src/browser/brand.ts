import type { Call } from './tool-runtime.js';

/**
 * The brand a page actually ships: CSS custom properties that hold colours or fonts, the computed page,
 * heading and button styles, the fonts that loaded, and logo / icon / social-image URLs. Agents use it to
 * build title cards and graphics from the real brand instead of inventing a palette.
 */
const BRAND_JS = `(() => {
  const abs = (u) => { try { return new URL(u, location.href).href; } catch { return null; } };
  const isColor = (v) => /^(#[0-9a-f]{3,8}|rgba?\\(|hsla?\\(|oklch\\(|color\\()/i.test(v);
  const isFont = (n, v) => /font|^--f-|family/i.test(n) || /(sans-serif|serif|monospace|system-ui)\\s*$/i.test(v);
  const tokens = {};
  const fontImports = [];
  for (const sheet of [...document.styleSheets]) {
    let rules; try { rules = sheet.cssRules; } catch { continue; }
    for (const r of rules || []) {
      if (r.href && /font/i.test(r.href)) fontImports.push(abs(r.href));
      if (!r.style || !/(^|,)\\s*(:root|html|body|\\.[\\w-]+)\\s*($|,)/.test(r.selectorText || '')) continue;
      for (const n of r.style) {
        if (!n.startsWith('--') || n in tokens) continue;
        const v = r.style.getPropertyValue(n).trim();
        if (isColor(v) || isFont(n, v)) tokens[n] = v;
        if (Object.keys(tokens).length >= 60) break;
      }
    }
  }
  const pick = (el, props) => el ? Object.fromEntries(props.map((p) => [p, getComputedStyle(el)[p]])) : null;
  const opaque = (c) => c && !/^rgba\\(.*,\\s*0\\)$|transparent/.test(c);
  const buttons = [...document.querySelectorAll('a, button')].filter((b) => b.offsetWidth > 40 && b.offsetHeight > 20).slice(0, 200);
  const sat = (c) => { const m = c.match(/\\d+(\\.\\d+)?/g); if (!m) return 0; const [r, g, b] = m.map(Number); return Math.max(r, g, b) - Math.min(r, g, b); };
  const cta = buttons.map((b) => [b, getComputedStyle(b).backgroundColor]).filter(([, bg]) => opaque(bg)).sort((x, y) => sat(y[1]) - sat(x[1]))[0];
  const seen = new Set();
  const logos = [...document.querySelectorAll('header img, header svg, nav img, nav svg, img[alt*="logo" i], img[src*="logo" i], [class*="logo" i] img, [class*="logo" i] svg')]
    .map((el) => el.tagName === 'IMG' ? { img: abs(el.currentSrc || el.src), alt: el.alt || '' } : { inlineSvg: el.outerHTML.length <= 6000 ? el.outerHTML : '(inline svg over 6 KB)' })
    .filter((l) => { const k = (l.img || l.inlineSvg).replace(/id="[^"]*"|url\\(#[^)]*\\)/g, ''); return !seen.has(k) && seen.add(k); }).slice(0, 4);
  const links = (sel) => [...document.querySelectorAll(sel)].map((l) => abs(l.href || l.content)).filter(Boolean);
  const fonts = [...new Set([...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family.replace(/["']/g, '') + ' ' + f.weight))].slice(0, 20);
  return {
    url: location.origin + location.pathname, title: document.title,
    themeColor: document.querySelector('meta[name="theme-color"]')?.content || null,
    cssTokens: tokens,
    page: pick(document.body, ['backgroundColor', 'backgroundImage']),
    bodyText: pick(document.querySelector('main p, p'), ['color', 'fontFamily', 'fontSize']),
    heading: pick(document.querySelector('h1'), ['fontFamily', 'fontWeight', 'color', 'letterSpacing']),
    primaryButton: cta ? { text: cta[0].textContent.trim().slice(0, 40), ...pick(cta[0], ['backgroundColor', 'color', 'borderRadius', 'fontFamily', 'fontWeight']) } : null,
    loadedFonts: fonts,
    fontStylesheets: [...new Set([...links('link[rel="stylesheet"][href*="font"]'), ...fontImports])],
    logos,
    icons: links('link[rel~="icon"], link[rel="apple-touch-icon"]'),
    socialImage: links('meta[property="og:image"]')[0] || null,
  };
})()`;

export async function brandPanel(c: Call): Promise<Record<string, unknown>> {
  const brand = (await c.page.evaluate(BRAND_JS)) as Record<string, unknown>;
  return {
    panel: 'brand', ...brand,
    use: 'Build graphics from these values: background, text and accent colours, the heading and body fonts (load the same font files or stylesheet), and the real logo. Do not invent a palette.',
  };
}
