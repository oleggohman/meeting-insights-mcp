# Meeting Insights MCP server in gateway mode (Streamable HTTP behind LiteLLM).
# dist/index.js is the committed, self-contained bundle: no npm install needed.
# Settings (API keys, MeetingInsights_AUTH_*, gateway secret) come from the
# environment at run time; none are baked into the image.
FROM node:22.23.5-alpine3.24

ENV NODE_ENV=production
ENV MeetingInsights_MODE=gateway

WORKDIR /app

COPY --chown=root:root package.json LICENSE THIRD_PARTY_NOTICES ./
COPY --chown=root:root dist/index.js dist/index.js

# The node user (uid 1000) ships with the base image; the files stay root-owned
# and read-only to it.
USER node

EXPOSE 8080

# Alpine has no curl; probe with node's built-in fetch.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.MeetingInsights_HTTP_PORT || 8080) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "dist/index.js"]
