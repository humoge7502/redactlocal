# RedactLocal Enterprise API — container image.
#
# Two things about this image are deliberate and worth stating.
#
# 1. It installs devDependencies too. `src/verify/verify.js` imports
#    `pdfjs-dist` at runtime for check 13 (independent parser validation) and
#    reports INCOMPLETE when it is missing. A production image built with
#    `--omit=dev` would install cleanly and then quietly weaken every
#    verification it produced. The dependency stays.
#
# 2. It runs as a non-root user. The engine parses attacker-supplied
#    documents; a parser bug should not be able to escalate by writing to the
#    image filesystem.
#
# The base server binds 127.0.0.1 by default. Inside a container namespace
# that address is reachable by nothing outside the container, so `-p` alone
# would publish a port that refuses every connection. The image therefore sets
# REDACTLOCAL_HOST=0.0.0.0 to make the API reachable at all — which moves the
# security boundary from the bind address to the port publish. Publish to
# loopback unless the deployment genuinely fronts this API:
#
#     docker run -p 127.0.0.1:8787:8787 ...   # host-local only (preferred)
#     docker run -p 8787:8787 ...             # reachable from the network
#
# Nothing in this image authenticates the network path; that is the operator's
# TLS terminator and network policy.

FROM node:26-alpine

WORKDIR /app

# Copy manifests first so a source-only change does not invalidate the
# dependency layer.
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# Python is a test-time requirement, not a runtime one, and it is installed
# here deliberately rather than dropped from the suite.
#
# `npm test` ends with `python sdk/python/test_client.py`. The CI job "full
# suite inside the image" runs exactly `npm test` against this image, so a
# base without Python makes that step die with exit code 127 — which is what
# it did on every push until this line existed. Dropping the Python SDK suite
# from `npm test` would have made the red go away while quietly removing
# coverage, so the image gained the interpreter instead. Alpine's `python3`
# package also installs the `python` symlink the test chain invokes.
RUN apk add --no-cache python3

COPY . .

# The API writes job and organisation state to REDACTLOCAL_DATA. Own it so the
# unprivileged user can create it on first run.
RUN mkdir -p /app/data && chown -R node:node /app

USER node

ENV NODE_ENV=production \
    REDACTLOCAL_PORT=8787 \
    REDACTLOCAL_HOST=0.0.0.0 \
    REDACTLOCAL_DATA=/app/data

EXPOSE 8787

# No curl in the slim base; use node itself so the probe adds no package.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.REDACTLOCAL_PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.mjs"]
