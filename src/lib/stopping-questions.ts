import { formatAskUserAnswers, getAskUserResponseKey, isPendingAskUser, type AskUserAnswer } from './ask-user';

type QueueReply = (text: string, id: string) => Promise<boolean>;

/** A cancelled tool cannot receive an answer. Only a question that was open
 * on this exact run at Stop can become a follow-up in its owning chat. */
export class StoppingQuestions {
  private chats = new Map<string, Map<string, (answers: AskUserAnswer[]) => Promise<boolean>>>();

  track(chatId: string, runId: string, logs: any[], stop: Promise<boolean>, queue: QueueReply) {
    if (!runId) return;
    const questions = new Map<string, (answers: AskUserAnswer[]) => Promise<boolean>>();
    for (const log of logs) {
      const owner = log?.ownerChatId || log?.chatId;
      if (log?.type !== 'ask_user' || (owner && owner !== chatId) ||
          (log.runId !== runId && log.rootRunId !== runId)) continue;
      const key = getAskUserResponseKey(log);
      if (!isPendingAskUser(log)) {
        questions.delete(key);
        continue;
      }
      let delivery: Promise<boolean> | undefined;
      questions.set(key, answers => {
        // The queue ID survives duplicate submissions from the focus dock.
        const reply = formatAskUserAnswers(answers);
        const text = answers.length === 1 ? `Reply to “${answers[0].question}”\n${reply}` : reply;
        return delivery ??= stop.then(async stopped => {
          if (!stopped) return false;
          if (!await queue(text, `reply-${key}`)) throw new Error('Could not queue your reply. Try again.');
          return true;
        });
      });
    }
    if (!questions.size) return;
    this.chats.set(chatId, questions);
    const clear = () => {
      if (this.chats.get(chatId) === questions) this.chats.delete(chatId);
    };
    void stop.then(clear, clear);
  }

  reply(chatId: string, key: string, answers: AskUserAnswer[]) {
    return this.chats.get(chatId)?.get(key)?.(answers);
  }
}
