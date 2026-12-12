# Build from the repository root: docker build -f server/Dockerfile -t neuron-server .
# Run read-only, as the unprivileged node user, with one writable volume:
#   docker run --read-only --cap-drop ALL --security-opt no-new-privileges \
#     -v neuron-data:/data -v /etc/neuron-tls:/tls:ro -p 8787:8787 neuron-server
FROM node:22-alpine
WORKDIR /app
# Code is owned by root and not writable by the server user.
COPY server/ /app/server/
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
USER node
VOLUME ["/data"]
EXPOSE 8787
ENTRYPOINT ["node", "/app/server/neuron-server.mjs"]
CMD ["serve", "--data", "/data", "--host", "0.0.0.0", "--port", "8787", "--cert", "/tls/cert.pem", "--key", "/tls/key.pem"]
