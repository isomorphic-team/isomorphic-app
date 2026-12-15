// A Review action always updates a single page at the version the person saw.
// write_page enforces both the version and the exact, unique body match.
export interface QuestionEdit {
	sha: string;
	lines: (string | null)[];
}

export function answerEdit(line: string, answer: string) {
	const value = answer.trim();
	const match = /^([*+-])[ \t]+(?:\[ \][ \t]+)?(.+)$/.exec(line);
	if (!match || !value || /[\r\n]/.test(value)) return null;
	return { find: line, replace: `${match[1]} [x] ${match[2]} — ${value}` };
}
