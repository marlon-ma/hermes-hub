"""Browser Use Cloud V4 lifecycle for an isolated, operator-run trial.

No hosted Agent calls. No credentials or CDP/live URLs belong in logs or Hub
rows. A disconnected CDP socket does not stop a billable cloud browser.
"""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from uuid import UUID, uuid4


class CloudError(RuntimeError):
    """Safe, actionable message without provider response bodies or URLs."""


@dataclass(frozen=True)
class CloudBrowser:
    id: str
    cdp_url: str = field(repr=False)


def browser_id(value):
    try:
        return str(UUID(value))
    except (ValueError, TypeError, AttributeError):
        raise ValueError('Expected a browser UUID.') from None


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # Never forward the API key to a redirect destination.
        return None


class BrowserUseCloud:
    BASE_URL = 'https://api.browser-use.com/api/v4'

    def __init__(self, api_key=None, *, opener=None):
        self._key = (api_key if api_key is not None else os.getenv('BROWSER_USE_API_KEY', '')).strip()
        if not self._key:
            raise CloudError('Configure the server-only BROWSER_USE_API_KEY before running a cloud trial.')
        self._opener = opener or urllib.request.build_opener(_NoRedirect()).open

    def _request(self, method, path, body=None):
        request = urllib.request.Request(
            self.BASE_URL + path, method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={'X-Browser-Use-API-Key': self._key, 'Content-Type': 'application/json'},
        )
        try:
            with self._opener(request, timeout=30) as response:
                payload = json.loads(response.read(1_000_000))
            if not isinstance(payload, dict):
                raise ValueError('Expected an object')
            return payload
        except urllib.error.HTTPError as error:
            status = error.code
            error.close()
            raise CloudError(f'Browser Use returned HTTP {status}; check the project balance, limits and API key.') from None
        except (OSError, ValueError):
            raise CloudError('Browser Use did not return a valid response; the request outcome is unknown.') from None

    def create(self, *, timeout_minutes=5, proxy_country=None, trial_id=None):
        if type(timeout_minutes) is not int or not 1 <= timeout_minutes <= 15:
            raise ValueError('Trial timeout must be 1–15 minutes.')
        if proxy_country is not None and (not isinstance(proxy_country, str)
                or len(proxy_country) != 2 or not proxy_country.isascii() or not proxy_country.isalpha()):
            raise ValueError('Use a two-letter proxy country or None for direct traffic.')
        trial_id = trial_id or str(uuid4())
        body = {
            'timeout': timeout_minutes, 'proxyCountryCode': proxy_country.lower() if proxy_country else None,
            'enableRecording': False, 'browserScreenWidth': 1440, 'browserScreenHeight': 900,
            'metadata': {'application': 'saad-browser-trial', 'trial_id': trial_id},
        }
        try:
            payload = self._request('POST', '/browsers', body)
        except CloudError as error:
            # No retry: a timeout or 5xx can still have created a paid browser.
            raise CloudError(f'{error} A browser may have started. Inspect trial_id={trial_id} in Cloud before retrying; the requested lifetime is {timeout_minutes} minutes.') from None
        try:
            session_id = browser_id(payload.get('id'))
        except ValueError:
            raise CloudError(f'Cloud returned no usable browser ID. Inspect trial_id={trial_id} in Cloud; do not retry the create blindly.') from None
        cdp = payload.get('cdpUrl')
        try:
            parsed = urllib.parse.urlsplit(cdp) if isinstance(cdp, str) else None
            # The live API may return an HTTPS CDP discovery endpoint rather
            # than a WebSocket URL. Playwright supports both TLS transports.
            valid = payload.get('status') == 'active' and parsed and parsed.scheme in {'wss', 'https'} and parsed.hostname and not parsed.username and not parsed.password
        except ValueError:
            valid = False
        if not valid:
            self.stop(session_id)
            raise CloudError('Cloud returned an unusable browser connection; the browser was stopped.')
        return CloudBrowser(session_id, cdp)

    def get(self, session_id):
        session_id = browser_id(session_id)
        payload = self._request('GET', '/browsers/' + session_id)
        if payload.get('id') != session_id:
            raise CloudError('Cloud returned a different browser identity.')
        return payload

    def stop(self, session_id):
        session_id = browser_id(session_id)
        try:
            payload = self._request('PATCH', '/browsers/' + session_id, {'action': 'stop'})
        except CloudError:
            # A lost stop response may still mean success. Read, never create.
            try:
                payload = self.get(session_id)
            except CloudError:
                payload = {}
        if payload.get('id') != session_id or payload.get('status') != 'stopped':
            raise CloudError(f'Cloud stop not confirmed for browser {session_id}. Stop it in the Cloud dashboard; billing may continue until its timeout.')
        return payload
