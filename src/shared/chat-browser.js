// Chat apps open links in a small browser of their own, which does not share its memory with Safari
// or Chrome. Someone who opens the game in both takes two player places. So ask first, before joining.
// start() runs at once in normal browsers, and also if anything here fails.
function outsideChatBrowser(start) {
  const KEY = 'chat-browser-ok';
  let box = null;
  let started = false;
  const go = () => {
    if (started) return;
    started = true;
    if (box) box.remove();
    start();
  };
  try {
    const inChat = /FBAN|FBAV|FB_IAB|Messenger|Instagram|WhatsApp|Snapchat|\bLine\//i.test(navigator.userAgent);
    let accepted = false;
    try { accepted = !!sessionStorage.getItem(KEY); } catch { /* private mode */ }
    if (!inChat || accepted) return go();

    const url = `${location.origin}/`;
    const browser = /iPhone|iPad|iPod/.test(navigator.userAgent) ? 'Safari' : 'Chrome';
    const add = (tag, text, css) => {
      const el = document.createElement(tag);
      el.textContent = text;
      el.style.cssText = css;
      box.append(el);
      return el;
    };
    const button = 'display:block;width:100%;max-width:320px;padding:14px;border:0;border-radius:12px;font:inherit;';
    box = document.createElement('div');
    box.id = 'chat-browser';
    box.style.cssText = 'position:fixed;inset:0;z-index:2147483647;overflow:auto;display:flex;flex-direction:column;align-items:center;'
      + 'gap:14px;padding:28px 20px;box-sizing:border-box;background:#fff;color:#1d1d1f;font:18px/1.4 system-ui,sans-serif;text-align:center';
    add('strong', `Open this in ${browser}`, 'font-size:24px');
    add('div', `You opened the link inside a chat app. Copy it, then paste it into ${browser}.`, 'max-width:22em');
    const link = add('div', url, 'font-weight:700;overflow-wrap:anywhere;user-select:all;-webkit-user-select:all');
    const copy = add('button', 'Copy link', `${button}background:#0a60d0;color:#fff;font-weight:700`);
    copy.onclick = () => {
      let done = false;
      try {
        const range = document.createRange();
        range.selectNodeContents(link);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        done = document.execCommand('copy');
      } catch { /* the link stays visible to copy by hand */ }
      copy.textContent = done ? `Copied. Now open ${browser}` : 'Hold the link above to copy it';
    };
    add('button', 'Play here anyway', `${button}background:#e8e8ed;color:#1d1d1f`).onclick = () => {
      try { sessionStorage.setItem(KEY, '1'); } catch { /* asks again after a reload */ }
      go();
    };
    document.body.append(box);
  } catch {
    go();
  }
}
