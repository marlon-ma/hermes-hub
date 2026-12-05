"""One bounded action contract shared by Steel and the local Chrome runner."""
from __future__ import annotations

import base64
import binascii
from typing import Any

from browser_observation import BrowserObservation, ObservationError


def execute_page_action(page: Any, observation: BrowserObservation, name: str, args: dict) -> dict:
    if name == 'observe':
        return observation.snapshot(args.get('selector'), compact=args.get('compact') is True)
    if name == 'navigate':
        page.goto(args.get('url', ''), timeout=max(100, min(int(args.get('timeout') or 30000), 60000)), wait_until='domcontentloaded')
        observation.invalidate()
        return {'url': page.url, 'title': page.title() or '', 'page_id': observation.page_id}
    if name == 'click':
        return observation.click(args)
    if name == 'type':
        with observation.action_target(args) as target:
            target.fill(args.get('text', ''), timeout=observation.timeout(args))
        return {'ok': True}
    if name == 'select_option':
        return observation.select_option(args)
    if name == 'press_key':
        return observation.press_key(args)
    if name == 'upload':
        try:
            content = base64.b64decode(args.get('content_base64', ''), validate=True)
        except (ValueError, binascii.Error) as error:
            raise ObservationError('bad_upload', 'The upload payload is not valid base64.') from error
        if not content or len(content) > 2359296:
            raise ObservationError('bad_upload', 'The upload is empty or exceeds the size limit.')
        from browser_worker import _guess_mime
        filename = args.get('filename', 'attachment')
        with observation.action_target(args) as target:
            target.set_input_files({'name': filename, 'mimeType': args.get('mime_type') or _guess_mime(filename), 'buffer': content}, timeout=max(100, min(int(args.get('timeout') or 20000), 60000)))
        observation.invalidate()
        return {'ok': True, 'filename': filename, 'bytes': len(content)}
    if name == 'screenshot':
        # Viewport images are both smaller and consistent with the live preview.
        requested_full_page = bool(args.get('full_page', False))
        full_page = requested_full_page
        data = page.screenshot(type='jpeg', quality=70, full_page=full_page, timeout=10000)
        if len(data) > 400000:
            full_page = False
            data = page.screenshot(type='jpeg', quality=45, full_page=False, timeout=10000)
        if len(data) > 700000:
            raise ObservationError('screenshot_too_large', 'The screenshot exceeds the observation size limit.')
        return {'screenshot_base64': base64.b64encode(data).decode(), 'bytes': len(data), 'format': 'jpeg', 'url': page.url, 'page_id': observation.page_id,
                'screenshot_scope': 'full_page' if full_page else 'viewport', 'full_page': full_page,
                'requested_full_page': requested_full_page,
                **({'downgrade_reason': 'image_size_budget'} if requested_full_page and not full_page else {})}
    if name == 'extract':
        selector = args.get('selector')
        if args.get('html'):
            markup = page.locator(selector).inner_html(timeout=5000) if selector else page.content()
            return {'html': (markup or '')[:400000], 'url': page.url}
        text = page.locator(selector or 'body').inner_text(timeout=5000)
        return {'text': (text or '')[:100000], 'url': page.url}
    if name == 'scroll':
        direction = args.get('direction', 'down')
        if direction == 'top':
            page.evaluate('window.scrollTo(0,0)')
        elif direction == 'bottom':
            page.evaluate('window.scrollTo(0,document.body.scrollHeight)')
        elif direction in {'up', 'down'}:
            page.mouse.wheel(0, 800 if direction == 'down' else -800)
        else:
            raise ObservationError('invalid_direction', 'Use up, down, top or bottom.')
        return {'ok': True}
    if name == 'wait':
        page.wait_for_timeout(max(0, min(int(args.get('ms', 1000)), 30000)))
        return {'ok': True}
    raise ObservationError('unsupported_action', 'Unsupported browser action.')
