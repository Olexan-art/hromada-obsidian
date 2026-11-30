# A computer with Obsidian for the field tests: Debian, a virtual screen (Xvfb), the real Obsidian for Linux, and its
# DevTools port reachable from the host, so a script can drive it (click, type, read, take screenshots of its window).
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
      wget ca-certificates xvfb xauth iproute2 dbus-x11 \
      libgtk-3-0 libnss3 libasound2 libgbm1 libxss1 libxshmfence1 libdrm2 libsecret-1-0 libnotify4 \
      libatspi2.0-0 libxtst6 libuuid1 fonts-dejavu-core fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*
ARG OBSIDIAN=1.15.1
RUN wget -q "https://github.com/obsidianmd/obsidian-releases/releases/download/v${OBSIDIAN}/obsidian_${OBSIDIAN}_amd64.deb" -O /tmp/o.deb \
    && apt-get update && apt-get install -y --no-install-recommends /tmp/o.deb && rm -rf /tmp/o.deb /var/lib/apt/lists/*
RUN npm install -g hromada@5.6.1 && useradd -m demo
COPY entry.sh /entry.sh
COPY proxy.js /proxy.js
RUN chmod +x /entry.sh
USER demo
ENV HOME=/home/demo
EXPOSE 9223
CMD ["/entry.sh"]
