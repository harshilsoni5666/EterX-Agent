/** Replies are scoped to the provider loop that asked for them. */
export class AskUserInbox {
  private readonly pending = new Map<Promise<void>, () => void>();
  private readonly replies: string[] = [];
  private readonly lifetime = new AbortController();

  get hasReplies() { return this.replies.length > 0; }

  get hasWork() { return this.hasReplies || this.pending.size > 0; }

  track(reply: Promise<string>, cancel: () => void) {
    const tracked: Promise<void> = reply.then(text => {
      if (!this.lifetime.signal.aborted) this.replies.push(text);
    }).catch(() => undefined).finally(() => this.pending.delete(tracked));
    if (this.lifetime.signal.aborted) cancel();
    else this.pending.set(tracked, cancel);
  }

  takeReplies(): string {
    if (!this.hasReplies) return '';
    return [
      'Updates to your Ask User requests. Apply the actual replies to the current task. A dismissal or expiry leaves that question unanswered.',
      ...this.replies.splice(0),
    ].join('\n');
  }

  async waitForReply(wake?: AbortSignal): Promise<string> {
    // Waking Main does not consume or cancel a pending asynchronous question.
    let resume!: () => void;
    const signal = wake ? AbortSignal.any([wake, this.lifetime.signal]) : this.lifetime.signal;
    const interrupted = new Promise<void>(resolve => {
      resume = resolve;
      signal.addEventListener('abort', resume, { once: true });
    });
    try {
      while (!this.hasReplies && this.pending.size && !signal.aborted) {
        await Promise.race([interrupted, ...this.pending.keys()]);
      }
      return signal.aborted ? '' : this.takeReplies();
    } finally { signal.removeEventListener('abort', resume); }
  }

  close() {
    this.lifetime.abort();
    const cancellations = Array.from(this.pending.values());
    this.pending.clear();
    this.replies.length = 0;
    for (const cancel of cancellations) cancel();
  }
}
