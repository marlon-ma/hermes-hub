"""Observation fixtures shared by the offline v2 tests. Not a test module."""
from __future__ import annotations

from typing import Any


def control(ref: str, role: str, name: str, *, tag: str = 'input', type: str = 'text', **extra: Any) -> dict[str, Any]:
    return {'ref': ref, 'role': role, 'tag': tag, 'type': type, 'name': name, 'disabled': False, **extra}


def page(
    url: str = 'https://example.test/',
    controls: list[dict[str, Any]] | None = None,
    dialogs: list[dict[str, Any]] | None = None,
    snapshot: str = 'snap-1',
    text: str = '',
) -> dict[str, Any]:
    """A two-control page: one query field, one submit button."""
    return {
        'url': url,
        'title': 'Example',
        'snapshot_id': snapshot,
        'text': text,
        'controls': controls if controls is not None else [
            control('c1', 'textbox', 'Query', value=''),
            control('c2', 'button', 'Search', tag='button', type='submit'),
        ],
        'dialogs': dialogs or [],
    }


def search_page(**overrides: Any) -> dict[str, Any]:
    """A flight-search form: two text fields, a native select, a submit, a
    checkbox and one disabled button. Selectors are present so tests can prove
    they never reach the model."""
    base = page(
        url='https://example.test/search',
        controls=[
            control('c1', 'textbox', 'Where from?', value='San Francisco', selector='form > input:nth-of-type(1)'),
            control('c2', 'textbox', 'Where to?', value='', selector='form > input:nth-of-type(2)'),
            control('c3', 'combobox', 'Cabin', tag='select', type='', value='economy',
                    selector='form > select:nth-of-type(1)',
                    options=[{'label': 'Economy', 'value': 'economy'}, {'label': 'Business', 'value': 'business'}]),
            control('c4', 'button', 'Search', tag='button', type='submit', selector='form > button:nth-of-type(1)'),
            control('c5', 'checkbox', 'Direct only', type='checkbox', checked=False, selector='form > input:nth-of-type(3)'),
            control('c6', 'button', 'Unavailable', tag='button', type='button', disabled=True,
                    selector='form > button:nth-of-type(2)'),
        ],
    )
    base['title'] = 'Search'
    base['page_id'] = 'page-1'
    base['truncated'] = False
    base.update(overrides)
    return base


def answer(choice: str, probabilities: Any, confidence: float = 0.9) -> dict[str, Any]:
    return {'choice': choice, 'probabilities': probabilities, 'confidence': confidence}
