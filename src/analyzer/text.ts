/** テキスト処理の共通ユーティリティ (vscode API 非依存) */

/** 行頭オフセット表を作成 */
export function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

/** オフセット -> 0 始まりの行番号 */
export function lineOf(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** 改行を維持したまま文字列を空白に置換 */
export function blank(s: string): string {
  return s.replace(/[^\n]/g, ' ');
}

/** XML / XHTML のコメントを位置を保ったまま除去 */
export function maskXmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, blank);
}

/** 先頭文字を小文字化 (CDI のデフォルト Bean 名) */
export function decapitalize(name: string): string {
  return name ? name.charAt(0).toLowerCase() + name.slice(1) : name;
}

/** ネストしたジェネリクスを除去 */
export function stripGenerics(s: string): string {
  let prev: string;
  do {
    prev = s;
    s = s.replace(/<[^<>]*>/g, '');
  } while (s !== prev);
  return s;
}

/** XML の属性値を取得 */
export function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp(`\\b${name}\\s*=\\s*(["'])([\\s\\S]*?)\\1`).exec(attrs);
  return m ? m[2] : undefined;
}

export function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}
