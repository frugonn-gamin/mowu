// Injected into pages with chrome.scripting.executeScript({ func: pageDom }).
// It must stay self-contained: Chrome serializes the function, so it cannot
// use imports or variables from this module.
// It runs in the extension's isolated world, whose globals persist for the
// lifetime of the document: that is where element refs (r1, r2…) live.

export function pageDom(action, args) {
  try {
    return run(action, args || {});
  } catch (e) {
    return { __error: e && e.message ? e.message : String(e) };
  }

  function run(action, args) {
    const S = (window.__pilote ||= { refs: new Map(), ids: new WeakMap(), next: 1 });
    S.secretEls ||= new WeakSet(); // fields the user filled through Mowu's secure box

    const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
    const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
    const q = (s) => JSON.stringify(s);

    const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK']);
    const TEXT_TAGS = new Set(['P', 'LI', 'TD', 'TH', 'DT', 'DD', 'BLOCKQUOTE', 'PRE', 'FIGCAPTION', 'CAPTION', 'LABEL', 'LEGEND']);
    const INTERACTIVE_ROLES = new Set([
      'button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
      'option', 'switch', 'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton', 'listbox', 'treeitem',
    ]);

    function refFor(el) {
      let id = S.ids.get(el);
      if (!id) {
        id = 'r' + S.next++;
        S.ids.set(el, id);
        S.refs.set(id, new WeakRef(el));
      }
      return id;
    }

    function byRef(ref) {
      const w = S.refs.get(String(ref ?? '').trim());
      const el = w && w.deref();
      if (!el || !el.isConnected) {
        throw new Error(`ref ${ref} introuvable : la page a peut-être changé. Relancez read_page ou find.`);
      }
      return el;
    }

    function shown(el) {
      if (el.checkVisibility && !el.checkVisibility({ visibilityProperty: true })) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 || r.height > 0;
    }

    // Form controls: the control itself, or the one inside a label/wrapper.
    function controlOf(el) {
      const isCtl = (e) => /^(INPUT|TEXTAREA|SELECT)$/.test(e.tagName) || e.isContentEditable ||
        ['checkbox', 'radio', 'switch'].includes(e.getAttribute('role'));
      if (isCtl(el)) return el;
      if (el.tagName === 'LABEL' && el.control) return el.control;
      return el.querySelector('input:not([type=hidden]), textarea, select, [contenteditable=""], [contenteditable="true"], [role=checkbox], [role=radio], [role=switch]') || el;
    }

    function kindOf(el) {
      const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      if (/\bcc-(number|csc|exp)/.test(ac)) return 'secret';
      if (el.tagName === 'SELECT') return 'select';
      if (el.tagName === 'TEXTAREA' || el.isContentEditable) return 'text';
      if (el.tagName === 'INPUT') {
        const t = (el.getAttribute('type') || 'text').toLowerCase();
        if (t === 'password') return 'secret';
        if (t === 'checkbox' || t === 'radio') return 'check';
        if (t === 'file') return 'file';
        if (t === 'hidden') return 'hidden';
        if (['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range'].includes(t)) return 'value';
        if (['submit', 'button', 'reset', 'image'].includes(t)) return 'button';
        return 'text';
      }
      const role = el.getAttribute('role');
      if (role === 'checkbox' || role === 'radio' || role === 'switch') return 'check';
      return 'other';
    }

    function isChecked(el) {
      return el.tagName === 'INPUT' ? el.checked : el.getAttribute('aria-checked') === 'true';
    }

    function centerOf(el) {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      return {
        x: Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 1),
        y: Math.min(Math.max(r.top + r.height / 2, 1), innerHeight - 1),
      };
    }

    function roleOf(el) {
      const role = el.getAttribute('role');
      if (role) return role.split(/\s+/)[0];
      const t = el.tagName.toLowerCase();
      if (t === 'a') return el.hasAttribute('href') ? 'link' : 'generic';
      if (t === 'button' || t === 'summary') return 'button';
      if (t === 'select') return el.multiple ? 'listbox' : 'combobox';
      if (t === 'textarea') return 'textbox';
      if (t === 'input') {
        const ty = (el.type || 'text').toLowerCase();
        return ({
          checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', reset: 'button',
          image: 'button', range: 'slider', search: 'searchbox', file: 'file-upload', color: 'color',
          number: 'spinbutton',
        })[ty] || 'textbox';
      }
      if (/^h[1-6]$/.test(t)) return 'heading';
      if (t === 'img') return 'img';
      if (el.isContentEditable) return 'textbox';
      return t;
    }

    function nameOf(el) {
      const lb = el.getAttribute('aria-labelledby');
      if (lb) {
        const s = clean(lb.split(/\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' '));
        if (s) return s;
      }
      const al = clean(el.getAttribute('aria-label'));
      if (al) return al;
      const t = el.tagName.toLowerCase();
      if (t === 'input' || t === 'textarea' || t === 'select') {
        // A label's text, without the controls it contains (a list's options).
        const labelText = (l) => {
          const c = l.cloneNode(true);
          c.querySelectorAll('select, textarea, input, button, script, style').forEach((x) => x.remove());
          return clean(c.textContent);
        };
        if (el.id) {
          const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (l && labelText(l)) return labelText(l);
        }
        const pl = el.closest('label');
        if (pl && labelText(pl)) return labelText(pl);
        if (['button', 'submit', 'reset'].includes(el.type)) return clean(el.value);
        return clean(el.placeholder || el.title || el.name || '');
      }
      if (t === 'img') return clean(el.alt || el.title);
      const txt = clean(el.innerText || el.textContent);
      if (txt) return txt;
      const img = el.querySelector('img[alt]');
      if (img && clean(img.alt)) return clean(img.alt);
      const svgTitle = el.querySelector('svg title');
      if (svgTitle) return clean(svgTitle.textContent);
      return clean(el.title || '');
    }

    function isInteractive(el) {
      const t = el.tagName;
      if (t === 'INPUT') return el.type !== 'hidden';
      if (t === 'BUTTON' || t === 'SELECT' || t === 'TEXTAREA' || t === 'SUMMARY') return true;
      if (t === 'A') return el.hasAttribute('href') || el.hasAttribute('onclick');
      if (el.isContentEditable) return !el.parentElement || !el.parentElement.isContentEditable;
      const role = el.getAttribute('role');
      if (role && INTERACTIVE_ROLES.has(role.split(/\s+/)[0])) return true;
      if (el.hasAttribute('onclick')) return true;
      const ti = el.getAttribute('tabindex');
      return ti !== null && Number(ti) >= 0 && t !== 'BODY' && t !== 'HTML';
    }

    function describe(el) {
      const role = roleOf(el);
      const parts = [`[${refFor(el)}] ${role}`];
      const name = clip(nameOf(el), 120);
      if (name) parts.push(q(name));
      const t = el.tagName;
      if (t === 'INPUT' || t === 'TEXTAREA') {
        if (el.type === 'checkbox' || el.type === 'radio') parts.push(el.checked ? '(coché)' : '(non coché)');
        else if (el.type === 'password' || S.secretEls.has(el)) parts.push(el.value ? 'value=•••' : 'value=""');
        else if (el.type !== 'file') parts.push(`value=${q(clip(el.value || '', 80))}`);
      } else if (t === 'SELECT') {
        const opt = el.selectedOptions && el.selectedOptions[0];
        parts.push(`selected=${q(opt ? clean(opt.text) : '')}`);
        const opts = [...el.options].slice(0, 12).map((o) => clean(o.text));
        parts.push(`options=${q(opts.join(' | ') + (el.options.length > 12 ? ' | …' : ''))}`);
      } else if (el.isContentEditable) {
        parts.push(`value=${q(clip(clean(el.innerText), 80))}`);
      }
      if (t === 'A' && el.getAttribute('href') && !el.getAttribute('href').startsWith('javascript:')) {
        parts.push(`→ ${clip(el.getAttribute('href'), 100)}`);
      }
      for (const a of ['aria-expanded', 'aria-selected', 'aria-checked', 'aria-pressed']) {
        const v = el.getAttribute(a);
        if (v !== null) parts.push(`${a.slice(5)}=${v}`);
      }
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') parts.push('(désactivé)');
      return parts.join(' ');
    }

    function ownText(el) {
      let s = '';
      for (const n of el.childNodes) if (n.nodeType === 3) s += n.textContent + ' ';
      return clean(s);
    }

    // Walks the DOM (including open shadow roots) and calls visit(el, ctx)
    // for every rendered element. visit returns false to skip children.
    function walk(root, visit) {
      const visitNode = (el, inText) => {
        if (SKIP.has(el.tagName)) return;
        if (el.checkVisibility && !el.checkVisibility()) return;
        const r = visit(el, inText);
        if (r === false) return;
        const childInText = inText || r === 'text';
        if (el.shadowRoot) for (const c of el.shadowRoot.children) visitNode(c, childInText);
        for (const c of el.children) visitNode(c, childInText);
      };
      visitNode(root, false);
    }

    function header() {
      const se = document.scrollingElement || document.documentElement;
      return [
        `Titre : ${document.title}`,
        `URL : ${location.href}`,
        `Fenêtre : ${innerWidth}×${innerHeight}, défilement ${Math.round(scrollY)}/${Math.max(0, se.scrollHeight - innerHeight)} px`,
      ].join('\n');
    }

    function outline(filter, maxChars, matcher) {
      const lines = [];
      let size = 0;
      let truncated = false;
      const push = (line) => {
        if (truncated) return false;
        if (size + line.length + 1 > maxChars) {
          truncated = true;
          return false;
        }
        lines.push(line);
        size += line.length + 1;
        return true;
      };
      walk(document.body || document.documentElement, (el, inText) => {
        if (truncated) return false;
        const t = el.tagName;
        if (t === 'IFRAME' || t === 'FRAME') {
          if (!matcher && shown(el)) push(`[iframe] ${clip(el.src || el.name || '', 100)} (contenu non lu)`);
          return false;
        }
        if (isInteractive(el)) {
          if (!shown(el)) return;
          const line = describe(el);
          if (!matcher || matcher(line)) push(line);
          // A native select already lists its options; for other controls the
          // children's text is part of the name, only nested controls are listed.
          return t === 'SELECT' ? false : 'text';
        }
        if (filter === 'interactive' && !matcher) return;
        if (/^H[1-6]$/.test(t)) {
          if (!shown(el)) return false;
          const line = `${'#'.repeat(Number(t[1]))} ${clip(clean(el.innerText), 200)}`;
          if (!matcher || matcher(line)) push(line);
          return 'text';
        }
        if (inText) return;
        if (TEXT_TAGS.has(t)) {
          const txt = clean(el.innerText);
          if (txt && shown(el)) {
            const line = clip(txt, 300);
            if (!matcher || matcher(line)) push(line);
          }
          return 'text';
        }
        if (t === 'IMG' && el.alt && shown(el)) {
          const line = `img ${q(clip(clean(el.alt), 120))}`;
          if (!matcher || matcher(line)) push(line);
          return;
        }
        const own = ownText(el);
        if (own && own.length > 1 && shown(el)) {
          const line = clip(own, 300);
          if (!matcher || matcher(line)) push(line);
        }
      });
      if (truncated) lines.push(`… (tronqué à ${maxChars} caractères ; utilisez find pour cibler)`);
      return lines;
    }

    function scrollableAncestor(el) {
      for (let e = el; e && e !== document.body && e !== document.documentElement; e = e.parentElement) {
        const st = getComputedStyle(e);
        if (/(auto|scroll|overlay)/.test(st.overflowY + ' ' + st.overflowX) &&
            (e.scrollHeight > e.clientHeight + 2 || e.scrollWidth > e.clientWidth + 2)) return e;
      }
      return null;
    }

    function largestScrollable() {
      let best = null;
      let bestArea = 0;
      for (const e of document.querySelectorAll('*')) {
        if (e.scrollHeight <= e.clientHeight + 2) continue;
        const st = getComputedStyle(e);
        if (!/(auto|scroll|overlay)/.test(st.overflowY)) continue;
        const r = e.getBoundingClientRect();
        const area = r.width * r.height;
        if (area > bestArea) { best = e; bestArea = area; }
      }
      return best;
    }

    switch (action) {
      case 'info': {
        return {
          title: document.title, url: location.href, vw: innerWidth, vh: innerHeight,
          dpr: devicePixelRatio, scrollY: Math.round(scrollY),
        };
      }

      case 'read': {
        const lines = outline(args.filter === 'interactive' ? 'interactive' : 'all', args.max_chars || 20000);
        return header() + '\n\n' + (lines.length ? lines.join('\n') : '(aucun élément visible)');
      }

      case 'find': {
        const needle = clean(args.query).toLowerCase();
        if (!needle) throw new Error('query vide');
        const found = [];
        outline('all', 200000, (line) => {
          if (found.length >= 25) return false;
          if (line.toLowerCase().includes(needle)) { found.push(line); return true; }
          return false;
        });
        return found.length
          ? `${found.length} résultat(s) pour ${q(args.query)} :\n` + found.join('\n')
          : `Aucun élément ne contient ${q(args.query)}.`;
      }

      case 'text': {
        const max = args.max_chars || 30000;
        const main = document.querySelector('main, article, [role="main"]');
        const src = main && clean(main.innerText).length > 300 ? main : document.body;
        let txt = (src?.innerText || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
        if (txt.length > max) txt = txt.slice(0, max) + `\n… (tronqué à ${max} caractères)`;
        return header() + '\n\n' + txt;
      }

      case 'point': {
        // Scroll the element into view and return the viewport point to click.
        const el = byRef(args.ref);
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        const x = Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 1);
        const y = Math.min(Math.max(r.top + r.height / 2, 1), innerHeight - 1);
        const hit = document.elementFromPoint(x, y);
        const covered = hit && hit !== el && hit.tagName !== 'PILOTE-OVERLAY' && !el.contains(hit) && !hit.contains(el);
        return {
          x, y, label: describe(el),
          covered: covered ? `${hit.tagName.toLowerCase()} ${clip(clean(hit.innerText || ''), 60)}` : null,
        };
      }

      case 'focus': {
        let el = byRef(args.ref);
        const editable = (e) => e.tagName === 'INPUT' || e.tagName === 'TEXTAREA' || e.isContentEditable;
        if (!editable(el)) {
          const inner = el.querySelector('input:not([type=hidden]), textarea, [contenteditable=""], [contenteditable="true"]');
          if (inner) el = inner;
        }
        if (kindOf(el) === 'secret' && !args.allowSecret) {
          return { label: describe(el), editable: true, secret: true, focused: false, x: 0, y: 0 };
        }
        // A saved password only goes into a password field.
        if (args.passwordOnly && !(el.tagName === 'INPUT' && el.type === 'password')) {
          return { label: describe(el), editable: false, notPassword: true, focused: false, x: 0, y: 0 };
        }
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        el.focus();
        // A value from the secure box: never shown back to the model.
        if (args.allowSecret) S.secretEls.add(el);
        if (args.clear) {
          if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
            el.select();
          } else if (el.isContentEditable) {
            const range = document.createRange();
            range.selectNodeContents(el);
            const sel = getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
        const r = el.getBoundingClientRect();
        return {
          label: describe(el), editable: editable(el), secret: kindOf(el) === 'secret',
          focused: document.activeElement === el || el.contains(document.activeElement),
          x: Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 1),
          y: Math.min(Math.max(r.top + r.height / 2, 1), innerHeight - 1),
        };
      }

      case 'select': {
        const el = byRef(args.ref);
        if (el.tagName !== 'SELECT') {
          throw new Error(`${args.ref} n'est pas un <select> natif : ouvrez-le avec click puis cliquez l'option.`);
        }
        const want = clean(args.value).toLowerCase();
        const opts = [...el.options];
        const opt = opts.find((o) => o.value === args.value) ||
          opts.find((o) => clean(o.text).toLowerCase() === want) ||
          opts.find((o) => clean(o.text).toLowerCase().includes(want));
        if (!opt) throw new Error(`Option ${q(args.value)} introuvable. Options : ${opts.map((o) => clean(o.text)).join(' | ')}`);
        el.focus();
        el.value = opt.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return `Option choisie : ${q(clean(opt.text))}`;
      }

      case 'scroll': {
        const amount = Number(args.amount) || 600;
        const dx = args.direction === 'left' ? -amount : args.direction === 'right' ? amount : 0;
        const dy = args.direction === 'up' ? -amount : args.direction === 'down' ? amount : 0;
        let target = null;
        if (args.ref) target = scrollableAncestor(byRef(args.ref));
        const se = document.scrollingElement || document.documentElement;
        if (!target && se.scrollHeight <= innerHeight + 2 && se.scrollWidth <= innerWidth + 2) target = largestScrollable();
        if (target) {
          target.scrollBy({ left: dx, top: dy, behavior: 'instant' });
          return `Zone défilée : ${Math.round(target.scrollTop)}/${target.scrollHeight - target.clientHeight} px`;
        }
        window.scrollBy({ left: dx, top: dy, behavior: 'instant' });
        return `Page défilée : ${Math.round(scrollY)}/${Math.max(0, se.scrollHeight - innerHeight)} px`;
      }

      case 'label': {
        return describe(byRef(args.ref));
      }

      case 'reveal': {
        // The answer: scroll to it and highlight it (show_answer).
        let range = null;
        let el = null;
        if (args.ref) {
          el = byRef(args.ref);
          range = document.createRange();
          range.selectNodeContents(el);
        } else {
          const words = clean(args.text).split(' ').filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
          if (!words.length) return { __error: 'Donnez le ref de l’élément ou une courte citation exacte du texte.' };
          const nodes = [];
          let all = '';
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
            acceptNode: (n) => (n.parentElement && !n.parentElement.closest('script,style,noscript,template,pilote-overlay')
              ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
          });
          for (let n; (n = walker.nextNode());) { nodes.push([n, all.length]); all += n.data; }
          const at = (i) => {
            let k = nodes.length - 1;
            while (k > 0 && nodes[k][1] > i) k--;
            return [nodes[k][0], Math.min(i - nodes[k][1], nodes[k][0].data.length)];
          };
          const re = new RegExp(words.join('\\s*'), 'gi');
          let first = null;
          for (let m; (m = re.exec(all));) {
            if (!m[0]) break;
            const r = document.createRange();
            r.setStart(...at(m.index));
            r.setEnd(...at(m.index + m[0].length));
            first ||= r;
            const box = r.getBoundingClientRect();
            if (box.width || box.height) { range = r; break; } // a visible one
          }
          range ||= first;
          if (!range) return { __error: `Le texte ${q(clip(clean(args.text), 80))} n'est pas dans la page : donnez une citation exacte et courte, ou le ref de l'élément.` };
          const c = range.commonAncestorContainer;
          el = c.nodeType === 1 ? c : c.parentElement;
        }
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        let box = range.getBoundingClientRect();
        if (box.height && (box.top < 0 || box.bottom > innerHeight)) {
          scrollBy({ top: box.top - innerHeight / 3, behavior: 'instant' });
          box = range.getBoundingClientRect();
        }
        // Highlighted until the user clicks, or for 20 s.
        if (window.CSS && CSS.highlights && window.Highlight) {
          if (!document.getElementById('pilote-answer-style')) {
            const st = document.createElement('style');
            st.id = 'pilote-answer-style';
            st.textContent = '::highlight(pilote-answer) { background-color: #fde047; color: #111; }';
            (document.head || document.documentElement).append(st);
          }
          CSS.highlights.set('pilote-answer', new Highlight(range));
          const off = () => { CSS.highlights.delete('pilote-answer'); removeEventListener('pointerdown', off, true); };
          addEventListener('pointerdown', off, true);
          setTimeout(off, 20000);
        }
        // A ring that pulses twice, to catch the eye.
        if (box.width || box.height) {
          document.getElementById('pilote-answer-ring')?.remove();
          const ring = document.createElement('div');
          ring.id = 'pilote-answer-ring';
          ring.setAttribute('aria-hidden', 'true');
          Object.assign(ring.style, {
            position: 'absolute', left: `${box.left + scrollX - 6}px`, top: `${box.top + scrollY - 4}px`,
            width: `${box.width + 12}px`, height: `${box.height + 8}px`, border: '3px solid #2340e6', borderRadius: '8px',
            pointerEvents: 'none', zIndex: 2147483646, boxSizing: 'border-box',
          });
          document.documentElement.append(ring);
          ring.animate([{ opacity: 0, transform: 'scale(1.15)' }, { opacity: 1, transform: 'scale(1)' }, { opacity: .35, transform: 'scale(1)' }, { opacity: 1, transform: 'scale(1)' }],
            { duration: 1400, easing: 'ease-out' });
          setTimeout(() => ring.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 600 }).finished.then(() => ring.remove()), 5000);
        }
        return { label: describe(el), text: clip(clean(range.toString()), 120) };
      }

      case 'locate': {
        // Where an element is now, without scrolling (drag target).
        const el = byRef(args.ref);
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, label: describe(el) };
      }

      case 'href': {
        // The address behind a link, image or media element (download_file).
        const el = byRef(args.ref);
        const a = el.closest('a[href]') || el.querySelector?.('a[href]');
        const url = a ? a.href : el.currentSrc || el.src || el.getAttribute('data-href') || '';
        if (!url || url.startsWith('javascript:')) return { __error: `${describe(el)} n'a pas d'adresse de fichier : cliquez dessus pour lancer le téléchargement.` };
        return { url, name: (a && a.getAttribute('download')) || '', label: describe(el) };
      }

      case 'mark': {
        // A temporary attribute, so the debugger can find this element.
        const el = byRef(args.ref);
        const input = el.matches('input[type=file]') ? el : el.querySelector('input[type=file]') || (el.closest('label')?.control?.type === 'file' ? el.closest('label').control : null);
        if (!input) return { file: false, label: describe(el) };
        input.setAttribute('data-pilote-upload', args.token);
        return { file: true, multiple: input.multiple, label: describe(input) };
      }

      case 'unmark': {
        document.querySelector(`[data-pilote-upload="${CSS.escape(args.token)}"]`)?.removeAttribute('data-pilote-upload');
        return true;
      }

      case 'set_files':
      case 'drop_files': {
        const el = byRef(args.ref);
        const dt = new DataTransfer();
        for (const f of args.files) {
          const bin = atob(f.b64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          dt.items.add(new File([bytes], f.name, { type: f.mime || 'application/octet-stream' }));
        }
        const input = el.matches('input[type=file]') ? el : el.querySelector('input[type=file]') || (el.closest('label')?.control?.type === 'file' ? el.closest('label').control : null);
        if (input && action === 'set_files') {
          if (!input.multiple && args.files.length > 1) return { __error: `${describe(input)} n'accepte qu'un fichier.` };
          input.files = dt.files;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          return `Fichier(s) déposé(s) dans ${describe(input)} : ${args.files.map((f) => f.name).join(', ')}`;
        }
        // A drop zone: the drag-and-drop events a user's drop would send.
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        for (const type of ['dragenter', 'dragover', 'drop']) {
          el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
        }
        return `Fichier(s) lâché(s) sur ${describe(el)} : ${args.files.map((f) => f.name).join(', ')}`;
      }

      case 'field': {
        const el = controlOf(byRef(args.ref));
        const kind = kindOf(el);
        const p = centerOf(el);
        let value = '';
        if (kind === 'select') value = clean(el.selectedOptions?.[0]?.text || '');
        else if (kind === 'text' || kind === 'value') value = el.isContentEditable ? clean(el.innerText) : String(el.value ?? '');
        return {
          kind, label: describe(el), x: p.x, y: p.y,
          checked: kind === 'check' ? isChecked(el) : undefined,
          value: kind === 'secret' || S.secretEls.has(el) ? '' : clip(value, 200),
          options: kind === 'select' ? [...el.options].map((o) => clean(o.text)).slice(0, 30) : undefined,
        };
      }

      case 'set_value': {
        // Inputs whose typing depends on the locale (date, time, color, range):
        // set the value the way frameworks expect, then announce it.
        const el = controlOf(byRef(args.ref));
        const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
        el.focus();
        if (desc && desc.set) desc.set.call(el, String(args.value));
        else el.value = String(args.value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        if (String(el.value) !== String(args.value)) {
          throw new Error(`valeur refusée par ${describe(el)} (format attendu ? ex. date AAAA-MM-JJ, heure HH:MM) ; valeur actuelle ${q(el.value)}`);
        }
        return `${describe(el)} = ${q(el.value)}`;
      }

      case 'set_checked': {
        const el = controlOf(byRef(args.ref));
        const want = !!args.checked;
        if (isChecked(el) !== want) {
          const isRadio = el.getAttribute('type') === 'radio' || el.getAttribute('role') === 'radio';
          if (isRadio && !want) throw new Error(`on ne décoche pas un bouton radio : choisissez-en un autre (${describe(el)})`);
          el.click();
        }
        if (isChecked(el) !== want) throw new Error(`${describe(el)} n'a pas changé d'état : essayez click sur son libellé`);
        return `${describe(el)} : ${want ? 'coché' : 'décoché'}`;
      }

      case 'has_text': {
        return (document.body?.innerText || '').toLowerCase().includes(String(args.text).toLowerCase());
      }

      default:
        throw new Error(`action inconnue : ${action}`);
    }
  }
}
