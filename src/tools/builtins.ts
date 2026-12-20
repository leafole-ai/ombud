import type { TerminalExecutor } from './terminal/sandbox.js';
import { ToolRegistry } from './registry.js';
import { filesystemListTool } from './filesystem/list.js';
import { filesystemReadTool } from './filesystem/read.js';
import { filesystemWriteTool } from './filesystem/write.js';
import { filesystemEditTool } from './filesystem/edit.js';
import { filesystemSearchTool } from './filesystem/search.js';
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
  registry.register(terminalExecuteTool);
  registry.register(terminalOutputTool);
  return registry;
}
