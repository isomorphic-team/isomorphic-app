// Finds the catches that throw an error away without saying so. `pnpm test:catches` fails
// on any it returns.
//
// A failed read that comes back as an empty list looks exactly like a good answer. So a
// catch that ignores its error must do one of these:
//   - call `degraded` (src/lib/degraded.ts), which logs the step that failed
//   - answer the caller with the failure: throw, `fail(...)`, or push onto a list the reply
//     prints (`warnings`, `notes`, `unopened`)
//   - carry a comment, in the catch or directly above its statement, on why it is safe
//
// A try block with no `await` is left out: it is parsing, which fails on its input and
// cannot hide an outage. So is `.json()` or `.text()` on a response already in hand.

import * as ts from 'typescript/ast';
import { API } from 'typescript/sync';

export interface SilentCatch {
	line: number;
	text: string;
}

const ANSWERS = new Set(['degraded', 'fail']);
const REPORTED = new Set(['warnings', 'notes', 'unopened']);
const BODY_READS = new Set(['json', 'text']);

/** The scanner. Close it when done: the parser runs in a process of its own. */
export function catchScanner(): {
	scan(source: string, tsx?: boolean): SilentCatch[];
	close(): void;
} {
	const api = new API();
	return {
		scan(source, tsx = false) {
			const held = api.createSourceFile(tsx ? '/scan.tsx' : '/scan.ts', source);
			try {
				return silentCatches(held.sourceFile, source);
			} finally {
				held.dispose();
			}
		},
		close: () => api.close()
	};
}

function silentCatches(sf: ts.SourceFile, source: string): SilentCatch[] {
	const out: SilentCatch[] = [];

	const some = (node: ts.Node, test: (n: ts.Node) => boolean): boolean =>
		test(node) || !!node.forEachChild((c) => some(c, test) || undefined);
	const uses = (node: ts.Node, name: string) =>
		some(node, (n) => ts.isIdentifier(n) && n.text === name);
	const speaks = (body: ts.Node) =>
		some(body, (n) => {
			if (ts.isThrowStatement(n)) return true;
			if (!ts.isCallExpression(n)) return false;
			const f = n.expression;
			if (ts.isIdentifier(f)) return ANSWERS.has(f.text);
			return (
				ts.isPropertyAccessExpression(f) &&
				f.name.text === 'push' &&
				ts.isIdentifier(f.expression) &&
				REPORTED.has(f.expression.text)
			);
		});
	const hasComment = (from: number, to: number) => {
		const scanner = ts.createScanner(false, undefined, source.slice(from, to));
		for (let t = scanner.scan(); t !== ts.SyntaxKind.EndOfFile; t = scanner.scan()) {
			if (t === ts.SyntaxKind.SingleLineCommentTrivia || t === ts.SyntaxKind.MultiLineCommentTrivia)
				return true;
		}
		return false;
	};
	const explained = (node: ts.Node) => {
		if (hasComment(node.getStart(), node.getEnd())) return true;
		let s: ts.Node = node;
		while (s.parent && !ts.isStatement(s)) s = s.parent;
		return !!ts.getLeadingCommentRanges(source, s.getFullStart())?.length;
	};
	const report = (node: ts.Node) => {
		const line = sf.getLineAndCharacterOfPosition(node.getStart()).line;
		out.push({ line: line + 1, text: source.split('\n')[line].trim() });
	};

	const visit = (node: ts.Node): void => {
		if (ts.isTryStatement(node) && node.catchClause) {
			const c = node.catchClause;
			const name = c.variableDeclaration?.name;
			const ignored = !name || (ts.isIdentifier(name) && !uses(c.block, name.text));
			const waits = some(node.tryBlock, ts.isAwaitExpression);
			if (ignored && waits && !speaks(c.block) && !hasComment(c.getStart(), c.getEnd())) report(c);
		}
		if (
			ts.isCallExpression(node) &&
			ts.isPropertyAccessExpression(node.expression) &&
			node.expression.name.text === 'catch'
		) {
			const handler = node.arguments[0];
			const on = node.expression.expression;
			const bodyRead =
				ts.isCallExpression(on) &&
				ts.isPropertyAccessExpression(on.expression) &&
				BODY_READS.has(on.expression.name.text);
			if (
				handler &&
				(ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) &&
				!bodyRead
			) {
				const p = handler.parameters[0]?.name;
				const ignored = !p || (ts.isIdentifier(p) && !uses(handler.body, p.text));
				if (ignored && !speaks(handler.body) && !explained(handler)) report(handler);
			}
		}
		node.forEachChild(visit);
	};
	visit(sf);
	return out;
}
