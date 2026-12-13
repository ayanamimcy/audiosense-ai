import type { TranscriptSegment } from './types.js';

function joinText(left: string, right: string, language?: string) {
  const noSpace = (language === 'ja' || language === 'zh' ||
    /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}。、，]$/u.test(left))
    && !(/[a-z0-9]$/i.test(left) && /^[a-z0-9]/i.test(right));
  return left + (noSpace || /^[.,!?;:。！？、，]/u.test(right) ? '' : ' ') + right;
}

export function canJoin(a: TranscriptSegment, b: TranscriptSegment, paragraph = false) {
  const gap = b.start - a.end;
  return a.speaker === b.speaker && a.language === b.language &&
    b.start >= a.start && b.end >= a.end && gap >= -0.1 && gap <= (paragraph ? 1.2 : 0.8) + 0.001 &&
    b.end - a.start <= (paragraph ? 20 : 12) && a.text.length + b.text.length <= (paragraph ? 360 : 220) &&
    !/[?？!！]["'”’」』）)]*$/u.test(a.text);
}

// Before review, repair short Whisper fragments. After review, only accept
// explicit paragraph suggestions and recheck constraints on the entire group.
export function groupRecording(segments: TranscriptSegment[], source?: string,
  paragraphs?: { joins: Set<number>; target: string }) {
  const result: TranscriptSegment[] = [];
  segments.forEach((segment, i) => {
    const prev = result.at(-1);
    const permitted = prev && canJoin(prev, segment, !!paragraphs) && (paragraphs
      ? paragraphs.joins.has(i) && Boolean(prev.translation) === Boolean(segment.translation)
      : !/[.。…]["'”’」』）)]*$/u.test(prev.text) &&
        (segment.start - prev.end <= 0.25 || prev.end - prev.start < 3 ||
         segment.end - segment.start < 3 || /[、，,]$/u.test(prev.text)));
    if (!prev || !permitted) {
      result.push({ ...segment });
      return;
    }
    const lang = prev.language || source;
    if (prev.originalText || segment.originalText) {
      prev.originalText = joinText(prev.originalText ?? prev.text, segment.originalText ?? segment.text, lang);
    }
    if (prev.translation && segment.translation) {
      prev.translation = joinText(prev.translation, segment.translation, paragraphs?.target);
    }
    prev.text = joinText(prev.text, segment.text, lang);
    prev.end = segment.end;
    if (prev.words && segment.words) prev.words = [...prev.words, ...segment.words];
    else delete prev.words;
  });
  return result;
}
