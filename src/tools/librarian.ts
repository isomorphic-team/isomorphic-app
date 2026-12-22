// The librarian suite: the tools that write, check and search a brain's content, registered
// together. Each lives in its own file; hosts list them in this order.

import type { McpServer } from '@modelcontextprotocol/server';
import type { LibrarianDeps } from './brain-reach.ts';
import type { GetContext } from './brain-context.ts';
import { registerPageWriteTools } from './page-writes.ts';
import { registerValidateTool } from './validate.ts';
import { registerReviewBrainTool } from './review-brain.ts';
import { registerSearchTool, registerInboundLinksTool } from './search-pages.ts';

export function registerLibrarianTools(
	server: McpServer,
	getContext: GetContext,
	deps?: LibrarianDeps
) {
	registerPageWriteTools(server, getContext);
	registerInboundLinksTool(server, getContext);
	registerValidateTool(server, getContext, deps);
	registerReviewBrainTool(server, getContext, deps);
	registerSearchTool(server, getContext, deps);
}
