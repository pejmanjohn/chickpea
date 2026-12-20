FROM docker.io/library/node:24.22.1-trixie-slim@sha256:c8c4a7483bb04544293c82a3eecc3081c37ff5dfedcaf819d60e6e4aaad35b12 AS page-build
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc libc6-dev pkg-config libseccomp-dev=2.6.0-2 libjpeg62-turbo-dev=1:2.1.5-4 libpoppler-glib-dev=25.03.0-5+deb13u4
COPY pdf-page.c /
RUN gcc -O2 -Wall -Werror -D_FORTIFY_SOURCE=3 -fstack-protector-strong -Wl,-z,relro,-z,now \
    /pdf-page.c -o /pdf-page $(pkg-config --cflags --libs poppler-glib libseccomp libjpeg) -lm

FROM docker.io/library/node:24.22.1-trixie-slim@sha256:c8c4a7483bb04544293c82a3eecc3081c37ff5dfedcaf819d60e6e4aaad35b12
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl procps util-linux \
        libseccomp2=2.6.0-2 libjpeg62-turbo=1:2.1.5-4 libpoppler-glib8t64=25.03.0-5+deb13u4 libpoppler147=25.03.0-5+deb13u4 \
        fonts-liberation=1:2.1.5-3 fonts-dejavu-core=2.37-8 poppler-data=0.4.12-1 \
    && mkdir -p /opt/chickpea/page-root/usr/share /opt/chickpea/page-root/etc \
    && mv /etc/fonts /opt/chickpea/page-root/etc/ \
    && mv /usr/share/fonts /usr/share/fontconfig /usr/share/poppler /opt/chickpea/page-root/usr/share/ \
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
RUN mkdir -p /opt/chickpea/engine/codex/bin \
    && curl -fsSL https://registry.npmjs.org/@openai/codex/-/codex-0.179.0-linux-x64.tgz -o /tmp/codex.tgz \
    && echo "d30846a4ec4cf6176887936b204af7cf2125c06869958194856a4cc5d08e4810  /tmp/codex.tgz" | sha256sum -c - \
    && tar -xOzf /tmp/codex.tgz package/vendor/x86_64-unknown-linux-musl/bin/codex > /opt/chickpea/engine/codex/bin/codex \
    && echo "edfc602904a8b44824d8741ee1c38574ba880734157e17181de72aa56deac316  /opt/chickpea/engine/codex/bin/codex" | sha256sum -c - \
    && chmod 0555 /opt/chickpea/engine/codex/bin/codex && rm /tmp/codex.tgz
COPY --from=page-build --chown=0:0 --chmod=0500 /pdf-page /opt/chickpea/engine/pdf-page
WORKDIR /opt/chickpea/engine
COPY --chown=0:0 --chmod=0444 daemon.mjs daemon.sha256 ./
RUN sha256sum -c daemon.sha256 \
    && printf '%s\n' 'chickpea-native-engine-v2' > /opt/chickpea/engine/image-id \
    && chmod 0444 /opt/chickpea/engine/image-id
EXPOSE 4319
ENTRYPOINT ["/usr/local/bin/node", "/opt/chickpea/engine/daemon.mjs"]
CMD []
