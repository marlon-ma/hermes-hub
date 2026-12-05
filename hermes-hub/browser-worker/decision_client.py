"""Transport for the decision model: always through the model gateway.

The worker never holds a provider credential and never dials a provider host.
It posts to the gateway with its own runtime token, exactly as the runtimes do
for chat, so the company credential stays in the gateway and the call lands in
the same spend ledger as every other model call.

Unconfigured is a normal state: constructing the client raises
DecisionUnavailable, and the one call site that wires v2 in keeps its
model-driven path instead.
"""
from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
from typing import Any

from jev_decision import build_request, interpret

# Transient upstream conditions. Anything else is returned to the caller, which
# stops the run rather than retrying into a wall.
RETRY_STATUS = {429, 502, 503, 529}
DEFAULT_TIMEOUT = 25.0


class DecisionUnavailable(RuntimeError):
    """The decision model could not be reached, so nothing was executed."""


class DecisionClient:
    def __init__(
        self,
        base_url: str | None = None,
        token: str | None = None,
        *,
        model: str | None = None,
        browser_service: bool = False,
        timeout: float = DEFAULT_TIMEOUT,
        opener=None,
        sleep=time.sleep,
    ) -> None:
        self.base_url = (base_url or os.getenv('MODEL_GATEWAY_BASE_URL', '')).rstrip('/')
        self.token = token or os.getenv('MODEL_GATEWAY_TOKEN', '')
        self.model = model or os.getenv('DECISION_MODEL', 'jev-latest')
        self.path = "/v1/browser/decisions" if browser_service else "/v1/systemone"
        self.timeout = timeout
        self._opener = opener or urllib.request.urlopen
        self._sleep = sleep
        if not self.base_url or not self.token:
            raise DecisionUnavailable('The decision model is not configured for this worker.')

    def post(self, body: dict[str, Any]) -> dict[str, Any]:
        request = urllib.request.Request(
            f'{self.base_url}{self.path}',
            data=json.dumps(body).encode(),
            headers={'Authorization': f'Bearer {self.token}', 'Content-Type': 'application/json'},
            method='POST',
        )
        for attempt in range(3):
            try:
                with self._opener(request, timeout=self.timeout) as response:
                    return json.loads(response.read().decode())
            except OSError as error:  # HTTPError, URLError and socket timeouts all descend from it
                status = getattr(error, 'code', None)
                if (status is None or status in RETRY_STATUS) and attempt < 2:
                    self._sleep(0.5 * 2 ** attempt)
                    continue
                detail = f'returned HTTP {status}' if status is not None else 'could not be reached'
                raise DecisionUnavailable(f'The decision model {detail}; no action executed.') from error

    def decide(
        self,
        observation: dict[str, Any],
        goal: str,
        history: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        """One decision for the current page. Raises rather than guessing.

        The answer space is built once and the reply is validated against that
        same space; page text rides on the observation.
        """
        body, targets = build_request(observation, goal, history, model=self.model)
        return interpret(self.post(body), targets)
