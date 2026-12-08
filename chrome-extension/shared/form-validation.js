/**
 * 同步原生 :user-invalid 样式与 aria-invalid / aria-describedby，
 * 并通过单一 polite live region 在交互后播报表单校验错误。
 */

export function initAccessibleValidation(root = document) {
  const announcer = document.createElement('div');
  announcer.setAttribute('aria-live', 'polite');
  announcer.className = 'visually-hidden';
  document.body.append(announcer);

  let announceTimer = null;
  let announcedField = null;
  const flagged = new WeakSet();
  const announced = new WeakSet();

  const linkError = (el, shown) => {
    const errorId = el.dataset.error;
    if (!errorId) return;
    const ids = (el.getAttribute('aria-describedby') || '')
      .split(/\s+/)
      .filter((id) => id && id !== errorId);
    if (shown) ids.push(errorId);
    if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
    else el.removeAttribute('aria-describedby');
  };

  const announceError = (el) => {
    const errorEl = el.dataset.error ? document.getElementById(el.dataset.error) : null;
    if (!errorEl) return;
    const label = el.labels?.[0]?.textContent?.trim();
    const prefix = label ? `${label}: ` : '';
    clearTimeout(announceTimer);
    announcer.textContent = '';
    announcedField = el;
    announceTimer = setTimeout(() => {
      announcer.textContent = `${prefix}${errorEl.textContent.replace(/\s+/g, ' ').trim()}`;
    }, 300);
  };

  const syncAria = (el, shouldAnnounce = false) => {
    if (!el || !el.matches?.('input, select, textarea')) return;
    const invalid = el.matches(':user-invalid');
    if (invalid) {
      if (shouldAnnounce && !announced.has(el)) {
        announceError(el);
        announced.add(el);
      }
      el.setAttribute('aria-invalid', 'true');
      linkError(el, true);
      flagged.add(el);
    } else if (flagged.has(el) || el.getAttribute('aria-invalid') !== 'true') {
      el.setAttribute('aria-invalid', 'false');
      linkError(el, false);
      flagged.delete(el);
      announced.delete(el);
      if (announcedField === el) {
        clearTimeout(announceTimer);
        announcer.textContent = '';
      }
    }
  };

  root.querySelectorAll('input, select, textarea').forEach((el) => syncAria(el));

  root.addEventListener('blur', (e) => syncAria(e.target, true), true);
  root.addEventListener('input', (e) => {
    if (e.target?.hasAttribute?.('aria-invalid')) syncAria(e.target);
  });
  root.addEventListener('change', (e) => syncAria(e.target, true), true);
  root.addEventListener(
    'invalid',
    (e) => {
      announced.add(e.target);
      syncAria(e.target);
    },
    true,
  );
  root.addEventListener(
    'reset',
    (e) => {
      const form = e.target;
      if (form?.elements) {
        setTimeout(() => [...form.elements].forEach((el) => syncAria(el)));
      }
    },
    true,
  );
}
