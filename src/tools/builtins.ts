import type { TerminalExecutor } from './terminal/sandbox.js';
import { ToolRegistry } from './registry.js';
import { filesystemListTool } from './filesystem/list.js';
import { filesystemReadTool } from './filesystem/read.js';
import { filesystemWriteTool } from './filesystem/write.js';
import { filesystemEditTool } from './filesystem/edit.js';
import { filesystemSearchTool } from './filesystem/search.js';
import { memoryRememberTool } from './memory/remember.js';
import { memorySearchTool } from './memory/search.js';
import { skillLoadTool } from './skills/load.js';
import { agentDelegateTool } from './agent/delegate.js';
import { LSP_TOOLS } from './lsp/tools.js';
import { projectInspectTool } from './project/inspect.js';
import { terminalExecuteTool } from './terminal/execute.js';
import { terminalOutputTool } from './terminal/output.js';

/** Registra o conjunto inicial de ferramentas do Diamind. */
export function createToolRegistry(_terminal: TerminalExecutor): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(filesystemListTool);
  registry.register(filesystemReadTool);
  registry.register(filesystemWriteTool);
  registry.register(filesystemEditTool);
  registry.register(filesystemSearchTool);
  registry.register(projectInspectTool);
  registry.register(memorySearchTool);
  registry.register(memoryRememberTool);
  registry.register(skillLoadTool);
  registry.register(agentDelegateTool);
  for (const tool of LSP_TOOLS) registry.register(tool);
  registry.register(terminalExecuteTool);
  registry.register(terminalOutputTool);
  return registry;
}
