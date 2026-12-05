FROM ghcr.io/steel-dev/steel-browser@sha256:b0a3253a96a11e861ccfbb61ccb6679b801b94070ddf5463c29f4df97395d85d
COPY fix-profile-directory.mjs /app/hermes-fix-profile-directory.mjs
RUN node /app/hermes-fix-profile-directory.mjs && node --check /app/api/build/services/session.service.js && node --check /app/api/build/services/cdp/cdp.service.js
LABEL hermes.browser.profile-isolation="v3"
