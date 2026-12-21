import { importMaterial } from '@/features/interview-live/model/importMaterial';
import { useState } from 'react';
import { apiJson } from '@/shared/api/base';
import { Field, inputClassName, primaryButtonClassName, secondaryButtonClassName } from '@/shared/ui/form';
import { numberedAnswers, profileCards, validProfile, type SavedProfile } from '../../../../lib/shared/interview-profile';

export function ProfileEditor({ initial, workspaceId, onFinish }: {
  initial?: SavedProfile;
  workspaceId: string;
  onFinish: (saved?: SavedProfile | null) => void;
}) {
  const [draft, setDraft] = useState(initial ?? { name: '', resume: '', job: '', script: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const cards = profileCards(draft);

  async function submit(remove = false) {
    if (remove && !confirm('Delete this application and its materials?')) return;
    setBusy(true);
    try {
      const result = await apiJson<SavedProfile>('/api/interview/profiles', {
        method: remove ? 'DELETE' : 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...draft, workspaceId }),
      });
      onFinish(remove ? null : result);
    } catch {
      setError('Could not save changes. Check your connection and whether this application changed in another tab.');
      setBusy(false);
    }
  }

  return <fieldset disabled={busy} className="mb-5 grid gap-4 rounded-xl border border-stone-200 p-4">
    <Field label="Company and role">
      <input className={inputClassName} value={draft.name} maxLength={120} onChange={e => setDraft({ ...draft, name: e.target.value })} />
    </Field>
    {(['resume', 'job', 'script'] as const).map(key => <Field key={key} label={{resume:'Résumé and projects',job:'Job description',script:'Prepared answers'}[key]}>
      <textarea className={inputClassName} rows={key === 'script' ? 6 : 3} value={draft[key]}
        placeholder={key === 'script' ? '# 転職理由\n- 設計に関わりたい\n# 志望動機\n- …' : ''}
        onChange={e => setDraft({ ...draft, [key]: e.target.value })} />
      <input className="mt-1 block text-xs" type="file" accept=".txt,.md,.docx" aria-label={'Import '+key} onChange={async e => {
        const file = e.target.files?.[0];
        if (!file) return;
        setBusy(true);
        try {
          const raw = await importMaterial(file);
          const text = key === 'script' ? numberedAnswers(raw) : raw;
          setDraft(old => ({ ...old, [key]: text }));
          setError('');
        } catch { setError('Could not read file. Choose a valid DOCX (≤5 MB), Markdown or text file (≤128 KB).'); }
        finally { setBusy(false); }
      }} />
    </Field>)}
    <details><summary>Preview {cards.length} cards · use # headings for questions</summary>
      {cards.map(c => <div key={c.id} className="mt-2 text-sm"><strong>{c.question}</strong><p>{c.points.join(' · ')}</p></div>)}
    </details>
    <p className="text-xs">Review imported text before saving. Word imports include table text. Numbered Q1. answers skip cover and section notes. Remove contact details and private notes. Limits in characters: résumé 8,000 · job 4,000 · answers 32,000 (200 cards).</p>
    {error && <p role="alert">{error}</p>}
    <div className="flex gap-2">
      <button className={primaryButtonClassName} disabled={!validProfile(draft) || cards.length > 200} onClick={() => void submit()}>Save application</button>
      <button className={secondaryButtonClassName} onClick={() => onFinish()}>Cancel</button>
      {initial && <button className="ml-auto text-red-700" onClick={() => void submit(true)}>Delete</button>}
    </div>
  </fieldset>;
}
