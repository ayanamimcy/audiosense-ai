type Source = { type: 'partial' | 'final'; id: number; endMs: number; language: string; text: string; track?: 'remote' | 'self' };
type Translation = { type: 'translation'; id: number; endMs: number; final: boolean; text: string | null };
export type CaptionEvent = Source | Translation;
export type CaptionLine = Source & { translation?: string | null; translatedMs?: number };

export function updateLines(lines: CaptionLine[], event: CaptionEvent): CaptionLine[] {
  if (event.type === 'translation') {
    return lines.map(line => {
      if (line.id !== event.id || event.final !== (line.type === 'final')) return line;
      if (event.endMs < (line.translatedMs ?? 0) || event.endMs > line.endMs) return line;
      return { ...line, translation: event.text, translatedMs: event.endMs };
    });
  }
  const previous = lines.find(line => line.id === event.id);
  const next = lines.filter(line => line.id !== event.id);
  // Keep the last tentative translation visible while the next preview is being translated.
  if (event.text) next.push(event.type === 'partial' && previous?.language === event.language ? { ...previous, ...event } : event);
  return next;
}
