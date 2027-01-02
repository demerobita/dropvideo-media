FROM node:22-slim

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    PORT=7860

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    ffmpeg \
    git \
    python3 \
    python3-pip \
  && rm -rf /var/lib/apt/lists/* \
  && pip3 install --no-cache-dir --break-system-packages "yt-dlp[default,curl-cffi]==2026.12.12" "bgutil-ytdlp-pot-provider==2.0.2" \
  && python3 -c "import pathlib,site; [p.unlink() for root in site.getsitepackages() for p in pathlib.Path(root,'yt_dlp_plugins','extractor').glob('getpot_bgutil_script.py')]" \
  && git clone --depth 1 --branch 2.0.2 https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git /opt/bgutil-ytdlp-pot-provider \
  && cd /opt/bgutil-ytdlp-pot-provider/server \
  && npm ci --include=dev \
  && ./node_modules/.bin/tsc \
  && npm prune --omit=dev

WORKDIR /app
COPY package.json ./
COPY server.js ./

RUN mkdir -p /tmp/dropvideo && chown -R node:node /tmp/dropvideo
USER node
EXPOSE 7860

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||7860)+'/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
