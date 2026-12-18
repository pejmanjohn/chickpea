FROM docker.io/library/node:24.22.1-trixie-slim@sha256:c8c4a7483bb04544293c82a3eecc3081c37ff5dfedcaf819d60e6e4aaad35b12
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl procps util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && test "$(id -u node)" = 1000 && test "$(id -g node)" = 1000 \
    && test -x /usr/bin/setpriv && test -x /bin/kill \
    && cp /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.system.crt
RUN mkdir -p /opt/chickpea/engine/claude \
    && curl -fsSL https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.345.tgz -o /tmp/cc.tgz \
    && echo "3859ab80e9ccf5ac51fd39ec36b61a540c664e06c6b0e518b4b0740c36f1ec49  /tmp/cc.tgz" | sha256sum -c - \
    && tar -xzf /tmp/cc.tgz -C /opt/chickpea/engine/claude --strip-components=1 package/claude \
    && echo "ae700e8ead0ca546017716bb07d708b13647de63e0cb9218eed14f3ec59139d6  /opt/chickpea/engine/claude/claude" | sha256sum -c - \
    && chmod 0555 /opt/chickpea/engine/claude/claude && rm /tmp/cc.tgz
WORKDIR /opt/chickpea/engine
COPY --chown=0:0 --chmod=0444 daemon.mjs daemon.sha256 ./
RUN sha256sum -c daemon.sha256 \
    && printf '%s\n' 'chickpea-native-engine-v1' > /opt/chickpea/engine/image-id \
    && chmod 0444 /opt/chickpea/engine/image-id
EXPOSE 4319
ENTRYPOINT ["/usr/local/bin/node", "/opt/chickpea/engine/daemon.mjs"]
CMD []
