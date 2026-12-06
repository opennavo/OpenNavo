const SAFE_STYLE_NAME = /^[A-Za-z0-9._-]+\.css$/;
const PLACEHOLDER_PATTERN = /<!--opennavo-site-css-json:([A-Za-z0-9._-]+\.css)-->/g;

interface SiteStyleEntry {
  name: string;
  htmlTag: string;
  jsonEncodedTag: string;
  placeholder: string;
}

const entries = new Map<string, SiteStyleEntry>();

export function renderSiteStyleTag(name: string, css: string): string {
  return `<style data-site-css="${name}">${css.replace(/<\/style/gi, '<\\/style')}</style>`;
}

export function registerSiteStyle(name: string, css: string): void {
  if (!SAFE_STYLE_NAME.test(name) || !css) return;
  const htmlTag = renderSiteStyleTag(name, css);
  entries.set(name, {
    name,
    htmlTag,
    jsonEncodedTag: JSON.stringify(htmlTag).slice(1, -1),
    placeholder: `<!--opennavo-site-css-json:${name}-->`
  });
}

export function clearSiteStyles(): void {
  entries.clear();
}

export function stripSiteStylesFromCacheValue(value: string): string {
  if (entries.size === 0 || !value.includes('data-site-css=')) return value;
  let result = value;
  for (const entry of entries.values()) {
    if (result.includes(entry.jsonEncodedTag)) {
      result = result.replaceAll(entry.jsonEncodedTag, entry.placeholder);
    }
  }
  return result;
}

export function restoreSiteStylesInCacheValue(value: string): string | null {
  if (!value.includes('<!--opennavo-site-css-json:')) return value;
  let missing = false;
  const restored = value.replace(PLACEHOLDER_PATTERN, (_, name: string) => {
    const entry = entries.get(name);
    if (!entry) {
      missing = true;
      return '';
    }
    return entry.jsonEncodedTag;
  });
  return missing ? null : restored;
}
