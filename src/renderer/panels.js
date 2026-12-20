// On-screen result panels that drop out of the island.
(function () {
  const root = document.getElementById('panels');
  const MAX = 4;

  const ICONS = {
    copy: '<svg viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="12" rx="3" fill="none"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" fill="none"/></svg>',
    check: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none"/></svg>',
    min: '<svg viewBox="0 0 24 24"><path d="M6 12h12" fill="none"/></svg>',
    close: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18" fill="none"/></svg>',
  };

  function render(md) {
    try {
      return window.marked.parse(md, { gfm: true, breaks: false });
    } catch {
      const d = document.createElement('div');
      d.textContent = md;
      return d.innerHTML;
    }
  }

  function sanitize(container) {
    container.querySelectorAll('script, iframe, object, embed, style, link, meta, form').forEach((n) => n.remove());
    container.querySelectorAll('*').forEach((el) => {
      for (const a of [...el.attributes]) {
        if (/^on/i.test(a.name) || (/^(href|src)$/i.test(a.name) && /^\s*javascript:/i.test(a.value))) el.removeAttribute(a.name);
      }
    });
    container.querySelectorAll('a[href]').forEach((a) => {
      a.addEventListener('click', (e) => { e.preventDefault(); window.open(a.href, '_blank'); });
    });
  }

  function remove(el) {
    if (!el || el.classList.contains('leaving')) return;
    el.classList.add('leaving');
    el.addEventListener('animationend', () => el.remove(), { once: true });
    setTimeout(() => el.remove(), 500);
  }

  function show({ id, title, markdown, icon, size }) {
    let el = root.querySelector(`.panel[data-id="${CSS.escape(id)}"]`);
    const isNew = !el;
    if (isNew) {
      el = document.createElement('article');
      el.className = 'panel';
      el.dataset.id = id;
      el.innerHTML = `
        <header class="panel-head">
          <span class="panel-icon"></span>
          <span class="panel-title"></span>
          <button class="icon-btn copy" title="Копировать">${ICONS.copy}</button>
          <button class="icon-btn min" title="Свернуть">${ICONS.min}</button>
          <button class="icon-btn close" title="Закрыть">${ICONS.close}</button>
        </header>
        <div class="panel-body"></div>`;
      el.querySelector('.close').onclick = () => remove(el);
      el.querySelector('.min').onclick = () => el.classList.toggle('collapsed');
      el.querySelector('.copy').onclick = async (e) => {
        await navigator.clipboard.writeText(el._md || '');
        const b = e.currentTarget;
        b.innerHTML = ICONS.check;
        setTimeout(() => { b.innerHTML = ICONS.copy; }, 1400);
      };
      root.prepend(el);
      const all = root.querySelectorAll('.panel:not(.leaving)');
      if (all.length > MAX) remove(all[all.length - 1]);
    } else {
      el.classList.remove('updated');
      void el.offsetWidth;
      el.classList.add('updated');
    }
    el._md = markdown;
    el.classList.toggle('wide', size === 'wide');
    el.querySelector('.panel-icon').textContent = icon || '✨';
    el.querySelector('.panel-title').textContent = title;
    const body = el.querySelector('.panel-body');
    body.innerHTML = render(markdown);
    sanitize(body);
    window.Sounds.play('pop');
  }

  function close(id) {
    if (!id) root.querySelectorAll('.panel').forEach(remove);
    else remove(root.querySelector(`.panel[data-id="${CSS.escape(id)}"]`));
  }

  window.Panels = { show, close, count: () => root.querySelectorAll('.panel:not(.leaving)').length };
})();
