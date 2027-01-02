// Every JavaScript snippet bowser injects into the page. Builders take user
// input (selectors, keys, values) and embed it with JSON.stringify, which is
// what keeps a selector with quotes from breaking out of the string. This
// file imports nothing from src/ and is the only one allowed to build an
// IIFE string (tests/layers.test.ts).

// cssPath(el): a unique id, else an nth-of-type chain from <html>. The
// selector an action on a ref uses, computed in the live page by
// resolveRefScript; a ref saves none. Chains and sibling indexes are memoized
// per evaluation. Plain JavaScript under String.raw: no backticks, no
// dollar-brace.
const CSS_PATH = String.raw`
  const chains = new Map();
  const nthIndex = new Map();
  function nthOfType(el) {
    if (!nthIndex.has(el)) {
      const counts = {};
      for (const c of el.parentElement.children) {
        counts[c.tagName] = (counts[c.tagName] || 0) + 1;
        nthIndex.set(c, counts[c.tagName]);
      }
    }
    return nthIndex.get(el);
  }
  function chain(el) {
    let s = chains.get(el);
    if (s === undefined) {
      const parent = el.parentElement;
      s = el.tagName.toLowerCase() + ':nth-of-type(' + nthOfType(el) + ')';
      if (parent !== document.documentElement) s = chain(parent) + ' > ' + s;
      chains.set(el, s);
    }
    return s;
  }
  function cssPath(el) {
    if (el.id && /^[A-Za-z][\w-]*$/.test(el.id)) {
      const byId = document.querySelectorAll('#' + el.id);
      if (byId.length === 1) return '#' + el.id;
    }
    return 'html > ' + chain(el);
  }`;

/** An expression for the element `selector` names, a cssPath or the user's own. WebKit matches a cssPath chain in time quadratic in the
 *  siblings, so a chain is walked child by child; what the walk does not take or find goes to querySelector. */
export function find(selector: string): string {
  return String.raw`((selector) => {
  let el = selector.startsWith('html > ') ? document.documentElement : null;
  for (const step of el ? selector.slice(7).split(' > ') : []) {
    const m = /^([a-z][a-z0-9-]*):nth-of-type\((\d+)\)$/.exec(step);
    const seen = {};
    let c = m && el.firstElementChild;
    while (c && !(c.tagName.toLowerCase() === m[1] && (seen[c.tagName] = (seen[c.tagName] || 0) + 1) === Number(m[2]))) c = c.nextElementSibling;
    if (!c) return document.querySelector(selector);
    el = c;
  }
  return el ?? document.querySelector(selector);
})(${JSON.stringify(selector)})`;
}

// The rule behind the snapshot's [disabled], inlined into ROLE_NAME so
// `click`/`check`/`uncheck` refuse exactly what the snapshot marks (spec F20): a natively disabled control (a disabled
// <fieldset> included, except in its first legend), or aria-disabled="true"
// on the element or an ancestor, for the roles that take it. Plain
// JavaScript under String.raw.
const DISABLED = String.raw`
  const DISABLED_ROLES = ['application', 'button', 'composite', 'gridcell', 'group', 'input', 'link', 'menuitem',
    'scrollbar', 'separator', 'tab', 'checkbox', 'columnheader', 'combobox', 'grid', 'listbox', 'menu', 'menubar',
    'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'radiogroup', 'row', 'rowheader', 'searchbox', 'select',
    'slider', 'spinbutton', 'switch', 'tablist', 'textbox', 'toolbar', 'tree', 'treegrid', 'treeitem'];
  const inDisabledFieldset = (el) => {
    const fs = el.closest('fieldset[disabled]');
    if (!fs) return false;
    const legend = fs.querySelector(':scope > legend');
    return !legend || !legend.contains(el);
  };
  const nativelyDisabled = (el) => ['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION', 'OPTGROUP'].includes(tagOf(el)) &&
    (el.hasAttribute('disabled') || (tagOf(el) === 'OPTION' && !!el.closest('optgroup[disabled]')) || inDisabledFieldset(el));
  function ariaDisabled(el, ancestor) {
    if (!el) return false;
    if (!ancestor && nativelyDisabled(el)) return true;
    if (ancestor || DISABLED_ROLES.includes(ariaRole(el) || '')) {
      const a = (el.getAttribute('aria-disabled') || '').toLowerCase();
      if (a === 'true') return true;
      if (a === 'false') return false;
      return ariaDisabled(el.parentElement, true);
    }
    return false;
  }
  const isDisabled = (el, role) => DISABLED_ROLES.includes(role) && ariaDisabled(el, false);`;

// The walker's roles, visibility and accessible names (with DISABLED),
// shared by SNAPSHOT_SCRIPT and resolveRefScript: an action checks a ref
// against the role and name the snapshot gave it, by the same rules.
// Plain JavaScript under String.raw.
const ROLE_NAME = String.raw`
  const styleCache = new Map();
  const styleOf = (el) => {
    let s = styleCache.get(el);
    if (!s) { s = getComputedStyle(el); styleCache.set(el, s); }
    return s;
  };
  const norm = (s) => s.replace(/[​­]/g, '').trim().replace(/\s+/g, ' ');
  const tagOf = (el) => el.tagName.toUpperCase();
  // A password field's value never leaves the page: no value child, no saved
  // ref value, no part of any accessible name. Deliberately unlike playwright-cli.
  const isPassword = (el) => tagOf(el) === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'password';
  // The walker's only read of an element's value (tests/page-scripts.test.ts).
  const valueOf = (el) => isPassword(el) ? '' : el.value;

  // ---- roles (html-aam implicit roles, as Playwright computes them) ----
  const VALID_ROLES = new Set(('alert alertdialog application article banner blockquote button caption cell checkbox code ' +
    'columnheader combobox complementary contentinfo definition deletion dialog directory document emphasis feed figure ' +
    'form generic grid gridcell group heading img insertion link list listbox listitem log main mark marquee math meter ' +
    'menu menubar menuitem menuitemcheckbox menuitemradio navigation none note option paragraph presentation progressbar ' +
    'radio radiogroup region row rowgroup rowheader scrollbar search searchbox separator slider spinbutton status strong ' +
    'subscript superscript switch tab table tablist tabpanel term textbox time timer toolbar tooltip tree treegrid treeitem').split(' '));
  const TAG_ROLES = {
    ARTICLE: 'article', ASIDE: 'complementary', BLOCKQUOTE: 'blockquote', BUTTON: 'button', CAPTION: 'caption',
    CODE: 'code', DATALIST: 'listbox', DD: 'definition', DEL: 'deletion', DETAILS: 'group', DFN: 'term',
    DIALOG: 'dialog', DT: 'term', EM: 'emphasis', FIELDSET: 'group', FIGURE: 'figure', H1: 'heading', H2: 'heading',
    H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading', HR: 'separator', HTML: 'document', INS: 'insertion',
    LI: 'listitem', MAIN: 'main', MARK: 'mark', MATH: 'math', MENU: 'list', METER: 'meter', NAV: 'navigation',
    OL: 'list', OPTGROUP: 'group', OPTION: 'option', OUTPUT: 'status', P: 'paragraph', PROGRESS: 'progressbar',
    SEARCH: 'search', STRONG: 'strong', SUB: 'subscript', SUP: 'superscript', SVG: 'img', TABLE: 'table',
    TBODY: 'rowgroup', TEXTAREA: 'textbox', TFOOT: 'rowgroup', THEAD: 'rowgroup', TIME: 'time', TR: 'row', UL: 'list',
  };
  const INPUT_ROLES = { button: 'button', checkbox: 'checkbox', file: 'button', image: 'button', number: 'spinbutton',
    radio: 'radio', range: 'slider', reset: 'button', submit: 'button' };
  const LANDMARK_BLOCKERS = 'article:not([role]), aside:not([role]), main:not([role]), nav:not([role]), ' +
    'section:not([role]), [role=article], [role=complementary], [role=main], [role=navigation], [role=region]';
  const GLOBAL_ARIA = ['aria-atomic', 'aria-busy', 'aria-controls', 'aria-current', 'aria-describedby', 'aria-details',
    'aria-dropeffect', 'aria-flowto', 'aria-grabbed', 'aria-hidden', 'aria-keyshortcuts', 'aria-label',
    'aria-labelledby', 'aria-live', 'aria-owns', 'aria-relevant', 'aria-roledescription'];
  const NO_NAME_ROLES = ['caption', 'code', 'definition', 'deletion', 'emphasis', 'generic', 'insertion', 'mark',
    'paragraph', 'presentation', 'strong', 'subscript', 'suggestion', 'superscript', 'term', 'time'];
  const PRESENTATION_PARENTS = { DD: ['DL', 'DIV'], DIV: ['DL'], DT: ['DL', 'DIV'], LI: ['OL', 'UL'], TBODY: ['TABLE'],
    TD: ['TR'], TFOOT: ['TABLE'], TH: ['TR'], THEAD: ['TABLE'], TR: ['THEAD', 'TBODY', 'TFOOT', 'TABLE'] };

  const hasLabel = (el) => el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby');
  const hasTabIndex = (el) => !Number.isNaN(Number(String(el.getAttribute('tabindex'))));
  const hasGlobalAria = (el, role) => GLOBAL_ARIA.some((a) => el.hasAttribute(a) &&
    !((a === 'aria-label' || a === 'aria-labelledby') && ['caption', 'code', 'deletion', 'emphasis', 'generic',
      'insertion', 'paragraph', 'presentation', 'strong', 'subscript', 'superscript'].includes(role)) &&
    !(a === 'aria-roledescription' && role === 'generic'));
  ${DISABLED}
  const focusable = (el) => {
    if (nativelyDisabled(el)) return false;
    const t = tagOf(el);
    if (['BUTTON', 'DETAILS', 'SELECT', 'TEXTAREA'].includes(t)) return true;
    if (t === 'A' || t === 'AREA') return el.hasAttribute('href') || hasTabIndex(el);
    if (t === 'INPUT') return !el.hidden || hasTabIndex(el);
    return hasTabIndex(el);
  };
  const explicitRole = (el) => (el.getAttribute('role') || '').split(' ').map((r) => r.trim()).find((r) => VALID_ROLES.has(r)) || null;

  function tagRole(el) {
    const t = tagOf(el);
    if (TAG_ROLES[t]) return TAG_ROLES[t];
    switch (t) {
      case 'A': case 'AREA': return el.hasAttribute('href') ? 'link' : null;
      case 'FOOTER': return el.closest(LANDMARK_BLOCKERS) ? null : 'contentinfo';
      case 'HEADER': return el.closest(LANDMARK_BLOCKERS) ? null : 'banner';
      case 'FORM': return hasLabel(el) ? 'form' : null;
      case 'SECTION': return hasLabel(el) ? 'region' : null;
      case 'SELECT': return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
      case 'IMG':
        return el.getAttribute('alt') === '' && !el.getAttribute('title') && !hasGlobalAria(el) && !hasTabIndex(el)
          ? 'presentation' : 'img';
      case 'INPUT': {
        const type = el.type.toLowerCase();
        if (type === 'search') return el.hasAttribute('list') ? 'combobox' : 'searchbox';
        if (['email', 'tel', 'text', 'url', ''].includes(type)) {
          return el.list && tagOf(el.list) === 'DATALIST' ? 'combobox' : 'textbox';
        }
        if (type === 'hidden') return null;
        return INPUT_ROLES[type] || 'textbox';
      }
      case 'TD': {
        const table = el.closest('table');
        const r = table ? explicitRole(table) : null;
        return r === 'grid' || r === 'treegrid' ? 'gridcell' : 'cell';
      }
      case 'TH': {
        const scope = el.getAttribute('scope');
        if (scope === 'col' || scope === 'colgroup') return 'columnheader';
        if (scope === 'row' || scope === 'rowgroup') return 'rowheader';
        const next = el.nextElementSibling, prev = el.previousElementSibling;
        if (!next && !prev) {
          const row = el.parentElement && tagOf(el.parentElement) === 'TR' ? el.parentElement : null;
          const table = row && row.closest('table');
          return table && table.rows.length <= 1 ? null : 'columnheader';
        }
        const isTh = (x) => !!x && tagOf(x) === 'TH';
        const isData = (x) => !!x && tagOf(x) === 'TD' && !!((x.textContent || '').trim() || x.children.length);
        if (isTh(next) && isTh(prev)) return 'columnheader';
        return isData(next) || isData(prev) ? 'rowheader' : 'columnheader';
      }
    }
    return null;
  }
  function implicitRole(el) {
    const role = tagRole(el) ||
      (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable) ? 'textbox' : null);
    if (!role) return null;
    // A list item or table part under role=none/presentation inherits it.
    for (let a = el; a; a = a.parentElement) {
      const parent = a.parentElement;
      const parents = PRESENTATION_PARENTS[tagOf(a)];
      if (!parents || !parent || !parents.includes(tagOf(parent))) break;
      const pr = explicitRole(parent);
      if ((pr === 'none' || pr === 'presentation') && !hasGlobalAria(parent, pr) && !focusable(parent)) return pr;
    }
    return role;
  }
  const roleCache = new Map();
  function ariaRole(el) {
    if (roleCache.has(el)) return roleCache.get(el);
    let role = explicitRole(el);
    if (!role) role = implicitRole(el);
    else if (role === 'none' || role === 'presentation') {
      const im = implicitRole(el);
      if (hasGlobalAria(el, im) || focusable(el)) role = im;
    }
    roleCache.set(el, role);
    return role;
  }

  // ---- visibility ----
  const IGNORED_TAGS = ['STYLE', 'SCRIPT', 'NOSCRIPT', 'TEMPLATE'];
  // Not rendered or hidden from the accessibility tree, with the whole subtree.
  const hiddenSubtree = (el) => IGNORED_TAGS.includes(tagOf(el)) || styleOf(el).display === 'none' ||
    (el.getAttribute('aria-hidden') || '').toLowerCase() === 'true';
  // Hidden itself, though a descendant may be visible again (visibility).
  function styleHidden(el) {
    const ds = el.closest('details,summary');
    if (ds && ds !== el && tagOf(ds) === 'DETAILS' && !ds.open) return true;
    if (tagOf(el) === 'OPTION' && el.closest('select')) return false;
    return styleOf(el).visibility !== 'visible';
  }
  const textVisible = (node) => {
    const range = document.createRange();
    range.selectNode(node);
    const r = range.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  function box(el) {
    const s = styleOf(el);
    const cursor = s.cursor;
    if (s.display === 'contents') {
      for (let c = el.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 1 && box(c).visible) return { visible: true, inline: false, cursor };
        if (c.nodeType === 3 && textVisible(c)) return { visible: true, inline: true, cursor };
      }
      return { visible: false, inline: false, cursor };
    }
    if (styleHidden(el)) return { visible: false, inline: false, cursor };
    const r = el.getBoundingClientRect();
    return { visible: r.width > 0 && r.height > 0, inline: s.display === 'inline', cursor };
  }

  // ---- CSS generated content ----
  function cssContent(el, pseudo) {
    const s = getComputedStyle(el, pseudo);
    const c = s && s.content;
    if (!c || c === 'none' || c === 'normal' || s.display === 'none' || s.visibility === 'hidden') return '';
    const tokens = c.match(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|attr\(\s*[\w-]+\s*\)|\/|[^\s"'\/]+/g) || [];
    const slash = tokens.indexOf('/');
    let text = '';
    for (const t of slash >= 0 ? tokens.slice(slash + 1) : tokens) {
      if (t[0] === '"' || t[0] === "'") text += t.slice(1, -1).replace(/\\(.)/g, '$1');
      else if (t.startsWith('attr(')) text += el.getAttribute(t.slice(5, -1).trim()) || '';
      else return '';
    }
    return (s.display || 'inline') !== 'inline' ? ' ' + text + ' ' : text;
  }

  // ---- accessible name (accname, as Playwright's getElementAccessibleName) ----
  const CONTENT_ROLES = ['button', 'cell', 'checkbox', 'columnheader', 'gridcell', 'heading', 'link', 'menuitem',
    'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'row', 'rowheader', 'switch', 'tab', 'tooltip', 'treeitem'];
  const DESCENDANT_CONTENT_ROLES = ['', 'caption', 'code', 'contentinfo', 'definition', 'deletion', 'emphasis',
    'insertion', 'list', 'listitem', 'mark', 'none', 'paragraph', 'presentation', 'region', 'row', 'rowgroup',
    'section', 'strong', 'subscript', 'superscript', 'table', 'term', 'time'];
  const nameHidden = (el) => hiddenSubtree(el) || styleHidden(el);
  // Inside a root that is hidden now (o.hiddenRoot), styleHidden without what
  // the root's own hiding causes: a closed <details> around it, the
  // visibility its descendants inherit. With declared, every descendant's
  // visibility counts as its own: computed styles cannot tell the two apart.
  function hiddenUnder(el, root, declared) {
    if (hiddenSubtree(el)) return true;
    const ds = el.closest('details,summary');
    if (ds && ds !== el && ds !== root && root.contains(ds) && tagOf(ds) === 'DETAILS' && !ds.open) return true;
    if (tagOf(el) === 'OPTION' && el.closest('select')) return false;
    return styleOf(el).visibility !== 'visible' && (declared || styleOf(root).visibility === 'visible');
  }
  const idRefs = (el, attr) => {
    const ids = (el.getAttribute(attr) || '').split(' ').filter(Boolean);
    const out = [];
    for (const id of ids) {
      const found = document.getElementById(id);
      if (found && !out.includes(found)) out.push(found);
    }
    return out.length ? out : null;
  };
  // el.labels searches the whole document on every read, so a page of n controls paid n searches.
  let labelMap;
  const labelsOf = (el) => {
    if (!labelMap) {
      labelMap = new Map();
      for (const l of document.querySelectorAll('label')) {
        const c = l.control;
        if (labelMap.has(c)) labelMap.get(c).push(l);
        else if (c) labelMap.set(c, [l]);
      }
    }
    return labelMap.get(el) || [];
  };
  const fromLabels = (labels, o) => labels
    .map((l) => textAlt(l, { visited: o.visited, embedded: true, hiddenOk: nameHidden(l) }))
    .filter(Boolean).join(' ');
  const firstChildTagged = (el, tag) => {
    for (let c = el.firstElementChild; c; c = c.nextElementSibling) if (tagOf(c) === tag) return c;
    return null;
  };

  // o: { visited: Set, mode: 'self' | 'descendant' | undefined, embedded: bool, labelledBy: bool, hiddenOk: bool, hiddenRoot: Element, hiddenDeclared: bool }
  function textAlt(el, o) {
    if (o.visited.has(el)) return '';
    const child = Object.assign({}, o, { mode: o.mode === 'self' ? 'descendant' : o.mode });
    if (!o.hiddenOk && (o.hiddenRoot ? el !== o.hiddenRoot && hiddenUnder(el, o.hiddenRoot, o.hiddenDeclared) : nameHidden(el))) {
      o.visited.add(el);
      return '';
    }
    const labelledBy = el.hasAttribute('aria-labelledby') ? idRefs(el, 'aria-labelledby') : null;
    if (!o.labelledBy && labelledBy) {
      const s = labelledBy.map((r) => textAlt(r, { visited: o.visited, embedded: true, labelledBy: true, hiddenOk: nameHidden(r) })).join(' ');
      if (s) return s;
    }
    const role = ariaRole(el) || '';
    const tag = tagOf(el);
    if (o.embedded || o.mode === 'descendant') {
      if (role === 'textbox') {
        o.visited.add(el);
        return tag === 'INPUT' || tag === 'TEXTAREA' ? valueOf(el) : (el.textContent || '');
      }
      if (role === 'combobox' || role === 'listbox') {
        o.visited.add(el);
        if (tag === 'SELECT') {
          let selected = [...el.selectedOptions];
          if (!selected.length && el.options.length) selected = [el.options[0]];
          return selected.map((x) => textAlt(x, child)).join(' ');
        }
        return tag === 'INPUT' ? valueOf(el) : '';
      }
      if (['progressbar', 'scrollbar', 'slider', 'spinbutton', 'meter'].includes(role)) {
        o.visited.add(el);
        const v = el.getAttribute('aria-valuetext');
        if (v !== null) return v;
        const n = el.getAttribute('aria-valuenow');
        return n !== null ? n : (isPassword(el) ? '' : (el.getAttribute('value') || ''));
      }
      if (role === 'menu') { o.visited.add(el); return ''; }
    }
    const ariaLabel = el.getAttribute('aria-label') || '';
    if (ariaLabel.trim()) { o.visited.add(el); return ariaLabel; }
    if (role !== 'presentation' && role !== 'none') {
      if (tag === 'INPUT' && ['button', 'submit', 'reset'].includes(el.type)) {
        o.visited.add(el);
        const v = valueOf(el) || '';
        if (v.trim()) return v;
        if (el.type === 'submit') return 'Submit';
        if (el.type === 'reset') return 'Reset';
        return el.getAttribute('title') || '';
      }
      if (tag === 'INPUT' && (el.type === 'file' || el.type === 'image')) {
        o.visited.add(el);
        if (labelsOf(el).length && !o.labelledBy) return fromLabels(labelsOf(el), o);
        if (el.type === 'file') return 'Choose File';
        return (el.getAttribute('alt') || '').trim() ? el.getAttribute('alt') :
          (el.getAttribute('title') || '').trim() ? el.getAttribute('title') : 'Submit';
      }
      if (!labelledBy && (tag === 'BUTTON' || tag === 'OUTPUT')) {
        o.visited.add(el);
        if (labelsOf(el).length) return fromLabels(labelsOf(el), o);
        if (tag === 'OUTPUT') return el.getAttribute('title') || '';
      }
      if (!labelledBy && (tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'INPUT')) {
        o.visited.add(el);
        if (labelsOf(el).length) return fromLabels(labelsOf(el), o);
        const usePlaceholder = (tag === 'INPUT' && ['text', 'password', 'search', 'tel', 'email', 'url'].includes(el.type)) || tag === 'TEXTAREA';
        const title = el.getAttribute('title') || '';
        return !usePlaceholder || title ? title : (el.getAttribute('placeholder') || '');
      }
      const caption = !labelledBy && tag === 'FIELDSET' ? 'LEGEND' : !labelledBy && tag === 'FIGURE' ? 'FIGCAPTION' : tag === 'TABLE' ? 'CAPTION' : '';
      if (caption) {
        o.visited.add(el);
        const c = firstChildTagged(el, caption);
        if (c) return textAlt(c, Object.assign({}, child, { embedded: true, hiddenOk: nameHidden(c) }));
        if (tag === 'TABLE') { if (el.getAttribute('summary')) return el.getAttribute('summary'); }
        else return el.getAttribute('title') || '';
      }
      if (tag === 'IMG' || tag === 'AREA') {
        o.visited.add(el);
        const alt = el.getAttribute('alt') || '';
        return alt.trim() ? alt : (el.getAttribute('title') || '');
      }
      // An <svg>, or an element inside one, is named by its first child SVG
      // <title>, read like an aria-labelledby target (playwright's rule).
      if (tag === 'SVG' || el.ownerSVGElement) {
        o.visited.add(el);
        for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
          if (tagOf(c) === 'TITLE' && c.ownerSVGElement) {
            return textAlt(c, Object.assign({}, child, { embedded: true, labelledBy: true, hiddenOk: nameHidden(c) }));
          }
        }
      }
    }
    const summary = tag === 'SUMMARY' && role !== 'presentation' && role !== 'none';
    if (CONTENT_ROLES.includes(role) || (o.mode === 'descendant' && DESCENDANT_CONTENT_ROLES.includes(role)) || summary || o.embedded) {
      o.visited.add(el);
      const s = innerText(el, child);
      if (o.mode === 'self' ? s.trim() : s) return s;
    }
    o.visited.add(el);
    if (role !== 'presentation' && role !== 'none' || tag === 'IFRAME') {
      const title = el.getAttribute('title') || '';
      if (title.trim()) return title;
    }
    return '';
  }
  function innerText(el, o) {
    const parts = [cssContent(el, '::before')];
    for (let c = el.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 1) {
        const t = textAlt(c, o);
        parts.push((styleOf(c).display || 'inline') !== 'inline' || c.nodeName === 'BR' ? ' ' + t + ' ' : t);
      } else if (c.nodeType === 3) {
        parts.push(c.textContent || '');
      }
    }
    parts.push(cssContent(el, '::after'));
    return parts.join('');
  }
  function nameOf(el, hiddenRoot, hiddenDeclared) {
    if (NO_NAME_ROLES.includes(ariaRole(el) || '')) return '';
    const name = norm(textAlt(el, { visited: new Set(), mode: 'self', hiddenRoot, hiddenDeclared }));
    return name.length > 900 ? '' : name;
  }`;

// The snapshot walker, serialized into the page. It builds the aria tree from
// document.body the way playwright-cli 0.1.x does (its injected script's
// generateAriaTree, trimmed to what bowser prints: no iframes' contents, no
// shadow DOM, no aria-owns) and returns SnapshotResult (src/snapshot.ts).
// Written with String.raw, so backslashes below are plain JavaScript; the
// only things this text may not contain are backticks and dollar-brace,
// apart from the interpolation of ROLE_NAME.
//
// Refs: every visible node that receives pointer events gets `e<N>`, in DOM
// pre-order. The element -> {ref, role, name} map, the reverse ref ->
// WeakRef(element) map and the counter live on window, so a ref survives
// between snapshots of one document while the element's role and name are
// unchanged, and a new document starts at e1. The store's random `doc` id
// is saved with the refs, so they resolve in no other document (#105), even
// one that numbers its own refs the same. An action resolves the ref through
// the reverse map (resolveRefScript) and uses a path computed at that moment.
export const SNAPSHOT_SCRIPT = String.raw`(() => {
  const KEY = Symbol.for('bowser.aria-refs');
  const store = window[KEY] || (window[KEY] = { refs: new WeakMap(), byRef: new Map(), last: 0, doc: Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('') });
  // Forget refs whose element is gone, so byRef does not grow with every re-render.
  for (const [ref, w] of store.byRef) if (!w.deref()?.isConnected) store.byRef.delete(ref);

  ${ROLE_NAME}

  // ---- state attributes ----
  const CHECKED_ROLES = ['checkbox', 'menuitemcheckbox', 'option', 'radio', 'switch', 'menuitemradio', 'treeitem'];
  const EXPANDED_ROLES = ['application', 'button', 'checkbox', 'combobox', 'gridcell', 'link', 'listbox', 'menuitem',
    'row', 'rowheader', 'tab', 'treeitem', 'columnheader', 'menuitemcheckbox', 'menuitemradio', 'switch'];
  const LEVEL_ROLES = ['heading', 'listitem', 'row', 'treeitem'];
  const SELECTED_ROLES = ['cell', 'gridcell', 'option', 'row', 'tab', 'rowheader', 'columnheader', 'treeitem'];
  const HEADING_LEVELS = { H1: 1, H2: 2, H3: 3, H4: 4, H5: 5, H6: 6 };

  function addState(n, el) {
    const role = n.role, tag = tagOf(el);
    if (CHECKED_ROLES.includes(role)) {
      let c = false;
      if (tag === 'INPUT' && el.indeterminate) c = 'mixed';
      else if (tag === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) c = el.checked;
      else c = el.getAttribute('aria-checked') === 'true' ? true : el.getAttribute('aria-checked') === 'mixed' ? 'mixed' : false;
      if (c) n.checked = c;
    }
    if (isDisabled(el, role)) n.disabled = true;
    if ((EXPANDED_ROLES.includes(role) && el.getAttribute('aria-expanded') === 'true') ||
      (tag === 'SUMMARY' && el.parentElement && tagOf(el.parentElement) === 'DETAILS' && el.parentElement.open)) n.expanded = true;
    if (el === document.activeElement) n.active = true;
    let level = HEADING_LEVELS[tag] || 0;
    if (!level && LEVEL_ROLES.includes(role)) {
      const v = Number(el.getAttribute('aria-level') === null ? NaN : el.getAttribute('aria-level'));
      if (Number.isInteger(v) && v >= 1) level = v;
    }
    if (level) n.level = level;
    if (role === 'button') {
      const p = el.getAttribute('aria-pressed');
      if (p === 'true') n.pressed = true;
      else if (p === 'mixed') n.pressed = 'mixed';
    }
    if (tag === 'OPTION' ? el.selected : SELECTED_ROLES.includes(role) && el.getAttribute('aria-selected') === 'true') n.selected = true;
  }

  // ---- refs ----
  // The actions' hit test (resolveRefScript), before any scroll. An ancestor on
  // top means the centre fell in a gap of el's own boxes, such as a wrapped link.
  function coveredNow(el) {
    const r = el.getBoundingClientRect();
    // display:contents has no box of its own: its 0×0 rect would test the top-left corner.
    if (!(r.width > 0 && r.height > 0)) return false;
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
    const top = document.elementFromPoint(x, y);
    return !!top && !el.contains(top) && !top.contains(el) && !labelsOf(el).some((l) => l.contains(top));
  }
  const refs = [];
  function assignRef(n, el) {
    let r = store.refs.get(el);
    if (!r || r.role !== n.role || r.name !== n.name) {
      r = { ref: 'e' + (++store.last), role: n.role, name: n.name };
      store.refs.set(el, r);
    }
    store.byRef.set(r.ref, new WeakRef(el));
    n.ref = r.ref;
    if (coveredNow(el)) n.covered = true;
    const saved = { id: r.ref, role: n.role, name: n.name, tag: el.tagName.toLowerCase() };
    if (el.isContentEditable) saved.editable = true;
    refs.push(saved);
  }

  // ---- the walk ----
  const cursorOf = new Map();   // node -> computed cursor, for the cursor pass
  const editableBoxes = new Set();
  function toNode(el) {
    if (tagOf(el) === 'IFRAME') {
      const n = { role: 'iframe', name: '', children: [] };
      // Playwright hard-codes pointer events on for iframes; spec 3.6 does not.
      if (box(el).visible && styleOf(el).pointerEvents !== 'none') assignRef(n, el);
      if (el === document.activeElement) n.active = true;
      cursorOf.set(n, styleOf(el).cursor);
      return n;
    }
    const role = ariaRole(el) || 'generic';
    if (role === 'presentation' || role === 'none') return null;
    const b = box(el);
    // An inline generic holding only text is not a node: its text flows into the parent.
    if (role === 'generic' && b.inline && el.childNodes.length === 1 && el.firstChild.nodeType === 3) return null;
    const n = { role, name: nameOf(el), children: [] };
    if (role === 'textbox' && el.isContentEditable) editableBoxes.add(n);
    if (b.visible && styleOf(el).pointerEvents !== 'none') assignRef(n, el);
    addState(n, el);
    cursorOf.set(n, b.cursor);
    if ((tagOf(el) === 'INPUT' && !['checkbox', 'radio', 'file'].includes(el.type) && !isPassword(el)) || tagOf(el) === 'TEXTAREA') {
      n.children.push(valueOf(el));
    }
    return n;
  }
  function visit(parent, node, parentVisible) {
    if (node.nodeType === 3) {
      if (parentVisible && node.nodeValue && (parent.role !== 'textbox' || editableBoxes.has(parent))) parent.children.push(node.nodeValue);
      return;
    }
    if (node.nodeType !== 1 || hiddenSubtree(node)) return;
    const visible = !styleHidden(node) || styleOf(node).display === 'contents';
    const n = visible ? toNode(node) : null;
    if (n) parent.children.push(n);
    const target = n || parent;
    const block = (styleOf(node).display || 'inline') !== 'inline' || node.nodeName === 'BR';
    if (block) target.children.push(' ');
    target.children.push(cssContent(node, '::before'));
    if (tagOf(node) !== 'IFRAME') {
      for (let c = node.firstChild; c; c = c.nextSibling) visit(target, c, visible);
    }
    target.children.push(cssContent(node, '::after'));
    if (block) target.children.push(' ');
    if (target.children.length === 1 && target.name === target.children[0]) target.children = [];
    if (target.role === 'link' && node.hasAttribute('href')) {
      target.props = Object.assign(target.props || {}, { url: node.getAttribute('href') });
    }
    if (target.role === 'textbox' && node.hasAttribute('placeholder') && node.getAttribute('placeholder') !== target.name) {
      target.props = Object.assign(target.props || {}, { placeholder: node.getAttribute('placeholder') });
    }
  }
  // Merge adjacent text runs into one normalized line; drop text equal to the name.
  function mergeText(n) {
    const out = [];
    let buf = [];
    const flush = () => {
      const t = norm(buf.join(''));
      if (t) out.push(t);
      buf = [];
    };
    for (const c of n.children) {
      if (typeof c === 'string') { buf.push(c); continue; }
      flush();
      mergeText(c);
      out.push(c);
    }
    flush();
    n.children = out.length === 1 && out[0] === n.name ? [] : out;
  }
  // Bottom-up: an unnamed generic with at most one child, a ref-bearing node, is replaced by it.
  function collapse(n) {
    const out = [];
    for (const c of n.children) {
      if (typeof c === 'string') out.push(c);
      else out.push(...collapse(c));
    }
    if (n.role === 'generic' && !n.name && out.length <= 1 && out.every((c) => typeof c !== 'string' && c.ref)) return out;
    n.children = out;
    return [n];
  }
  // [cursor=pointer] only on ref-bearing nodes, and not under a node that already printed it.
  function markCursor(n, allowed) {
    const own = allowed && !!n.ref && cursorOf.get(n) === 'pointer';
    if (own) n.cursor = true;
    for (const c of n.children) if (typeof c !== 'string') markCursor(c, allowed && !own);
  }

  const root = { role: 'fragment', name: '', children: [] };
  if (document.body) visit(root, document.body, true);
  mergeText(root);
  collapse(root);
  for (const c of root.children) if (typeof c !== 'string') markCursor(c, true);
  return { url: location.href, title: document.title, tree: root.children, refs, doc: store.doc };
})()`;

// The WebKit dialog shim (dialogs spec, item 5). WebKit has no dialog events:
// its engine dismisses every dialog itself and tells nobody. So the daemon
// replaces window.alert/confirm/prompt with functions that answer at once:
// the one-shot answer if set, then cleared, else dismissed; an accepted prompt with no text gets its
// default. Each answer is logged as a DialogReport for the daemon to read.
// Only the engine's own functions are replaced (their source says
// [native code]): a page that defined its own keeps it (P1 F24). Every
// same-origin child frame reachable through window.frames gets the shim too,
// sharing the top window's answer and log (P1 F25); a cross-origin frame
// throws on access and is skipped. A frame is walked on every evaluation, so
// one that loaded since the last op gets the shim then.
// The shim, its answer and its log live on window, so a new document has
// none. A document the back-forward cache restores keeps its shim, so the
// answer is also dropped twice over: by the page on pagehide, and by `drop`
// when the daemon saw a navigation or ran a navigating op. The expression evaluates to
// the shim. No backticks or dollar-brace below, apart from the interpolation.
function dialogShim(drop: boolean): string {
  return String.raw`(() => {
  const KEY = Symbol.for('bowser.dialogs');
  let shim = window[KEY];
  const fresh = !shim;
  if (fresh) {
    shim = { answer: null, log: [] };
    Object.defineProperty(window, KEY, { value: shim });
    // Leaving the document (a link, a form, history.back() in a handler)
    // drops the answer, so a cached copy of it comes back without one.
    window.addEventListener('pagehide', () => { shim.answer = null; });
  }
  const str = (v) => v === undefined ? '' : String(v);
  const answer = (type, message, defaultValue) => {
    const given = shim.answer;
    shim.answer = null;
    const accept = given ? given.accept : false;
    const d = { type, message: str(message) };
    if (type === 'prompt') d.defaultValue = str(defaultValue);
    d.state = accept ? 'accepted' : 'dismissed';
    let reply = accept;
    if (type === 'prompt') {
      reply = accept ? (typeof given.text === 'string' ? given.text : d.defaultValue) : null;
      if (accept) d.answer = reply;
    }
    if (!given) d.unanswered = true;
    shim.log.push(d);
    return reply;
  };
  const native = (fn) => {
    try { return /\[native code\]/.test(Function.prototype.toString.call(fn)); } catch (e) { return false; }
  };
  const install = (w) => {
    if (w !== window) Object.defineProperty(w, KEY, { value: shim });
    if (native(w.alert)) w.alert = function alert(message) { answer('alert', message); };
    if (native(w.confirm)) w.confirm = function confirm(message) { return answer('confirm', message); };
    if (native(w.prompt)) w.prompt = function prompt(message, defaultValue) { return answer('prompt', message, defaultValue); };
  };
  if (fresh) install(window);
  const walk = (w) => {
    for (let i = 0; i < w.length; i++) {
      try {
        const f = w[i];
        if (!f[KEY]) install(f);
        walk(f);
      } catch (e) {}
    }
  };
  walk(window);
  if (${JSON.stringify(drop)}) shim.answer = null;
  return shim;
})()`;
}

// The page's answer as JSON text, built in the page (#76). Bun.WebView
// serializes an evaluate's value with the page's own JSON, so a toJSON the
// page put on Object.prototype or Array.prototype (Prototype.js sets
// Array's) rewrote every object or array bowser read back: the snapshot, a
// dialog log, an eval result. The standard defines neither, so both are set
// aside for this one synchronous call and put back; the answer then crosses
// as a string, which no toJSON touches. A value's own toJSON, a class's
// (Date, URL) and any toJSON the user's own expression calls still apply.
// The server parses the text (fromPage in src/daemon/server.ts).
const PAGE_JSON = String.raw`((v) => {
  const O = Object.prototype, A = Array.prototype, own = Object.getOwnPropertyDescriptor;
  // A toJSON that cannot be deleted cannot be set aside: refuse rather than
  // answer the page's text as the result. (A replaced JSON.stringify is
  // refused for every evaluate, by readable().)
  const o = own(O, 'toJSON'), a = own(A, 'toJSON');
  if (o) delete O.toJSON;
  if (a) delete A.toJSON;
  try {
    if (own(O, 'toJSON') || own(A, 'toJSON')) {
      throw new Error("bowser cannot read this page: it locked Object.prototype.toJSON or Array.prototype.toJSON");
    }
    return JSON.stringify(v);
  } finally {
    if (o && !own(O, 'toJSON')) Object.defineProperty(O, 'toJSON', o);
    if (a && !own(A, 'toJSON')) Object.defineProperty(A, 'toJSON', a);
  }
})`;

/** `expr`, refused when the page has replaced JSON.stringify. WebKit
 *  returns every evaluate's value through the page's JSON.stringify, so a
 *  replaced one answers the page's text as bowser's result: `open` printed
 *  the page's string as its URL and title (#84 review). The check itself
 *  uses the page's Function.prototype.toString, so a page that forges it
 *  passes. That is deliberate: bowser shields against legacy libraries'
 *  patches, not against a page written to deceive automation, which no
 *  check made from inside the page can stop. */
export function readable(expr: string): string {
  return `(() => {
  if (!/\\[native code\\]/.test(Function.prototype.toString.call(JSON.stringify))) {
    throw new Error("bowser cannot read this page: it replaced JSON.stringify");
  }
  return (
${expr}
);
})()`;
}

/** `expr` evaluated with the dialog shim installed first. Evaluates to
 *  `{ value, dialogs }` as PAGE_JSON text: expr's value, and the shim's log
 *  read after it settles. Newlines around `expr` keep a trailing line
 *  comment in it. */
export function withDialogShim(expr: string, drop: boolean): string {
  return `(async () => {
  const shim = ${dialogShim(drop)};
  const value = await (
${expr}
);
  return ${PAGE_JSON}({ value, dialogs: shim.log.splice(0) });
})()`;
}

/** Install the dialog shim if this document lacks it; read and clear its
 *  log, as PAGE_JSON text. */
export function dialogSyncScript(drop: boolean): string {
  return `${PAGE_JSON}(${dialogShim(drop)}.log.splice(0))`;
}

/** Set the shim's one-shot answer (installing it first); read and clear its
 *  log, as PAGE_JSON text. */
export function dialogAnswerScript(answer: { accept: boolean; text?: string }): string {
  return `(() => {
  const shim = ${dialogShim(false)};
  shim.answer = ${JSON.stringify(answer)};
  return ${PAGE_JSON}(shim.log.splice(0));
})()`;
}

// Bare expressions, not IIFEs: they take no input, so there is nothing to
// quote. Named here so this file really is every string bowser evaluates in
// the page, which is what the layer rule claims.
export const READ_URL = "location.href";

/** When the page's parsing began, in epoch ms: after the last page's messages and before any of its own. */
export const PARSE_STARTED = "performance.timing.domLoading";
export const READ_TITLE = "document.title";
/** The viewport in CSS pixels and the pixel ratio: what a failed
 *  screenshot checks against WebKit's capture limit (#69). */
export const READ_VIEWPORT = "[innerWidth, innerHeight, devicePixelRatio]";
/** Waits for the web fonts the page has asked for, at most 5 s, and answers
 *  whether they were still loading (#194). The timer runs in the page: the
 *  browser queues evaluates, so one cut short daemon-side would still hold the
 *  capture behind it. */
export const AWAIT_FONTS =
  "document.fonts ? Promise.race([document.fonts.ready.then(() => false), new Promise((r) => setTimeout(() => r(true), 5000))]) : false";

// screenshot --full-page (#373). The page is scrolled at the session's own viewport, since a taller one changes every vh.
// What the scripts change is kept on window until FULL_PAGE_END puts it back. Styles go through cssText: a page's CSP blocks a style attribute set as text.
const FULL_PAGE = "Symbol.for('bowser.full-page')";
const RESTYLE = String.raw`const restyle = (el, styles) => {
    if (!kept.styles.has(el)) kept.styles.set(el, el.hasAttribute('style') ? el.style.cssText : null);
    for (const [name, value] of Object.entries(styles)) el.style.setProperty(name, value, 'important');
  };`;

export interface FullPage {
  /** In CSS pixels: the page, and the viewport. */
  height: number;
  width: number;
  viewHeight: number;
  viewWidth: number;
  /** The viewport's height without a horizontal scrollbar, which takes room on a Mac with a mouse. */
  screen: number;
  stillLoading: boolean;
  /** The tallest element that scrolls on its own, if it is at least half the viewport tall. */
  scroller?: string;
}

/** Loads the lazy images, waits for images and fonts at most 5 s, lets sticky elements go to their place in the flow, and measures. */
export const FULL_PAGE_START = String.raw`(async () => {
  const kept = window[${FULL_PAGE}] = { styles: new Map(), lazy: [...document.querySelectorAll('img[loading=lazy]')], x: scrollX, y: scrollY };
  ${RESTYLE}
  for (const img of kept.lazy) img.loading = 'eager';
  const loaded = [...document.images].filter((i) => !i.complete).map((i) => new Promise((r) => { i.addEventListener('load', r); i.addEventListener('error', r); }));
  const stillLoading = await Promise.race([
    Promise.all([...loaded, document.fonts && document.fonts.ready]).then(() => false),
    new Promise((r) => setTimeout(() => r(true), 5000)),
  ]);
  const root = document.documentElement, body = document.body;
  // A page that snaps would stop each scroll somewhere else.
  for (const el of [root, body]) if (el && getComputedStyle(el).scrollSnapType !== 'none') restyle(el, { 'scroll-snap-type': 'none' });
  let scroller;
  for (const el of document.querySelectorAll('body, body *')) {
    const s = getComputedStyle(el);
    if (s.position === 'sticky') restyle(el, { position: 'relative', inset: 'auto' });
    // <body>'s own overflow is the window's unless <html> has one.
    if (!/auto|scroll/.test(s.overflowY) || s.visibility !== 'visible' || (el === body && getComputedStyle(root).overflowY === 'visible')) continue;
    if (el.scrollHeight > el.clientHeight && el.clientHeight >= innerHeight / 2 && !(scroller && scroller.clientHeight >= el.clientHeight)) scroller = el;
  }
  const clipped = [root, body].some((el) => el && /hidden|clip/.test(getComputedStyle(el).overflowX));
  const page = document.scrollingElement || root;
  return {
    height: page.scrollHeight, width: clipped ? innerWidth : page.scrollWidth, viewHeight: innerHeight, viewWidth: innerWidth, screen: Math.min(innerHeight, page.clientHeight), stillLoading,
    ...(scroller ? { scroller: scroller.tagName.toLowerCase() + (scroller.id ? '#' + scroller.id : '') } : {}),
  };
})()`;

/** Scrolls to `y`, past the first screen with the fixed elements hidden, and answers where the page stopped and its height there. */
export function fullPageScrollScript(y: number): string {
  return String.raw`(async () => {
  const kept = window[${FULL_PAGE}];
  if (!kept) throw new Error('screenshot: the page was replaced while it was captured');
  ${RESTYLE}
  scrollTo({ top: ${y}, left: 0, behavior: 'instant' });
  if (${y} > 0) for (const el of document.querySelectorAll('body *')) if (getComputedStyle(el).position === 'fixed') restyle(el, { opacity: '0', transition: 'none' });
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  return [scrollY, (document.scrollingElement || document.documentElement).scrollHeight];
})()`;
}

/** Puts the page back and answers its height before that. */
export const FULL_PAGE_END = String.raw`(() => {
  const height = (document.scrollingElement || document.documentElement).scrollHeight;
  const kept = window[${FULL_PAGE}];
  if (!kept) throw new Error('screenshot: the page was replaced while it was captured');
  delete window[${FULL_PAGE}];
  for (const [el, style] of kept.styles) {
    el.style.cssText = style ?? '';
    if (style === null) el.removeAttribute('style');
  }
  for (const img of kept.lazy) img.loading = 'lazy';
  scrollTo({ top: kept.y, left: kept.x, behavior: 'instant' });
  return height;
})()`;

/** Recovery before the first commit (#48): the initial empty document
 *  leaves itself, which cancels a navigation stuck there. */
export const LEAVE_INITIAL_DOCUMENT = "location.replace('about:blank')";
/** Recovery when reload() is refused because a page navigation is pending
 *  (#78): reloading by script cancels it. */
export const CANCEL_PENDING_NAVIGATION = "location.replace(location.href)";
/** Evaluated in browser.ts's kicker view, never in the page (oven-sh/bun#44134). */
export const NO_OP = "0";

// The navigation watch's page side (browser.ts, nav.act). On WebKit a
// navigation the page starts (a link, a form submit, a script setting
// location) shows neither in view.loading nor in onNavigated until the
// server answers; the Navigation API's navigate event fires within ~6 ms
// (measured, Bun 1.4.2). NAV_ARM listens for it once per document and
// zeroes the count before each action; NAV_COUNT reads how many
// cross-document navigations the page has started since, and NAV_DESTINATION
// where the last one goes. A same-document
// navigation (a hash link) never lands, so it is not counted.
// The API is reached only as `window.navigation`: a page's own global
// `let navigation` shadows the bare name in any script run there. A missing
// or broken API leaves no count: an action reads that as "no navigation", a
// goto that failed as unknown (#368).
const NAV_WATCH = String.raw`(() => {
  const KEY = Symbol.for('bowser.nav');
  let s = window[KEY];
  if (!s) {
    s = {};
    Object.defineProperty(window, KEY, { value: s });
    try {
      const api = window.navigation;
      if (api && typeof api.addEventListener === 'function') {
        api.addEventListener('navigate', (e) => { if (!e.destination.sameDocument) { s.count++; s.url = e.destination.url; } }, true);
        s.count = 0;
        // The back-forward cache restores the window, count included.
        window.addEventListener('pagehide', () => { s.count = 0; });
      }
    } catch {}
  }
  return s;
})()`;
// NAV_ARM also removes a click guard an earlier click left (#289): the guard would
// cancel this action's trusted click, and a late arm is ahead of this in wrapView's queue.
export const NAV_ARM = String.raw`(() => {
  window[Symbol.for('bowser.click-guard')]?.stop();
  delete window[Symbol.for('bowser.click-guard')];
  const s = ${NAV_WATCH};
  if (s.count) s.count = 0;
})()`;
export const NAV_COUNT = "window[Symbol.for('bowser.nav')]?.count";
// The window is invisible but WebKit plays media out loud (#227).
const MUTE_MEDIA = String.raw`(() => {
  document.querySelectorAll('audio, video').forEach((m) => { m.muted = true; });
  document.addEventListener('play', (e) => { if (e.target instanceof HTMLMediaElement) e.target.muted = true; }, true);
  document.addEventListener('volumechange', (e) => { if (e.target instanceof HTMLMediaElement && !e.target.muted) e.target.muted = true; }, true);
})()`;
/** Counts the page's navigations from its landing on: one started before a goto can be what fails it (#368). */
export const ON_LANDING = `${MUTE_MEDIA}, ${NAV_WATCH}`;
/** An id the first read stores on the document, so a new document has a new one, even at the same URL (ET-52).
 *  Not performance.timeOrigin: one document's moved by 1 ms between reads in CI run 40854804772. */
/** A document the page made non-extensible keeps no id: it reads "sealed", the same on every read (#248). */
export const DOC_ID = `(() => { try { const k = Symbol.for('bowser.doc'); if (document[k] == null) document[k] = Math.random(); return document[k] ?? "sealed"; } catch { return "sealed"; } })()`;
/** Read together: a page that lands between two reads would pair one document's id with the other's address. */
export const OPEN_PAGE = `[${DOC_ID}, ${READ_URL}]`;
/** Moves the document `doc` to `url`; true when it was still the one open. */
export const moveScript = (url: string, doc: unknown): string => `${DOC_ID} === ${JSON.stringify(doc)} && (location.href = ${JSON.stringify(url)}, true)`;
/** After a move within the page: a page its handler opened has another id, and no count of its own. */
export const MOVED_PAGE = `[${DOC_ID}, ${NAV_COUNT}]`;
export const LOAD_STATE = `[${DOC_ID}, document.readyState]`;
/** One poll of the action wait (#267, #270), as PAGE_JSON text: `[doc, frame]` (`doc` is the ref store's, #111), plus `left, top, width, height, hit` when the target is visible as Playwright counts it; `hit` is false when the centre is out of view, and with `pointer` the poll then scrolls the target to the centre for the next one (#288).
 *  Synchronous: an evaluate that awaits a frame never settles once its page is in the back-forward cache. */
export function clickPollScript(selector: string, pointer: boolean): string {
  return String.raw`${PAGE_JSON}((() => {
  const k = Symbol.for('bowser.frames');
  const c = window[k] ??= { f: 0, armed: false, polled: 0 };
  c.polled = performance.now();
  if (!c.armed) {
    c.armed = true;
    const tick = () => {
      c.f++;
      if (performance.now() - c.polled < 100) requestAnimationFrame(tick);
      else c.armed = false;
    };
    requestAnimationFrame(tick);
  }
  const doc = window[Symbol.for('bowser.aria-refs')]?.doc ?? null;
  const el = ${find(selector)};
  if (!el) return [doc, c.f];
  const r = el.getBoundingClientRect();
  if (!(r.width > 0 && r.height > 0) || !el.checkVisibility() || getComputedStyle(el).visibility !== 'visible') return [doc, c.f];
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  const inView = x >= 0 && y >= 0 && x < innerWidth && y < innerHeight;
  const hit = inView ? document.elementFromPoint(x, y) : null;${pointer ? "\n  if (!inView) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });" : ""}
  return [doc, c.f, r.left, r.top, r.width, r.height, !!hit && el.contains(hit)];
})())`;
}
/** Before the native click: true when the document is still `doc` and the target is on top at the point, and then a capture listener cancels a trusted pointer sequence whose first event hits anything else.
 *  The first event decides, as in Playwright's setupHitTargetInterceptor: a target that moves during its own pointerdown still gets the rest (#289). */
export function armClickGuard(selector: string, doc: unknown, x: number, y: number): string {
  return String.raw`(() => {
  const k = Symbol.for('bowser.click-guard');
  window[k]?.stop();
  delete window[k];
  if ((window[Symbol.for('bowser.aria-refs')]?.doc ?? null) !== ${JSON.stringify(doc)}) return false;
  const el = ${find(selector)};
  const hit = document.elementFromPoint(${x}, ${y});
  if (!el || !hit || !el.contains(hit)) return false;
  const events = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
  let decided = false;
  const guard = {
    blocked: null,
    stop: () => events.forEach((type) => removeEventListener(type, on, true)),
  };
  const on = (e) => {
    if (!e.isTrusted) return;
    if (!decided) {
      decided = true;
      if (!el.contains(e.target)) guard.blocked = String(e.target.localName);
    }
    if (guard.blocked === null) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  events.forEach((type) => addEventListener(type, on, true));
  window[k] = guard;
  return true;
})()`;
}
/** After the native click: removes the guard and answers the tag it cancelled the click on, else null. The document the click opened has no guard. */
export const CLICK_GUARD_RESULT = `(() => {
  const k = Symbol.for('bowser.click-guard');
  const guard = window[k];
  if (!guard) return null;
  guard.stop();
  delete window[k];
  return guard.blocked;
})()`;
/** The history entry's key: a location.replace keeps it, a navigate() pushes a new one (ET-13, measured on Bun 1.4.4). */
export const ENTRY_KEY = "globalThis.navigation?.currentEntry?.key";
export const LANDED_PAGE = `[location.href, document.referrer, ${ENTRY_KEY}]`;
export const STOP_LOADING = "window.stop()";
export const NAV_DESTINATION = "window[Symbol.for('bowser.nav')]?.url";

/** `type` with a newline (#243): remembers the focused element and answers
 *  whether it is contenteditable; TYPE_TARGET_FOCUSED answers whether it still
 *  has focus. */
export const TYPE_TARGET_MARK = `(() => { const el = document.activeElement; window[Symbol.for('bowser.typeTarget')] = el; return el?.isContentEditable === true; })()`;
export const TYPE_TARGET_FOCUSED = `document.activeElement === window[Symbol.for('bowser.typeTarget')]`;

/** wait-for's check and the page it was made on, in one read, as PAGE_JSON text (#114); the value goes in as JSON, never spliced as text. */
export function waitForScript(kind: "url" | "text" | "text-gone", value: string): string {
  const needle = JSON.stringify(value);
  // No body yet is a page still loading, not one whose text is gone.
  const met = {
    "text-gone": `document.body !== null && !document.body.innerText.includes(${needle})`,
    url: `location.href.includes(${needle})`,
    text: `(document.body?.innerText ?? '').includes(${needle})`,
  }[kind];
  return `${PAGE_JSON}({ met: ${met}, url: location.href, title: document.title })`;
}

// A raw key event (pressKey in browser.ts) has keyCode 65 whatever its key
// (Bun 1.4.4); pages that test keyCode, like React's TodoMVC, ignore it (#168).
export const KEY_CODES = String.raw`(() => {
  const KEY = Symbol.for('bowser.keyCodes');
  if (window[KEY]) return;
  window[KEY] = true;
  const codes = { Tab: 9, Enter: 13, Backspace: 8, Delete: 46, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 };
  const fix = (e) => {
    const code = codes[e.key];
    if (code && e.keyCode !== code) for (const p of ['keyCode', 'which']) Object.defineProperty(e, p, { value: code });
  };
  addEventListener('keydown', fix, true);
  addEventListener('keyup', fix, true);
})()`;

// `press Meta+a` and friends (#55). Bun.WebView sends Meta+A/Z to WebKit as
// key events only; on macOS those shortcuts are menu commands, which the page
// never gets (measured, Bun 1.4.2). keyWatchScript keeps the next keydown of the key, seen
// first in the capture phase; keyCommandScript then runs the editing command
// the menu would, unless a page handler cancelled that keydown. It is the
// same table and the same cancel rule as Playwright's WebKit on macOS.
export function keyWatchScript(key: string): string {
  return `(() => {
  const KEY = Symbol.for('bowser.key');
  window[KEY] = null;
  const watch = (e) => {
    if (e.key.toLowerCase() !== ${JSON.stringify(key.toLowerCase())}) return;
    window[KEY] = e;
    removeEventListener('keydown', watch, true);
  };
  addEventListener('keydown', watch, true);
})()`;
}

export function keyCommandScript(command: "selectAll" | "undo" | "redo"): string {
  return `(() => {
  const KEY = Symbol.for('bowser.key');
  const e = window[KEY];
  window[KEY] = null;
  if (e && !e.defaultPrevented) document.execCommand(${JSON.stringify(command)});
})()`;
}

export const docMatches = (doc: string): string => `(window[Symbol.for("bowser.aria-refs")]?.doc === ${JSON.stringify(doc)})`;

const docGuard = (doc: string | undefined, refused = "{ gone: true }"): string => (doc == null ? "" : `if (!${docMatches(doc)}) return ${refused};`);

export function hoverScript(selector: string, doc?: string): string {
  return `(() => {
        ${docGuard(doc)}
        const el = ${find(selector)};
        if (!el) throw new Error('hover: element not found');
        const r = el.getBoundingClientRect();
        const x = r.x + r.width / 2, y = r.y + r.height / 2;
        const chain = [];
        for (let n = el; n; n = n.parentElement ?? (n.parentNode instanceof ShadowRoot ? n.parentNode.host : null)) chain.unshift(n);
        const k = Symbol.for('bowser.hover');
        window[k]?.mo.disconnect();
        const st = { changed: false, mo: new MutationObserver(() => { st.changed = true; }) };
        window[k] = st;
        const watch = { subtree: true, childList: true, attributes: true, characterData: true };
        st.mo.observe(document, watch);
        // An observer on document does not see inside a shadow tree.
        for (const n of chain) for (const root of [n.getRootNode(), n.shadowRoot]) if (root instanceof ShadowRoot) st.mo.observe(root, watch);
        const at = { clientX: x, clientY: y, view: window };
        const over = { ...at, bubbles: true, cancelable: true, composed: true };
        const pointer = { pointerType: 'mouse', isPrimary: true };
        el.dispatchEvent(new PointerEvent('pointerover', { ...over, ...pointer }));
        for (const n of chain) n.dispatchEvent(new PointerEvent('pointerenter', { ...at, ...pointer }));
        el.dispatchEvent(new MouseEvent('mouseover', over));
        for (const n of chain) n.dispatchEvent(new MouseEvent('mouseenter', at));
        el.dispatchEvent(new PointerEvent('pointermove', { ...over, ...pointer }));
        el.dispatchEvent(new MouseEvent('mousemove', over));
      })()`;
}

/** Whether the page changed since hoverScript armed its observer; null when this document has no record (it was replaced).
 *  The last read disconnects the observer. */
export function hoverRead(last: boolean): string {
  return `(() => {
        const st = window[Symbol.for('bowser.hover')];
        if (!st) return null;
        if (st.changed || ${last}) st.mo.disconnect();
        return st.changed;
      })()`;
}

/** Selects the first option, in document order, whose value or label is the
 *  text: playwright's selectOption rule. Answers false, touching nothing and
 *  firing no event, when no option matches: assigning an unknown value would
 *  deselect every option. */
export function selectScript(selector: string, value: string, doc?: string): string {
  return `(() => {
        ${docGuard(doc)}
        const el = ${find(selector)};
        if (!el) throw new Error('select: element not found');
        const want = ${JSON.stringify(value)};
        const opt = Array.from(el.options).find((o) => o.value === want || o.label === want);
        if (!opt) return false;
        el.selectedIndex = opt.index;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`;
}

/** Whether selectScript would find its option, changing nothing. True with no element or one that is no select: selectScript names that failure. */
export function hasOptionScript(selector: string, value: string): string {
  return `(() => {
        const el = ${find(selector)};
        const want = ${JSON.stringify(value)};
        return !el?.options || Array.from(el.options).some((o) => o.value === want || o.label === want);
      })()`;
}

/** Clicks the element when its checked state differs from `checked`, and
 *  answers true. It answers false, clicking nothing, for `uncheck` of a
 *  checked radio: the click would leave it checked (spec F20). A radio is an
 *  input[type=radio], or an element the last snapshot gave the role radio or
 *  menuitemradio; one without `checked` reads its aria-checked.
 *  aria-checked="mixed" is off for `check`, as in playwright, and on for
 *  `uncheck`: a mixed checkbox usually goes to true on a click (the APG
 *  cycle), so `uncheck` clicks once more when it then reads true. */
export function setCheckedScript(selector: string, checked: boolean, doc?: string): string {
  return `(() => {
        ${docGuard(doc)}
        const el = ${find(selector)};
        if (!el) throw new Error('check: element not found');
        const input = el instanceof HTMLInputElement;
        const aria = () => el.getAttribute('aria-checked');
        const on = input ? el.checked : aria() === 'true';
        const role = window[Symbol.for('bowser.aria-refs')]?.refs?.get(el)?.role;
        const radio = (input && el.type === 'radio') || role === 'radio' || role === 'menuitemradio';
        if (${!checked} && radio && on) return false;
        const mixed = ${!checked} && !input && !radio && aria() === 'mixed';
        if (on !== ${checked} || mixed) el.click();
        if (mixed && aria() === 'true') el.click();
        return true;
      })()`;
}

/** The inputs whose value `fill` sets in the page, as playwright does: the
 *  native type enters nothing into them. */
const FILL_SET_TYPES = ["date", "time", "datetime-local", "month", "week", "color"];

/** A click on a color input opens the macOS colour picker, and nothing closes it (#378). */
export const opensColorPicker = (selector: string): string => `${find(selector)}?.type === 'color'`;

/** What `fillScript` found: `type` means the caller types the text now;
 *  `set` means the page took it; the rest are refusals, value untouched. */
export type FillOutcome = "type" | "set" | "disabled" | "readonly" | "nan" | "rejected" | "gone";

/** Readies the element `fill` has just clicked (a color input is focused here instead), and answers
 *  `{ outcome: FillOutcome, type }` with the input's type (or ""):
 *  - a disabled (fieldset included) or read-only element is refused;
 *  - on type=number, text Number() reads as NaN is refused, as playwright does;
 *  - a date-like input (FILL_SET_TYPES) gets the trimmed text as its value,
 *    and `input` and `change`; a value the input does not keep is put back
 *    and refused;
 *  - anything else is emptied, like playwright's fill: an input/textarea's
 *    value, or a contenteditable element's content through a native delete,
 *    which editors that re-render from their own state (Lexical) apply too.
 *  The only value read is a date-like input's, never a password field's. */
export function fillScript(selector: string, value: string, doc?: string): string {
  return `(() => { ${docGuard(doc, "{ outcome: 'gone' }")} const el = ${find(selector)}; if (!el) return null;
    const type = el instanceof HTMLInputElement ? el.type : '';
    if (el.matches(':disabled')) return { outcome: 'disabled', type };
    if (el.readOnly === true) return { outcome: 'readonly', type };
    const text = ${JSON.stringify(value)};
    if (type === 'number' && Number.isNaN(Number(text.trim()))) return { outcome: 'nan', type };
    if (${JSON.stringify(FILL_SET_TYPES)}.includes(type)) {
      const v = text.trim(), prev = el.value;
      el.focus();
      el.value = v;
      if (el.value !== v) { el.value = prev; return { outcome: 'rejected', type }; }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { outcome: 'set', type };
    }
    if ('value' in el) { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); }
    else if (el.isContentEditable) { el.focus(); getSelection().selectAllChildren(el); document.execCommand('delete'); }
    return { outcome: 'type', type }; })()`;
}

export type StorageArea = "localStorage" | "sessionStorage";

// Wraps a body in a try/catch so a SecurityError (e.g. on `about:blank` or
// pages where storage is disabled) surfaces as a readable daemon error rather
// than a bare DOMException.
export function storageScript(area: StorageArea, body: string): string {
  return `(() => { try { ${body} } catch (e) { throw new Error('${area}: ' + (e && e.message || e)); } })()`;
}

export function storageListScript(area: StorageArea): string {
  return storageScript(area, `const o = {}; for (let i = 0; i < ${area}.length; i++) { const k = ${area}.key(i); o[k] = ${area}.getItem(k); } return o;`);
}

export function storageGetScript(area: StorageArea, key: string): string {
  return storageScript(area, `return ${area}.getItem(${JSON.stringify(key)});`);
}

export function storageSetScript(area: StorageArea, key: string, value: string): string {
  return storageScript(area, `${area}.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)});`);
}

export function storageDeleteScript(area: StorageArea, key: string): string {
  return storageScript(area, `${area}.removeItem(${JSON.stringify(key)});`);
}

export function storageClearScript(area: StorageArea): string {
  return storageScript(area, `${area}.clear();`);
}

export function storageRestoreScript(area: StorageArea, entries: Array<{ name: string; value: string }>): string {
  return storageScript(area, entries.map((e) => `${area}.setItem(${JSON.stringify(e.name)}, ${JSON.stringify(e.value)});`).join(" "));
}

const TO_MARKDOWN = String.raw`
  const BT = String.fromCharCode(96);
  // GitHub hides a read-only task checkbox with display: none; its state is still the task's (#154).
  const task = (el) => { const li = el.tagName === 'INPUT' && el.type === 'checkbox' && el.closest('li'); return !!li && getComputedStyle(li).visibility === 'visible'; };
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'IFRAME', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA']);
  const BLOCK = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'MAIN', 'HEADER', 'FOOTER', 'NAV', 'ASIDE', 'FIGURE', 'FIGCAPTION', 'FORM', 'FIELDSET', 'DETAILS', 'SUMMARY', 'ADDRESS', 'DL', 'DT', 'DD', 'LI', 'BODY', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'PRE', 'TABLE', 'BLOCKQUOTE', 'HR']);
  const skipped = (el) => {
    if (SKIP.has(el.tagName.toUpperCase()) || el.hidden || el.getAttribute('aria-hidden') === 'true') return true;
    return getComputedStyle(el).display === 'none';
  };
  const shown = (t) => !t.parentElement || getComputedStyle(t.parentElement).visibility === 'visible';
  const isBlock = (el) => BLOCK.has(el.tagName) || /^(block|flex|grid|table|list-item)/.test(getComputedStyle(el).display);
  const rawText = (n) => n.nodeType === 3 ? (shown(n) ? n.nodeValue : '') : n.nodeType === 1 && !skipped(n) ? (n.tagName === 'BR' ? '\n' : [...n.childNodes].map(rawText).join('')) : '';
  const text = (t) => {
    if (!shown(t)) return '';
    const pre = t.parentElement && /^pre/.test(getComputedStyle(t.parentElement).whiteSpace);
    return (pre ? t.nodeValue.replace(/[ \t]+/g, ' ') : t.nodeValue.replace(/\s+/g, ' ')).replace(/<(?=[A-Za-z\/!?])/g, '\\<');
  };
  const fence = (code, min) => BT.repeat(Math.max(min, 1 + Math.max(0, ...(code.match(new RegExp(BT + '+', 'g')) || []).map((r) => r.length))));
  const url = (u) => u.replace(/[()]/g, (c) => c === '(' ? '%28' : '%29');
  const mark = (m, s) => { const [, lead, core, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(s); return core ? lead + m + core + m + trail : lead + trail; };
  const inline = (n) => {
    if (n.nodeType === 3) return text(n);
    if (n.nodeType === 1 && task(n)) return n.checked ? '[x] ' : '[ ] ';
    if (n.nodeType !== 1 || skipped(n)) return '';
    const t = n.tagName;
    // A block-level child is a word of its own, as the snapshot's name reads it (ET-47).
    const kids = () => {
      let s = '', sep = false;
      for (const c of n.childNodes) {
        const k = inline(c);
        if (!k) continue;
        const block = c.nodeType === 1 && isBlock(c);
        if ((block || sep) && s && !/\s$/.test(s) && !/^\s/.test(k)) s += ' ';
        s += k;
        sep = block;
      }
      return s;
    };
    if (t === 'BR') return '\n';
    if (t === 'DETAILS' && !n.open) { const s = [...n.children].find((c) => c.tagName === 'SUMMARY'); return s ? inline(s) : ''; }
    if (t === 'CODE') { const code = rawText(n); const f = fence(code, 1); return f + code + f; }
    if (t === 'STRONG' || t === 'B') return mark('**', kids());
    if (t === 'EM' || t === 'I') return mark('*', kids());
    if (t === 'DEL' || t === 'S' || t === 'STRIKE') return mark('~~', kids());
    if (t === 'SUB' || t === 'SUP') { const k = kids().trim(); return k ? '<' + t.toLowerCase() + '>' + k + '</' + t.toLowerCase() + '>' : ''; }
    if (t === 'IMG') {
      if (getComputedStyle(n).visibility !== 'visible') return '';
      const alt = (n.getAttribute('alt') || '').trim().replace(/[[\]]/g, '\\$&');
      const src = n.currentSrc || n.src || '';
      return alt ? '![' + alt + '](' + (src.startsWith('data:') ? '' : url(src)) + ')' : '';
    }
    if (t === 'A') {
      const k = kids().trim();
      if (['#', '¶', '🔗'].includes(k)) return '';
      const href = n.getAttribute('href') || '';
      return k && href && !linkText && !href.startsWith('#') && !href.startsWith('javascript:') ? '[' + k + '](' + url(n.href) + ')' : k;
    }
    return kids();
  };
  // A spanned cell's value fills every row and column it covers (ET-45).
  const table = (el) => {
    // Indexed by DOM row, so a span counts hidden rows and stops at its row group's end, as the table does.
    const all = [...el.rows];
    const shownRow = all.map((r) => !skipped(r));
    const grid = all.map(() => []);
    all.forEach((r, y) => {
      if (!shownRow[y]) return;
      const rest = r.parentNode.rows.length - r.sectionRowIndex;
      let x = 0;
      for (const c of r.cells) {
        while (grid[y][x] !== undefined) x++;
        const v = inline(c).trim().replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|');
        const cols = Math.max(1, c.colSpan);
        const span = c.rowSpan === 0 ? rest : Math.min(Math.max(1, c.rowSpan), rest);
        for (let dy = 0; dy < span; dy++) for (let dx = 0; dx < cols; dx++) grid[y + dy][x + dx] ??= v;
        x += cols;
      }
    });
    const rows = grid.filter((_, y) => shownRow[y]).map((r) => Array.from(r, (v) => v ?? ''));
    if (!rows.some((r) => r.some(Boolean))) return '';
    const width = Math.max(...rows.map((r) => r.length));
    const line = (r) => '| ' + [...r, ...Array(width - r.length).fill('')].join(' | ') + ' |';
    return [line(rows[0]), '|' + ' --- |'.repeat(width), ...rows.slice(1).map(line)].join('\n');
  };
  // Wrappers inline() marks up: they keep their mark around block content.
  const FORMAT = new Set(['STRONG', 'B', 'EM', 'I', 'DEL', 'S', 'STRIKE', 'SUB', 'SUP', 'CODE']);
  const printedBlock = (el) => [...el.children].some((c) => !skipped(c) && (isBlock(c) || printedBlock(c)));
  // A first row of th cells names columns: a data table, whatever its cells hold (ET-46).
  const headed = (el) => { const r = [...el.rows].find((r) => !skipped(r)); return !!r && r.cells.length > 1 && [...r.cells].every((c) => c.tagName === 'TH'); };
  const layoutTable = (el) => !headed(el) && [...el.querySelectorAll('td, th')].some(printedBlock);
  const language = (pre) => {
    const classes = [pre.className, pre.querySelector('code')?.className, pre.closest('[class*="language-"], [class*="lang-"], [class*="highlight-"]')?.className].join(' ');
    return (/(?:^|\s)(?:[\w-]*-)?(?:language|lang)-([\w+#.-]+)/.exec(classes) || /(?:^|\s)highlight-(?:source-)?([\w+#.-]+)/.exec(classes) || [])[1] || '';
  };
  const blocks = (n, out) => {
    if (n.nodeType === 3) { out.push({ inline: text(n) }); return; }
    if (n.nodeType === 1 && task(n)) { out.push({ inline: inline(n) }); return; }
    if (n.nodeType !== 1 || skipped(n)) return;
    const t = n.tagName;
    const h = /^H([1-6])$/.exec(t);
    if (h) { const k = inline(n).trim(); if (k) out.push('#'.repeat(+h[1]) + ' ' + k); return; }
    if (t === 'PRE') { const code = rawText(n).replace(/\n$/, ''); const f = fence(code, 3); out.push(f + language(n) + '\n' + code + '\n' + f); return; }
    if (t === 'HR') { if (getComputedStyle(n).visibility === 'visible') out.push('---'); return; }
    if (t === 'DETAILS' && !n.open) { const s = [...n.children].find((c) => c.tagName === 'SUMMARY'); if (s) blocks(s, out); return; }
    if (t === 'BLOCKQUOTE') { const k = convert(n.childNodes); if (k) out.push(k.split('\n').map((l) => l ? '> ' + l : '>').join('\n')); return; }
    if (t === 'TABLE' && n.rows.length) {
      if (n.caption && !skipped(n.caption)) out.push(inline(n.caption).trim());
      if (!layoutTable(n)) { out.push(table(n)); return; }
      for (const r of n.rows) {
        if (skipped(r)) continue;
        const cells = [...r.cells].filter((c) => !skipped(c));
        if (cells.length === 2 && cells[0].tagName === 'TH') {
          const key = inline(cells[0]).trim();
          const block = cells[1].querySelector('ul, ol, pre, blockquote, table');
          const value = block ? convert(cells[1].childNodes) : convert(cells[1].childNodes).replace(/\s*\n+\s*/g, ' ');
          if (key || value) out.push(key && value ? key + ':' + (block ? '\n\n' : ' ') + value : key || value);
        } else for (const c of cells) blocks(c, out);
      }
      return;
    }
    if (t === 'UL' || t === 'OL') {
      const lis = [...n.children].filter((li) => li.tagName === 'LI' && !skipped(li));
      const step = t === 'OL' && n.reversed ? -1 : 1;
      let i = t === 'OL' && n.hasAttribute('start') ? n.start : step < 0 ? lis.length : 1;
      const items = lis.map((li) => {
        if (t === 'OL' && li.hasAttribute('value')) i = li.value;
        const marker = t === 'OL' ? i + '. ' : '- ';
        i += step;
        const k = convert(li.childNodes).replace(/\n\n/g, '\n').replace(/\n/g, '\n' + ' '.repeat(marker.length));
        return k ? marker + k : '';
      }).filter(Boolean);
      if (items.length) out.push(items.join('\n'));
      return;
    }
    const link = t === 'A' && n.hasAttribute('href');
    if (link && isBlock(n)) { out.push({ end: true }, { inline: inline(n) }, { end: true }); return; }
    if (isBlock(n) || (!link && !FORMAT.has(t) && printedBlock(n))) { out.push({ end: true }); for (const c of n.childNodes) blocks(c, out); out.push({ end: true }); return; }
    out.push({ inline: inline(n) });
  };
  const escapeStarts = (p) => p.split('\n').map((l) => l.replace(/^(#{1,6}(?=\s|$)|[-+*>](?=\s))/, '\\$1').replace(/^(\d+)([.)])(?=\s)/, '$1\\$2')).join('\n');
  const convert = (nodes) => {
    const out = [];
    for (const c of nodes) blocks(c, out);
    const paras = [];
    let run = '';
    const end = () => { const p = run.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim(); if (p) paras.push(escapeStarts(p)); run = ''; };
    for (const x of out) {
      if (typeof x === 'string') { end(); if (x) paras.push(x); }
      else if (x.end) end();
      else run += x.inline;
    }
    end();
    return paras.join('\n\n');
  };`;

// Every wait shares one deadline: an unbounded one hung the session at budget 0 (ET-61).
const YOUTUBE_TRANSCRIPT = (ms: number) => String.raw`const video = (() => {
    const u = new URL(location.href);
    if (u.pathname === '/watch') return u.searchParams.get('v');
    const s = /^\/shorts\/([^/]+)/.exec(u.pathname);
    return s ? s[1] : null;
  })();
  if (video) {
    const deadline = performance.now() + ${ms};
    const until = async (f) => {
      for (;;) {
        const v = f();
        if (v || performance.now() >= deadline) return v;
        await new Promise((r) => setTimeout(r, Math.min(250, deadline - performance.now())));
      }
    };
    const player = await until(() => {
      const p = document.querySelector('#movie_player');
      const r = p && typeof p.getPlayerResponse === 'function' ? p.getPlayerResponse() : null;
      return r && r.videoDetails && r.videoDetails.videoId === video ? r : null;
    });
    const tracks = (player && player.captions && player.captions.playerCaptionsTracklistRenderer && player.captions.playerCaptionsTracklistRenderer.captionTracks) || [];
    if (tracks.length) {
      // The player switches first; the previous video's panel stays open until the page names the new one (#320).
      const named = () => location.pathname !== '/watch' || document.querySelector('ytd-watch-flexy')?.getAttribute('video-id') === video;
      if (!(await until(named))) return { markdown: '', source: 'transcript', failed: true };
      const segments = () => [...document.querySelectorAll('ytd-transcript-segment-renderer')];
      // YouTube keeps a hidden twin panel with the same segments: read only the expanded one.
      // The "In this video" panel (#318) has no target-id, and its segments stay under it once closed.
      const shown = () => {
        const s = [...document.querySelectorAll('ytd-engagement-panel-section-list-renderer[visibility=ENGAGEMENT_PANEL_VISIBILITY_EXPANDED] :is(ytd-transcript-segment-renderer, transcript-segment-view-model)')];
        return s.length ? s : null;
      };
      let got = shown();
      // Segments under a hidden panel are the previous video's (an in-page navigation leaves them a moment).
      if (!got && (await until(() => !segments().length))) {
        const button = () => {
          const b = document.querySelector('ytd-video-description-transcript-section-renderer button');
          return b && b.offsetParent ? b : null;
        };
        if (!button()) document.querySelector('ytd-watch-metadata #expand')?.click();
        const b = await until(button);
        if (b) {
          b.click();
          got = await until(shown);
        }
      }
      if (!got) return { markdown: '', source: 'transcript', failed: true };
      const seconds = (t) => t.split(':').reduce((a, v) => a * 60 + Number(v), 0);
      const paras = [];
      for (const s of got) {
        const ts = (s.querySelector('.segment-timestamp, .ytwTranscriptSegmentViewModelTimestamp')?.textContent || '').trim();
        const text = (s.querySelector('.segment-text, [role=text]')?.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        const last = paras[paras.length - 1];
        const gap = last ? seconds(ts) - last.at : -1;
        if (gap >= 0 && gap < 30) last.text += ' ' + text;
        else paras.push({ ts, at: seconds(ts), text });
      }
      const label = (document.querySelector('ytd-transcript-footer-renderer yt-dropdown-menu')?.textContent || '').trim().split('\n')[0].trim();
      const head = '# ' + document.title.replace(/ - YouTube$/, '') + '\nhttps://youtu.be/' + video + (label ? ' · ' + label : '');
      return { markdown: head + '\n\n' + paras.map((p) => '[' + p.ts + '] ' + p.text).join('\n\n'), source: 'transcript' };
    }
  }`;

// ChatGPT's shared pages (#345): a citation is a button, and the addresses are links in a dialog outside <main> that "Sources" opens.
// Whether that button is there to click, the snapshot says.
const CITATIONS = String.raw`const count = [...document.querySelectorAll('main button[aria-haspopup="dialog"][aria-label]')].filter((b) => {
    const { width, height } = b.getBoundingClientRect();
    return width > 0 && height > 0 && b.checkVisibility({ visibilityProperty: true }) && !b.closest('[aria-hidden="true"]');
  }).length;
  if (!count) return { markdown, source: 'converted' };
  const panel = document.querySelector('#assistant-sources-dialog[open]');
  if (!panel) return { markdown, source: 'converted', citations: { count } };
  return { markdown: markdown + '\n\n' + convert(panel.childNodes), source: 'converted', citations: { count, panelLinks: panel.querySelectorAll('a[href]').length } };`;

export function markdownScript(selector?: string, fetchMs?: number, linkText = false): string {
  const own =
    selector === undefined
      ? String.raw`
  const signal = ${fetchMs ? `AbortSignal.timeout(${fetchMs})` : "undefined"};
  ${YOUTUBE_TRANSCRIPT(fetchMs ?? 5000)}
  const artifact = location.hostname === 'claude.ai' && /^\/public\/artifacts\/([0-9a-f-]+)\/?$/.exec(location.pathname);
  if (artifact) {
    try {
      const r = await fetch('/api/published_artifacts/' + artifact[1], { signal });
      const j = r.ok ? await r.json() : null;
      if (j && j.type === 'text/markdown' && typeof j.content === 'string') return { markdown: j.content.trimEnd(), source: 'page' };
    } catch {}
  }
  const link = document.querySelector('link[rel~="alternate"][type="text/markdown"][href]');
  if (link) {
    try {
      const r = await fetch(link.href, { signal });
      // Relative links in the site's Markdown: the DOM conversion has them absolute, so it answers instead (#154).
      const text = r.ok && !/html/i.test(r.headers.get('content-type') || '') ? (await r.text()).trimEnd() : null;
      if (text !== null && !/\]\(\s*<?\.{0,2}\//.test(text)) return { markdown: text, source: 'page' };
    } catch {}
  }`
      : "";
  const withPanel = selector === undefined ? CITATIONS : "return { markdown, source: 'converted' };";
  const nodes = selector === undefined ? `(document.querySelector('main, [role=main]') || document.body).childNodes` : `[${find(selector)}]`;
  return String.raw`(async () => {
  const result = await (async () => {${own}
  const linkText = ${linkText};
  ${TO_MARKDOWN}
  const markdown = convert(${nodes});
  ${withPanel}
  })();
  return { ...result, url: location.href, title: document.title };
})()`;
}

// Compiles `body` without running it: whether the code parses that way.
const AsyncFunction = (Object.getPrototypeOf(async function () {}) as { constructor: unknown }).constructor as new (body: string) => unknown;
function parses(body: string): boolean {
  try {
    new AsyncFunction(body);
    return true;
  } catch {
    return false;
  }
}

/** `run-code`'s script (spec F18). Code that parses as one expression is
 *  evaluated as one, so an IIFE gives its value; any other code is the body
 *  of an async function, so `return` and `await` work. It must also parse as
 *  a body on its own: `1), x = (2` reads as an expression only inside the
 *  wrapper's parentheses. The page answers `{ value }`, or `{ fn: true }` for
 *  a function result (a playwright-cli `async page => …` snippet), which the
 *  command refuses. Parsed here, in Bun: a page's CSP may forbid `Function`. */
export function runCodeScript(code: string): string {
  const expression = parses(`return (\n${code}\n);`) && parses(code);
  const run = expression ? `(\n${code}\n)` : `(async () => {\n${code}\n})()`;
  return `(async () => {
  const value = await ${run};
  return typeof value === 'function' ? { fn: true } : { value };
})()`;
}

/** The ref's element in the live page, as a CSS_PATH computed now.
 *  { gone: true } when the page is not the document `doc` names: no ref
 *  store, or another store's id. null when the element is gone: a ref this
 *  document never handed out, an element collected or no longer connected. An element whose
 *  role or name (as the snapshot computes them) differs from the saved ref's
 *  answers { changed: { role, name } }, before any scroll. It also scrolls
 *  the element to the centre when it is outside the viewport or its centre
 *  point is covered (a fixed header), as playwright-cli does before acting:
 *  WebKit's native click waits for its target to be hittable, so a link below
 *  the fold timed out (spec F8). Here it costs no round trip. With `hit`,
 *  a visible element still covered at its centre after the scroll answers
 *  { covered: { role, name, tag } } for what covers it: the native click
 *  would wait out the budget for it, or press what the page put there (#112).
 *  With `hit: "label"`, the element's own <label> on top counts as the element (#113). */
export function resolveRefScript(
  ref: { id: string; role: string; name: string },
  opts: { enabled?: boolean; doc?: string; hit?: boolean | "label"; scroll?: boolean } = {},
): string {
  // With `enabled`, a disabled element (DISABLED, the snapshot's rule)
  // answers { disabled: true } instead, before any scroll: click, check and
  // uncheck refuse it at no extra round trip.
  const enabled = opts.enabled
    ? String.raw`
  if (isDisabled(el, role)) return { disabled: true };`
    : "";
  // Bun's selector click waits on this same test (kActionabilityJS in its
  // WebViewHost.cpp): a stricter one would refuse what it clicks.
  const covered = opts.hit
    ? String.raw`
  const area = el.getBoundingClientRect();
  const shown = area.width > 0 && area.height > 0 && el.checkVisibility() && getComputedStyle(el).visibility === 'visible';
  const top = shown ? document.elementFromPoint(area.left + area.width / 2, area.top + area.height / 2) : null;
  if (top && top !== el && !el.contains(top)${opts.hit === "label" ? " && ![...(el.labels || [])].some((l) => l.contains(top))" : ""}) {
    return { covered: { role: ariaRole(top) || 'generic', name: nameOf(top), tag: tagOf(top).toLowerCase() } };
  }`
    : "";
  const scroll =
    opts.scroll === false
      ? ""
      : String.raw`
  const r = el.getBoundingClientRect();
  const outside = r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth;
  // In view but under something else, like a fixed header: the point a
  // click lands on belongs to another element. Asked of the element's own
  // root, so a shadow root does not answer with its host.
  const hit = outside ? null : el.getRootNode().elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  if (outside || (hit && hit !== el && !el.contains(hit))) {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  }`;
  return String.raw`(() => {
  const store = window[Symbol.for('bowser.aria-refs')];
  if (store?.doc !== ${JSON.stringify(opts.doc ?? null)}) return { gone: true };
  const el = store?.byRef?.get(${JSON.stringify(ref.id)})?.deref();
  if (!el || !el.isConnected) return null;
  ${ROLE_NAME}
  const role = tagOf(el) === 'IFRAME' ? 'iframe' : ariaRole(el) || 'generic';
  // Named as if shown when hidden now: a hidden element's name is '', and
  // an action on a hidden ref must still go through (tests/e2e-stale-ref.test.ts).
  const hidden = role !== 'iframe' && nameHidden(el);
  const name = role === 'iframe' ? '' : nameOf(el, hidden ? el : undefined);
  // A descendant's visibility:hidden may be its own or el's, inherited (#95): either name is el's.
  const same = name === ${JSON.stringify(ref.name)} || (hidden && nameOf(el, el, true) === ${JSON.stringify(ref.name)});
  if (role !== ${JSON.stringify(ref.role)} || !same) return { changed: { role, name } };${enabled}${scroll}${covered}
  ${CSS_PATH}
  return cssPath(el);
})()`;
}
