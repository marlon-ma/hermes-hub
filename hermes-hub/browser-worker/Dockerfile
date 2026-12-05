FROM python:3.13-slim

RUN useradd --create-home --uid 10001 browser-worker
WORKDIR /app
# Playwright drives Steel's Chrome over CDP (connect_over_cdp); no browser
# binary is downloaded because the browser itself runs inside the Steel
# container.
RUN pip install --no-cache-dir "playwright>=1.49,<2"
COPY --chown=browser-worker:browser-worker --chmod=0500 browser_worker.py browser_actions.py browser_observation.py \
    jev_decision.py decision_client.py browser_pursue.py pursuit_runtime.py text_client.py /app/
USER browser-worker
CMD ["python", "/app/browser_worker.py"]
