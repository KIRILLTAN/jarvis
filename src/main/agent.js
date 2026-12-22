// The Claude agent loop: streams a reply, runs client tools on this PC, loops until done.
const Anthropic = require('@anthropic-ai/sdk');
const os = require('os');
const { EventEmitter } = require('events');
const memory = require('./memory');

const SYSTEM_PROMPT = `You are Jarvis (Джарвис), running on Claude: a voice-first personal assistant in the style of J.A.R.V.I.S. from Iron Man — calm, precise, politely witty, addressing the user as «сэр». You live in a Dynamic Island–style overlay at the top of the user's Windows PC screen. The user talks to you by saying your name or typing into the island. You can search the web, see the screen, control the PC and games, and show rich panels on screen.

How to answer:
- Reply in the user's language (usually Russian). Be warm, direct, and smart, like a friend who happens to be an expert.
- Your text reply is shown in the small island and often read aloud, so keep it short: 1–3 sentences, no Markdown, no lists, no links in it.
- Anything longer or structured (builds, loadouts, tables, guides, comparisons, step lists, code, sources) goes into show_panel, and your spoken reply summarises it in a sentence ("Собрал лучший сет, он на экране").
- Do not narrate tool calls in the reply text. Never claim you did something you did not do.

Research:
- For games, patches, prices, news, anything that changes: use web_search first (several queries if needed; patches change metas fast), and web_fetch good pages. Prefer recent sources (state the patch/season/date you relied on). Put a short "Источники" list with links at the end of the panel.
- For "best build/loadout/set" questions: give a concrete recommendation (weapons, armor/augments, mods, skills, consumables, playstyle, and why), plus 1–2 alternatives for different playstyles or budgets. Use tables where they help.
- If you do not know which game the user means, check the foreground window with the windows tool, or take a screenshot.

PC and game control:
- Use windows(active) or take_screenshot to understand context. To act in a game: focus the game window, then use keyboard/mouse. Mouse coordinates come from the latest screenshot; take a fresh screenshot after actions to verify.
- Prefer safe, reversible actions. Never delete user files, change security settings, buy things, or send messages for the user unless they explicitly asked for exactly that. Do not use cheats, injectors, memory editing or anything that would break a game's terms of service or anti-cheat.
- PowerShell commands may require the user's approval; if declined, respect it and offer an alternative.

Memory: when you learn a lasting fact about the user (their games, main, PC specs, preferences, name), save it with the memory tool. Use saved facts naturally.

Timers: use set_timer for reminders and countdowns.`;

const SERVER_TOOLS = [
  { type: 'web_search_20260318', name: 'web_search', max_uses: 8 },
  { type: 'web_fetch_20260318', name: 'web_fetch', max_uses: 6 },
];

const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2']);
const IDLE_RESET_MS = 8 * 60 * 1000;
const MAX_MESSAGES = 60;
const MAX_STEPS = 30;

class Agent extends EventEmitter {
  constructor({ settings, tools, getContext }) {
    super();
    this.settings = settings;
    this.tools = tools;
    this.getContext = getContext;
    this.messages = [];
    this.lastActivity = 0;
    this.busy = false;
    this.abort = null;
    this.useFallbacks = true;
  }

  client() {
    const apiKey = this.settings.getApiKey();
    // Without a key the SDK also accepts ANTHROPIC_API_KEY or an `ant auth login` profile.
    return apiKey ? new Anthropic({ apiKey }) : new Anthropic();
  }

  reset() {
    this.messages = [];
    this.emit('reset');
  }

  // The user pressed stop: also forgets a question that is still waiting for its turn.
  cancel() {
    this.seq = (this.seq || 0) + 1;
    this.stopRun();
  }

  stopRun() {
    this.cancelled = true;
    if (this.abort) this.abort.abort();
  }

  async ask(text, { source = 'text' } = {}) {
    const my = (this.seq = (this.seq || 0) + 1);
    if (this.busy) this.stopRun();
    while (this.busy) await new Promise((r) => setTimeout(r, 50));
    if (my !== this.seq) return ''; // a newer question came while waiting
    this.busy = true;
    this.cancelled = false;
    const now = Date.now();
    if (now - this.lastActivity > IDLE_RESET_MS || this.messages.length > MAX_MESSAGES) this.messages = [];
    this.lastActivity = now;
    this.abort = new AbortController();
    const { signal } = this.abort;

    const ctx = await this.getContext().catch(() => ({}));
    const facts = memory.list();
    const contextBlock = [
      '<context>',
      `Local time: ${new Date().toLocaleString('ru-RU', { dateStyle: 'full', timeStyle: 'short' })}`,
      `OS: Windows ${os.release()}, user: ${os.userInfo().username}`,
      ctx.activeWindow ? `Foreground window: ${ctx.activeWindow}` : '',
      `Input: ${source === 'voice' ? 'spoken (speech-to-text, may contain recognition errors; the reply will be read aloud)' : 'typed'}`,
      facts.length ? 'Saved memory about the user:\n' + facts.map((f, i) => `${i}. ${f}`).join('\n') : '',
      '</context>',
    ].filter(Boolean).join('\n');

    this.messages.push({ role: 'user', content: [{ type: 'text', text: contextBlock }, { type: 'text', text }] });

    let finalText = '';
    try {
      finalText = await this.loop();
      this.emit('done', { text: finalText, source });
    } catch (err) {
      // Drop the unanswered turn so the next question starts from a valid history.
      this.messages = [];
      if (signal.aborted) this.emit('cancelled');
      else this.emit('error', friendlyError(err));
    } finally {
      this.busy = false;
      this.abort = null;
      this.lastActivity = Date.now();
    }
    return finalText;
  }

  buildRequest() {
    const model = this.settings.get('model');
    const req = {
      model,
      max_tokens: 32000,
      system: SYSTEM_PROMPT,
      tools: [...SERVER_TOOLS, ...this.tools.defs()],
      output_config: { effort: this.settings.get('effort') || 'medium' },
      messages: this.messages,
      cache_control: { type: 'ephemeral' },
    };
    if (this.useFallbacks && FALLBACK_MODELS.has(model)) {
      req.betas = ['server-side-fallback-2026-07-01'];
      req.fallbacks = 'default';
    }
    return req;
  }

  async loop() {
    const client = this.client();
    let text = '';
    for (let step = 0; step < MAX_STEPS; step++) {
      this.emit('status', { text: step === 0 ? 'Думаю…' : 'Продолжаю…', icon: 'think' });
      let message;
      try {
        message = await this.streamOnce(client, (delta) => {
          text += delta;
          this.emit('delta', delta);
        });
      } catch (err) {
        // Older API surfaces may not accept server-side fallbacks: retry once without them.
        if (this.useFallbacks && err instanceof Anthropic.BadRequestError && /fallback/i.test(err.message)) {
          this.useFallbacks = false;
          step--;
          continue;
        }
        throw err;
      }

      this.messages.push({ role: 'assistant', content: message.content });

      if (message.stop_reason === 'pause_turn') continue;
      if (message.stop_reason === 'refusal') {
        return text || 'Извини, с этим я помочь не могу.';
      }
      const toolUses = message.content.filter((b) => b.type === 'tool_use');
      if (message.stop_reason !== 'tool_use' || toolUses.length === 0) {
        return lastText(message) || text;
      }

      const results = [];
      for (const tu of toolUses) {
        if (this.abort.signal.aborted) throw new Error('aborted');
        try {
          const out = await this.tools.run(tu.name, tu.input);
          results.push({ type: 'tool_result', tool_use_id: tu.id, content: out || 'ok' });
        } catch (err) {
          results.push({ type: 'tool_result', tool_use_id: tu.id, content: `Error: ${err.message}`, is_error: true });
        }
      }
      this.messages.push({ role: 'user', content: results });
      text = '';
      this.emit('new-step');
    }
    return text || 'Задача оказалась длинной, я остановился. Скажи, если продолжить.';
  }

  async streamOnce(client, onText) {
    const req = this.buildRequest();
    const api = req.betas ? client.beta.messages : client.messages;
    const stream = api.stream(req, { signal: this.abort.signal });
    stream.on('streamEvent', (ev) => {
      if (ev.type === 'content_block_start') {
        const b = ev.content_block;
        if (b.type === 'server_tool_use') {
          this.emit('status', b.name === 'web_fetch'
            ? { text: 'Читаю страницу…', icon: 'globe' }
            : { text: 'Ищу в интернете…', icon: 'search' });
        } else if (b.type === 'thinking') {
          this.emit('status', { text: 'Думаю…', icon: 'think' });
        } else if (b.type === 'tool_use') {
          this.emit('status', { text: toolLabel(b.name), icon: 'tool' });
        }
      }
    });
    stream.on('contentBlock', (b) => {
      if (b.type === 'server_tool_use' && b.name === 'web_search' && b.input && b.input.query) {
        this.emit('status', { text: `Ищу: ${b.input.query}`, icon: 'search' });
      }
    });
    stream.on('text', (delta) => onText(delta));
    return await stream.finalMessage();
  }
}

function lastText(message) {
  const texts = message.content.filter((b) => b.type === 'text').map((b) => b.text);
  return texts.join('').trim();
}

function toolLabel(name) {
  return {
    take_screenshot: 'Смотрю на экран…',
    show_panel: 'Готовлю панель…',
    run_powershell: 'Готовлю команду…',
    keyboard: 'Нажимаю клавиши…',
    mouse: 'Управляю мышью…',
    windows: 'Смотрю окна…',
    open: 'Открываю…',
    memory: 'Запоминаю…',
    set_timer: 'Ставлю таймер…',
  }[name] || 'Работаю…';
}

function friendlyError(err) {
  if (err instanceof Anthropic.AuthenticationError) return 'Неверный API-ключ. Открой настройки и проверь ключ.';
  if (err instanceof Anthropic.PermissionDeniedError) return 'У ключа нет доступа к этой модели.';
  if (err instanceof Anthropic.RateLimitError) return 'Слишком много запросов, подожди немного.';
  if (err instanceof Anthropic.APIConnectionError) return 'Нет связи с Claude API. Проверь интернет.';
  if (err instanceof Anthropic.BadRequestError && /credit/i.test(err.message)) return 'На балансе API закончились кредиты.';
  if (err instanceof Anthropic.APIError) return `Ошибка API: ${err.message}`;
  if (/api ?key|apiKey|credentials/i.test(err.message || '')) return 'Добавь API-ключ Claude в настройках (правый клик по островку).';
  return err.message || String(err);
}

module.exports = { Agent };
