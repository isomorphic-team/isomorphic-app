// What the Worker logs about the tool calls in one request: one line per call, for every
// caller, and one line for a request that failed before any tool could answer.
//
// Names, sizes, times and reasons only. Never an argument, a path, page text, a person or
// an error's message, because a message can quote any of those. Lines are objects, which
// Workers Logs indexes by field, and a crash is logged at error level, which is what
// Workers Issues groups. How to read them: docs/ops/logs.md.
//
// Worker-safe: no node:* imports.

import type { FailureReason } from './failure-reason.ts';
import type { JsonRpcPeek } from './mcp-preamble.ts';

export interface ToolLine {
	event: 'tool';
	/** `custom` for a tool a brain defines, `unknown` for a name nothing registered. */
	tool: string;
	/** The brain's id, which can contain its repository's name. Absent when none resolved. */
	brain?: string;
	ok: boolean;
	reason?: FailureReason;
	/** Time from the request's arrival to its tools being ready to run. */
	prepMs: number;
	/** Time inside the tool. */
	ms: number;
	/** Characters of reply text the model reads. */
	outChars: number;
	crash?: Crash;
}

export interface RequestFailedLine {
	event: 'request_failed';
	methods: string[];
	ms: number;
	ray?: string;
	crash: Crash;
}

export type LogLine = ToolLine | RequestFailedLine;

/** An error with its message left out: its type, and the code locations it passed through. */
export interface Crash {
	type: string;
	at: string[];
}

const MAX_FRAMES = 8;
const FRAME = /^\s*at (?:[\w$.<>#[\] ]+ \([^()\s]+:\d+:\d+\)|(?:async )?[^()\s]+:\d+:\d+)$/;

/**
 * A stack begins with the message, which can span lines and hold anything, a line shaped
 * like a frame included. So the frames are read only from after the message, and a stack
 * that does not contain its own message gives none.
 */
export function crashOf(err: unknown): Crash {
	if (!(err instanceof Error)) return { type: typeof err, at: [] };
	const type = /^\w{1,60}$/.test(err.name) ? err.name : 'Error';
	const stack = typeof err.stack === 'string' ? err.stack : '';
	const message = String(err.message);
	const start = stack.indexOf(message);
	if (start < 0) return { type, at: [] };
	const at = stack
		.slice(start + message.length)
		.split('\n')
		.filter((line) => FRAME.test(line))
		.slice(0, MAX_FRAMES)
		.map((line) => line.trim().slice(3));
	return { type, at };
}

export interface ToolOutcome {
	brain?: string;
	ok: boolean;
	reason?: FailureReason;
	ms: number;
	outChars: number;
	/** What the handler threw, when it threw. */
	error?: unknown;
}

export type LogSink = (line: LogLine, level: 'log' | 'error') => void;

const toConsole: LogSink = (line, level) => console[level](line);

/** The log of one request. Make it when the request arrives: its clock starts then. */
export class RequestLog {
	private readonly sink: LogSink;
	private readonly now: () => number;
	private readonly started: number;
	private prepMs = 0;
	private readonly logged: string[] = [];

	constructor(sink: LogSink = toConsole, now: () => number = () => Date.now()) {
		this.sink = sink;
		this.now = now;
		this.started = now();
	}

	/** Milliseconds since the request arrived. */
	elapsed(): number {
		return this.now() - this.started;
	}

	/** The brain is resolved and the tools are registered: what follows is the tools' time. */
	ready(): void {
		this.prepMs = this.elapsed();
	}

	/** A tool's handler finished. */
	tool(name: string, outcome: ToolOutcome): void {
		this.logged.push(name);
		// A tagged throw is a refusal the code chose to make; only an untagged one is a bug.
		const crashed = !outcome.ok && outcome.reason === 'thrown';
		this.emit(
			{
				event: 'tool',
				// A brain names its own tools, so that name is the brain's content.
				tool: name.startsWith('tool_') ? 'custom' : name,
				...(outcome.brain ? { brain: outcome.brain } : {}),
				ok: outcome.ok,
				...(outcome.reason ? { reason: outcome.reason } : {}),
				prepMs: this.prepMs,
				ms: outcome.ms,
				outChars: outcome.outChars,
				...(crashed ? { crash: crashOf(outcome.error) } : {})
			},
			crashed ? 'error' : 'log'
		);
	}

	/**
	 * The request was answered. The SDK refuses arguments that do not fit a tool's schema,
	 * and a name it does not know, before any handler runs, so those calls are logged here.
	 */
	answered(peek: JsonRpcPeek, registered: (name: string) => boolean): void {
		const seen = [...this.logged];
		for (const name of peek.tools) {
			const i = seen.indexOf(name);
			if (i >= 0) {
				seen.splice(i, 1);
				continue;
			}
			// A name the client made up could hold anything.
			this.tool(registered(name) ? name : 'unknown', {
				ok: false,
				reason: 'invalid',
				ms: 0,
				outChars: 0
			});
		}
	}

	/** The request failed outside every tool. */
	failed(peek: JsonRpcPeek, err: unknown, ray?: string | null): void {
		this.emit(
			{
				event: 'request_failed',
				methods: peek.methods,
				ms: this.elapsed(),
				...(ray ? { ray } : {}),
				crash: crashOf(err)
			},
			'error'
		);
	}

	private emit(line: LogLine, level: 'log' | 'error'): void {
		try {
			this.sink(line, level);
		} catch {
			// A log that throws must not cost the caller their answer.
		}
	}
}
