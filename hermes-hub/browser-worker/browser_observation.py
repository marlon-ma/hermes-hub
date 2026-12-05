"""Bounded, visible DOM observations and conservative interaction recovery.

References live only in this page connection and are invalidated by navigation
or a newer snapshot. Page scripts/hidden application state are never inspected.
"""
from __future__ import annotations

import re
import json
import uuid
from contextlib import contextmanager
from typing import Any


# The value the observation reports for a field whose contents must never be
# read back: passwords, one-time codes, card fields. The JS below emits the same
# literal and marks such controls `sensitive`, so consumers test the flag rather
# than the string.
REDACTED = '[redacted]'
# Dialog kinds the classifier assigns that require the owner rather than a
# dismissal. Anything else it reports is a `notice`.
CAPTCHA_REQUIRED, LOGIN_REQUIRED, CONFIRMATION_REQUIRED, NOTICE = (
    'captcha_required', 'login_required', 'confirmation_required', 'notice')
TAKEOVER_DIALOG_KINDS = (CAPTCHA_REQUIRED, LOGIN_REQUIRED, CONFIRMATION_REQUIRED)
# Visible page text carried on every snapshot, in bytes. Bounded on its own so
# it can never evict controls from the snapshot's byte budget.
TEXT_BYTES = 4000


class ObservationError(RuntimeError):
    def __init__(self, code: str, message: str, observation: dict | None = None):
        super().__init__(message)
        self.code, self.message, self.observation = code, message, observation


# Kept in one expression so naming/ref checks use exactly the same DOM rules.
DOM_HELPERS = r"""
const visible = el => {
  const rect = el.getBoundingClientRect(), style = getComputedStyle(el);
  return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'
    && !el.closest('[hidden], [aria-hidden="true"]') && el.type !== 'hidden';
};
const clean = (text, max=160) => (text || '').replace(/\s+/g, ' ').trim().slice(0,max);
const name = el => clean(el.getAttribute('aria-label') ||
  (el.getAttribute('aria-labelledby') || '').split(/\s+/).map(id => document.getElementById(id)?.innerText || '').join(' ') ||
  Array.from(el.labels || []).map(label => label.innerText).join(' ') ||
  el.getAttribute('alt') || el.getAttribute('title') || el.getAttribute('placeholder') ||
  (['BUTTON','A','SUMMARY','OPTION'].includes(el.tagName) || el.getAttribute('role') ? el.innerText : ''));
const role = el => el.getAttribute('role') || ({BUTTON:'button', A:'link', SELECT:'combobox', TEXTAREA:'textbox', SUMMARY:'button', DIALOG:'dialog'})[el.tagName] ||
  (el.tagName === 'INPUT' ? ({checkbox:'checkbox',radio:'radio',button:'button',submit:'button',range:'slider'})[el.type] || 'textbox' : 'generic');
const selector = el => {
  const parts = [];
  while (el && el.nodeType === 1) {
    const tag = el.tagName.toLowerCase();
    const siblings = el.parentElement ? Array.from(el.parentElement.children).filter(s => s.tagName === el.tagName) : [el];
    parts.unshift(`${tag}:nth-of-type(${siblings.indexOf(el)+1})`);
    el = el.parentElement;
  }
  return parts.join(' > ');
};
const sensitive = el => el.type === 'password' || /one-time-code|cc-/.test(el.autocomplete || '');
const describe = el => ({role:role(el), name:name(el), tag:el.tagName.toLowerCase(), type:el.getAttribute('type') || '',
  disabled:!!el.disabled || el.getAttribute('aria-disabled') === 'true',
  checked:typeof el.checked === 'boolean' ? el.checked : el.getAttribute('aria-checked'),
  sensitive:sensitive(el),
  value:sensitive(el) ? '[redacted]' :
    (['INPUT','TEXTAREA','SELECT'].includes(el.tagName) ? clean(el.value,160) : undefined),
  options:el.tagName === 'SELECT' ? Array.from(el.options).slice(0,30).map(o => ({label:clean(o.label),value:clean(o.value),selected:o.selected})) : undefined,
  selector:selector(el)});
"""


class BrowserObservation:
    KEYS = {'Enter', 'Tab', 'Shift+Tab', 'Escape', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Backspace', 'Delete'}

    def __init__(self, page: Any):
        self.page = page
        self.page_id = uuid.uuid4().hex
        self._snapshot: dict[str, Any] | None = None
        self._control_selectors: dict[str, str] = {}
        self._node_refs = None

    def invalidate(self):
        self._snapshot = None
        self._control_selectors.clear()
        if self._node_refs is not None:
            try:
                self._node_refs.dispose()
            except Exception:
                pass
            self._node_refs = None

    def snapshot(self, selector: str | None = None, *, compact: bool = False) -> dict[str, Any]:
        self.invalidate()
        # Capture descriptions and their exact DOM nodes in the same browser
        # turn. Re-querying selectors in a later call could bind replacements
        # to metadata that still describes the original controls.
        self._node_refs = self.page.evaluate_handle("(scope) => {" + DOM_HELPERS + r"""
          const root = scope ? document.querySelector(scope) : document;
          const nodes = root ? Array.from(root.querySelectorAll('input,select,textarea,button,[role="button"],[role="checkbox"],[role="radio"],[role="combobox"],summary,a[href]')).filter(visible) : [];
          const dialogs = Array.from(document.querySelectorAll('dialog,[role="dialog"],[aria-modal="true"]')).filter(visible).slice(0,5);
          const controls = nodes.slice(0,100);
          const refs = Object.fromEntries(controls.map((el,index) => [`c${index+1}`, el]));
          const describedDialogs = dialogs.map(d => ({name:name(d), text:clean(d.innerText,1200), selector:selector(d),
            credential_fields:!!d.querySelector('input[type=password],input[autocomplete=one-time-code]'),
            controls:Array.from(d.querySelectorAll('button,[role="button"]')).filter(visible).slice(0,20).map(el => {
              const control = describe(el);
              refs[`dismiss:${control.selector}`] = el;
              return control;
            })}));
          return {...refs,
            observation:{url:location.href, document_id:String(performance.timeOrigin), title:clean(document.title,256),
            text:clean(document.body ? document.body.innerText : '', 8000),
            controls:controls.map(describe), truncated:nodes.length>100,
            dialogs:describedDialogs}};
        }""", selector)
        result = self._node_refs.evaluate('(snapshot) => snapshot.observation')
        result['page_id'] = self.page_id
        result['snapshot_id'] = uuid.uuid4().hex
        # Cap by bytes, not characters: CJK text is three bytes a character.
        text = result.get('text', '').encode()
        if len(text) > TEXT_BYTES:
            result['text'] = text[:TEXT_BYTES].decode(errors='ignore')
            result['text_truncated'] = True
        for index, control in enumerate(result['controls']):
            control['ref'] = f'c{index + 1}'
        # DOM output has a hard byte budget even on pages with huge selects.
        controls, size = [], 0
        for control in result['controls']:
            if len(control.get('options') or []) > 8:
                control['options'] = control['options'][:8]
                control['options_truncated'] = True
            # Long structural selectors cannot pass the broker's 500-character
            # limit. Keep them privately for ref/node validation, without
            # spending the model's observation budget on unusable arguments.
            self._control_selectors[control['ref']] = control['selector']
            if compact or len(control['selector']) > 500:
                control.pop('selector')
            cost = len(json.dumps(control).encode())
            if size + cost > 22000:
                result['truncated'] = True
                break
            controls.append(control)
            size += cost
        result['controls'] = controls
        for dialog in result['dialogs']:
            text = (dialog['name'] + ' ' + dialog['text']).lower()
            if re.search(r'captcha|verify you are human|security check|验证码', text):
                kind = CAPTCHA_REQUIRED
            elif dialog['credential_fields'] or re.search(r'\bsign[ -]?in\b|\blog[ -]?in\b|two.factor|登录', text):
                kind = LOGIN_REQUIRED
            elif re.search(r'\bterms\b|\bconsent\b|\bagree\b|cookie|privacy|条款|同意', text):
                kind = CONFIRMATION_REQUIRED
            else:
                kind = NOTICE
            dialog['kind'] = kind
            dialog['controls'] = dialog['controls'][:5]
            dialog['dismiss_controls'] = [c for c in dialog['controls'] if not c['disabled'] and c['name'].lower() in {'close', 'got it', 'not now', 'dismiss', '关闭', '知道了'}] if kind == NOTICE else []
        # Keep navigation identity exact internally while bounding the tool's
        # display URL. Drop references rather than emitting partial selectors.
        display = {**result, 'url': result['url'][:2000]}
        if display['url'] != result['url']:
            display['url_truncated'] = True
        def encoded_size():
            return len(json.dumps(display).encode())
        while encoded_size() > 32000 and controls:
            controls.pop()
            result['truncated'] = display['truncated'] = True
        if encoded_size() > 32000:
            for dialog in result['dialogs']:
                dialog['controls'] = []
                dialog['dismiss_controls'] = []
                dialog.pop('selector', None)
            result['truncated'] = display['truncated'] = True
        while encoded_size() > 32000 and any(d['text'] for d in result['dialogs']):
            largest = max(result['dialogs'], key=lambda d: len(d['text']))
            largest['text'] = largest['text'][:len(largest['text']) // 2]
        self._snapshot = result
        return display

    def resolve(self, args: dict[str, Any]):
        if args.get('ref'):
            saved = self._snapshot
            identity = self.page.evaluate('() => ({url:location.href,document_id:String(performance.timeOrigin)})')
            if not saved or args.get('snapshot_id') != saved['snapshot_id'] or any(identity[k] != saved[k] for k in identity):
                raise ObservationError('stale_observation', 'Observe this page again before using a control reference.')
            control = next((c for c in saved['controls'] if c['ref'] == args['ref']), None)
            if control is None:
                raise ObservationError('stale_observation', 'The control reference is not in the current snapshot.')
            locator = self.page.locator(self._control_selectors[control['ref']])
            if locator.count() != 1 or not locator.is_visible():
                raise ObservationError('stale_observation', 'The observed control is no longer visible.')
            original = self._node_refs.get_property(args['ref']) if self._node_refs is not None else None
            try:
                same_node = original is not None and locator.evaluate('(el, original) => el === original', original)
            except Exception:
                same_node = False
            finally:
                if original is not None:
                    original.dispose()
            if not same_node:
                raise ObservationError('stale_observation', 'The observed control was replaced; observe the page again.')
            current = locator.evaluate('(el) => {' + DOM_HELPERS + 'return describe(el);}')
            if any(current.get(k) != control.get(k) for k in ('name', 'role', 'tag', 'type', 'disabled')):
                raise ObservationError('stale_observation', 'The control changed; observe the page again.')
            return locator
        selector = args.get('selector')
        if not isinstance(selector, str) or not 1 <= len(selector) <= 500:
            raise ObservationError('invalid_selector', 'Provide a selector or a reference and snapshot_id.')
        return self.page.locator(selector)

    @staticmethod
    def timeout(args: dict[str, Any]) -> int:
        return max(100, min(int(args.get('timeout') or 3000), 10000))

    @contextmanager
    def action_target(self, args: dict[str, Any]):
        """Refs bind the original node through Playwright's actionability wait.

        Reusable selectors keep normal locator semantics. A changed value alone
        does not invalidate refs, so filling one form needs only one snapshot.
        """
        locator = self.resolve(args)
        if not args.get('ref'):
            yield locator
            return
        original = self._node_refs.get_property(args['ref']).as_element() if self._node_refs is not None else None
        try:
            saved = next((control for control in (self._snapshot or {}).get('controls', []) if control['ref'] == args['ref']), None)
            if original is None or saved is None or not original.evaluate('(el) => el.isConnected'):
                raise ObservationError('stale_observation', 'The observed control was replaced; observe again.')
            current = original.evaluate('(el) => {' + DOM_HELPERS + 'return describe(el);}')
            if any(current.get(key) != saved.get(key) for key in ('name', 'role', 'tag', 'type', 'disabled')):
                raise ObservationError('stale_observation', 'The observed control changed; observe again.')
            yield original
        finally:
            if original is not None:
                original.dispose()

    def click(self, args: dict[str, Any]) -> dict[str, Any]:
        from playwright.sync_api import TimeoutError as PlaywrightTimeout
        locator = self.resolve(args)
        timeout = self.timeout(args)
        recovery = None
        original = None
        signature = None
        try:
            try:
                original = (self._node_refs.get_property(args['ref']).as_element()
                            if args.get('ref') and self._node_refs is not None
                            else locator.element_handle(timeout=min(timeout, 1200)))
                if original is not None:
                    signature = original.evaluate('(el) => {' + DOM_HELPERS + 'return describe(el);}')
                # Trial verifies actionability without firing the requested click.
                locator.click(trial=True, timeout=min(timeout, 1200))
            except PlaywrightTimeout:
                observation = self.snapshot()
                if locator.count() == 0:
                    raise ObservationError('target_not_found', 'The requested target is not present.', observation)
                dialogs = observation['dialogs']
                blocked = next((d for d in dialogs if d['kind'] != 'notice'), None)
                if blocked:
                    raise ObservationError(blocked['kind'], 'Human input is needed before this interaction can continue.', observation)
                dismiss = dialogs[0]['dismiss_controls'] if len(dialogs) == 1 else []
                if len(dismiss) != 1:
                    raise ObservationError('target_obscured', 'The target is not actionable. Inspect the visible controls before continuing.', observation)
                candidate = dismiss[0]
                # Recovery is a real click too: keep its observed dismissal
                # node bound while Playwright waits instead of retargeting a
                # replacement control at the same structural selector.
                dismiss_target = (self._node_refs.get_property('dismiss:' + candidate['selector']).as_element()
                                  if self._node_refs is not None else None)
                try:
                    if dismiss_target is None or not dismiss_target.evaluate('(el) => el.isConnected'):
                        raise ObservationError('stale_observation', 'The notice changed before dismissal; observe again.', observation)
                    current = dismiss_target.evaluate('(el) => {' + DOM_HELPERS + 'return describe(el);}') if dismiss_target is not None else None
                    if current is None or any(current.get(key) != candidate.get(key) for key in ('name', 'role', 'tag', 'type', 'disabled')):
                        raise ObservationError('stale_observation', 'The notice changed before dismissal; observe again.', observation)
                    dismiss_target.click(timeout=timeout)
                finally:
                    if dismiss_target is not None:
                        dismiss_target.dispose()
                recovery = {'dismissed': candidate['name'], 'attempts': 1}
                self.snapshot()
                # Closing a dialog can reorder siblings. A structural selector
                # must still identify the original DOM node, never a new button.
                if original is None or not original.evaluate('(el) => el.isConnected') or locator.count() != 1 or not locator.evaluate('(el, original) => el === original', original):
                    raise ObservationError('stale_observation', 'The target changed after dismissing the notice; observe again.', self._snapshot)
                current = original.evaluate('(el) => {' + DOM_HELPERS + 'return describe(el);}')
                if signature and any(current.get(key) != signature.get(key) for key in ('name', 'role', 'tag', 'type', 'disabled')):
                    raise ObservationError('stale_observation', 'The target changed after dismissing the notice; observe again.', self._snapshot)
                # At most one recovery. A second blocker is an explicit error.
                try:
                    locator.click(trial=True, timeout=timeout)
                except PlaywrightTimeout:
                    raise ObservationError('target_obscured', 'The target remains blocked after dismissing the notice.', self.snapshot())
            # A successful trial can also wait while the DOM is replaced. Check
            # identity after *every* trial, then act on the bound original handle;
            # a locator would re-resolve and could click a new node during its wait.
            if original is None or not original.evaluate('(el) => el.isConnected') or locator.count() != 1 or not locator.evaluate('(el, original) => el === original', original):
                raise ObservationError('stale_observation', 'The target changed while waiting; observe the page again.')
            current = original.evaluate('(el) => {' + DOM_HELPERS + 'return describe(el);}')
            if signature and any(current.get(key) != signature.get(key) for key in ('name', 'role', 'tag', 'type', 'disabled')):
                raise ObservationError('stale_observation', 'The target changed while waiting; observe the page again.')
            # Never retry the real action: a timeout can happen after side effects.
            original.click(timeout=timeout)
            self.invalidate()
            return {'ok': True, **({'recovery': recovery} if recovery else {})}
        finally:
            if original is not None:
                original.dispose()

    def select_option(self, args: dict[str, Any]) -> dict[str, Any]:
        value, label = args.get('value'), args.get('label')
        if (value is None) == (label is None) or not isinstance(value if value is not None else label, str):
            raise ObservationError('invalid_option', 'Provide exactly one option value or label.')
        with self.action_target(args) as target:
            chosen = target.select_option(**({'value': value} if value is not None else {'label': label}), timeout=self.timeout(args))
        return {'ok': True, 'selected': chosen}

    def press_key(self, args: dict[str, Any]) -> dict[str, Any]:
        if args.get('key') not in self.KEYS:
            raise ObservationError('invalid_key', 'This key is not supported. Use a named form-navigation key.')
        with self.action_target(args) as target:
            target.press(args['key'], timeout=self.timeout(args))
        self.invalidate()
        return {'ok': True}
