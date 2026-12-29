type ForegroundTool = {
  startedAt: number;
  taskId?: string;
  runId?: string;
  deadline?: number;
  timer?: ReturnType<typeof setTimeout>;
  moving?: boolean;
  retryOnReturn?: boolean;
};

/** The prompt is already in Claude's input queue. Only move foreground
 * blockers. SDK events can arrive before backgroundTasks starts accepting a
 * tool ID, or while a previous attempt is still outstanding. */
export class ClaudeSteerTools {
  private readonly tools = new Map<string, ForegroundTool>();
  private readonly seen = new Set<string>();
  private closed = false;
  private priority?: 'direct' | 'queued';

  constructor(private readonly move: (id: string) => Promise<boolean>) {}

  setPriority(priority?: 'direct' | 'queued') {
    if (this.closed || this.priority === priority) return;
    this.priority = priority;
    for (const [id, tool] of this.tools) {
      clearTimeout(tool.timer);
      tool.deadline = undefined;
      tool.retryOnReturn = false;
      if (priority) this.attempt(id, tool);
    }
  }

  start(id: string, name: string) {
    // A streamed start and the completed assistant message name the same
    // invocation. The second event can arrive after it has already moved.
    if (this.closed || !id || this.seen.has(id) || !['Bash', 'PowerShell', 'Task', 'Agent'].includes(name)) return;
    this.seen.add(id);
    const tool = { startedAt: Date.now() };
    this.tools.set(id, tool);
    if (this.priority) this.attempt(id, tool);
  }

  ready(id: string, taskId: string, runId?: string) {
    const tool = this.tools.get(id);
    if (!tool || (tool.taskId && tool.taskId === taskId && (!runId || tool.runId === runId))) return;
    tool.taskId = taskId;
    tool.runId = runId;
    if (this.priority) this.attempt(id, tool);
  }

  finishTask(taskId: string, runId?: string) {
    for (const [id, tool] of this.tools) {
      if (tool.taskId === taskId && (!runId || !tool.runId || runId === tool.runId)) this.finish(id);
    }
  }

  finish(id: string) {
    const tool = this.tools.get(id);
    if (!tool) return;
    this.tools.delete(id);
    clearTimeout(tool.timer);
    // The next command may now be eligible, even during its retry delay.
    if (this.priority) for (const [otherId, other] of this.tools) this.attempt(otherId, other);
  }

  close = () => {
    this.setPriority(undefined);
    this.closed = true;
    this.tools.clear();
    this.seen.clear();
  };

  private attempt(id: string, tool: ForegroundTool) {
    clearTimeout(tool.timer);
    if (tool.moving) {
      tool.retryOnReturn = true;
      return;
    }
    const now = Date.now();
    const delay = this.priority === 'direct' ? 0 : tool.startedAt + 3_000 - now;
    if (delay > 0) {
      this.schedule(id, tool, delay);
      return;
    }
    tool.deadline ??= now + 15_000;
    if (now >= tool.deadline) return;
    tool.moving = true;
    void this.move(id).catch(() => false).then(moved => {
      tool.moving = false;
      if (this.tools.get(id) !== tool) return;
      if (moved) return this.finish(id);
      if (!this.priority) return;
      if (tool.retryOnReturn) {
        tool.retryOnReturn = false;
        this.attempt(id, tool);
      } else {
        // Fallback for SDKs without task lifecycle notifications.
        this.schedule(id, tool, 1_000);
      }
    });
  }

  private schedule(id: string, tool: ForegroundTool, delay: number) {
    tool.timer = setTimeout(() => this.attempt(id, tool), delay);
    tool.timer.unref?.();
  }
}
