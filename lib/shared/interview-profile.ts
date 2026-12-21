export interface Profile {
  name: string;
  resume: string;
  job: string;
  script: string;
}
export interface SavedProfile extends Profile {
  id: string;
  revision: string;
  workspaceId: string;
}
export type InterviewScope = Pick<SavedProfile, 'id' | 'revision' | 'workspaceId'>;

export function validProfile(value: Profile) {
  return ['name', 'resume', 'job', 'script'].every(k => typeof value?.[k as keyof Profile] === 'string')
    && value.name.trim().length > 0 && value.name.length <= 120
    && value.resume.length <= 8000 && value.job.length <= 4000 && value.script.length <= 32000
    && !!(value.resume.trim() || value.script.trim())
    && personalCards(value).length <= 500;
}

export type LiveScope = InterviewScope & { sessionId: string };

// Each Markdown heading starts a question. A plain text draft uses its first line as the title.
export function profileCards(profile: Profile) {
  return profile.script.trim().split(/(?=^#{1,6}[ \t]+)/m).flatMap((section, index) => {
    const [title, ...lines] = section.trim().split(/\r?\n/);
    const heading = title.replace(/^#{1,6}\s+/, '').trim();
    const question = heading.slice(0, 500);
    const points = lines.map(line => line.trim().replace(/^[-*] +/, '')).filter(Boolean);
    if (heading.length > 500 || (!points.length && question)) points.unshift(heading);
    return question ? [{ id: 'qa-' + (index + 1), application: profile.name, question,
      points, variants: [] as string[], project: null }] : [];
  });
}

// In a numbered preparation sheet, exclude cover notes, section dividers and trailing checklists.
export function numberedAnswers(text: string) {
  const lines = text.split(/\r?\n/);
  const result: string[] = [];
  let inAnswer = false;
  for (const line of lines) {
    const heading = line.trim().match(/^[QＱ]\s*[0-9０-９]+[.．:：、)]\s*(.+)$/i);
    if (heading) {
      result.push('# ' + heading[1]);
      inAnswer = true;
    } else if (/^\s*(?:\d+\s*[｜|]|補足・確認[：:]|逆質問（|条件・|指導者に)/.test(line)) {
      inAnswer = false;
    } else if (inAnswer && line.trim()) result.push(line.trim());
  }
  return result.length ? result.join('\n') : text;
}

// Word tables often put the title, responsibilities and team size in separate paragraphs.
export function personalCards(profile: Profile) {
  const lines = profile.resume.replace(/([^\n])【プロジェクト概要】/g, '$1\n【プロジェクト概要】')
    .split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const starts = new Set<number>();
  lines.forEach((line, i) => {
    if (line.startsWith('【プロジェクト概要】')) {
      starts.add(i && !/^[■【]|^\d{4}年/.test(lines[i - 1]) ? i - 1 : i);
    }
  });
  const cards = profileCards(profile);
  for (let i = 0; i < lines.length;) {
    const first = i;
    const project = starts.has(first);
    const section = project || lines[first].startsWith('■');
    i++;
    while (section && i < lines.length && !starts.has(i) && !lines[i].startsWith('■')) {
      // A date range directly before the next project belongs to that project.
      if (project && /^(?:\d{4}年|[～〜])/.test(lines[i]) && [1,2,3].some(n => starts.has(i+n))) break;
      i++;
    }
    const points = lines.slice(first, i);
    const title = points[0].slice(0, 100);
    cards.push({
      id: 'cv-' + (first + 1), application: profile.name, question: title, points,
      project: project ? title : null,
      variants: points.length > 1 ? [points.join(' ').slice(0, 500)] : [],
    });
  }
  return cards;
}
