// Install prompt. Android Chrome only offers its native prompt on HTTPS, so on the
// home network the banner explains the browser menu route instead.
const Install = {
  deferred: null,
  el: null,

  init() {
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      this.deferred = e;
      this.render();
    });
    window.addEventListener('appinstalled', () => {
      store.set('installDismissed', true);
      this.hide();
    });
    setTimeout(() => this.render(), 2500);
  },

  shouldShow() {
    if (isStandalone()) return false;
    const dismissed = store.get('installDismissed');
    if (dismissed === true) return false;
    if (typeof dismissed === 'number' && Date.now() - dismissed < 3 * 86400000) return false;
    // Not on iPhones: a home screen page there has its own memory and would join as a second player.
    return isAndroid() || !!this.deferred;
  },

  text() {
    if (this.deferred) return { title: 'Install the controller', body: 'Add it to your home screen for full screen play.', button: 'Install' };
    return { title: 'Add to Home Screen', body: 'Open the browser menu <b style="display:inline;font-size:inherit">⋮</b> and choose <b style="display:inline;font-size:inherit">Add to Home screen</b> or <b style="display:inline;font-size:inherit">Install app</b>.', button: null };
  },

  render() {
    if (!this.shouldShow()) {
      this.hide();
      return;
    }
    const t = this.text();
    if (this.el) this.el.remove();
    const go = t.button ? h('button', { class: 'go', text: t.button, onclick: () => this.prompt() }) : null;
    this.el = h('div', { class: 'install' },
      h('img', { src: APP_ICON, alt: '' }),
      h('div', { class: 'txt', html: `<b>${t.title}</b>${t.body}` }),
      go,
      h('button', { class: 'x', 'aria-label': 'Close', text: '×', onclick: () => this.dismiss() }));
    document.body.append(this.el);
    requestAnimationFrame(() => requestAnimationFrame(() => this.el && this.el.classList.add('show')));
  },

  prompt() {
    const d = this.deferred;
    if (!d) return;
    this.deferred = null;
    d.prompt();
    d.userChoice.then((r) => {
      if (r.outcome === 'accepted') store.set('installDismissed', true);
      this.hide();
    }).catch(() => this.hide());
  },

  dismiss() {
    store.set('installDismissed', Date.now());
    this.hide();
  },

  hide() {
    if (!this.el) return;
    const el = this.el;
    this.el = null;
    el.classList.remove('show');
    setTimeout(() => el.remove(), 400);
  },
};
