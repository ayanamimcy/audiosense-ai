export const LANGUAGE_OPTIONS = [
  { value: 'auto', label: 'Auto Detect' },
  { value: 'zh', label: 'Chinese' },
  { value: 'en', label: 'English' },
  { value: 'ja', label: 'Japanese' },
  { value: 'ko', label: 'Korean' },
  { value: 'fr', label: 'French' },
  { value: 'de', label: 'German' },
  { value: 'es', label: 'Spanish' },
];

export const TRANSLATION_OPTIONS = [
  { value: 'off', label: 'Off' },
  ...LANGUAGE_OPTIONS.filter(option => option.value !== 'auto'),
];

export function languageLabel(code: string) {
  if (code === 'zh') return 'Simplified Chinese';
  return LANGUAGE_OPTIONS.find(item => item.value === code)?.label ?? code;
}

export function translationTarget(value: unknown, fallback = 'zh'): string {
  return typeof value === 'string' && TRANSLATION_OPTIONS.some(item => item.value === value) ? value : fallback;
}
