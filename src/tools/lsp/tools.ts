import { z } from 'zod';
import { ToolError } from '../../shared/errors.js';
import type { ToolContext, ToolDefinition } from '../types.js';

function requireLsp(ctx: ToolContext) {
  if (!ctx.lsp) {
    throw new ToolError('LSP_UNAVAILABLE', 'O serviço LSP não está configurado nesta execução.');
  }
  return ctx.lsp;
}

const positionSchema = z.object({
  path: z.string().min(1).max(1024).describe('Relative file path inside the workspace.'),
  line: z.number().int().min(1).describe('1-based line.'),
  character: z.number().int().min(1).describe('1-based column.'),
});

const fileSchema = z.object({
  path: z.string().min(1).max(1024).describe('Relative file path inside the workspace.'),
});

export const lspDefinitionTool: ToolDefinition<typeof positionSchema> = {
  name: 'lsp.definition',
  description: 'Go to definition via the workspace language server (LSP). Returns locations inside the workspace.',
  action: 'read',
  schema: positionSchema,
  summarize: (args) => `LSP definição em ${args.path}:${args.line}`,
  async execute(args, ctx) {
    const abs = await ctx.fs.resolveFile(args.path);
    const locations = await requireLsp(ctx).definition(ctx.fs.root, ctx.fs.relative(abs), args.line, args.character);
    return { path: ctx.fs.relative(abs), locations, count: locations.length };
  },
};

export const lspReferencesTool: ToolDefinition<typeof positionSchema> = {
  name: 'lsp.references',
  description: 'Find references to a symbol via the workspace language server (LSP).',
  action: 'read',
  schema: positionSchema,
  summarize: (args) => `LSP referências em ${args.path}:${args.line}`,
  async execute(args, ctx) {
    const abs = await ctx.fs.resolveFile(args.path);
    const locations = await requireLsp(ctx).references(ctx.fs.root, ctx.fs.relative(abs), args.line, args.character);
    return { path: ctx.fs.relative(abs), locations, count: locations.length };
  },
};

export const lspSymbolsTool: ToolDefinition<typeof fileSchema> = {
  name: 'lsp.symbols',
  description: 'List document symbols via the workspace language server (LSP).',
  action: 'read',
  schema: fileSchema,
  summarize: (args) => `LSP símbolos em ${args.path}`,
  async execute(args, ctx) {
    const abs = await ctx.fs.resolveFile(args.path);
    const symbols = await requireLsp(ctx).symbols(ctx.fs.root, ctx.fs.relative(abs));
    return { path: ctx.fs.relative(abs), symbols, count: symbols.length };
  },
};

export const lspDiagnosticsTool: ToolDefinition<typeof fileSchema> = {
  name: 'lsp.diagnostics',
  description: 'Get language-server diagnostics (errors/warnings) for a file via LSP publishDiagnostics.',
  action: 'read',
  schema: fileSchema,
  timeoutMs: 30_000,
  summarize: (args) => `LSP diagnósticos em ${args.path}`,
  async execute(args, ctx) {
    const abs = await ctx.fs.resolveFile(args.path);
    const diagnostics = await requireLsp(ctx).diagnostics(ctx.fs.root, ctx.fs.relative(abs));
    return { path: ctx.fs.relative(abs), diagnostics, count: diagnostics.length };
  },
};

export const lspHoverTool: ToolDefinition<typeof positionSchema> = {
  name: 'lsp.hover',
  description: 'Hover documentation/type information via the workspace language server (LSP).',
  action: 'read',
  schema: positionSchema,
  summarize: (args) => `LSP hover em ${args.path}:${args.line}`,
  async execute(args, ctx) {
    const abs = await ctx.fs.resolveFile(args.path);
    const hover = await requireLsp(ctx).hover(ctx.fs.root, ctx.fs.relative(abs), args.line, args.character);
    return { path: ctx.fs.relative(abs), hover };
  },
};

export const LSP_TOOLS: Array<ToolDefinition> = [
  lspDefinitionTool as ToolDefinition,
  lspReferencesTool as ToolDefinition,
  lspSymbolsTool as ToolDefinition,
  lspDiagnosticsTool as ToolDefinition,
  lspHoverTool as ToolDefinition,
];
