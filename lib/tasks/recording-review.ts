import { canJoin, groupRecording } from '../audio-engine/recording-segments.js';
import { summarizeSpeakers } from '../audio-engine/normalize.js';
import axios from 'axios';
import config from '../config.js';
import { throwIfTranscriptionCancelled } from '../audio-engine/cancellation.js';
import type { TranscriptSegment, TranscriptionResult } from '../audio-engine/types.js';
import logger from '../shared/logger.js';

export function mergeReview(segments: TranscriptSegment[], reviewed: unknown, target = 'zh', language = 'auto') {
  if (!Array.isArray(reviewed) || reviewed.length !== segments.length) {
    throw new Error('Review segment count mismatch');
  }
  return segments.map((segment, i) => {
    const row = reviewed[i];
    if (row?.id !== i) throw new Error('Review segment order mismatch');
    const needsTranslation = target !== 'off' && (language === 'auto' ? segment.language : language) !== target;
    const translated = row.translation ?? (target === 'zh' ? row.zh : undefined);
    if (typeof row.text !== 'string' || !row.text.trim() ||
        (needsTranslation && (typeof translated !== 'string' || !translated.trim()))) {
      return segment;
    }
    const text = row.text.trim();
    return {
      ...segment,
      ...(text === segment.text ? {} : { originalText: segment.text }),
      text,
      ...(needsTranslation ? { translation: translated.trim() } : {}),
    };
  });
}

export async function reviewRecording(result: TranscriptionResult, signal: AbortSignal,
  { target, proofread, language }: { target: string; proofread: boolean; language: string }) {
  try {
    if (!config.localAudioEngine.enabled || !result.segments.length) return 'unavailable';
    const response = await axios.post(
      config.localAudioEngine.baseUrl + '/recordings/review',
      {
        segments: result.segments.map(segment => segment.text),
        languages: result.segments.map(segment => language === 'auto' ? segment.language || result.language || 'auto' : language),
        target, proofread,
        join_candidates: proofread ? result.segments.flatMap((s, i, all) =>
          i && canJoin(all[i - 1], s, true) ? [i] : []) : [],
      },
      { signal, timeout: config.localAudioEngine.requestTimeoutMs, maxRedirects: 0 },
    );
    throwIfTranscriptionCancelled(signal);
    const source = language === 'auto' ? result.language || 'auto' : language;
    const reviewed = mergeReview(result.segments, response.data?.segments, target, source);
    const joins = new Set<number>();
    reviewed.forEach((_, i) => {
      const rows = response.data.segments;
      if (proofread && i && rows[i].join === true && rows[i].ok && rows[i - 1].ok) joins.add(i);
    });
    result.segments = groupRecording(reviewed, source, { joins, target });
    result.metadata.detected.segmentCount = result.segments.length;
    result.speakers = summarizeSpeakers(result.segments, result.words);
    result.text = result.segments.map(segment => segment.text).join(' ');
    return reviewed.every((segment, i) => response.data.segments[i].ok !== false &&
      (target === 'off' || (source === 'auto' ? segment.language : source) === target || segment.translation))
      ? 'completed' : 'partial';
  } catch (error) {
    throwIfTranscriptionCancelled(signal);
    logger.child('recording-review').warn('Keeping original transcription after review failure', {
      status: axios.isAxiosError(error) ? error.response?.status : undefined,
    });
    return 'unavailable';
  }
}
