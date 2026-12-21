// Local provider: the same "@@command" protocol as the Alice brain, but the answers come
// from a model running on this PC (Ollama, LM Studio or a .gguf file through llama.cpp).
const os = require('os');
const memory = require('./memory');
const { WebAgent, parseReply, INSTRUCTIONS, REMINDER } = require('./webAgent');

const MAX_ROUNDS = 4;
const IDLE_RESET_MS = 10 * 60 * 1000;
const MAX_HISTORY = 16; // messages kept besides the system prompt (small context windows)

// A local model has no internet: tell it so instead of asking it to search.
const LOCAL_INSTRUCTIONS = INSTRUCTIONS
  .replace(/^5\. .*$/m, '5. У тебя нет доступа к интернету. Если вопрос про свежие новости, цены, патчи или погоду, честно скажи, что можешь ошибаться, и предложи открыть поиск: @@open https://www.google.com/search?q=<запрос>.')
  + '\nПиши действия @@ строго в начале строки. Не придумывай результаты действий: дождись, пока я их пришлю.';

class LocalAgent extends WebAgent {
  constructor({ tools, getContext, skill, settings, llm }) {
    super({ tools, getContext, skill });
    this.settings = settings;
    this.llm = llm;
    this.history = [];
    this.ctrl = null;
  }

  // Start loading the model while the user is still talking.
  preload() {
    const spec = this.settings.get('localModel');
    if (spec) this.llm.ensure(spec).catch(() => {});
  }

  show() {}

  reset() {
    this.history = [];
    this.emit('reset');
  }

  cancel() {
    this.cancelled = true;
    if (this.ctrl) this.ctrl.abort();
  }

  async ask(userText, { source = 'text' } = {}) {
    if (this.busy) { this.cancel(); while (this.busy) await new Promise((r) => setTimeout(r, 50)); }
    this.busy = true;
    this.cancelled = false;
    try {
      this.emit('status', { text: 'Джарвис думает…', icon: 'think' });
      if (Date.now() - this.lastActivity > IDLE_RESET_MS) this.history = [];
      const target = await this.llm.ensure(this.settings.get('localModel'), (t) => this.emit('status', { text: t, icon: 'tool' }));
      const ctx = await this.getContext().catch(() => ({}));
      const facts = memory.list();
      const context = [
        `[Контекст: ${new Date().toLocaleString('ru-RU', { dateStyle: 'long', timeStyle: 'short' })}, Windows ${os.release()}`,
        ctx.activeWindow ? `, активное окно: ${ctx.activeWindow}` : '',
        source === 'voice' ? ', запрос голосом (возможны ошибки распознавания)' : '',
        facts.length ? `. Что я знаю о себе: ${facts.join('; ')}` : '',
        ']',
      ].join('');
      this.history.push({ role: 'user', content: `${context}\n\n${userText}` });

      let finalText = '';
      for (let round = 0; round < MAX_ROUNDS; round++) {
        if (this.cancelled) throw new Error('aborted');
        this.emit('status', { text: round ? 'Джарвис продолжает…' : 'Джарвис думает…', icon: 'think' });
        this.history = this.history.slice(-MAX_HISTORY);
        while (this.history.length && this.history[0].role !== 'user') this.history.shift();
        this.ctrl = new AbortController();
        let lastEmitted = '';
        const md = await this.llm.chat(target, [{ role: 'system', content: LOCAL_INSTRUCTIONS }, ...this.history], {
          signal: this.ctrl.signal,
          onDelta: (sofar) => {
            const { text } = parseReply(sofar);
            if (text && text !== lastEmitted) { lastEmitted = text; this.emit('text', { text }); }
          },
        });
        this.history.push({ role: 'assistant', content: md || '…' });
        const { text, actions } = parseReply(md);
        finalText = text || finalText;
        const feedback = [];
        for (const a of actions) {
          if (this.cancelled) throw new Error('aborted');
          const out = await this.runAction(a).catch((e) => `Ошибка: ${e.message}`);
          if (out) feedback.push(`@@${a.cmd} ${a.arg || ''}\n${out}`);
        }
        if (!feedback.length) break;
        this.emit('new-step');
        this.history.push({ role: 'user', content: `Результаты действий:\n${feedback.join('\n\n').slice(0, 5000)}\n\nКоротко ответь мне по результату (и при необходимости сделай следующие действия). ${REMINDER}` });
      }
      this.emit('done', { text: finalText || 'Готово.', source });
      return finalText;
    } catch (err) {
      if (this.cancelled || err.name === 'AbortError') this.emit('cancelled');
      else this.emit('error', friendly(err));
      // A failed turn leaves a dangling user message: drop it.
      while (this.history.length && this.history[this.history.length - 1].role === 'user') this.history.pop();
    } finally {
      this.busy = false;
      this.ctrl = null;
      this.lastActivity = Date.now();
    }
  }
}

function friendly(err) {
  const m = err.message || String(err);
  if (/ECONNREFUSED|fetch failed/i.test(m)) return 'Локальная модель не отвечает. Проверь её в настройках, сэр.';
  if (/out of memory|failed to allocate|ErrorOutOfDeviceMemory/i.test(m)) return 'Модели не хватает памяти. Выбери модель поменьше, сэр.';
  return m;
}

module.exports = { LocalAgent, LOCAL_INSTRUCTIONS };
